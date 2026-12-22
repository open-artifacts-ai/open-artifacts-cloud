// Isolated, read-only candidate pin validation for compatibility PRs (Phase 1).
//
// When a generated `pin-land/vX.Y.Z` branch is staged ahead of `main`'s
// PUBLIC_PIN, standard PR CI runs on `main`'s older pin and never sees the
// candidate public release's contract, bindings, or routes. This script:
//   1. Discovers (or accepts) the staged `pin-land/vX.Y.Z` branch.
//   2. Verifies it descends directly from the exact PR base commit (1 parent,
//      parent === base) and changes only allowed pin files (PUBLIC_PIN,
//      SYNCED_FROM, and optionally pnpm-lock.yaml) as plain 100644 edits, with
//      both pin files naming the branch's newer tag and identical public SHA.
//   3. Builds a disposable local checkout of that candidate pin commit (zero
//      writes to the source checkout, origin remote removed) and applies the
//      proposed cloud diff (`merge-base(base, head)..head`) strictly with
//      `git apply --index`.
//   4. Computes the full affected test suites (always including contract
//      comparison, check-hosted-contract.test.ts, packages/provision,
//      apps/dispatch, and the prodclean-monitor smoke test, plus every other
//      private package and root/public test touched by the PR).
//
// Usage:
//   node --experimental-strip-types scripts/ci/cloud-candidate-proof.ts plan \
//     --repo-dir <dir> --base <sha> --head <sha> [--candidate-ref <ref>] [--candidate-sha <sha>] [--json]
//   node --experimental-strip-types scripts/ci/cloud-candidate-proof.ts prepare \
//     --repo-dir <dir> --base <sha> --head <sha> --candidate-ref <ref> [--candidate-sha <sha>] --out <dir>
//   node --experimental-strip-types scripts/ci/cloud-candidate-proof.ts select-suites \
//     --repo-dir <dir> --base <sha> --head <sha> --plan-dir <dir> [--run-all] [--json]
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { compareTags, type Pin, pinPair } from "./pin-bump.ts";
import { PIN_FILES } from "./release-gate.ts";

const SHA_RE = /^[0-9a-f]{40}$/;
const CANDIDATE_BRANCH_RE = /^pin-land\/(v\d{1,6}\.\d{1,6}\.\d{1,6})$/;
const CANDIDATE_REF_RE =
  /^(?:refs\/(?:heads|remotes\/[A-Za-z0-9._-]+)\/)?(pin-land\/(v\d{1,6}\.\d{1,6}\.\d{1,6}))$/;
const REQUIRED_PIN_FILES = ["PUBLIC_PIN", "SYNCED_FROM"] as const;

export const CORE_PACKAGES = ["packages/provision", "apps/dispatch"] as const;
export const CORE_ROOT_TESTS = [
  "scripts/ci/check-hosted-contract.test.ts",
] as const;

const OVERLAY_SENSITIVE_PATHS = new Set([
  "scripts/overlay.sh",
  "scripts/equivalence.sh",
  "scripts/ci-plan.sh",
  "scripts/place-workflows.sh",
  "scripts/pin-check.sh",
  "scripts/listed-present.sh",
  "private-paths.txt",
]);

export type GitResult = {
  code: number;
  stdout: string;
  stderr: string;
  stdoutBuf: Buffer;
};

export type GitRunner = (
  args: string[],
  opts?: { cwd?: string; input?: Buffer | string },
) => GitResult;

