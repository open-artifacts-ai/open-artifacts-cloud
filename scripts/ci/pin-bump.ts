// The pin-bump opener (cloud #20). When public has a release newer
// than PUBLIC_PIN, one PR bumps the pin (and SYNCED_FROM, with the regenerated
// lockfile); CI's pin-check port check and equivalence check judge it. On the
// PR path this script never arms or merges anything, and opens at most one PR per tag.
// Direct mode (cloud #264, repo variable PIN_BUMP_DIRECT=on) lands without a PR:
// `plan-direct` plans with no PR checks, `stage` pushes the pin commit to
// pin-land/<tag> (never main), and `land` fast-forwards main to that exact sha
// only when a full ci.yml push run on that branch and sha passed, the commit is
// the bot's verified one and it changes only PUBLIC_PIN, SYNCED_FROM and the
// lockfile.
// land waits on the release pipeline gate (readGate, gateRefusal), so main does
// not move onto a pin while the previous release is still deploying; the plan
// does not (#643), so a new pin's CI overlaps that deploy. land writes with its
// own App (PIN_LAND_APP_*), the only bypass actor main's ruleset needs, never
// with the release App.
//        node --experimental-strip-types scripts/ci/pin-bump.ts plan-direct --repo owner/name [--public owner/name]
//        node --experimental-strip-types scripts/ci/pin-bump.ts commit --repo owner/name --base <sha> --tag vX.Y.Z [--dir .]
//        node --experimental-strip-types scripts/ci/pin-bump.ts stage --repo owner/name --base <sha> --commit <sha> --tag vX.Y.Z --sha <sha>
//        node --experimental-strip-types scripts/ci/pin-bump.ts land --repo owner/name [--public owner/name]   (READ_TOKEN reads, GH_TOKEN writes, LAND_BOT is the land App's bot)
//        node --experimental-strip-types scripts/ci/pin-bump.ts apply --tag vX.Y.Z --sha <40 hex> [--dir .]
//        node --experimental-strip-types scripts/ci/pin-bump.ts merge-lockfile --public <file> --private <file> --private-paths <file> --out <file>
//        node --experimental-strip-types scripts/ci/pin-bump.ts verify-lockfile --public <file> --merged <file> --private-paths <file>
// `plan-direct` prints `bump=true|false`, `tag`, `sha`, `branch` for $GITHUB_OUTPUT.
// Any API error throws, so the run is red: a bump never fails quietly.
import {
  appendFileSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { reading } from "./gh-reading.ts";
import { type Exec, type ExecResult, execWithToken, gh } from "./gh-retry.ts";
import { PIN_ONLY_STEP, pinOnlyReading } from "./pin-only-step.ts";
import {
  BOT,
  commitOk,
  gateRefusal,
  readGate,
  requiredChecks,
  WEB_FLOW,
} from "./release-gate.ts";

export const PUBLIC_REPO = "open-artifacts-ai/open-artifacts";
/** Every generated bump branch starts with this prefix. */
export const BRANCH_PREFIX = "pin-bump/";
export const branchOf = (tag: string) => `${BRANCH_PREFIX}${tag}`;
/** A bump branch's tag: pin-bump/vX.Y.Z. */
export const BUMP_BRANCH = /^pin-bump\/(v\d{1,6}\.\d{1,6}\.\d{1,6})$/;

export type { Exec, ExecResult };
export type Plan = {
  bump: boolean;
  tag: string;
  sha: string;
  why: string;
};

const TAG = /^v(\d{1,6})\.(\d{1,6})\.(\d{1,6})$/;
const SHA = /^[0-9a-f]{40}$/;

const parts = (tag: string) => {
  const m = TAG.exec(tag);
  if (!m) throw new Error(`${tag} isn't vX.Y.Z`);
  return [Number(m[1]), Number(m[2]), Number(m[3])] as const;
};
/** Negative when a is older than b. */
export function compareTags(a: string, b: string): number {
  const [x, y] = [parts(a), parts(b)];
  return x[0] - y[0] || x[1] - y[1] || x[2] - y[2];
}

/** The value of a `key=value` line, or throws: a pin file without it is broken. */
export function pinField(text: string, key: "tag" | "sha"): string {
  const lines = text
    .split(/\r?\n/)
    .filter((line) => line.startsWith(`${key}=`));
  if (!lines.length) throw new Error(`no ${key}= line`);
  if (lines.length !== 1) throw new Error(`duplicate ${key}= line`);
  return lines[0].slice(key.length + 1).trim();
}

export type Pin = { tag: string; sha: string };

/** Evidence for a decision must contain one complete, unambiguous pair. */
export function pinPair(text: string): Pin {
  const tag = pinField(text, "tag");
  const sha = pinField(text, "sha");
  parts(tag);
  if (!SHA.test(sha)) throw new Error("invalid pin sha");
  return { tag, sha };
}

/** Sets the tag= and sha= lines and keeps every other line (comments, list=). */
export function rewritePin(text: string, tag: string, sha: string): string {
  parts(tag);
  if (!SHA.test(sha)) throw new Error(`${sha} isn't a full sha`);
  pinField(text, "tag");
  pinField(text, "sha");
  return text
    .replace(/^tag=.*$/m, `tag=${tag}`)
    .replace(/^sha=.*$/m, `sha=${sha}`);
}

/** Writes the new pin into PUBLIC_PIN and SYNCED_FROM under dir. */
export function applyPin(dir: string, tag: string, sha: string) {
  for (const f of ["PUBLIC_PIN", "SYNCED_FROM"]) {
    const p = join(dir, f);
    writeFileSync(p, rewritePin(readFileSync(p, "utf8"), tag, sha));
  }
}

/**
 * Parses a private-paths.txt file (comments after `#`, blank lines, and
 * trailing slashes stripped), matching overlay.sh and equivalence.sh.
 */
export function parsePrivatePaths(text: string): string[] {
  const out: string[] = [];
  for (const raw of text.replace(/\r\n/g, "\n").split("\n")) {
    const line = raw.replace(/#.*$/, "").trim().replace(/\/+$/, "");
    if (line) out.push(line);
  }
  return out;
}

/**
 * Whole packages born in this repo after the split: equivalence.sh's CLOUD_OWNED
 * (overlay.test.sh keeps the two lists equal). Public's private-paths.txt is
 * frozen at the split and never names them, so the lockfile merge and verify
 * own their importers like a listed private path. Without this the merge drops
 * a cloud-owned importer, `pnpm install --lockfile-only` re-resolves it, and the
 * verify sees an importer public lacks (pin-bump run 48692545235, v0.419.1).
 * Public shipping one of these paths fails the merge and verify, never passes.
 */
export const CLOUD_OWNED_PATHS: readonly string[] = ["apps/mcp-gateway"];

/** Public importers under a cloud-owned path: a collision, never public's to own. */
function publicCloudOwnedImporters(
  pubImporters: ReadonlyMap<string, string>,
  cloudOwned: readonly string[],
): string[] {
  return [...pubImporters.keys()]
    .filter((k) => isPrivatePath(k, cloudOwned))
    .sort(lexSort);
}

/** True when `path` is a listed private path or lives inside one. */
export function isPrivatePath(
  path: string,
  privatePaths: readonly string[],
): boolean {
  for (const p of privatePaths) {
    if (path === p || path.startsWith(`${p}/`)) return true;
  }
  return false;
}

type LockfileSection = {
  name: string;
  header: string;
  rest: string;
  body: string[];
};

const MAP_SECTION_NAMES = new Set(["importers", "packages", "snapshots"]);

function parseLockfileMapEntryHeader(line: string): {
  key: string;
  value: string;
} {
  const s = line.slice(2);
  if (s.startsWith("'")) {
    let key = "";
    let i = 1;
    while (i < s.length) {
      if (s[i] === "'") {
        if (s[i + 1] === "'") {
          key += "'";
          i += 2;
          continue;
        }
        const m = /^[ \t]*:(?:[ \t]+(.*)|[ \t]*$)/.exec(s.slice(i + 1));
        if (m) return { key, value: (m[1] ?? "").trim() };
        throw new Error(`unparseable single-quoted lockfile key: ${line}`);
      }
      key += s[i] ?? "";
      i++;
    }
    throw new Error(`unterminated single-quoted lockfile key: ${line}`);
  }
  if (s.startsWith('"')) {
    let key = "";
    let i = 1;
    while (i < s.length) {
      const ch = s[i];
      if (ch === "\\") {
        const esc = s[i + 1];
        if (esc === undefined)
          throw new Error(`unterminated double-quoted lockfile key: ${line}`);
        switch (esc) {
          case "0":
            key += "\0";
            i += 2;
            break;
          case "a":
            key += "\x07";
            i += 2;
            break;
          case "b":
            key += "\b";
            i += 2;
            break;
          case "t":
          case "\t":
            key += "\t";
            i += 2;
            break;
          case "n":
            key += "\n";
            i += 2;
            break;
          case "v":
            key += "\v";
            i += 2;
            break;
          case "f":
            key += "\f";
            i += 2;
            break;
          case "r":
            key += "\r";
            i += 2;
            break;
          case "e":
            key += "\x1b";
            i += 2;
            break;
          case " ":
            key += " ";
            i += 2;
            break;
          case '"':
            key += '"';
            i += 2;
            break;
          case "/":
            key += "/";
            i += 2;
            break;
          case "\\":
            key += "\\";
            i += 2;
            break;
          case "N":
            key += "\u0085";
            i += 2;
            break;
          case "_":
            key += "\u00a0";
            i += 2;
            break;
          case "L":
            key += "\u2028";
            i += 2;
            break;
          case "P":
            key += "\u2029";
            i += 2;
            break;
          case "x":
          case "u":
          case "U": {
            const len = esc === "x" ? 2 : esc === "u" ? 4 : 8;
            const hex = s.slice(i + 2, i + 2 + len);
            if (hex.length !== len || !/^[0-9a-fA-F]+$/.test(hex)) {
              throw new Error(
                `invalid \\${esc} escape in double-quoted lockfile key: ${line}`,
              );
            }
            const cp = Number.parseInt(hex, 16);
            if (cp > 0x10ffff) {
              throw new Error(
                `out-of-range Unicode escape in double-quoted lockfile key: ${line}`,
              );
            }
            key += String.fromCodePoint(cp);
            i += 2 + len;
            break;
          }
          default:
            throw new Error(
              `unknown escape \\${esc} in double-quoted lockfile key: ${line}`,
            );
        }
        continue;
      }
      if (ch === '"') {
        const m = /^[ \t]*:(?:[ \t]+(.*)|[ \t]*$)/.exec(s.slice(i + 1));
        if (m) return { key, value: (m[1] ?? "").trim() };
        throw new Error(`unparseable double-quoted lockfile key: ${line}`);
      }
      key += ch ?? "";
      i++;
    }
    throw new Error(`unterminated double-quoted lockfile key: ${line}`);
  }
  const m = /^(.+?):(?:\s(.*)|$)/.exec(s);
  if (!m?.[1]) throw new Error(`unparseable lockfile key: ${line}`);
  return { key: m[1].trimEnd(), value: (m[2] ?? "").trim() };
}

/** Decodes a 2-space-indented YAML mapping key line in a pnpm lockfile. */
export function parseLockfileMapKey(line: string): string {
  return parseLockfileMapEntryHeader(line).key;
}

function splitLockfileTopLevel(text: string): {
  preamble: string[];
  sections: LockfileSection[];
} {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const preamble: string[] = [];
  const sections: LockfileSection[] = [];
  let cur: LockfileSection | undefined;
  for (const line of lines) {
    const m = /^([^ #\t][^:\n]*):(.*)$/.exec(line);
    if (m?.[1]) {
      cur = {
        name: m[1],
        header: line,
        rest: (m[2] ?? "").trim(),
        body: [],
      };
      sections.push(cur);
    } else if (cur) {
      cur.body.push(line);
    } else {
      preamble.push(line);
    }
  }
  return { preamble, sections };
}

function indexTopLevelSections(
  sections: readonly LockfileSection[],
  label: string,
): Map<string, LockfileSection> {
  const byName = new Map<string, LockfileSection>();
  for (const s of sections) {
    if (byName.has(s.name))
      throw new Error(`${label} lockfile has duplicate ${s.name} section`);
    byName.set(s.name, s);
  }
  return byName;
}

function parseLockfileMapSection(
  section: LockfileSection | undefined,
): Map<string, string> {
  const entries = new Map<string, string>();
  if (!section) return entries;
  if (/^\{\s*\}(?:\s+#.*)?$/.test(section.rest)) {
    for (const line of section.body) {
      if (!/^\s*(#.*)?$/.test(line)) {
        throw new Error(
          `unexpected line after empty flow map in ${section.name}: ${line}`,
        );
      }
    }
    return entries;
  }
  if (!/^(?:#.*)?$/.test(section.rest)) {
    throw new Error(
      `unsupported inline value in ${section.name} section: ${section.header}`,
    );
  }
  let curKey: string | undefined;
  let curLines: string[] = [];
  const flush = () => {
    if (curKey === undefined) return;
    while (curLines.length > 0 && curLines[curLines.length - 1] === "") {
      curLines.pop();
    }
    entries.set(curKey, curLines.join("\n"));
    curKey = undefined;
    curLines = [];
  };
  for (const line of section.body) {
    if (/^ {2}[^ #\t]/.test(line)) {
      flush();
      curKey = parseLockfileMapEntryHeader(line).key;
      curLines = [line];
    } else if (curKey !== undefined) {
      curLines.push(line);
    } else if (/^\s*(#.*)?$/.test(line)) {
      // Blank or comment line before the first entry.
    } else {
      throw new Error(`unexpected line in ${section.name}: ${line}`);
    }
  }
  flush();
  return entries;
}

function formatLockfileMapSection(
  name: string,
  entries: Map<string, string>,
): string {
  if (entries.size === 0) return `${name}: {}`;
  const keys = [...entries.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return `${name}:\n\n${keys.map((k) => entries.get(k) ?? "").join("\n\n")}`;
}

/**
 * Seeds the overlay's pnpm-lock.yaml before `pnpm install --lockfile-only`:
 * - Every non-private importer and every top-level section (lockfileVersion,
 *   settings, overrides, catalogs, ...) comes verbatim from `publicLock`, so
 *   bumped public specifiers keep the target public tag's exact resolutions
 *   instead of re-resolving to newer npm versions (which fails equivalence.sh).
 * - Every private importer comes verbatim from `privateLock`, so private
 *   packages keep their locked versions without unrequested upgrades.
 * - `packages` and `snapshots` take all entries from `publicLock` (public wins
 *   on key collision) plus any private-only entries from `privateLock`; pnpm
 *   prunes any unreachable entries when `--lockfile-only` runs.
 * - `cloudOwned` paths (CLOUD_OWNED_PATHS) are private importers too; public
 *   shipping an importer under one throws.
 */
export function mergeLockfiles(o: {
  publicLock: string;
  privateLock: string;
  privatePaths: readonly string[];
  cloudOwned?: readonly string[];
}): string {
  const pub = splitLockfileTopLevel(o.publicLock);
  const priv = splitLockfileTopLevel(o.privateLock);
  const pubByName = indexTopLevelSections(pub.sections, "public");
  const privByName = indexTopLevelSections(priv.sections, "private");

  if (!pubByName.has("importers"))
    throw new Error("public lockfile has no importers section");
  if (!privByName.has("importers"))
    throw new Error("private lockfile has no importers section");

  const pubImporters = parseLockfileMapSection(pubByName.get("importers"));
  const privImporters = parseLockfileMapSection(privByName.get("importers"));
  const cloudOwned = o.cloudOwned ?? [];
  const shipped = publicCloudOwnedImporters(pubImporters, cloudOwned);
  if (shipped.length > 0)
    throw new Error(
      `public lockfile ships cloud-owned importer(s): ${shipped.join(", ")}`,
    );
  const owned = [...o.privatePaths, ...cloudOwned];
  const mergedImporters = new Map<string, string>();
  for (const [k, v] of pubImporters) {
    if (!isPrivatePath(k, owned)) mergedImporters.set(k, v);
  }
  for (const [k, v] of privImporters) {
    if (isPrivatePath(k, owned)) mergedImporters.set(k, v);
  }

  const mergePublicWins = (name: "packages" | "snapshots") => {
    const out = new Map(parseLockfileMapSection(pubByName.get(name)));
    for (const [k, v] of parseLockfileMapSection(privByName.get(name))) {
      if (!out.has(k)) out.set(k, v);
    }
    return out;
  };
  const merged: Record<
    "importers" | "packages" | "snapshots",
    Map<string, string>
  > = {
    importers: mergedImporters,
    packages: mergePublicWins("packages"),
    snapshots: mergePublicWins("snapshots"),
  };

  const emitted = new Set<string>();
  const blocks: string[] = [];
  const preambleText = pub.preamble.join("\n").trimEnd();
  if (preambleText) blocks.push(preambleText);

  for (const sec of pub.sections) {
    if (
      sec.name === "importers" ||
      sec.name === "packages" ||
      sec.name === "snapshots"
    ) {
      blocks.push(formatLockfileMapSection(sec.name, merged[sec.name]));
      emitted.add(sec.name);
    } else {
      const lines = [sec.header, ...sec.body];
      while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
      blocks.push(lines.join("\n"));
    }
  }
  for (const name of ["packages", "snapshots"] as const) {
    if (!emitted.has(name) && merged[name].size > 0) {
      blocks.push(formatLockfileMapSection(name, merged[name]));
    }
  }
  return `${blocks.join("\n\n")}\n`;
}

function normalizeMapEntryBody(block: string): string {
  const lines = block.split("\n");
  const first = lines[0];
  if (first === undefined) return "";
  const { value } = parseLockfileMapEntryHeader(first);
  const rest = lines.slice(1).filter((l) => !/^[ \t]*$/.test(l));
  return [value, ...rest].join("\n");
}

function normalizeTopLevelSection(section: LockfileSection): string {
  const header = section.rest
    ? `${section.name}: ${section.rest}`
    : `${section.name}:`;
  const body = section.body.filter((l) => !/^[ \t]*$/.test(l));
  return [header, ...body].join("\n");
}

const lexSort = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * True only when a public snapshot marked `optional: true` lost that flag and
 * nothing else in the merged lockfile: a private importer (e.g.
 * packages/provision) needs the package as a required dependency, so pnpm
 * legitimately drops `optional: true` on re-resolution. Both args are
 * `normalizeMapEntryBody` output. Never used for `packages`; the reverse
 * (merged adding `optional: true`) and any other change are not matched.
 */
function snapshotOnlyDropsOptional(pub: string, merged: string): boolean {
  const [pubValue, ...pubRest] = pub.split("\n");
  if (pubValue !== "" || pubRest.length === 0) return false;
  const propIndent = /^[ \t]*/.exec(pubRest[0] ?? "")?.[0] ?? "";
  const isProp = (l: string) =>
    l.startsWith(propIndent) && !/^[ \t]/.test(l.slice(propIndent.length));
  const optionalLines = pubRest.filter(
    (l) => isProp(l) && /^optional:[ \t]*true[ \t]*$/.test(l.trimStart()),
  );
  if (optionalLines.length !== 1) return false;
  const remaining = pubRest.filter((l) => l !== optionalLines[0]);
  const expected =
    remaining.length === 0 ? "{}" : ["", ...remaining].join("\n");
  return merged === expected;
}

/**
 * Verifies `mergedLock` against `publicLock` after `pnpm install --lockfile-only`:
 * - Every top-level section outside `importers`/`packages`/`snapshots`
 *   (`lockfileVersion`, `settings`, `catalogs`, `overrides`, `patchedDependencies`,
 *   etc.) matches `publicLock` (no drifted, dropped, or unexpected sections).
 * - Every non-private importer in `importers` matches `publicLock` by decoded
 *   key and normalized body (ignoring blank lines and equivalent YAML key quoting).
 * - Every public entry in `packages` exists in `mergedLock`'s `packages` with
 *   identical normalized body (extra private-only packages are allowed).
 * - Every public entry in `snapshots` exists in `mergedLock`'s `snapshots` with
 *   identical normalized body (extra private-only snapshots are allowed), except
 *   that a public `optional: true` snapshot may lose only that flag (a private
 *   importer requires it). Adding `optional: true` is still drift.
 * - `cloudOwned` importers are skipped like private ones, but any public importer
 *   under a cloud-owned path is reported as `importers:<key>`.
 * Returns sorted drift descriptors (`section:<name>`, `importers:<key>`,
 * `packages:<key>`, `snapshots:<key>`).
 */
export function verifyMergedLockfile(o: {
  publicLock: string;
  mergedLock: string;
  privatePaths: readonly string[];
  cloudOwned?: readonly string[];
}): string[] {
  const pub = splitLockfileTopLevel(o.publicLock);
  const merged = splitLockfileTopLevel(o.mergedLock);
  const pubByName = indexTopLevelSections(pub.sections, "public");
  const mergedByName = indexTopLevelSections(merged.sections, "merged");

  const pubImpSec = pubByName.get("importers");
  const mergedImpSec = mergedByName.get("importers");
  if (!pubImpSec) throw new Error("public lockfile has no importers section");
  if (!mergedImpSec)
    throw new Error("merged lockfile has no importers section");

  const diffs: string[] = [];

  // 1. Top-level sections outside importers/packages/snapshots must match.
  const topSectionNames = new Set<string>();
  for (const name of pubByName.keys()) {
    if (!MAP_SECTION_NAMES.has(name)) topSectionNames.add(name);
  }
  for (const name of mergedByName.keys()) {
    if (!MAP_SECTION_NAMES.has(name)) topSectionNames.add(name);
  }
  for (const name of [...topSectionNames].sort(lexSort)) {
    const a = pubByName.get(name);
    const b = mergedByName.get(name);
    if (
      a === undefined ||
      b === undefined ||
      normalizeTopLevelSection(a) !== normalizeTopLevelSection(b)
    ) {
      diffs.push(`section:${name}`);
    }
  }

  // 2. Non-private importers must match exactly by decoded key + normalized body.
  const pubImporters = parseLockfileMapSection(pubImpSec);
  const mergedImporters = parseLockfileMapSection(mergedImpSec);
  const cloudOwned = o.cloudOwned ?? [];
  const owned = [...o.privatePaths, ...cloudOwned];
  const importerKeys = new Set<string>(
    publicCloudOwnedImporters(pubImporters, cloudOwned),
  );
  for (const k of pubImporters.keys())
    if (!isPrivatePath(k, owned)) importerKeys.add(k);
  for (const k of mergedImporters.keys())
    if (!isPrivatePath(k, owned)) importerKeys.add(k);

  for (const k of [...importerKeys].sort(lexSort)) {
    const a = pubImporters.get(k);
    const b = mergedImporters.get(k);
    if (
      isPrivatePath(k, cloudOwned) ||
      a === undefined ||
      b === undefined ||
      normalizeMapEntryBody(a) !== normalizeMapEntryBody(b)
    ) {
      diffs.push(`importers:${k}`);
    }
  }

  // 3. Every public package & snapshot entry must exist with identical body.
  for (const name of ["packages", "snapshots"] as const) {
    const pubEntries = parseLockfileMapSection(pubByName.get(name));
    const mergedEntries = parseLockfileMapSection(mergedByName.get(name));
    for (const k of [...pubEntries.keys()].sort(lexSort)) {
      const a = pubEntries.get(k);
      const b = mergedEntries.get(k);
      if (a === undefined || b === undefined) {
        diffs.push(`${name}:${k}`);
        continue;
      }
      const na = normalizeMapEntryBody(a);
      const nb = normalizeMapEntryBody(b);
      if (
        na !== nb &&
        !(name === "snapshots" && snapshotOnlyDropsOptional(na, nb))
      ) {
        diffs.push(`${name}:${k}`);
      }
    }
  }

  return diffs;
}

type Release = {
  tag_name: string;
  draft: boolean;
  prerelease: boolean;
  published_at?: string;
};
/** The newest stable vX.Y.Z public release, or throws. */
export function latestStable(exec: Exec, publicRepo: string): Release {
  const releases = JSON.parse(
    gh(exec, ["api", `repos/${publicRepo}/releases?per_page=30`]),
  ) as Release[];
  const stable = releases.filter(
    (r) => r.draft === false && r.prerelease === false && TAG.test(r.tag_name),
  );
  if (stable.length === 0) throw new Error("no stable vX.Y.Z public release");
  return stable.reduce((a, b) =>
    compareTags(a.tag_name, b.tag_name) >= 0 ? a : b,
  );
}

export function newestRelease(exec: Exec, publicRepo: string): string {
  return latestStable(exec, publicRepo).tag_name;
}

export function resolveSha(
  exec: Exec,
  publicRepo: string,
  tag: string,
): string {
  parts(tag);
  const sha = gh(exec, [
    "api",
    `repos/${publicRepo}/commits/refs/tags/${tag}`,
    "-q",
    ".sha",
  ]).trim();
  if (!SHA.test(sha))
    throw new Error(`${tag} resolved to '${sha}', not a full sha`);
  return sha;
}

/**
 * Direct mode's plan (cloud #264): a bump when the newest public release is
 * newer than PUBLIC_PIN and is not already staged on pin-land/<tag> (`land`
 * takes a staged one, or rebuilds a red one once main moves, #729). No PR is read.
 *
 * The release pipeline gate is deliberately NOT read here (cloud #643): the
 * gate query walks every run page to get `total_count`, and on a busy release
 * day that read stalled the bump behind the previous release's deploys. `land`
 * holds a staged pin on the same gate instead, so a new pin's push CI overlaps
 * the prior release's staging and prod deploy and main still waits.
 */
export function planDirect(o: {
  exec: Exec;
  repo: string;
  publicRepo: string;
  pin: string; // PUBLIC_PIN's text
}): Plan {
  const current = pinField(o.pin, "tag");
  parts(current);
  const newest = newestRelease(o.exec, o.publicRepo);
  const none = (why: string): Plan => ({ bump: false, tag: "", sha: "", why });
  if (compareTags(newest, current) <= 0)
    return none(`PUBLIC_PIN ${current} is the newest release (${newest})`);
  if (staged(o.exec, o.repo, newest))
    return none(`${landBranchOf(newest)} is already staged; land takes it`);
  return {
    bump: true,
    tag: newest,
    sha: resolveSha(o.exec, o.publicRepo, newest),
    why: `${current} -> ${newest}, direct`,
  };
}

/**
 * The files a direct-mode pin commit may change, each a plain modification:
 * exactly what a pin-only bump may touch (release-gate.ts PIN_FILES).
 */
export const DIRECT_FILES = ["PUBLIC_PIN", "SYNCED_FROM", "pnpm-lock.yaml"];
const REQUIRED_FILES = ["PUBLIC_PIN", "SYNCED_FROM"];
/** Direct mode's staging branches: CI runs on them before main moves. */
export const LAND_PREFIX = "pin-land/";
export const landBranchOf = (tag: string) => `${LAND_PREFIX}${tag}`;

/**
 * A change on main between the pin commit's base and now that would make its
 * lockfile stale, or that moved the pin itself.
 * private-paths.txt decides pre-split vs strict in overlay.sh --auto-split and
 * which public paths are removed before the lockfile is regenerated.
 */
export function lockfileSensitive(path: string): boolean {
  return (
    path === "package.json" ||
    path.endsWith("/package.json") ||
    [
      "pnpm-lock.yaml",
      "pnpm-workspace.yaml",
      ".npmrc",
      ".pnpmfile.cjs",
      ".nvmrc",
      "PUBLIC_PIN",
      "SYNCED_FROM",
      "private-paths.txt",
      "scripts/overlay.sh",
    ].includes(path)
  );
}

type CompareFile = { filename: string; status: string; sha: string };
type Compare = {
  status: string;
  ahead_by: number;
  behind_by: number;
  files?: CompareFile[];
};
type GitCommit = {
  sha: string;
  message: string;
  tree: { sha: string };
  parents: { sha: string }[];
};

const NOT_FAST_FORWARD = /not a fast.?forward/i;

/**
 * Bounded exponential backoff for GitHub Git Data API replica-propagation
 * races (`git/blobs` -> `git/trees` -> `git/commits`), where a read replica
 * briefly returns `HTTP 422: ... is not a valid blob` or `is not a valid tree`
 * right after the object was created (pin-bump run 51259232014, v0.628.0).
 */
export const GIT_DATA_BACKOFF_MS: readonly number[] = [1000, 2000, 4000, 8000];

/**
 * True only for transient GitHub Git Data API object-propagation 422s
 * (`is not a valid blob` / `is not a valid tree`), never for 403/404 or
 * other 422 validation errors.
 */
export function isGitDataPropagationError(stderr: string): boolean {
  return (
    /\bHTTP 422\b/i.test(stderr) &&
    /\bis not a valid (?:blob|tree)\b/i.test(stderr)
  );
}

/**
 * POSTs a JSON body (from a file: gh api reads a nested body only that way) and
 * returns the new object's sha. Used for blobs, trees and commits, which are
 * content-addressed data: a retried write makes the same or a duplicate object,
 * never a second ref move.
 */
function post(
  exec: Exec,
  repo: string,
  path: string,
  body: unknown,
  opts: { retryPropagation?: boolean } = {},
): string {
  const dir = mkdtempSync(join(tmpdir(), "pin-land-"));
  const file = join(dir, "body.json");
  writeFileSync(file, JSON.stringify(body));
  try {
    const sha = gh(
      exec,
      ["api", `repos/${repo}/${path}`, "--input", file, "-q", ".sha"],
      {
        write: true,
        idempotent: true,
        ...(opts.retryPropagation
          ? {
              retryable: isGitDataPropagationError,
              backoffMs: GIT_DATA_BACKOFF_MS,
            }
          : {}),
      },
    ).trim();
    if (!SHA.test(sha))
      throw new Error(`POST ${path} gave '${sha}', not a sha`);
    return sha;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Creates the App-signed pin commit through the GitHub Git Data API, staging
 * ONLY DIRECT_FILES (`PUBLIC_PIN`, `SYNCED_FROM`, `pnpm-lock.yaml`) on `base`.
 * Never uses local git (so GitHub records the App's bot and signs the commit),
 * and never stages generated data or policy. Retries transient 5xx/network
 * errors and Git Data blob/tree propagation 422s with bounded backoff.
 */
export function commitPin(o: {
  exec: Exec;
  repo: string;
  base: string;
  tag: string;
  dir?: string;
}): string {
  parts(o.tag);
  if (!SHA.test(o.base)) throw new Error(`--base ${o.base} isn't a full sha`);
  const dir = o.dir ?? ".";
  const entries = DIRECT_FILES.map((file) => {
    const content = readFileSync(join(dir, file)).toString("base64");
    const blob = post(o.exec, o.repo, "git/blobs", {
      content,
      encoding: "base64",
    });
    return { path: file, mode: "100644", type: "blob", sha: blob };
  });
  const baseTree = reader(o.exec, o.repo).json<GitCommit>(
    `git/commits/${o.base}`,
  ).tree.sha;
  if (!SHA.test(baseTree))
    throw new Error(
      `base commit ${o.base} tree '${baseTree}' isn't a full sha`,
    );
  const tree = post(
    o.exec,
    o.repo,
    "git/trees",
    { base_tree: baseTree, tree: entries },
    { retryPropagation: true },
  );
  return post(
    o.exec,
    o.repo,
    "git/commits",
    {
      message: `chore(pin): bump PUBLIC_PIN to ${o.tag}`,
      tree,
      parents: [o.base],
    },
    { retryPropagation: true },
  );
}

export const reader = (exec: Exec, repo: string) => {
  const api = (path: string, extra: string[] = []) =>
    gh(exec, ["api", `repos/${repo}/${path}`, ...extra]);
  return {
    api,
    json: <T>(path: string): T => JSON.parse(api(path)) as T,
    raw: (file: string, ref: string) =>
      api(`contents/${file}?ref=${ref}`, [
        "-H",
        "Accept: application/vnd.github.raw",
      ]),
    sha: (path: string) => {
      const s = api(path, ["-q", ".object.sha"]).trim();
      if (!SHA.test(s)) throw new Error(`${path} resolved to '${s}'`);
      return s;
    },
  };
};

/**
 * The pin commit is one step on `parent`, changes only DIRECT_FILES (PUBLIC_PIN
 * and SYNCED_FROM among them, each a plain modification), and both pin files
 * name exactly `tag` and `sha`. Returns the changed files.
 */
function checkPinCommit(
  r: ReturnType<typeof reader>,
  parent: string,
  commit: string,
  tag: string,
  sha: string,
): CompareFile[] {
  const diff = r.json<Compare>(`compare/${parent}...${commit}`);
  if (diff.status !== "ahead" || diff.ahead_by !== 1)
    throw new Error(
      `${commit} is not one commit ahead of ${parent} (${diff.status}, ${diff.ahead_by} ahead)`,
    );
  const files = diff.files ?? [];
  for (const f of files) {
    if (!DIRECT_FILES.includes(f.filename))
      throw new Error(
        `the pin commit changes ${f.filename}: only ${DIRECT_FILES.join(", ")} land without a person`,
      );
    if (f.status !== "modified")
      throw new Error(`the pin commit's ${f.filename} is ${f.status}`);
  }
  for (const f of REQUIRED_FILES)
    if (!files.some((x) => x.filename === f))
      throw new Error(`the pin commit does not change ${f}`);
  for (const f of REQUIRED_FILES) {
    const text = r.raw(f, commit);
    if (pinField(text, "tag") !== tag || pinField(text, "sha") !== sha)
      throw new Error(
        `${f} in the pin commit is ${pinField(text, "tag")} ${pinField(text, "sha")}, not ${tag} ${sha}`,
      );
  }
  return files;
}

/**
 * Direct mode, step 1 (cloud #264): checks the fresh pin commit and pushes it to
 * pin-land/<tag>, where CI runs in full. Main does not move here: `land` moves
 * it only once a full ci.yml push run passed on that exact sha.
 */
export function stage(o: {
  exec: Exec;
  repo: string;
  base: string;
  commit: string;
  tag: string;
  sha: string;
}): { branch: string; sha: string } {
  parts(o.tag);
  for (const [k, v] of [
    ["base", o.base],
    ["commit", o.commit],
    ["sha", o.sha],
  ] as const)
    if (!SHA.test(v)) throw new Error(`--${k} ${v} isn't a full sha`);
  const r = reader(o.exec, o.repo);
  const c = r.json<GitCommit>(`git/commits/${o.commit}`);
  if (c.parents.length !== 1 || c.parents[0]?.sha !== o.base)
    throw new Error(
      `${o.commit}'s parents are [${c.parents.map((p) => p.sha).join(", ")}], not just ${o.base}`,
    );
  checkPinCommit(r, o.base, o.commit, o.tag, o.sha);
  const branch = landBranchOf(o.tag);
  if (r.sha("git/ref/heads/main") !== o.base)
    throw new Error("main moved after planning. Regenerate on the new base.");
  // Planning requires the branch to be absent. If the lander staged a
  // retest in the meantime, POST must fail rather than overwrite its head.
  gh(
    o.exec,
    [
      "api",
      "-X",
      "POST",
      `repos/${o.repo}/git/refs`,
      "-f",
      `ref=refs/heads/${branch}`,
      "-f",
      `sha=${o.commit}`,
    ],
    { write: true },
  );
  return { branch, sha: o.commit };
}

export type LandResult =
  | { action: "landed"; sha: string }
  | { action: "retest"; sha: string; why: string }
  | { action: "waiting"; why: string }
  | { action: "already"; why: string }
  /** An older staged pin, dropped because a newer one is staged (#727). */
  | { action: "dropped"; why: string };

/**
 * Pure: a verified commit by the land App's own bot (its rebuild of a staged
 * pin on a moved main), committer that bot or web-flow. Never the release bot's
 * login, and never without a land bot.
 */
export function landBotOk(
  c: { author: string; committer: string; verified: boolean },
  landBot: string | undefined,
): boolean {
  if (!landBot || !/^[a-z0-9][a-z0-9-]{0,62}\[bot\]$/.test(landBot))
    return false;
  return (
    c.verified &&
    c.author === landBot &&
    (c.committer === landBot || c.committer === WEB_FLOW)
  );
}

/** Best effort: a branch left behind is deleted by the next run. */
function dropBranch(exec: Exec, repo: string, branch: string) {
  try {
    gh(
      exec,
      ["api", "-X", "DELETE", `repos/${repo}/git/refs/heads/${branch}`],
      {
        write: true,
      },
    );
  } catch (e) {
    console.error(`pin-bump: could not delete ${branch}: ${String(e)}`);
  }
}

/** The workflow whose push run on a pin-land branch is the evidence `land` needs. */
export const CI_WORKFLOW = ".github/workflows/ci.yml";
/**
 * Required checks on main that validate PR metadata outside ci.yml
 * (cloud-pr-title.yml). Direct-mode pin-land/* branches have no PR; their
 * commit is the bot's verified `chore(pin): bump PUBLIC_PIN to vX.Y.Z`.
 */
export const PR_ONLY_REQUIRED_CHECKS = ["pr-title"];
/** The step ci.yml's jobs run only on the pin-only short path (scripts/ci/pin-only.ts). */
export { PIN_ONLY_STEP };

export type CiRun = {
  id: number;
  path: string;
  event: string;
  head_branch: string | null;
  head_sha: string;
  status: string;
  conclusion: string | null;
  run_attempt?: number;
  html_url?: string;
  updated_at?: string;
};
export type CiJob = {
  id: number;
  name: string;
  status: string;
  conclusion: string | null;
  run_id: number;
  run_attempt: number;
  head_sha: string;
  steps?: { name: string; status: string; conclusion: string | null }[];
};

/** Every page must describe the exact attempt and head. A truncated page
 * could otherwise hide a failed job or a pin-only short path. */
export function attemptJobs(r: ReturnType<typeof reader>, run: CiRun): CiJob[] {
  const validId = (id?: number) => Number.isSafeInteger(id) && Number(id) > 0;
  if (!validId(run.id) || !validId(run.run_attempt))
    throw new Error("invalid run or attempt");
  const path = `actions/runs/${run.id}/attempts/${run.run_attempt}/jobs?per_page=100`;
  const pages = JSON.parse(r.api(path, ["--paginate", "--slurp"])) as {
    jobs: CiJob[];
    total_count: number;
  }[];
  const jobs = pages.flatMap((page) => page.jobs);
  if (
    !pages.length ||
    pages.some((page) => page.total_count !== jobs.length) ||
    jobs.some(
      (j) =>
        !validId(j?.id) ||
        j.run_id !== run.id ||
        j.run_attempt !== run.run_attempt ||
        j.head_sha !== run.head_sha,
    ) ||
    new Set(jobs.map((j) => j.id)).size !== jobs.length
  )
    throw new Error("incomplete or mismatched attempt jobs");
  return jobs;
}

/**
 * The evidence a staged pin needs (cloud #264): the newest ci.yml run with event
 * push, head_branch `branch` and head_sha `head` completed with success, every
 * job named by main's required checks is in it and succeeded (skipped does not
 * count), and no job took the pin-only short path. Check names on the sha alone
 * are not enough: a pin PR's run reports them green with lint and e2e skipped.
 */
export type CiVerdict =
  | { kind: "green" }
  | { kind: "red"; why: string }
  | { kind: "unknown"; why: string };

export type PinLandTriageContext = {
  runAttempt?: number;
  action?: LandResult["action"] | "failed" | "idle";
  branch?: string;
  publicTag?: string;
  publicSha?: string;
  /** Head CI examined. A retest stages a different SHA on the new base. */
  branchHeadSha?: string;
  stagedSha?: string;
  base?: string;
  ciRunId?: number;
  ciRunAttempt?: number;
  ciRunUrl?: string;
};

/** A check on another ref (including a PR with this SHA) is never evidence. */
export function latestPinCi(
  r: ReturnType<typeof reader>,
  branch: string,
  head: string,
): CiRun | undefined {
  const wf = CI_WORKFLOW.split("/").pop();
  const { workflow_runs: runs } = r.json<{ workflow_runs: CiRun[] }>(
    `actions/workflows/${wf}/runs?event=push&branch=${encodeURIComponent(branch)}&head_sha=${head}&per_page=100`,
  );
  if (
    !Array.isArray(runs) ||
    runs.some((run) => !Number.isSafeInteger(run?.id) || run.id < 1)
  )
    throw new Error("unreadable pin CI runs");
  return runs
    .filter(
      (x) =>
        x.path === CI_WORKFLOW &&
        x.event === "push" &&
        x.head_branch === branch &&
        x.head_sha === head,
    )
    .sort((a, b) => b.id - a.id)[0];
}

export function fullCiRun(
  r: ReturnType<typeof reader>,
  branch: string,
  head: string,
  required: string[],
  run: CiRun | undefined,
): CiVerdict {
  const wf = CI_WORKFLOW.split("/").pop();
  const at = `${wf} run ${run?.id} on ${branch} at ${head}`;
  if (!run)
    return {
      kind: "unknown",
      why: `no ${wf} push run on ${branch} at ${head} yet`,
    };
  const left = `${branch} is rebuilt on main's head when main moves (a port), and CI decides again`;
  const rr = reading(run.status, run.conclusion);
  if (rr === "unknown")
    return {
      kind: "unknown",
      why: `${at} is ${run.status}/${run.conclusion}: not known yet, read again later`,
    };
  const runAttempt = run.run_attempt;
  if (!runAttempt || !Number.isSafeInteger(runAttempt) || runAttempt < 1)
    return { kind: "unknown", why: `${at} has no readable attempt` };
  if (rr !== "success")
    return {
      kind: "red",
      why: `${at} is ${run.conclusion}: a port may be needed (README, "Hand-porting a public fix"); ${left}`,
    };
  const jobs = attemptJobs(r, run);
  for (const name of required) {
    const job = jobs.find((j) => j.name === name);
    const jr = job ? reading(job.status, job.conclusion) : "unknown";
    if (jr === "unknown")
      return {
        kind: "unknown",
        why: `required job ${name} is ${job ? `${job.status}/${job.conclusion}` : "missing"} in ${at}: not known yet, read again later`,
      };
    if (jr !== "success")
      return {
        kind: "red",
        why: `required job ${name} is ${job?.conclusion} in ${at}; ${left}`,
      };
  }
  // The pin-only short path (pin-only-step.ts, the one rule): ran means not a
  // full run; skipped means it did not; anything else is not known yet.
  const po = pinOnlyReading(jobs);
  if (po.kind === "unknown")
    return {
      kind: "unknown",
      why: `job ${po.job}'s ${PIN_ONLY_STEP} step in ${at} is ${po.status}/${po.conclusion}: not known yet, read again later`,
    };
  if (po.kind === "short")
    return {
      kind: "red",
      why: `job ${po.job} in ${at} took the pin-only short path, not a full run; ${left}`,
    };
  return { kind: "green" };
}

/** Reconciliation and the lander must agree on which staged commit is trusted. */
export function verifiedPinCommit(
  r: ReturnType<typeof reader>,
  branch: string,
  head: string,
  pin: Pin,
  landBot?: string,
) {
  const hc = r.json<{
    author: { login?: string } | null;
    committer: { login?: string } | null;
    parents: { sha: string }[];
    commit: { message: string; verification?: { verified?: boolean } };
  }>(`commits/${head}`);
  const who = {
    author: hc.author?.login ?? "",
    committer: hc.committer?.login ?? "",
    verified: hc.commit.verification?.verified === true,
  };
  if (!commitOk(who) && !landBotOk(who, landBot))
    throw new Error(
      `${branch} at ${head} is not ${BOT}'s (or the land App's) verified commit (${who.author}, ${who.committer}, verified ${who.verified}); left for a person`,
    );
  const parent = hc.parents.length === 1 ? hc.parents[0]?.sha : undefined;
  if (!parent || !SHA.test(parent))
    throw new Error(`${head} has ${hc.parents.length} parents, not one`);
  const files = checkPinCommit(r, parent, head, pin.tag, pin.sha);
  return { parent, files, message: hc.commit.message };
}

export function requiredPinChecks(r: ReturnType<typeof reader>): string[] {
  const required = requiredChecks(r.api("rules/branches/main")).filter(
    (name) => !PR_ONLY_REQUIRED_CHECKS.includes(name),
  );
  if (required.length === 0)
    throw new Error("main's required checks could not be read");
  return required;
}

/**
 * Direct mode, step 2 (cloud #264): lands one pin-land/<tag> branch. Its head
 * must be the release bot's verified commit, one step on its parent, changing
 * only DIRECT_FILES to the public tag's sha, and a full ci.yml push run on
 * that branch at that exact sha must have passed, every job main's ruleset
 * requires green in it (fullCiRun: no run yet or running waits; red, skipped or
 * the pin-only short path throws while main is still the parent, and is
 * rebuilt on main's head once main moves, #729). Then main fast-forwards to it, never with force.
 * When main has moved off the parent on paths that cannot touch the lockfile,
 * the same blobs are committed on main's head and pushed to the branch, so CI
 * runs again on what would land; a lockfile-sensitive move drops the branch and
 * throws, so the next pin-bump run regenerates.
 * Before main moves (or the branch is rebuilt), the release pipeline gate
 * (release-gate.ts gateRefusal, on main's current pin) must be open; a refusal
 * waits, and the next run tries again.
 * `exec` writes (the land App token); `read` reads (the job token, actions: read).
 * `landBot` is the land App's bot login: a branch it rebuilt is its commit, not
 * the release bot's, and is accepted as such.
 */
export function landBranch(o: {
  exec: Exec;
  read: Exec;
  repo: string;
  publicRepo: string;
  branch: string;
  landBot?: string;
  onTriageContext?: (ctx: PinLandTriageContext) => void;
}): LandResult {
  const m = /^pin-land\/(v\d{1,6}\.\d{1,6}\.\d{1,6})$/.exec(o.branch);
  if (!m?.[1]) throw new Error(`${o.branch} is not ${LAND_PREFIX}vX.Y.Z`);
  const tag = m[1];
  const r = reader(o.read, o.repo);
  const context: PinLandTriageContext = { branch: o.branch, publicTag: tag };
  const record = (update: PinLandTriageContext) => {
    Object.assign(context, update);
    o.onTriageContext?.({ ...context });
  };
  record({});
  let main = r.sha("git/ref/heads/main");
  const mainPin = r.raw("PUBLIC_PIN", main);
  const { tag: mainTag, sha: mainSha } = pinPair(mainPin);
  const head = r.sha(`git/ref/heads/${o.branch}`);
  record({ branchHeadSha: head, stagedSha: head, base: main });
  const sha = resolveSha(o.read, o.publicRepo, tag);
  record({ publicSha: sha });
  const { parent, files, message } = verifiedPinCommit(
    r,
    o.branch,
    head,
    { tag, sha },
    o.landBot,
  );
  record({ base: parent });
  if (compareTags(mainTag, tag) >= 0) {
    if (mainTag === tag && mainSha !== sha)
      throw new Error(`main has the wrong public SHA for ${tag}`);
    dropBranch(o.exec, o.repo, o.branch);
    return {
      action: "already",
      why: `main's PUBLIC_PIN is ${mainTag}, not older than ${tag}`,
    };
  }
  const required = requiredPinChecks(r);
  const run = latestPinCi(r, o.branch, head);
  const ci = fullCiRun(r, o.branch, head, required, run);
  if (ci.kind === "unknown") {
    console.log(`pin-land: ${ci.why}`);
    return { action: "waiting", why: ci.why };
  }
  // Red is a blocker on an unchanged parent. A changed parent needs a new
  // commit and its own full push CI, regardless of the previous result.
  const red = ci.kind === "red";
  if (red && run) {
    record({
      ciRunId: run.id,
      ciRunAttempt: run.run_attempt,
      ciRunUrl: `https://github.com/${o.repo}/actions/runs/${run.id}${run.run_attempt ? `/attempts/${run.run_attempt}` : ""}`,
    });
  }
  if (red && main === parent) throw new Error(ci.why);
  // Neither a rebuild nor a landing may run through a closed release gate.
  const wait = gateRefusal(readGate(o.read, o.repo, mainPin));
  if (wait) return { action: "waiting", why: wait };

  const stillCurrent = () => {
    if (
      resolveSha(o.read, o.publicRepo, tag) !== sha ||
      r.sha(`git/ref/heads/${o.branch}`) !== head
    )
      return false;
    const refs = r.json<{ ref: string }[]>(
      `git/matching-refs/heads/${LAND_PREFIX}`,
    );
    if (
      refs.some(({ ref }) => {
        const newer =
          /^refs\/heads\/pin-land\/(v\d{1,6}\.\d{1,6}\.\d{1,6})$/.exec(
            ref,
          )?.[1];
        return newer && compareTags(newer, tag) > 0;
      })
    )
      return false;
    const latest = latestPinCi(r, o.branch, head);
    return (
      latest &&
      latest.id === run?.id &&
      latest.run_attempt === run.run_attempt &&
      latest.status === run.status &&
      latest.conclusion === run.conclusion
    );
  };
  if (!stillCurrent())
    return { action: "waiting", why: "staged pin or CI changed" };
  main = r.sha("git/ref/heads/main");
  if (!red && main === parent) {
    let refusal: unknown;
    try {
      // A transport failure can mean the update already happened. Reconcile
      // the ref even on a 5xx. Never send a second PATCH on stale evidence.
      gh(
        o.exec,
        [
          "api",
          "-X",
          "PATCH",
          `repos/${o.repo}/git/refs/heads/main`,
          "-f",
          `sha=${head}`,
          "-F",
          "force=false",
        ],
        { write: true },
      );
    } catch (e) {
      refusal = e;
    }
    main = r.sha("git/ref/heads/main");
    if (main === head) {
      // Cleanup is optional once the main update has been verified.
      try {
        if (r.sha(`git/ref/heads/${o.branch}`) === head)
          dropBranch(o.exec, o.repo, o.branch);
      } catch (e) {
        console.error(
          `pin-land: leaving ${o.branch} for cleanup: ${String(e)}`,
        );
      }
      return { action: "landed", sha: head };
    }
    if (refusal && !NOT_FAST_FORWARD.test(String(refusal))) throw refusal;
    if (main === parent)
      throw new Error("could not verify main after fast-forward");
  }
  if (main === parent || main === head)
    return { action: "waiting", why: "main changed during verification" };
  const moved = r.json<Compare>(`compare/${parent}...${main}`);
  if (!Array.isArray(moved.files))
    throw new Error("unreadable diff for moved main");
  const changed = moved.files;
  // compare lists at most 300 files: a list that long may be cut short.
  const why =
    moved.status !== "ahead" || moved.behind_by !== 0
      ? `main ${main} is not ahead of ${parent} (${moved.status})`
      : changed.length >= 300
        ? `main moved by ${changed.length} files or more`
        : changed
            .filter((f) => lockfileSensitive(f.filename))
            .map((f) => `a lockfile-sensitive change (${f.filename})`)[0];
  if (why) {
    if (!stillCurrent() || r.sha("git/ref/heads/main") !== main)
      return {
        action: "waiting",
        why: "pin, CI or main changed during replan",
      };
    dropBranch(o.exec, o.repo, o.branch);
    throw new Error(`${why}; the next pin-bump run regenerates ${tag}`);
  }
  // The same blobs, on main's tree, in a commit on main; CI runs on it next.
  const mainTree = r.json<GitCommit>(`git/commits/${main}`).tree.sha;
  const tree = post(
    o.exec,
    o.repo,
    "git/trees",
    {
      base_tree: mainTree,
      tree: files.map((f) => ({
        path: f.filename,
        mode: "100644",
        type: "blob",
        sha: f.sha,
      })),
    },
    { retryPropagation: true },
  );
  const next = post(
    o.exec,
    o.repo,
    "git/commits",
    {
      message,
      tree,
      parents: [main],
    },
    { retryPropagation: true },
  );
  if (!stillCurrent() || r.sha("git/ref/heads/main") !== main)
    return { action: "waiting", why: "pin, CI or main changed during rebuild" };
  // Only rebuild the existing staged branch, never recreate a vanished
  // branch. No blind write retries if the ref response is lost.
  gh(
    o.exec,
    [
      "api",
      "-X",
      "PATCH",
      `repos/${o.repo}/git/refs/heads/${o.branch}`,
      "-f",
      `sha=${next}`,
      "-F",
      "force=true",
    ],
    { write: true },
  );
  record({ base: main, stagedSha: next });
  return {
    action: "retest",
    sha: next,
    why: `main moved to ${main}; ${o.branch} rebuilt on it, CI runs again`,
  };
}

/**
 * Lands the newest staged pin-land/<tag> branch (cloud #727): every older one is
 * dropped, never rebuilt or landed, since the newest pin supersedes them. A
 * branch that is not pin-land/vX.Y.Z is reported as an error and left alone;
 * any error makes the whole run red.
 */
export function land(o: {
  exec: Exec;
  read: Exec;
  repo: string;
  publicRepo: string;
  landBot?: string;
  onTriageContext?: (ctx: PinLandTriageContext) => void;
}): { branch: string; result?: LandResult; error?: string }[] {
  const refs = JSON.parse(
    gh(o.read, [
      "api",
      `repos/${o.repo}/git/matching-refs/heads/${LAND_PREFIX}`,
    ]),
  ) as { ref: string }[];
  const branches = refs.map((x) => x.ref.replace(/^refs\/heads\//, ""));
  const tagOf = (b: string) =>
    /^pin-land\/(v\d{1,6}\.\d{1,6}\.\d{1,6})$/.exec(b)?.[1];
  const staged = branches.filter((b) => tagOf(b));
  const newest = staged.reduce<string | undefined>(
    (n, b) => (!n || compareTags(tagOf(b) ?? "", tagOf(n) ?? "") > 0 ? b : n),
    undefined,
  );
  return branches.map((branch) => {
    if (!tagOf(branch))
      return {
        branch,
        error: `${branch} is not ${LAND_PREFIX}vX.Y.Z; left for a person`,
      };
    if (branch !== newest) {
      dropBranch(o.exec, o.repo, branch);
      return {
        branch,
        result: {
          action: "dropped",
          why: `superseded by ${tagOf(newest ?? "")}`,
        },
      };
    }
    let context: PinLandTriageContext = {};
    try {
      const result = landBranch({
        ...o,
        branch,
        onTriageContext: (ctx) => {
          context = ctx;
        },
      });
      o.onTriageContext?.({ ...context, action: result.action });
      return { branch, result };
    } catch (e) {
      o.onTriageContext?.({ ...context, action: "failed" });
      return { branch, error: String(e instanceof Error ? e.message : e) };
    }
  });
}

/** Whether pin-land/<tag> exists (a staged bump that `land` has not finished). */
export function staged(exec: Exec, repo: string, tag: string): boolean {
  const want = `refs/heads/${landBranchOf(tag)}`;
  return (
    JSON.parse(
      gh(exec, [
        "api",
        `repos/${repo}/git/matching-refs/heads/${landBranchOf(tag)}`,
      ]),
    ) as { ref: string }[]
  ).some((x) => x.ref === want);
}

/** Report the same facts on green, waiting, retest and failure paths. */
export function landSummary(report: PinLandTriageContext): string {
  return [
    `## Pin lander · ${report.action}`,
    `- Public pin \`${report.publicTag ?? "unknown"}\` at \`${report.publicSha ?? "unknown"}\``,
    `- Staged SHA \`${report.stagedSha ?? "none"}\``,
    `- Base \`${report.base ?? "unknown"}\``,
    ...(report.branchHeadSha && report.branchHeadSha !== report.stagedSha
      ? [`- Previous CI head \`${report.branchHeadSha}\``]
      : []),
    `- Failed CI ${report.ciRunUrl ?? "none"}`,
    "",
  ].join("\n");
}

const realExec = execWithToken();

const flag = (argv: string[], name: string, fallback?: string) => {
  const i = argv.indexOf(`--${name}`);
  const v = i >= 0 ? argv[i + 1] : fallback;
  if (!v) throw new Error(`missing --${name}`);
  return v;
};

function main(argv: string[]) {
  const [mode] = argv;
  if (mode === "plan-direct") {
    const p = planDirect({
      exec: realExec,
      repo: flag(argv, "repo"),
      publicRepo: flag(argv, "public", PUBLIC_REPO),
      pin: readFileSync("PUBLIC_PIN", "utf8"),
    });
    console.error(`pin-bump: bump=${p.bump} ${p.why}`);
    console.log(
      `bump=${p.bump}\ntag=${p.tag}\nsha=${p.sha}\nbranch=${p.tag ? branchOf(p.tag) : ""}`,
    );
    return;
  }
  if (mode === "commit") {
    const base = flag(argv, "base");
    const commit = commitPin({
      exec: realExec,
      repo: flag(argv, "repo"),
      base,
      tag: flag(argv, "tag"),
      dir: flag(argv, "dir", "."),
    });
    console.log(`commit=${commit}`);
    console.error(`pin-bump: committed ${commit} on ${base}`);
    return;
  }
  if (mode === "stage") {
    const r = stage({
      exec: realExec,
      repo: flag(argv, "repo"),
      base: flag(argv, "base"),
      commit: flag(argv, "commit"),
      tag: flag(argv, "tag"),
      sha: flag(argv, "sha"),
    });
    console.error(
      `pin-bump: staged ${r.sha} on ${r.branch}; main moves when CI is green on it`,
    );
    return;
  }
  if (mode === "land") {
    let report: PinLandTriageContext = { action: "failed" };
    try {
      const token = process.env.READ_TOKEN;
      if (!token) throw new Error("land reads with READ_TOKEN, which is unset");
      const results = land({
        exec: realExec,
        read: execWithToken(token),
        repo: flag(argv, "repo"),
        publicRepo: flag(argv, "public", PUBLIC_REPO),
        landBot: process.env.LAND_BOT || undefined,
        onTriageContext: (ctx) => {
          report = ctx;
        },
      });
      for (const x of results)
        console.error(
          x.error
            ? `pin-bump: ${x.branch}: ${x.error}`
            : `pin-bump: ${x.branch}: ${x.result?.action} ${JSON.stringify(x.result)}`,
        );
      if (!results.length) {
        report = { action: "idle" };
        console.error("pin-bump: nothing staged");
      }
      if (results.some((x) => x.error))
        throw new Error("a staged pin could not land (above)");
    } finally {
      const runAttempt = Number(
        process.env.PIN_LAND_RUN_ATTEMPT ?? process.env.GITHUB_RUN_ATTEMPT,
      );
      if (Number.isSafeInteger(runAttempt) && runAttempt >= 1)
        report.runAttempt = runAttempt;
      if (process.env.GITHUB_STEP_SUMMARY)
        appendFileSync(process.env.GITHUB_STEP_SUMMARY, landSummary(report));
      if (process.env.PIN_LAND_TRIAGE_OUT)
        writeFileSync(process.env.PIN_LAND_TRIAGE_OUT, JSON.stringify(report));
    }
    return;
  }
  if (mode === "apply") {
    applyPin(flag(argv, "dir", "."), flag(argv, "tag"), flag(argv, "sha"));
    return;
  }
  if (mode === "merge-lockfile") {
    const privatePaths = parsePrivatePaths(
      readFileSync(flag(argv, "private-paths"), "utf8"),
    );
    if (privatePaths.length === 0)
      throw new Error("private-paths list is empty");
    const merged = mergeLockfiles({
      publicLock: readFileSync(flag(argv, "public"), "utf8"),
      privateLock: readFileSync(flag(argv, "private"), "utf8"),
      privatePaths,
      cloudOwned: CLOUD_OWNED_PATHS,
    });
    const out = flag(argv, "out");
    writeFileSync(out, merged);
    console.error(`pin-bump: merged lockfile written to ${out}`);
    return;
  }
  if (mode === "verify-lockfile") {
    const privatePaths = parsePrivatePaths(
      readFileSync(flag(argv, "private-paths"), "utf8"),
    );
    if (privatePaths.length === 0)
      throw new Error("private-paths list is empty");
    const diffs = verifyMergedLockfile({
      publicLock: readFileSync(flag(argv, "public"), "utf8"),
      mergedLock: readFileSync(flag(argv, "merged"), "utf8"),
      privatePaths,
      cloudOwned: CLOUD_OWNED_PATHS,
    });
    if (diffs.length > 0)
      throw new Error(
        `merged lockfile drifted from public's lockfile: ${diffs.join(", ")}`,
      );
    console.error(
      "pin-bump: verified merged lockfile matches public's non-private importers, packages, snapshots, and top-level sections",
    );
    return;
  }
  throw new Error(
    "usage: pin-bump.ts <plan-direct|commit|stage|land|apply|merge-lockfile|verify-lockfile> ...",
  );
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href)
  main(process.argv.slice(2));
