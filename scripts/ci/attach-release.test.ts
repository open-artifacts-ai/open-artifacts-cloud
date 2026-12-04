import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

// attach-release.sh: a rerun of build after a partial asset upload attaches
// the missing files and ends green. Different bytes under the same name still
// refuse.
const SCRIPT = resolve(import.meta.dirname, "attach-release.sh");
const TAG = "v0.200.0";
const REPO = "open-artifacts-ai/open-artifacts-cloud";
const NAMES = [
  "oa-release-staging-a.tgz",
  "oa-release-staging-b.json",
  "oa-release-staging-c.sig",
];

// Fake gh. Release state lives in $STATE/remote (one file per asset); every
// call is logged to $STATE/log.
const GH = `#!/bin/bash
echo "$*" >> "$STATE/log"
[ "$1" = release ] || exit 2
sub="$2"; shift 2
case "$sub" in
  view) ls "$STATE/remote" ;;
  download)
    pat=""; dir=""
    while [ $# -gt 0 ]; do
      case "$1" in --pattern) pat="$2"; shift ;; --dir) dir="$2"; shift ;; esac
      shift
    done
    cp "$STATE/remote/$pat" "$dir/$pat" ;;
  upload)
    for a in "$@"; do [ -f "$a" ] && cp "$a" "$STATE/remote/$(basename "$a")"; done ;;
  *) exit 2 ;;
esac`;

type Setup = { local?: string[]; remote?: Record<string, string> };

function run(setup: Setup, tag = TAG, env = "staging") {
  const root = mkdtempSync(join(tmpdir(), "attach-"));
  const state = join(root, "state");
  const bin = join(root, "bin");
  const dir = join(root, "dist");
  for (const d of [join(state, "remote"), bin, dir])
    mkdirSync(d, { recursive: true });
  writeFileSync(join(bin, "gh"), GH);
  chmodSync(join(bin, "gh"), 0o755);
  for (const n of setup.local ?? []) writeFileSync(join(dir, n), `local ${n}`);
  for (const [n, c] of Object.entries(setup.remote ?? {}))
    writeFileSync(join(state, "remote", n), c);
  const r = spawnSync("bash", [SCRIPT, tag, env, dir], {
    encoding: "utf8",
    env: {
      PATH: `${bin}:${process.env.PATH}`,
      HOME: root,
      STATE: state,
      REPO,
      GH_TOKEN: "t",
    },
  });
  const logFile = join(state, "log");
  const log = existsSync(logFile) ? readFileSync(logFile, "utf8") : "";
  const uploads = log
    .split("\n")
    .filter((l) => l.startsWith("release upload"))
    .map((l) => l.split("/").pop());
  return {
    r,
    log,
    uploads,
    remote: readdirSync(join(state, "remote")).sort(),
  };
}

const same = (names: string[]) =>
  Object.fromEntries(names.map((n) => [n, `local ${n}`]));

describe("attach-release.sh", () => {
  it("uploads every file to a fresh release", () => {
    const o = run({ local: NAMES });
    expect(o.r.status).toBe(0);
    expect(o.uploads.sort()).toEqual([...NAMES].sort());
    expect(o.remote).toEqual([...NAMES].sort());
  });

  it("uploads only the missing file after a partial upload", () => {
    const o = run({ local: NAMES, remote: same(NAMES.slice(0, 2)) });
    expect(o.r.status).toBe(0);
    expect(o.uploads).toEqual([NAMES[2]]);
    expect(o.remote).toEqual([...NAMES].sort());
  });

  it("refuses the same name with different bytes and uploads nothing", () => {
    const o = run({
      local: NAMES,
      remote: { ...same([NAMES[0]]), [NAMES[1]]: "other bytes" },
    });
    expect(o.r.status).toBe(1);
    expect(o.r.stderr).toContain(NAMES[1]);
    expect(o.uploads).toEqual([]);
  });

  it("fails on an unexpected extra remote asset", () => {
    const o = run({
      local: NAMES,
      remote: { ...same(NAMES), "oa-release-staging-extra.txt": "x" },
    });
    expect(o.r.status).toBe(1);
    expect(o.r.stderr).toContain("oa-release-staging-extra.txt");
    expect(o.uploads).toEqual([]);
  });

  it("does nothing when all assets are present and identical", () => {
    const o = run({ local: NAMES, remote: same(NAMES) });
    expect(o.r.status).toBe(0);
    expect(o.uploads).toEqual([]);
  });

  it("ignores remote assets of another env or unrelated name", () => {
    const o = run({
      local: NAMES,
      remote: { "oa-release-prod-a.tgz": "x", "notes.txt": "y" },
    });
    expect(o.r.status).toBe(0);
    expect(o.uploads.sort()).toEqual([...NAMES].sort());
  });

  it("fails with no local files", () => {
    const o = run({ local: [] });
    expect(o.r.status).toBe(1);
    expect(o.uploads).toEqual([]);
  });

  it("rejects a bad tag before any gh call", () => {
    const o = run({ local: NAMES }, "v1.2");
    expect(o.r.status).not.toBe(0);
    expect(o.log).toBe("");
  });

  it("rejects a bad env before any gh call", () => {
    const o = run({ local: NAMES }, TAG, "dev");
    expect(o.r.status).not.toBe(0);
    expect(o.log).toBe("");
  });
});