export const realGit: GitRunner = (args, opts) => {
  const r = spawnSync("git", args, {
    cwd: opts?.cwd,
    input: opts?.input,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (r.error) throw r.error;
  const stdoutBuf = Buffer.isBuffer(r.stdout)
    ? r.stdout
    : Buffer.from(r.stdout ?? "");
  const stderr = Buffer.isBuffer(r.stderr)
    ? r.stderr.toString("utf8")
    : String(r.stderr ?? "");
  return {
    code: r.status ?? 1,
    stdout: stdoutBuf.toString("utf8"),
    stderr,
    stdoutBuf,
  };
};

function runGitOk(
  git: GitRunner,
  args: string[],
  opts?: { cwd?: string; input?: Buffer | string },
): GitResult {
  const r = git(args, opts);
  if (r.code !== 0) {
    const detail = r.stderr.trim() || r.stdout.trim() || `exit ${r.code}`;
    throw new Error(`git ${args.join(" ")} failed: ${detail}`);
  }
  return r;
}

export type RawDiffEntry = {
  path: string;
  status: string;
  oldMode: string;
  newMode: string;
};

/** Parses `git diff --raw -z --no-renames --no-abbrev` output strictly. */
export function parseRawDiff(stdout: string): RawDiffEntry[] {
  if (!stdout) return [];
  const tokens = stdout.split("\0");
  if (tokens.pop() !== "") throw new Error("unterminated git diff output");
  const out: RawDiffEntry[] = [];
  for (let i = 0; i < tokens.length; i += 2) {
    const meta = tokens[i] ?? "";
    const path = tokens[i + 1];
    const m = /^:(\d{6}) (\d{6}) [0-9a-f]{40} [0-9a-f]{40} ([A-Z])$/.exec(meta);
    if (!m || !path) throw new Error(`unreadable git diff entry: ${meta}`);
    out.push({
      path,
      oldMode: m[1] ?? "",
      newMode: m[2] ?? "",
      status: m[3] ?? "",
    });
  }
  return out;
}

export function diffRawFiles(
  git: GitRunner,
  repoDir: string,
  fromSha: string,
  toSha: string,
): RawDiffEntry[] {
  const r = runGitOk(
    git,
    ["diff", "--raw", "-z", "--no-renames", "--no-abbrev", fromSha, toSha],
    { cwd: repoDir },
  );
  return parseRawDiff(r.stdout);
}

/** Validates and normalizes a `pin-land/vX.Y.Z` ref or branch name. */
export function parseCandidateRef(ref: string): {
  branch: string;
  tag: string;
} {
  const trimmed = ref.trim();
  const m = CANDIDATE_REF_RE.exec(trimmed);
  if (!m?.[1] || !m[2] || !CANDIDATE_BRANCH_RE.test(m[1])) {
    throw new Error(
      `candidate ref '${ref}' must match pin-land/vX.Y.Z (or refs/heads|remotes/<remote>/pin-land/vX.Y.Z)`,
    );
  }
  return { branch: m[1], tag: m[2] };
}

function assertSha(value: string, label: string): string {
  const trimmed = value.trim();
  if (!SHA_RE.test(trimmed))
    throw new Error(`${label} '${value}' is not a full 40-char sha`);
  return trimmed;
}

function assertCommitExists(git: GitRunner, repoDir: string, sha: string) {
  const r = git(["cat-file", "-e", `${sha}^{commit}`], { cwd: repoDir });
  if (r.code !== 0)
    throw new Error(`commit ${sha} is not present in ${repoDir}`);
}

export type DiscoveredCandidate = {
  ref: string;
  branch: string;
  tag: string;
  sha: string;
};

/**
 * Discovers the newest staged `refs/remotes/origin/pin-land/vX.Y.Z` branch
 * whose tag is strictly newer than `baseSha`'s `PUBLIC_PIN`.
 */
export function discoverCandidateBranch(
  git: GitRunner,
  repoDir: string,
  baseSha: string,
): DiscoveredCandidate | null {
  const base = assertSha(baseSha, "base");
  assertCommitExists(git, repoDir, base);
  const basePin = pinPair(
    runGitOk(git, ["show", `${base}:PUBLIC_PIN`], { cwd: repoDir }).stdout,
  );
  const r = runGitOk(
    git,
    [
      "for-each-ref",
      "--format=%(refname)\t%(objectname)",
      "refs/remotes/origin/pin-land",
    ],
    { cwd: repoDir },
  );
  const candidates: DiscoveredCandidate[] = [];
  for (const line of r.stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const [ref, sha] = line.split("\t");
    if (!ref || !sha || !SHA_RE.test(sha)) continue;
    let parsed: { branch: string; tag: string };
    try {
      parsed = parseCandidateRef(ref);
    } catch {
      continue;
    }
    if (compareTags(parsed.tag, basePin.tag) > 0) {
      candidates.push({ ref, branch: parsed.branch, tag: parsed.tag, sha });
    }
  }
  if (!candidates.length) return null;
  candidates.sort((a, b) => compareTags(b.tag, a.tag));
  return candidates[0] ?? null;
}

function resolveCandidateSha(
  git: GitRunner,
  repoDir: string,
  candidateRef: string,
  explicitSha?: string,
): string {
  if (explicitSha) {
    const sha = assertSha(explicitSha, "candidate_sha");
    assertCommitExists(git, repoDir, sha);
    return sha;
  }
  const { branch } = parseCandidateRef(candidateRef);
  const probes = candidateRef.startsWith("refs/")
    ? [candidateRef]
    : [`refs/remotes/origin/${branch}`, `refs/heads/${branch}`];
  for (const probe of probes) {
    const r = git(["rev-parse", "--verify", "-q", `${probe}^{commit}`], {
      cwd: repoDir,
    });
    const resolved = r.stdout.trim();
    if (r.code === 0 && SHA_RE.test(resolved)) return resolved;
  }
  throw new Error(
    `candidate ref '${candidateRef}' could not be resolved to a commit in ${repoDir}`,
  );
}

export type CandidatePlan =
  | {
      run: false;
      reason: string;
      baseSha: string;
      headSha: string;
      basePin: Pin;
    }
  | {
      run: true;
      reason: string;
      baseSha: string;
      headSha: string;
      mergeBase: string;
      candidateBranch: string;
      candidateSha: string;
      basePin: Pin;
      candidatePin: Pin;
      candidateChangedFiles: string[];
      prChangedFiles: string[];
    };

/**
 * Verifies that a generated `pin-land/vX.Y.Z` branch descends directly from
 * `baseSha` (1 parent === `baseSha`), modifies only allowed pin files as plain
 * 100644 files, and names a strictly newer public release matching its branch.
 * Also validates the proposed PR diff (`merge-base(base, head)..head`).
 */
export function verifyCandidatePin(
  git: GitRunner,
  opts: {
    repoDir: string;
    baseSha: string;
    headSha: string;
    candidateRef?: string;
    candidateSha?: string;
    allowSkipOnPinChange?: boolean;
  },
): CandidatePlan {
  const baseSha = assertSha(opts.baseSha, "base");
  const headSha = assertSha(opts.headSha, "head");
  assertCommitExists(git, opts.repoDir, baseSha);
  assertCommitExists(git, opts.repoDir, headSha);

  const basePin = pinPair(
    runGitOk(git, ["show", `${baseSha}:PUBLIC_PIN`], { cwd: opts.repoDir })
      .stdout,
  );
  const mergeBase = assertSha(
    runGitOk(git, ["merge-base", baseSha, headSha], { cwd: opts.repoDir })
      .stdout,
    "merge-base",
  );
  const prFiles = diffRawFiles(git, opts.repoDir, mergeBase, headSha);
  const prPaths = prFiles.map((f) => f.path);
  const touchedPinFiles = prPaths.filter((p) =>
    (REQUIRED_PIN_FILES as readonly string[]).includes(p),
  );

  let candidateRef = opts.candidateRef?.trim() ?? "";
  let candidateSha = opts.candidateSha?.trim() ?? "";
  if (candidateSha && !candidateRef) {
    throw new Error("candidate_sha requires candidate_ref");
  }
  if (!candidateRef) {
    if (touchedPinFiles.length && opts.allowSkipOnPinChange) {
      return {
        run: false,
        reason: `PR modifies ${touchedPinFiles.join(", ")}; standard CI already tests its own pin`,
        baseSha,
        headSha,
        basePin,
      };
    }
    const discovered = discoverCandidateBranch(git, opts.repoDir, baseSha);
    if (!discovered) {
      return {
        run: false,
        reason: `no staged pin-land/v* branch newer than ${basePin.tag}`,
        baseSha,
        headSha,
        basePin,
      };
    }
    candidateRef = discovered.ref;
    candidateSha = discovered.sha;
  }

  const { branch: candidateBranch, tag: branchTag } =
    parseCandidateRef(candidateRef);
  const resolvedCandidateSha = resolveCandidateSha(
    git,
    opts.repoDir,
    candidateRef,
    candidateSha || undefined,
  );

  // Invariant 1: candidate commit must descend directly from the exact base.
  const parentLine = runGitOk(
    git,
    ["rev-list", "--parents", "-n", "1", resolvedCandidateSha],
    { cwd: opts.repoDir },
  ).stdout.trim();
  const lineage = parentLine.split(/\s+/).filter(Boolean);
  if (lineage.length !== 2 || lineage[0] !== resolvedCandidateSha) {
    throw new Error(
      `candidate commit ${resolvedCandidateSha} on ${candidateBranch} must have exactly one parent (found ${Math.max(0, lineage.length - 1)})`,
    );
  }
  const parentSha = lineage[1] ?? "";
  if (parentSha !== baseSha) {
    throw new Error(
      `candidate branch ${candidateBranch} (${resolvedCandidateSha}) descends from ${parentSha}, not exact base ${baseSha}`,
    );
  }
  const anc = git(
    ["merge-base", "--is-ancestor", baseSha, resolvedCandidateSha],
    { cwd: opts.repoDir },
  );
  if (anc.code !== 0) {
    throw new Error(
      `base ${baseSha} is not an ancestor of candidate ${resolvedCandidateSha}`,
    );
  }

  // Invariant 2: candidate commit changes only allowed pin files as plain 100644 edits.
  const candFiles = diffRawFiles(
    git,
    opts.repoDir,
    baseSha,
    resolvedCandidateSha,
  );
  if (!candFiles.length) {
    throw new Error(
      `candidate branch ${candidateBranch} (${resolvedCandidateSha}) has no changes relative to ${baseSha}`,
    );
  }
  const candPaths = candFiles.map((f) => f.path);
  if (new Set(candPaths).size !== candPaths.length) {
    throw new Error(`candidate diff lists a file twice`);
  }
  const disallowed = candFiles.filter(
    (f) =>
      !PIN_FILES.includes(f.path) ||
      f.status !== "M" ||
      f.oldMode !== "100644" ||
      f.newMode !== "100644",
  );
  if (disallowed.length) {
    const desc = disallowed
      .map((f) => `${f.path} (${f.status} ${f.oldMode}->${f.newMode})`)
      .join(", ");
    throw new Error(
      `candidate branch ${candidateBranch} touches disallowed path or mode: ${desc}`,
    );
  }
  for (const required of REQUIRED_PIN_FILES) {
    if (!candPaths.includes(required)) {
      throw new Error(
        `candidate branch ${candidateBranch} does not modify ${required}`,
      );
    }
  }

  // Invariant 3: candidate PUBLIC_PIN and SYNCED_FROM agree on branchTag and a newer release.
  const candPin = pinPair(
    runGitOk(git, ["show", `${resolvedCandidateSha}:PUBLIC_PIN`], {
      cwd: opts.repoDir,
    }).stdout,
  );
  const candSynced = pinPair(
    runGitOk(git, ["show", `${resolvedCandidateSha}:SYNCED_FROM`], {
      cwd: opts.repoDir,
    }).stdout,
  );
  if (candPin.tag !== branchTag || candSynced.tag !== branchTag) {
    throw new Error(
      `candidate pin tags (${candPin.tag}, ${candSynced.tag}) do not match branch ${candidateBranch}`,
    );
  }
  if (candSynced.sha !== candPin.sha) {
    throw new Error(
      `candidate PUBLIC_PIN sha (${candPin.sha}) does not match SYNCED_FROM sha (${candSynced.sha})`,
    );
  }
  if (compareTags(candPin.tag, basePin.tag) <= 0) {
    throw new Error(
      `candidate tag ${candPin.tag} is not newer than base tag ${basePin.tag}`,
    );
  }
  if (candPin.sha === basePin.sha) {
    throw new Error(
      `candidate sha ${candPin.sha} equals base pin sha ${basePin.sha}`,
    );
  }

  // Invariant 4: proposed PR diff must not collide with candidate pin files.
  if (touchedPinFiles.length) {
    if (opts.allowSkipOnPinChange) {
      return {
        run: false,
        reason: `PR modifies ${touchedPinFiles.join(", ")}; standard CI already tests its own pin`,
        baseSha,
        headSha,
        basePin,
      };
    }
    throw new Error(
      `proposed diff modifies pin file(s) (${touchedPinFiles.join(", ")}); cannot layer onto ${candidateBranch}`,
    );
  }
  if (
    candPaths.includes("pnpm-lock.yaml") &&
    prPaths.includes("pnpm-lock.yaml")
  ) {
    throw new Error(
      `proposed diff modifies pnpm-lock.yaml, which conflicts with ${candidateBranch}'s merged lockfile`,
    );
  }

  return {
    run: true,
    reason: `verified ${candidateBranch} (${candPin.tag}) on base ${baseSha.slice(0, 9)}`,
    baseSha,
    headSha,
    mergeBase,
    candidateBranch,
    candidateSha: resolvedCandidateSha,
    basePin,
    candidatePin: candPin,
    candidateChangedFiles: candPaths,
    prChangedFiles: prPaths,
  };
}

/**
 * Creates a disposable local git checkout of the verified candidate pin commit
 * and strictly applies the proposed PR diff onto its index and worktree.
 */
export function prepareDisposablePrivateTree(
  git: GitRunner,
  opts: {
    repoDir: string;
    outDir: string;
    baseSha: string;
    headSha: string;
    candidateRef: string;
    candidateSha?: string;
  },
): Extract<CandidatePlan, { run: true }> {
  const plan = verifyCandidatePin(git, {
    repoDir: opts.repoDir,
    baseSha: opts.baseSha,
    headSha: opts.headSha,
    candidateRef: opts.candidateRef,
    candidateSha: opts.candidateSha,
    allowSkipOnPinChange: false,
  });
  if (!plan.run) throw new Error(plan.reason);
  if (existsSync(opts.outDir)) {
    throw new Error(
      `disposable output directory already exists: ${opts.outDir}`,
    );
  }
  mkdirSync(dirname(opts.outDir), { recursive: true });

  try {
    runGitOk(git, [
      "clone",
      "--no-checkout",
      "--quiet",
      "--",
      opts.repoDir,
      opts.outDir,
    ]);
    // Disconnect from the source repo so nothing inside the disposable tree can push.
    runGitOk(git, ["remote", "remove", "origin"], { cwd: opts.outDir });
    runGitOk(git, ["checkout", "--quiet", "--detach", plan.candidateSha], {
      cwd: opts.outDir,
    });

    const patch = runGitOk(
      git,
      ["diff", "--binary", "--full-index", plan.mergeBase, plan.headSha],
      { cwd: opts.repoDir },
    ).stdoutBuf;
    if (patch.byteLength > 0) {
      runGitOk(git, ["apply", "--index", "--whitespace=nowarn"], {
        cwd: opts.outDir,
        input: patch,
      });
    }

    // Re-verify every candidate pin file (including pnpm-lock.yaml when changed)
    // remained byte-identical to the verified candidate commit.
    for (const file of plan.candidateChangedFiles) {
      const expected = runGitOk(git, ["show", `${plan.candidateSha}:${file}`], {
        cwd: opts.repoDir,
      }).stdoutBuf;
      const actual = readFileSync(join(opts.outDir, file));
      if (!actual.equals(expected)) {
        throw new Error(
          `disposable tree ${file} drifted from verified candidate ${plan.candidateSha}`,
        );
      }
    }
  } catch (err) {
    rmSync(opts.outDir, { recursive: true, force: true });
    throw err;
  }
  return plan;
}

export type PublicTestEntry = { pkg: string; file: string };
export type CiPlanLists = {
  packages: string[];
  rootTests: string[];
  publicTests: PublicTestEntry[];
};
export type SelectedSuites = {
  packages: string[];
  rootTests: string[];
  publicTests: PublicTestEntry[];
  runOverlayTests: boolean;
  runMonitorSmoke: true;
};

/** Parses `ci-plan.sh` output files into typed lists. */
export function readCiPlan(planDir: string): CiPlanLists {
  const lines = (name: string) =>
    readFileSync(join(planDir, name), "utf8")
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
  const publicTests: PublicTestEntry[] = lines("public-tests.txt").map(
    (line) => {
      const [pkg, file] = line.split("\t");
      if (!pkg || !file)
        throw new Error(`unreadable public-tests.txt line: ${line}`);
      return { pkg, file };
    },
  );
  return {
    packages: lines("packages.txt"),
    rootTests: lines("root-tests.txt"),
    publicTests,
  };
}

function scriptStem(path: string): { dir: string; stem: string } | null {
  const m =
    /^(scripts\/(?:ci|ops|audit))\/([^/]+?)(?:\.(?:ts|mts|mjs|js|sh))$/.exec(
      path,
    );
  if (!m?.[1] || !m[2]) return null;
  return { dir: m[1], stem: m[2].replace(/\.test$/, "") };
}

function workflowStem(path: string): string | null {
  const m = /^\.github\/workflows\/([^/]+?)\.ya?ml$/.exec(path);
  return m?.[1] ?? null;
}

/**
 * Deterministically selects the full affected test suites for the candidate
 * overlay. Always includes core compatibility suites (`packages/provision`,
 * `apps/dispatch`, `scripts/ci/check-hosted-contract.test.ts`, and the
 * `prodclean-monitor` smoke test), plus every additional package, root test,
 * public-package test, and overlay script test affected by the PR diff.
 */
export function selectAffectedSuites(opts: {
  prChangedFiles: readonly string[];
  plan: CiPlanLists;
  runAll?: boolean;
}): SelectedSuites {
  for (const pkg of CORE_PACKAGES) {
    if (!opts.plan.packages.includes(pkg)) {
      throw new Error(`ci-plan is missing required core package: ${pkg}`);
    }
  }
  for (const testFile of CORE_ROOT_TESTS) {
    if (!opts.plan.rootTests.includes(testFile)) {
      throw new Error(
        `ci-plan is missing required core root test: ${testFile}`,
      );
    }
  }
  if (opts.runAll) {
    return {
      packages: [...opts.plan.packages].sort(),
      rootTests: [...opts.plan.rootTests].sort(),
      publicTests: [...opts.plan.publicTests].sort((a, b) =>
        `${a.pkg}/${a.file}`.localeCompare(`${b.pkg}/${b.file}`),
      ),
      runOverlayTests: true,
      runMonitorSmoke: true,
    };
  }

  const packages = new Set<string>(CORE_PACKAGES);
  const rootTests = new Set<string>(CORE_ROOT_TESTS);
  const publicTests = new Map<string, PublicTestEntry>();
  let runOverlayTests = false;

  for (const changed of opts.prChangedFiles) {
    if (OVERLAY_SENSITIVE_PATHS.has(changed)) runOverlayTests = true;

    for (const pkg of opts.plan.packages) {
      if (changed === pkg || changed.startsWith(`${pkg}/`)) {
        packages.add(pkg);
      }
    }

    if (opts.plan.rootTests.includes(changed)) {
      rootTests.add(changed);
    }

    const stem = scriptStem(changed);
    if (stem) {
      for (const t of opts.plan.rootTests) {
        if (dirname(t) !== stem.dir) continue;
        const base = basename(t);
        if (
          base === `${stem.stem}.test.ts` ||
          base.startsWith(`${stem.stem}-`)
        ) {
          rootTests.add(t);
        }
      }
    }

    const wf = workflowStem(changed);
    if (wf) {
      for (const t of opts.plan.rootTests) {
        const base = basename(t);
        if (base === `${wf}.test.ts` || base.startsWith(`${wf}-`)) {
          rootTests.add(t);
        }
      }
    }

    for (const entry of opts.plan.publicTests) {
      const fullPath = `${entry.pkg}/${entry.file}`;
      if (changed === fullPath || changed.startsWith(`${entry.pkg}/`)) {
        publicTests.set(fullPath, entry);
      }
    }
  }

  return {
    packages: [...packages].sort(),
    rootTests: [...rootTests].sort(),
    publicTests: [...publicTests.values()].sort((a, b) =>
      `${a.pkg}/${a.file}`.localeCompare(`${b.pkg}/${b.file}`),
    ),
    runOverlayTests,
    runMonitorSmoke: true,
  };
}

function parseFlags(argv: string[]): Record<string, string | boolean> {
  const out: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] ?? "";
    if (!a.startsWith("--")) throw new Error(`unexpected argument: ${a}`);
    const key = a.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith("--")) {
      out[key] = true;
    } else {
      out[key] = next;
      i++;
    }
  }
  return out;
}

