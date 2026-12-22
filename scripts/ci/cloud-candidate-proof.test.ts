// biome-ignore-all lint/suspicious/noTemplateCurlyInString: literal workflow expressions
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { parse } from "yaml";
import {
  CORE_PACKAGES,
  CORE_ROOT_TESTS,
  discoverCandidateBranch,
  formatPlanOutput,
  parseCandidateRef,
  prepareDisposablePrivateTree,
  realGit,
  selectAffectedSuites,
  verifyCandidatePin,
} from "./cloud-candidate-proof.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const privateRoot = existsSync(join(root, "../private/PUBLIC_PIN"))
  ? join(root, "../private")
  : root;

const SHA_OLD = "1111111111111111111111111111111111111111";
const SHA_MID = "2222222222222222222222222222222222222222";
const SHA_NEW = "3333333333333333333333333333333333333333";

function gitOk(dir: string, ...args: string[]): string {
  const r = spawnSync("git", ["-C", dir, ...args], { encoding: "utf8" });
  if (r.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
  }
  return r.stdout.trim();
}

function commitAll(dir: string, msg: string): string {
  gitOk(dir, "add", "-A");
  gitOk(
    dir,
    "-c",
    "user.name=test",
    "-c",
    "user.email=test@example.com",
    "commit",
    "-q",
    "-m",
    msg,
  );
  return gitOk(dir, "rev-parse", "HEAD");
}

function writePin(dir: string, tag: string, sha: string) {
  writeFileSync(join(dir, "PUBLIC_PIN"), `tag=${tag}\nsha=${sha}\n`);
  writeFileSync(join(dir, "SYNCED_FROM"), `tag=${tag}\nsha=${sha}\n`);
}