function strFlag(
  flags: Record<string, string | boolean>,
  key: string,
  required = true,
): string {
  const v = flags[key];
  if (typeof v === "string" && v.length > 0) return v;
  if (!required) return "";
  throw new Error(`missing required flag --${key}`);
}

export function formatPlanOutput(plan: CandidatePlan): string {
  const safeReason = plan.reason.replace(/[\r\n]+/g, " ");
  const lines = [
    `run=${plan.run ? "true" : "false"}`,
    `reason=${safeReason}`,
    `base_sha=${plan.baseSha}`,
    `head_sha=${plan.headSha}`,
    `base_pin_tag=${plan.basePin.tag}`,
    `base_pin_sha=${plan.basePin.sha}`,
  ];
  if (plan.run) {
    lines.push(
      `merge_base=${plan.mergeBase}`,
      `candidate_branch=${plan.candidateBranch}`,
      `candidate_sha=${plan.candidateSha}`,
      `candidate_tag=${plan.candidatePin.tag}`,
      `candidate_public_sha=${plan.candidatePin.sha}`,
    );
  }
  return `${lines.join("\n")}\n`;
}

function main(argv: string[]) {
  const [cmd, ...rest] = argv;
  const flags = parseFlags(rest);
  if (cmd === "plan") {
    const repoDir = strFlag(flags, "repo-dir");
    const baseSha = strFlag(flags, "base");
    const headSha = strFlag(flags, "head");
    const candidateRef = strFlag(flags, "candidate-ref", false);
    const candidateSha = strFlag(flags, "candidate-sha", false);
    const plan = verifyCandidatePin(realGit, {
      repoDir,
      baseSha,
      headSha,
      candidateRef: candidateRef || undefined,
      candidateSha: candidateSha || undefined,
      allowSkipOnPinChange: !candidateRef,
    });
    if (flags.json) {
      console.log(JSON.stringify(plan, null, 2));
    } else {
      process.stdout.write(formatPlanOutput(plan));
    }
    return;
  }

  if (cmd === "prepare") {
    const repoDir = strFlag(flags, "repo-dir");
    const baseSha = strFlag(flags, "base");
    const headSha = strFlag(flags, "head");
    const candidateRef = strFlag(flags, "candidate-ref");
    const candidateSha = strFlag(flags, "candidate-sha", false);
    const outDir = strFlag(flags, "out");
    const plan = prepareDisposablePrivateTree(realGit, {
      repoDir,
      outDir,
      baseSha,
      headSha,
      candidateRef,
      candidateSha: candidateSha || undefined,
    });
    console.log(
      `cloud-candidate-proof: prepared ${outDir} from ${plan.candidateBranch} (${plan.candidatePin.tag}, ${plan.candidateSha.slice(0, 9)}) + ${plan.prChangedFiles.length} PR file(s)`,
    );
    return;
  }

  if (cmd === "select-suites") {
    const repoDir = strFlag(flags, "repo-dir");
    const baseSha = assertSha(strFlag(flags, "base"), "base");
    const headSha = assertSha(strFlag(flags, "head"), "head");
    const planDir = strFlag(flags, "plan-dir");
    const runAll = Boolean(flags["run-all"]);
    const mergeBase = assertSha(
      runGitOk(realGit, ["merge-base", baseSha, headSha], { cwd: repoDir })
        .stdout,
      "merge-base",
    );
    const prChangedFiles = diffRawFiles(
      realGit,
      repoDir,
      mergeBase,
      headSha,
    ).map((f) => f.path);
    const plan = readCiPlan(planDir);
    const selected = selectAffectedSuites({ prChangedFiles, plan, runAll });
    writeFileSync(
      join(planDir, "candidate-packages.txt"),
      selected.packages.length ? `${selected.packages.join("\n")}\n` : "",
    );
    writeFileSync(
      join(planDir, "candidate-root-tests.txt"),
      selected.rootTests.length ? `${selected.rootTests.join("\n")}\n` : "",
    );
    const publicTestsContent = selected.publicTests.length
      ? `${selected.publicTests.map((e) => `${e.pkg}\t${e.file}`).join("\n")}\n`
      : "";
    writeFileSync(
      join(planDir, "candidate-public-tests.txt"),
      publicTestsContent,
    );
    const candidatePlanSubdir = join(planDir, "candidate");
    mkdirSync(candidatePlanSubdir, { recursive: true });
    writeFileSync(
      join(candidatePlanSubdir, "public-tests.txt"),
      publicTestsContent,
    );
    if (flags.json) {
      console.log(JSON.stringify(selected, null, 2));
    } else {
      process.stdout.write(
        [
          `package_count=${selected.packages.length}`,
          `root_test_count=${selected.rootTests.length}`,
          `public_test_count=${selected.publicTests.length}`,
          `run_overlay_tests=${selected.runOverlayTests ? "true" : "false"}`,
          `run_monitor_smoke=${selected.runMonitorSmoke ? "true" : "false"}`,
        ].join("\n") + "\n",
      );
    }
    return;
  }

  throw new Error(
    `unknown command '${cmd ?? ""}'; expected plan, prepare, or select-suites`,
  );
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href
) {
  try {
    main(process.argv.slice(2));
  } catch (e) {
    console.error(
      `cloud-candidate-proof: ${e instanceof Error ? e.message : String(e)}`,
    );
    process.exitCode = 1;
  }
}