function createFixtureRepo(tmp: string, name: string) {
  const dir = join(tmp, name);
  mkdirSync(join(dir, "packages/provision/src"), { recursive: true });
  mkdirSync(join(dir, "apps/dispatch/src"), { recursive: true });
  gitOk(dir, "init", "-q", "-b", "main");
  writePin(dir, "v0.574.0", SHA_OLD);
  writeFileSync(join(dir, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
  writeFileSync(
    join(dir, "packages/provision/src/metadata.ts"),
    "export const v = 1;\n",
  );
  writeFileSync(
    join(dir, "apps/dispatch/src/gate.ts"),
    "export const routes = ['/a'];\n",
  );
  writeFileSync(join(dir, "obsolete.txt"), "remove me\n");
  const base = commitAll(dir, "base v0.574.0");
  return { dir, base };
}

describe("parseCandidateRef", () => {
  it("accepts pin-land/vX.Y.Z branch and ref forms", () => {
    expect(parseCandidateRef("pin-land/v0.614.2")).toEqual({
      branch: "pin-land/v0.614.2",
      tag: "v0.614.2",
    });
    expect(parseCandidateRef("refs/heads/pin-land/v0.614.2")).toEqual({
      branch: "pin-land/v0.614.2",
      tag: "v0.614.2",
    });
    expect(parseCandidateRef("refs/remotes/origin/pin-land/v1.2.3")).toEqual({
      branch: "pin-land/v1.2.3",
      tag: "v1.2.3",
    });
  });

  it("rejects non-pin-land branches, non-semver tags, and unsafe refs", () => {
    for (const bad of [
      "",
      "main",
      "pin-bump/v0.614.2",
      "pin-land/latest",
      "pin-land/v0.614.2-rc1",
      "pin-land/v0.614.2;echo",
      "refs/tags/v0.614.2",
      "pin-land/../main",
    ]) {
      expect(() => parseCandidateRef(bad), bad).toThrow();
    }
  });
});

describe("verifyCandidatePin and prepareDisposablePrivateTree", () => {
  const tmp = mkdtempSync(join(tmpdir(), "candidate-pin-proof-"));
  afterAll(() => rmSync(tmp, { recursive: true, force: true }));

  it("discovers the newest staged pin-land branch, verifies lineage and pin-only diff, and builds a clean disposable tree", () => {
    const { dir, base } = createFixtureRepo(tmp, "happy");

    // Stage an older candidate v0.585.0 and a newer candidate v0.614.2 on base.
    gitOk(dir, "checkout", "-q", "-b", "pin-land/v0.585.0", base);
    writePin(dir, "v0.585.0", SHA_MID);
    const midSha = commitAll(dir, "chore(pin): bump PUBLIC_PIN to v0.585.0");
    gitOk(dir, "update-ref", "refs/remotes/origin/pin-land/v0.585.0", midSha);

    gitOk(dir, "checkout", "-q", "-b", "pin-land/v0.614.2", base);
    writePin(dir, "v0.614.2", SHA_NEW);
    writeFileSync(
      join(dir, "pnpm-lock.yaml"),
      "lockfileVersion: '9.0'\n# merged for v0.614.2\n",
    );
    const candSha = commitAll(dir, "chore(pin): bump PUBLIC_PIN to v0.614.2");
    gitOk(dir, "update-ref", "refs/remotes/origin/pin-land/v0.614.2", candSha);

    // Proposed compatibility PR off base: edits metadata.ts, adds a new test, deletes obsolete.txt.
    gitOk(dir, "checkout", "-q", "-b", "fix/compat", base);
    writeFileSync(
      join(dir, "packages/provision/src/metadata.ts"),
      "export const v = 2;\n",
    );
    writeFileSync(
      join(dir, "packages/provision/src/new-helper.ts"),
      "export const helper = true;\n",
    );
    rmSync(join(dir, "obsolete.txt"));
    const head = commitAll(dir, "fix(provision): compat update");
    gitOk(dir, "checkout", "-q", "main");

    const discovered = discoverCandidateBranch(realGit, dir, base);
    expect(discovered).toEqual({
      ref: "refs/remotes/origin/pin-land/v0.614.2",
      branch: "pin-land/v0.614.2",
      tag: "v0.614.2",
      sha: candSha,
    });

    const plan = verifyCandidatePin(realGit, {
      repoDir: dir,
      baseSha: base,
      headSha: head,
      allowSkipOnPinChange: true,
    });
    expect(plan.run).toBe(true);
    if (!plan.run) throw new Error("expected plan.run === true");
    expect(plan.candidateBranch).toBe("pin-land/v0.614.2");
    expect(plan.candidateSha).toBe(candSha);
    expect(plan.basePin).toEqual({ tag: "v0.574.0", sha: SHA_OLD });
    expect(plan.candidatePin).toEqual({ tag: "v0.614.2", sha: SHA_NEW });
    expect(plan.candidateChangedFiles.sort()).toEqual([
      "PUBLIC_PIN",
      "SYNCED_FROM",
      "pnpm-lock.yaml",
    ]);
    expect(plan.prChangedFiles.sort()).toEqual([
      "obsolete.txt",
      "packages/provision/src/metadata.ts",
      "packages/provision/src/new-helper.ts",
    ]);

    const formatted = formatPlanOutput(plan);
    expect(formatted).toContain("run=true\n");
    expect(formatted).toContain("candidate_branch=pin-land/v0.614.2\n");
    expect(formatted).toContain(`base_pin_sha=${SHA_OLD}\n`);
    expect(formatted).toContain(`candidate_public_sha=${SHA_NEW}\n`);

    // Build disposable tree and verify contents + index + untouched source repo.
    const outDir = join(tmp, "disposable-happy");
    prepareDisposablePrivateTree(realGit, {
      repoDir: dir,
      outDir,
      baseSha: base,
      headSha: head,
      candidateRef: "pin-land/v0.614.2",
    });

    expect(readFileSync(join(outDir, "PUBLIC_PIN"), "utf8")).toBe(
      `tag=v0.614.2\nsha=${SHA_NEW}\n`,
    );
    expect(readFileSync(join(outDir, "SYNCED_FROM"), "utf8")).toBe(
      `tag=v0.614.2\nsha=${SHA_NEW}\n`,
    );
    expect(readFileSync(join(outDir, "pnpm-lock.yaml"), "utf8")).toContain(
      "merged for v0.614.2",
    );
    expect(
      readFileSync(join(outDir, "packages/provision/src/metadata.ts"), "utf8"),
    ).toBe("export const v = 2;\n");
    expect(
      readFileSync(
        join(outDir, "packages/provision/src/new-helper.ts"),
        "utf8",
      ),
    ).toBe("export const helper = true;\n");
    expect(existsSync(join(outDir, "obsolete.txt"))).toBe(false);

    // `git apply --index` ensures ci-plan.sh (`git ls-files`) sees added files and drops deleted ones.
    const tracked = gitOk(outDir, "ls-files").split("\n");
    expect(tracked).toContain("packages/provision/src/new-helper.ts");
    expect(tracked).not.toContain("obsolete.txt");
    // Remote was removed so the disposable tree cannot push anywhere.
    expect(gitOk(outDir, "remote")).toBe("");
    // Source repo remained clean on main at base.
    expect(gitOk(dir, "rev-parse", "HEAD")).toBe(base);
    expect(gitOk(dir, "status", "--porcelain")).toBe("");
  });

  it("returns run=false when no newer pin-land branch exists", () => {
    const { dir, base } = createFixtureRepo(tmp, "no-cand");
    gitOk(dir, "checkout", "-q", "-b", "fix/minor", base);
    writeFileSync(
      join(dir, "apps/dispatch/src/gate.ts"),
      "export const routes = ['/a', '/b'];\n",
    );
    const head = commitAll(dir, "fix(dispatch): add route");
    gitOk(dir, "checkout", "-q", "main");

    const plan = verifyCandidatePin(realGit, {
      repoDir: dir,
      baseSha: base,
      headSha: head,
      allowSkipOnPinChange: true,
    });
    expect(plan.run).toBe(false);
    expect(plan.reason).toContain("no staged pin-land/v* branch newer than");
  });

  it("applies only merge-base..head when PR branched from an older commit before base", () => {
    const { dir, base: m0 } = createFixtureRepo(tmp, "behind-base");

    // PR branches from m0 and edits apps/dispatch.
    gitOk(dir, "checkout", "-q", "-b", "fix/from-m0", m0);
    writeFileSync(
      join(dir, "apps/dispatch/src/gate.ts"),
      "export const routes = ['/a', '/pr'];\n",
    );
    const head = commitAll(dir, "fix(dispatch): from m0");

    // Meanwhile main advances to m1 touching packages/provision.
    gitOk(dir, "checkout", "-q", "main");
    writeFileSync(
      join(dir, "packages/provision/src/metadata.ts"),
      "export const v = 99;\n",
    );
    const m1 = commitAll(dir, "chore: main moved to m1");

    // Candidate pin-land/v0.614.2 descends directly from exact base m1.
    gitOk(dir, "checkout", "-q", "-b", "pin-land/v0.614.2", m1);
    writePin(dir, "v0.614.2", SHA_NEW);
    const candSha = commitAll(dir, "chore(pin): bump PUBLIC_PIN to v0.614.2");
    gitOk(dir, "update-ref", "refs/remotes/origin/pin-land/v0.614.2", candSha);
    gitOk(dir, "checkout", "-q", "main");

    const outDir = join(tmp, "disposable-behind-base");
    prepareDisposablePrivateTree(realGit, {
      repoDir: dir,
      outDir,
      baseSha: m1,
      headSha: head,
      candidateRef: "pin-land/v0.614.2",
    });

    // Both m1's change and the PR's change are present (m1 was NOT reverted).
    expect(
      readFileSync(join(outDir, "packages/provision/src/metadata.ts"), "utf8"),
    ).toBe("export const v = 99;\n");
    expect(
      readFileSync(join(outDir, "apps/dispatch/src/gate.ts"), "utf8"),
    ).toBe("export const routes = ['/a', '/pr'];\n");
  });

  it("refuses a candidate branch that descends from a stale ancestor instead of the exact base", () => {
    const { dir, base: oldMain } = createFixtureRepo(tmp, "stale-parent");

    // Candidate staged on oldMain.
    gitOk(dir, "checkout", "-q", "-b", "pin-land/v0.614.2", oldMain);
    writePin(dir, "v0.614.2", SHA_NEW);
    const staleCand = commitAll(dir, "chore(pin): bump PUBLIC_PIN to v0.614.2");
    gitOk(
      dir,
      "update-ref",
      "refs/remotes/origin/pin-land/v0.614.2",
      staleCand,
    );

    // main advances to newMain, and PR is opened against newMain.
    gitOk(dir, "checkout", "-q", "main");
    writeFileSync(
      join(dir, "packages/provision/src/metadata.ts"),
      "export const v = 2;\n",
    );
    const newMain = commitAll(dir, "main advances");

    expect(() =>
      verifyCandidatePin(realGit, {
        repoDir: dir,
        baseSha: newMain,
        headSha: newMain,
        candidateRef: "pin-land/v0.614.2",
      }),
    ).toThrow(/descends from .* not exact base/);
  });

  it("refuses a candidate branch that is a merge commit", () => {
    const { dir, base } = createFixtureRepo(tmp, "merge-commit");
    gitOk(dir, "checkout", "-q", "-b", "side", base);
    writeFileSync(
      join(dir, "apps/dispatch/src/gate.ts"),
      "export const routes = ['/side'];\n",
    );
    const side = commitAll(dir, "side commit");

    gitOk(dir, "checkout", "-q", "-b", "pin-land/v0.614.2", base);
    writePin(dir, "v0.614.2", SHA_NEW);
    commitAll(dir, "pin bump");
    gitOk(
      dir,
      "-c",
      "user.name=test",
      "-c",
      "user.email=test@example.com",
      "merge",
      "-q",
      "--no-ff",
      "-m",
      "merge side",
      side,
    );
    const merged = gitOk(dir, "rev-parse", "HEAD");
    gitOk(dir, "update-ref", "refs/remotes/origin/pin-land/v0.614.2", merged);

    expect(() =>
      verifyCandidatePin(realGit, {
        repoDir: dir,
        baseSha: base,
        headSha: base,
        candidateRef: "pin-land/v0.614.2",
      }),
    ).toThrow(/must have exactly one parent/);
  });

  it("refuses a candidate branch that touches a non-pin file, changes file mode, or uses a symlink", () => {
    // 1) Extra non-pin file
    {
      const { dir, base } = createFixtureRepo(tmp, "extra-file");
      gitOk(dir, "checkout", "-q", "-b", "pin-land/v0.614.2", base);
      writePin(dir, "v0.614.2", SHA_NEW);
      writeFileSync(
        join(dir, "packages/provision/src/metadata.ts"),
        "export const v = 666;\n",
      );
      const bad = commitAll(dir, "smuggled code edit");
      gitOk(dir, "update-ref", "refs/remotes/origin/pin-land/v0.614.2", bad);
      expect(() =>
        verifyCandidatePin(realGit, {
          repoDir: dir,
          baseSha: base,
          headSha: base,
          candidateRef: "pin-land/v0.614.2",
        }),
      ).toThrow(
        /disallowed path or mode: packages\/provision\/src\/metadata\.ts/,
      );
    }

    // 2) Executable bit change on PUBLIC_PIN
    {
      const { dir, base } = createFixtureRepo(tmp, "exec-mode");
      gitOk(dir, "checkout", "-q", "-b", "pin-land/v0.614.2", base);
      writePin(dir, "v0.614.2", SHA_NEW);
      chmodSync(join(dir, "PUBLIC_PIN"), 0o755);
      const bad = commitAll(dir, "executable pin");
      gitOk(dir, "update-ref", "refs/remotes/origin/pin-land/v0.614.2", bad);
      expect(() =>
        verifyCandidatePin(realGit, {
          repoDir: dir,
          baseSha: base,
          headSha: base,
          candidateRef: "pin-land/v0.614.2",
        }),
      ).toThrow(/disallowed path or mode: PUBLIC_PIN \(M 100644->100755\)/);
    }

    // 3) Symlink replacement on SYNCED_FROM
    {
      const { dir, base } = createFixtureRepo(tmp, "symlink-pin");
      gitOk(dir, "checkout", "-q", "-b", "pin-land/v0.614.2", base);
      writePin(dir, "v0.614.2", SHA_NEW);
      rmSync(join(dir, "SYNCED_FROM"));
      symlinkSync("PUBLIC_PIN", join(dir, "SYNCED_FROM"));
      const bad = commitAll(dir, "symlink synced");
      gitOk(dir, "update-ref", "refs/remotes/origin/pin-land/v0.614.2", bad);
      expect(() =>
        verifyCandidatePin(realGit, {
          repoDir: dir,
          baseSha: base,
          headSha: base,
          candidateRef: "pin-land/v0.614.2",
        }),
      ).toThrow(/disallowed path or mode: SYNCED_FROM/);
    }

    // 4) Missing SYNCED_FROM modification
    {
      const { dir, base } = createFixtureRepo(tmp, "missing-synced");
      gitOk(dir, "checkout", "-q", "-b", "pin-land/v0.614.2", base);
      writeFileSync(join(dir, "PUBLIC_PIN"), `tag=v0.614.2\nsha=${SHA_NEW}\n`);
      const bad = commitAll(dir, "only PUBLIC_PIN");
      gitOk(dir, "update-ref", "refs/remotes/origin/pin-land/v0.614.2", bad);
      expect(() =>
        verifyCandidatePin(realGit, {
          repoDir: dir,
          baseSha: base,
          headSha: base,
          candidateRef: "pin-land/v0.614.2",
        }),
      ).toThrow(/does not modify SYNCED_FROM/);
    }
  });

  it("refuses tag/sha mismatches and handles PRs that touch pin files safely", () => {
    const { dir, base } = createFixtureRepo(tmp, "mismatch");
    gitOk(dir, "checkout", "-q", "-b", "pin-land/v0.614.2", base);
    writeFileSync(join(dir, "PUBLIC_PIN"), `tag=v0.614.2\nsha=${SHA_NEW}\n`);
    writeFileSync(join(dir, "SYNCED_FROM"), `tag=v0.614.2\nsha=${SHA_MID}\n`);
    const badSha = commitAll(dir, "mismatched synced sha");
    gitOk(dir, "update-ref", "refs/remotes/origin/pin-land/v0.614.2", badSha);

    expect(() =>
      verifyCandidatePin(realGit, {
        repoDir: dir,
        baseSha: base,
        headSha: base,
        candidateRef: "pin-land/v0.614.2",
      }),
    ).toThrow(/does not match SYNCED_FROM sha/);

    // Fix candidate branch, then test a PR that touches PUBLIC_PIN.
    gitOk(dir, "checkout", "-q", "-B", "pin-land/v0.614.2", base);
    writePin(dir, "v0.614.2", SHA_NEW);
    const okSha = commitAll(dir, "valid candidate");
    gitOk(dir, "update-ref", "refs/remotes/origin/pin-land/v0.614.2", okSha);

    gitOk(dir, "checkout", "-q", "-b", "pin-bump/v0.614.2", base);
    writePin(dir, "v0.614.2", SHA_NEW);
    const prHead = commitAll(dir, "pr touches pin");

    const autoPlan = verifyCandidatePin(realGit, {
      repoDir: dir,
      baseSha: base,
      headSha: prHead,
      allowSkipOnPinChange: true,
    });
    expect(autoPlan.run).toBe(false);
    expect(autoPlan.reason).toContain("PR modifies PUBLIC_PIN, SYNCED_FROM");

    expect(() =>
      verifyCandidatePin(realGit, {
        repoDir: dir,
        baseSha: base,
        headSha: prHead,
        candidateRef: "pin-land/v0.614.2",
        allowSkipOnPinChange: false,
      }),
    ).toThrow(/proposed diff modifies pin file/);

    // Explicit candidateSha without candidateRef must fail closed instead of falling back to auto-discovery.
    expect(() =>
      verifyCandidatePin(realGit, {
        repoDir: dir,
        baseSha: base,
        headSha: base,
        candidateSha: okSha,
        allowSkipOnPinChange: true,
      }),
    ).toThrow(/candidate_sha requires candidate_ref/);
  });

  it("cleans up disposable outDir on git apply failure and exits non-zero from CLI on invalid input or apply failure", () => {
    const { dir, base: m0 } = createFixtureRepo(tmp, "apply-fail");

    // PR edits metadata.ts starting from m0.
    gitOk(dir, "checkout", "-q", "-b", "fix/conflict", m0);
    writeFileSync(
      join(dir, "packages/provision/src/metadata.ts"),
      "export const v = 2;\n",
    );
    const prHead = commitAll(dir, "pr edit on metadata.ts");

    // Meanwhile main advances to m1 with a conflicting edit on metadata.ts.
    gitOk(dir, "checkout", "-q", "main");
    writeFileSync(
      join(dir, "packages/provision/src/metadata.ts"),
      "export const v = 999;\n",
    );
    const m1 = commitAll(dir, "conflicting main edit");

    // Candidate pin-land/v0.614.2 descends directly from m1.
    gitOk(dir, "checkout", "-q", "-b", "pin-land/v0.614.2", m1);
    writePin(dir, "v0.614.2", SHA_NEW);
    const candSha = commitAll(dir, "chore(pin): bump PUBLIC_PIN to v0.614.2");
    gitOk(dir, "update-ref", "refs/remotes/origin/pin-land/v0.614.2", candSha);
    gitOk(dir, "checkout", "-q", "main");

    const outDir = join(tmp, "disposable-conflict");
    expect(() =>
      prepareDisposablePrivateTree(realGit, {
        repoDir: dir,
        outDir,
        baseSha: m1,
        headSha: prHead,
        candidateRef: "pin-land/v0.614.2",
      }),
    ).toThrow(/git apply/);
    expect(existsSync(outDir)).toBe(false);

    // CLI exits non-zero on both candidate_sha without candidate_ref and git apply failure.
    const cli = join(privateRoot, "scripts/ci/cloud-candidate-proof.ts");
    const badPlan = spawnSync(
      process.execPath,
      [
        "--experimental-strip-types",
        "--no-warnings",
        cli,
        "plan",
        "--repo-dir",
        dir,
        "--base",
        m1,
        "--head",
        m1,
        "--candidate-sha",
        candSha,
      ],
      { encoding: "utf8" },
    );
    expect(badPlan.status).not.toBe(0);
    expect(badPlan.stderr).toContain("candidate_sha requires candidate_ref");

    const badPrepare = spawnSync(
      process.execPath,
      [
        "--experimental-strip-types",
        "--no-warnings",
        cli,
        "prepare",
        "--repo-dir",
        dir,
        "--base",
        m1,
        "--head",
        prHead,
        "--candidate-ref",
        "pin-land/v0.614.2",
        "--out",
        outDir,
      ],
      { encoding: "utf8" },
    );
    expect(badPrepare.status).not.toBe(0);
    expect(existsSync(outDir)).toBe(false);
  });

  it("replays historical commits absent from an initial clone on a candidate tree predating cloud-candidate-proof.ts", () => {
    const { dir: upstream, base } = createFixtureRepo(tmp, "hist-upstream");

    // Stage historical pin-land/v0.614.2 and a historical PR commit on base (predating proof script).
    gitOk(upstream, "checkout", "-q", "-b", "pin-land/v0.614.2", base);
    writePin(upstream, "v0.614.2", SHA_NEW);
    const candSha = commitAll(
      upstream,
      "chore(pin): bump PUBLIC_PIN to v0.614.2",
    );

    gitOk(upstream, "checkout", "-q", "-b", "fix/historical-compat", base);
    writeFileSync(
      join(upstream, "packages/provision/src/metadata.ts"),
      "export const v = 42;\n",
    );
    const prHead = commitAll(upstream, "fix(pin): historical compat PR");

    // Delete branch refs on upstream while keeping reachable only via detached object store
    // (or custom hidden refs mimicking GitHub's restaged/squash-merged commit objects).
    gitOk(upstream, "checkout", "-q", "main");
    gitOk(upstream, "update-ref", "refs/keep/cand", candSha);
    gitOk(upstream, "update-ref", "refs/keep/pr", prHead);
    gitOk(
      upstream,
      "branch",
      "-D",
      "pin-land/v0.614.2",
      "fix/historical-compat",
    );

    // Fresh single-branch clone over upload-pack (--no-local) of main lacks both candSha and prHead.
    gitOk(upstream, "config", "uploadpack.allowAnySHA1InWant", "true");
    const fresh = join(tmp, "hist-fresh");
    gitOk(
      tmp,
      "clone",
      "--quiet",
      "--no-local",
      "--single-branch",
      "--branch",
      "main",
      "--",
      upstream,
      fresh,
    );
    expect(
      realGit(["cat-file", "-e", `${candSha}^{commit}`], { cwd: fresh }).code,
    ).not.toBe(0);
    expect(
      realGit(["cat-file", "-e", `${prHead}^{commit}`], { cwd: fresh }).code,
    ).not.toBe(0);

    // Explicit read-only fetch by exact 40-char SHAs resolves both commits.
    gitOk(
      fresh,
      "fetch",
      "--no-tags",
      "--quiet",
      `file://${upstream}`,
      candSha,
      prHead,
    );
    expect(
      realGit(["cat-file", "-e", `${candSha}^{commit}`], { cwd: fresh }).code,
    ).toBe(0);
    expect(
      realGit(["cat-file", "-e", `${prHead}^{commit}`], { cwd: fresh }).code,
    ).toBe(0);

    // Prepare candidate tree (which has NO scripts/ci/cloud-candidate-proof.ts!) and run select-suites from repo's copy.
    const outDir = join(tmp, "hist-disposable");
    prepareDisposablePrivateTree(realGit, {
      repoDir: fresh,
      outDir,
      baseSha: base,
      headSha: prHead,
      candidateRef: "pin-land/v0.614.2",
      candidateSha: candSha,
    });
    expect(
      existsSync(join(outDir, "scripts/ci/cloud-candidate-proof.ts")),
    ).toBe(false);

    const planDir = join(tmp, "hist-plan");
    mkdirSync(planDir, { recursive: true });
    writeFileSync(
      join(planDir, "packages.txt"),
      "apps/dispatch\npackages/provision\n",
    );
    writeFileSync(
      join(planDir, "root-tests.txt"),
      "scripts/ci/check-hosted-contract.test.ts\n",
    );
    writeFileSync(join(planDir, "public-tests.txt"), "");

    const cli = join(privateRoot, "scripts/ci/cloud-candidate-proof.ts");
    const sel = spawnSync(
      process.execPath,
      [
        "--experimental-strip-types",
        "--no-warnings",
        cli,
        "select-suites",
        "--repo-dir",
        fresh,
        "--base",
        base,
        "--head",
        prHead,
        "--plan-dir",
        planDir,
      ],
      { encoding: "utf8" },
    );
    expect(sel.status, sel.stderr).toBe(0);
    expect(readFileSync(join(planDir, "candidate-packages.txt"), "utf8")).toBe(
      "apps/dispatch\npackages/provision\n",
    );
    expect(
      readFileSync(join(planDir, "candidate-root-tests.txt"), "utf8"),
    ).toBe("scripts/ci/check-hosted-contract.test.ts\n");
  });
});

describe("selectAffectedSuites", () => {
  const samplePlan = {
    packages: [
      "apps/admin",
      "apps/billing",
      "apps/dispatch",
      "apps/inventory",
      "apps/provisioner",
      "packages/provision",
    ],
    rootTests: [
      "scripts/ci/check-hosted-contract.test.ts",
      "scripts/ci/cloud-candidate-proof.test.ts",
      "scripts/ci/pin-bump.test.ts",
      "scripts/ops/deploy-shared-app.test.ts",
    ],
    publicTests: [{ pkg: "apps/server", file: "test/hosted-only.test.ts" }],
  };

  it("always includes core compatibility suites and expands to every affected package and test", () => {
    const selected = selectAffectedSuites({
      prChangedFiles: [
        "apps/billing/src/index.ts",
        "scripts/ops/deploy-shared-app.sh",
        ".github/workflows/cloud-candidate-proof.yml",
        "apps/server/test/hosted-only.test.ts",
        "scripts/overlay.sh",
      ],
      plan: samplePlan,
    });
    expect(selected.packages).toEqual([
      "apps/billing",
      "apps/dispatch",
      "packages/provision",
    ]);
    expect(selected.rootTests).toEqual([
      "scripts/ci/check-hosted-contract.test.ts",
      "scripts/ci/cloud-candidate-proof.test.ts",
      "scripts/ops/deploy-shared-app.test.ts",
    ]);
    expect(selected.publicTests).toEqual([
      { pkg: "apps/server", file: "test/hosted-only.test.ts" },
    ]);
    expect(selected.runOverlayTests).toBe(true);
    expect(selected.runMonitorSmoke).toBe(true);
  });

  it("runs all suites when runAll is true and fails loudly when core suites are missing", () => {
    const all = selectAffectedSuites({
      prChangedFiles: [],
      plan: samplePlan,
      runAll: true,
    });
    expect(all.packages).toEqual(samplePlan.packages);
    expect(all.rootTests).toEqual(samplePlan.rootTests);
    expect(all.publicTests).toEqual(samplePlan.publicTests);
    expect(all.runOverlayTests).toBe(true);
    expect(all.runMonitorSmoke).toBe(true);

    expect(() =>
      selectAffectedSuites({
        prChangedFiles: [],
        plan: { ...samplePlan, packages: ["apps/dispatch"] },
      }),
    ).toThrow(CORE_PACKAGES[0]);
    expect(() =>
      selectAffectedSuites({
        prChangedFiles: [],
        plan: { ...samplePlan, rootTests: [] },
      }),
    ).toThrow(CORE_ROOT_TESTS[0]);
  });
});

describe("cloud-candidate-proof.yml workflow invariants", () => {
  const wfPath = join(
    privateRoot,
    ".github/workflows/cloud-candidate-proof.yml",
  );
  const src = readFileSync(wfPath, "utf8");
  // biome-ignore lint/suspicious/noExplicitAny: untyped YAML
  const doc: any = parse(src);
  const ciSrc = readFileSync(
    join(privateRoot, ".github/workflows/ci.yml"),
    "utf8",
  );
  // biome-ignore lint/suspicious/noExplicitAny: untyped YAML
  const ciDoc: any = parse(ciSrc);

  it("is strictly read-only, isolated, pinned, and never interpolates expressions into run blocks", () => {
    expect(Object.keys(doc.on).sort()).toEqual([
      "pull_request",
      "workflow_dispatch",
    ]);
    expect(doc.permissions).toEqual({ contents: "read" });
    expect(src).not.toMatch(
      /pull_request_target|secrets\.|write-all|id-token:\s*write|contents:\s*write|environment:/,
    );
    expect(Object.keys(doc.jobs)).toEqual(["candidate-proof"]);
    const job = doc.jobs["candidate-proof"];
    expect(job.if).toContain(
      "github.repository == 'open-artifacts-ai/open-artifacts-cloud'",
    );
    expect(job.env?.OA_REQUIRE_REAL_BUILD).toBe("1");

    for (const step of job.steps) {
      expect(
        step["continue-on-error"],
        `${step.name ?? step.uses ?? "step"} must not ignore failures`,
      ).toBeUndefined();
      if (typeof step.uses === "string") {
        expect(step.uses, step.uses).toMatch(/@[a-f0-9]{40}$/);
        if (step.uses.startsWith("actions/checkout@")) {
          expect(
            step.with?.["persist-credentials"],
            step.name ?? step.uses,
          ).toBe(false);
        }
      }
      if (typeof step.run === "string") {
        expect(step.run, step.name ?? "run").not.toContain("${{");
      }
    }
    const teardown = job.steps[job.steps.length - 1];
    expect(teardown?.if).toBe("${{ always() }}");
    expect(teardown?.env?.PLAN_DIR).toBe("${{ runner.temp }}/candidate-plan");
    expect(teardown?.run).toContain('rm -rf candidate "$PLAN_DIR"');
  });

  it("compares old pin against candidate tree, runs affected suites, and preserves release checks and prodclean-monitor smoke test", () => {
    const steps: Array<{
      name?: string;
      run?: string;
      env?: Record<string, string>;
    }> = doc.jobs["candidate-proof"].steps;
    const fetchStep = steps.find((s) =>
      s.run?.includes("git -C repo fetch --no-tags"),
    );
    expect(fetchStep).toBeDefined();
    expect(fetchStep?.env?.REPO_URL).toBe(
      "https://github.com/open-artifacts-ai/open-artifacts-cloud.git",
    );
    expect(fetchStep?.run).toContain("^[0-9a-f]{40}$");
    expect(fetchStep?.run).toContain("GIT_CONFIG_GLOBAL=");

    const suitesStep = steps.find((s) => s.run?.includes("select-suites"));
    expect(suitesStep).toBeDefined();
    expect(suitesStep?.run).toContain(
      "repo/scripts/ci/cloud-candidate-proof.ts",
    );
    expect(suitesStep?.run).not.toContain(
      "candidate/private/scripts/ci/cloud-candidate-proof.ts",
    );

    const contractStep = steps.find((s) =>
      s.run?.includes("check-hosted-contract.ts --pin"),
    );
    expect(contractStep).toBeDefined();
    expect(contractStep?.env?.BASE_PIN).toBe(
      "${{ steps.plan.outputs.base_pin_sha }}",
    );
    const smokeStep = steps.find((s) =>
      s.run?.includes("prodclean-monitor.mjs"),
    );
    expect(smokeStep).toBeDefined();
    expect(smokeStep?.run).toContain(
      "pnpm --filter @oa/inventory bundle:monitor",
    );
    expect(smokeStep?.run).toContain("prod-clean: fail (not_configured)");

    // Existing release checks and smoke test in ci.yml remain intact.
    expect(Object.keys(ciDoc.jobs)).toEqual(
      expect.arrayContaining([
        "scripts",
        "overlay-pin",
        "overlay-typecheck",
        "overlay-shard",
        "overlay",
        "lint",
        "e2e",
      ]),
    );
    expect(ciSrc).toContain("prodclean-monitor.mjs");
    expect(ciSrc).toContain("check-hosted-contract.ts --pin");
  });
});
