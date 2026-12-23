// The pin-bump PR opener: one PR for the newest public release, never a
// second, never armed, and any API error is a thrown error (a red run).
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { parse } from "yaml";
import { sleeper } from "./gh-retry.ts";
import {
  applyPin,
  branchOf,
  CI_WORKFLOW,
  CLOUD_OWNED_PATHS,
  commitPin,
  compareTags,
  DIRECT_FILES,
  type Exec,
  GIT_DATA_BACKOFF_MS,
  isGitDataPropagationError,
  isPrivatePath,
  land,
  landBranch,
  landBranchOf,
  landSummary,
  lockfileSensitive,
  mergeLockfiles,
  PIN_ONLY_STEP,
  type PinLandTriageContext,
  PR_ONLY_REQUIRED_CHECKS,
  parseLockfileMapKey,
  parsePrivatePaths,
  planDirect,
  rewritePin,
  stage,
  verifyMergedLockfile,
} from "./pin-bump.ts";
import {
  PIN_FILES as GATE_PIN_FILES,
  GATE_WORKFLOWS,
  type ReleaseRun,
} from "./release-gate.ts";

// A faked 502 would otherwise sleep through the real backoff.
beforeEach(() => {
  vi.spyOn(sleeper, "sleep").mockImplementation(() => {});
});

const REPO = "open-artifacts-ai/open-artifacts-cloud";
const PUB = "open-artifacts-ai/open-artifacts";
const OLD_SHA = "607c02b1bc6e2f918260d657e5032257aa6f8d3f";
const NEW_SHA = "a".repeat(40);
const PIN = `# The public open-artifacts release this repo builds on.
tag=v0.136.1
sha=${OLD_SHA}
`;
/**
 * The release pipeline gate (release-gate.ts readGate): which gate workflows are
 * busy, and the newest completed release run on main. By default the gate is
 * open: nothing runs and the newest run (stage, green) has nothing to rerun.
 */
type GateWorld = {
  busy?: string[];
  newest?: Partial<ReleaseRun>;
  fail?: boolean;
};
const gateAnswer = (g: GateWorld = {}, path = "") => {
  // `fail` is a gate read that 404s, not every call.
  if (g.fail && path.includes("/actions/"))
    return { code: 1, stdout: "", stderr: "HTTP 404" };
  const out = (v: unknown) => ({
    code: 0,
    stdout: JSON.stringify(v),
    stderr: "",
  });
  const m = /\/actions\/workflows\/([^/]+)\/runs\?status=([a-z_]+)/.exec(path);
  if (!m) return undefined;
  const [, wf, status] = m;
  if (status !== "completed")
    return out((g.busy ?? []).includes(wf ?? "") ? 1 : 0);
  const n = {
    workflow: "release.yml",
    id: 9,
    status: "completed",
    conclusion: "success",
    attempt: 1,
    event: "push",
    title: "release",
    branch: "main",
    at: "2026-12-04T00:00:00Z",
    ...g.newest,
  };
  if (wf !== n.workflow) return out([]);
  const { workflow: _w, ...row } = n;
  return out([row]);
};
type Rel = { tag_name: string; draft?: boolean; prerelease?: boolean };
const rel = (tag_name: string, extra: Partial<Rel> = {}) => ({
  draft: false,
  prerelease: false,
  tag_name,
  ...extra,
});

const world = (o: {
  releases?: Rel[];
  currentPin?: string;
  open?: {
    number: number;
    headRefName: string;
    url: string;
    repository?: string;
    state?: string;
  }[];
  sha?: string;
  failApi?: string;
  /** Direct mode: the refs git/matching-refs lists. */
  landRefs?: string[];
  gate?: GateWorld;
}) => {
  const calls: string[][] = [];
  const exec: Exec = (_c, args) => {
    calls.push(args);
    const line = args.join(" ");
    if (o.failApi && line.includes(o.failApi))
      return { code: 1, stdout: "", stderr: "HTTP 502" };
    const g = args[0] === "api" ? gateAnswer(o.gate, args[1]) : undefined;
    if (g) return g;
    const json = (v: unknown) => ({
      code: 0,
      stdout: JSON.stringify(v),
      stderr: "",
    });
    if (args[0] === "api" && args[1]?.includes("/releases?"))
      return json(o.releases ?? [rel("v0.137.0"), rel("v0.136.1")]);
    if (args[0] === "api" && args[1]?.includes("/git/matching-refs/"))
      return json((o.landRefs ?? []).map((ref) => ({ ref })));
    if (args[0] === "api" && args[1]?.includes("/pulls?")) {
      const query = new URLSearchParams(args[1].split("?")[1]);
      expect(query.get("state")).toBe("open");
      expect(query.get("base")).toBe("main");
      const [owner, branch] = (query.get("head") ?? "").split(":");
      expect(owner).toBe(REPO.split("/")[0]);
      return json(
        (o.open ?? [])
          .filter(
            (p) => p.headRefName === branch && (p.state ?? "open") === "open",
          )
          .map((p) => ({
            number: p.number,
            html_url: p.url,
            head: {
              ref: p.headRefName,
              repo: { full_name: p.repository ?? REPO },
            },
          })),
      );
    }
    if (line.includes("contents/PUBLIC_PIN?ref=main"))
      return { code: 0, stdout: o.currentPin ?? PIN, stderr: "" };
    if (args[0] === "api" && args[1]?.includes("/commits/"))
      return { code: 0, stdout: `${o.sha ?? NEW_SHA}\n`, stderr: "" };
    if (args[0] === "pr" && args[1] === "create")
      return { code: 0, stdout: `https://github.com/x/y/pull/9\n`, stderr: "" };
    throw new Error(`unexpected ${line}`);
  };
  return { exec, calls };
};
describe("compareTags", () => {
  it("compares numbers, not strings", () => {
    expect(compareTags("v0.136.10", "v0.136.9")).toBeGreaterThan(0);
    expect(compareTags("v1.0.0", "v0.999.999")).toBeGreaterThan(0);
    expect(compareTags("v0.136.1", "v0.136.1")).toBe(0);
  });
});

describe("rewritePin", () => {
  it("moves tag and sha and keeps every other line", () => {
    expect(rewritePin(PIN, "v0.137.0", NEW_SHA)).toBe(
      `# The public open-artifacts release this repo builds on.\ntag=v0.137.0\nsha=${NEW_SHA}\n`,
    );
    const synced =
      "# c\nsha=x\ntag=v1.0.0\nlist=public:scripts/ci/private-paths.txt\n";
    expect(rewritePin(synced, "v0.137.0", NEW_SHA)).toContain(
      "list=public:scripts/ci/private-paths.txt",
    );
  });

  it("refuses a bad tag, a short sha, or a file without the lines", () => {
    expect(() => rewritePin(PIN, "main", NEW_SHA)).toThrow("isn't vX.Y.Z");
    expect(() => rewritePin(PIN, "v0.137.0", "abc")).toThrow("full sha");
    expect(() => rewritePin("tag=v1.0.0\n", "v0.137.0", NEW_SHA)).toThrow(
      "no sha=",
    );
  });

  it("applyPin writes both PUBLIC_PIN and SYNCED_FROM", () => {
    const dir = mkdtempSync(join(tmpdir(), "pin-bump-"));
    writeFileSync(join(dir, "PUBLIC_PIN"), PIN);
    writeFileSync(join(dir, "SYNCED_FROM"), `sha=${OLD_SHA}\ntag=v0.136.1\n`);
    applyPin(dir, "v0.137.0", NEW_SHA);
    for (const f of ["PUBLIC_PIN", "SYNCED_FROM"]) {
      const t = readFileSync(join(dir, f), "utf8");
      expect(t).toContain("tag=v0.137.0");
      expect(t).toContain(`sha=${NEW_SHA}`);
      expect(t).not.toContain(OLD_SHA);
    }
  });
});

describe("pin-bump.yml", () => {
  const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
  const text = readFileSync(
    join(root, ".github/workflows/pin-bump.yml"),
    "utf8",
  );
  // biome-ignore lint/suspicious/noExplicitAny: workflow YAML is untyped
  const w: any = parse(text);
  // biome-ignore lint/suspicious/noExplicitAny: workflow YAML is untyped
  type Step = any;
  const jobs = w.jobs;
  const stepsOf = (j: string): Step[] => jobs[j].steps;
  const MAIN = "github.ref == 'refs/heads/main'";
  // Direct mode's lander, split out so each workflow's group holds one kind of work.
  const landText = readFileSync(
    join(root, ".github/workflows/pin-land.yml"),
    "utf8",
  );
  // biome-ignore lint/suspicious/noExplicitAny: workflow YAML is untyped
  const lw: any = parse(landText);
  const landJobs = lw.jobs;
  const landSteps = (j: string): Step[] => landJobs[j].steps;
  const GATES = GATE_WORKFLOWS.map((f) => f.replace(/\.yml$/, ""));

  it("is event-only: by dispatch and when a pin lands on main, from main only", () => {
    // cloud #264: no schedule, no timer of any kind
    expect(Object.keys(w.on)).toEqual(["workflow_dispatch", "push"]);
    expect(w.on.schedule).toBeUndefined();
    expect(text).not.toMatch(/\bcron:/);
    // a pin PR merging, or land moving main, changes PUBLIC_PIN on main
    expect(w.on.push).toEqual({ branches: ["main"] });
    // Staging a pin never reads the release gate (only land does), so the end
    // of a release does not wake it; pin-land.yml lands the newest staged pin.
    expect(w.on.workflow_run).toBeUndefined();
    for (const j of ["prepare", "stage"]) expect(jobs[j].if).toContain(MAIN);
    // the event's fields are read only in `if`s, never in a step
    for (const j of Object.keys(jobs))
      for (const st of stepsOf(j))
        expect(JSON.stringify(st)).not.toContain("github.event");
  });

  it("pin-land.yml is event-only too: by dispatch, after CI on a staged pin and when a gate workflow ends, never on a push, from main only", () => {
    expect(Object.keys(lw.on)).toEqual(["workflow_dispatch", "workflow_run"]);
    expect(lw.on.push).toBeUndefined();
    expect(lw.on.schedule).toBeUndefined();
    expect(landText).not.toMatch(/\bcron:/);
    // no branch filter: a gate run on any branch wakes it; land's `if` takes
    // CI on pin-land/* and on main (#729: a merged port retests a red pin)
    expect(lw.on.workflow_run).toEqual({
      workflows: ["CI", ...GATES],
      types: ["completed"],
    });
    // No parked job (cloud #727): a failed release never parks the next one.
    // release-watch.yml reports a red run; this file writes no issue.
    expect(Object.keys(landJobs)).toEqual(["land"]);
    expect(landText).not.toMatch(/parked|release parked:|RECOVERY|gh issue/);
    expect(landJobs.land.outputs).toBeUndefined();
    expect(landJobs.land.if).toContain(MAIN);
    for (const j of Object.keys(landJobs))
      for (const st of landSteps(j))
        expect(JSON.stringify(st)).not.toContain("github.event");
    const ciTaken =
      "(github.event.workflow_run.name != 'CI' || startsWith(github.event.workflow_run.head_branch, 'pin-land/') || github.event.workflow_run.head_branch == 'main')";
    expect(landJobs.land.if).toContain(ciTaken);
    expect(lw.concurrency.group).toContain(ciTaken);
    expect(lw.permissions).toEqual({});
    expect(lw.concurrency["cancel-in-progress"]).toBe(false);
    // the lander is only here: pin-bump.yml never moves main
    expect(jobs.land).toBeUndefined();
    expect(text).not.toContain("PIN_LAND_APP_");
    expect(text).not.toContain("pin-bump.ts land");
    const uses = Object.values(landJobs)
      // biome-ignore lint/suspicious/noExplicitAny: workflow YAML is untyped
      .flatMap((j: any) => j.steps)
      .map((s: Step) => s.uses)
      .filter(Boolean) as string[];
    expect(uses.length).toBeGreaterThan(2);
    for (const u of uses) expect(u).toMatch(/@[0-9a-f]{40}( |$)/);
  });

  it("each gate workflow named is the workflow that file declares", () => {
    for (const f of GATE_WORKFLOWS) {
      const g = parse(
        readFileSync(join(root, ".github/workflows", f), "utf8"),
      ) as { name: string };
      expect(g.name).toBe(f.replace(/\.yml$/, ""));
    }
  });

  describe("which jobs run, by event", () => {
    const MAIN = "github.ref == 'refs/heads/main'";

    it("is prepare and stage: no PR path, no arming, no report job (one issue per failure: the watcher's)", () => {
      expect(Object.keys(jobs)).toEqual(["prepare", "stage"]);
      expect(jobs.stage.needs).toBe("prepare");
      for (const j of Object.keys(jobs)) expect(jobs[j].if).toContain(MAIN);
      // nothing to queue or arm: the staged commit is decided by CI and landed
      // by pin-land.yml
      expect(text).not.toMatch(/gh pr (create|merge|ready)/);
      expect(text).not.toContain("auto-merge");
      expect(text).not.toContain("merge_queue");
    });

    it("stages only when the plan found a newer release", () => {
      for (const st of stepsOf("stage"))
        expect(st.if ?? "steps.plan.outputs.bump == 'true'").toContain(
          "steps.plan.outputs.bump == 'true'",
        );
    });

    it("wakes pin-bump on a dispatch or a main push, and pin-land when CI or a release gate ends", () => {
      expect(Object.keys(w.on)).toEqual(["workflow_dispatch", "push"]);
      // Only a release gate gates; CI and pr-title no longer open a PR path.
      expect(lw.on.workflow_run).toEqual({
        workflows: ["CI", ...GATES],
        types: ["completed"],
      });
      expect(lw.on.workflow_run.branches).toBeUndefined();
      // the event's fields are read only in `if`s, never in a step
      for (const j of Object.keys(jobs))
        for (const st of stepsOf(j))
          expect(JSON.stringify(st)).not.toContain("github.event");
      // one group per kind of work, and a run never replaces another
      for (const j of Object.keys(landJobs))
        for (const st of landSteps(j))
          expect(JSON.stringify(st)).not.toContain("github.event");
      expect(String(w.concurrency.group)).toContain("'pin-bump'");
      expect(String(lw.concurrency.group)).toContain("'pin-land'");
      for (const c of [w.concurrency, lw.concurrency])
        expect(c["cancel-in-progress"]).toBe(false);
    });

    it("no mode switch is left in the workflow", () => {
      // PIN_BUMP_DIRECT only gates the lander now; direct is the only plan
      expect(text).not.toContain("PIN_BUMP_DIRECT");
      expect(text).not.toContain("pin-bump-arm");
      expect(text).toContain("pin-bump.ts plan-direct");
      // Nothing opens a PR, so no job asks the App for pull-request writes.
      expect(text).not.toContain("permission-pull-requests");
    });

    it("preserves public's lockfile before overlay, merges before pnpm install --lockfile-only, and verifies public importers after", () => {
      const prep = stepsOf("prepare");
      const preserveIdx = prep.findIndex((s) =>
        String(s.run ?? "").includes(
          'cp public/pnpm-lock.yaml "$RUNNER_TEMP/public-pnpm-lock.yaml"',
        ),
      );
      const overlayIdx = prep.findIndex((s) =>
        String(s.run ?? "").includes("overlay.sh"),
      );
      const regenIdx = prep.findIndex((s) =>
        String(s.run ?? "").includes("pnpm install --lockfile-only"),
      );
      expect(preserveIdx).toBeGreaterThan(-1);
      expect(overlayIdx).toBeGreaterThan(preserveIdx);
      expect(regenIdx).toBeGreaterThan(overlayIdx);
      const regenRun = String(prep[regenIdx]?.run ?? "");
      const mergePos = regenRun.indexOf("pin-bump.ts merge-lockfile");
      const installPos = regenRun.indexOf("pnpm install --lockfile-only");
      const verifyPos = regenRun.indexOf("pin-bump.ts verify-lockfile");
      expect(mergePos).toBeGreaterThan(-1);
      expect(installPos).toBeGreaterThan(mergePos);
      expect(verifyPos).toBeGreaterThan(installPos);
    });

    it("commits the pin through pin-bump.ts commit with the App token (no raw unretried git/trees call)", () => {
      const commitStep = stepsOf("stage").find((s) => s.id === "commit");
      expect(commitStep).toBeDefined();
      expect(commitStep.env.GH_TOKEN).toBe("${{ steps.app.outputs.token }}");
      expect(String(commitStep.run ?? "")).toContain(
        "scripts/ci/pin-bump.ts commit",
      );
      expect(String(commitStep.run ?? "")).toContain('>> "$GITHUB_OUTPUT"');
      expect(String(commitStep.run ?? "")).not.toContain("git/trees");
    });
  });
});

describe("planDirect", () => {
  const go = (o: Parameters<typeof world>[0], pin = PIN) => {
    const w = world(o);
    return {
      r: planDirect({ exec: w.exec, repo: REPO, publicRepo: PUB, pin }),
      w,
    };
  };

  it("bumps to the newest release and resolves its sha", () => {
    expect(go({}).r).toMatchObject({
      bump: true,
      tag: "v0.137.0",
      sha: NEW_SHA,
    });
  });

  it("an equal tag is no bump", () => {
    const { r } = go({ releases: [rel("v0.136.1"), rel("v0.136.0")] });
    expect(r).toMatchObject({ bump: false, tag: "", sha: "" });
  });

  it("reads no PR: an open or taken bump PR is ignored", () => {
    const { r, w } = go({
      open: [
        {
          number: 7,
          headRefName: branchOf("v0.137.0"),
          url: "u",
        },
      ],
    });
    expect(r).toMatchObject({ bump: true, tag: "v0.137.0" });
    expect(w.calls.some((c) => c[0] === "pr")).toBe(false);
  });

  it("a tag already staged on pin-land/<tag> is no bump; land takes it", () => {
    const { r, w } = go({ landRefs: ["refs/heads/pin-land/v0.137.0"] });
    expect(r).toMatchObject({ bump: false, tag: "" });
    expect(r.why).toContain("pin-land/v0.137.0 is already staged");
    expect(
      w.calls.some((c) =>
        c[1]?.endsWith("git/matching-refs/heads/pin-land/v0.137.0"),
      ),
    ).toBe(true);
  });

  it("a staged branch whose name only starts with the tag is not this tag", () => {
    const { r } = go({ landRefs: ["refs/heads/pin-land/v0.137.01"] });
    expect(r).toMatchObject({ bump: true, tag: "v0.137.0" });
  });

  // #643: the plan does not read the gate. It walks every run page for
  // `total_count`, and on a busy release day that read held the next pin behind
  // the previous release's deploys; `land` waits on the same gate instead.
  it("never reads the release pipeline gate (#643)", () => {
    const worlds: GateWorld[] = [
      { busy: ["release.yml"] },
      { newest: { conclusion: "failure", attempt: 1 } },
      // A gate that cannot even be read cannot stall the plan.
      { fail: true },
    ];
    for (const gate of worlds) {
      const { r, w } = go({ gate });
      expect(r, JSON.stringify(gate)).toMatchObject({
        bump: true,
        tag: "v0.137.0",
        sha: NEW_SHA,
      });
      expect(w.calls.some((c) => c[1]?.includes("/actions/"))).toBe(false);
    }
  });

  it("ignores drafts and prereleases", () => {
    const { r } = go({
      releases: [
        rel("v0.140.0", { draft: true }),
        rel("v0.139.0", { prerelease: true }),
        rel("v0.137.0"),
      ],
    });
    expect(r).toMatchObject({ bump: true, tag: "v0.137.0" });
  });

  it("throws on an API error, a bad sha, or no stable release", () => {
    expect(() => go({ failApi: "releases" })).toThrow("502");
    expect(() => go({ sha: "nope" })).toThrow("not a full sha");
    expect(() => go({ releases: [rel("v0.140.0", { draft: true })] })).toThrow(
      "no stable",
    );
  });
});

describe("direct mode: stage, landBranch, land", () => {
  const BASE = "b".repeat(40);
  const COMMIT = "c".repeat(40);
  const MAIN2 = "d".repeat(40);
  const REBUILT = "e".repeat(40);
  const TAG = "v0.137.0";
  const BRANCH = "pin-land/v0.137.0";
  const pinAt = (tag: string, sha: string) => `# pin\ntag=${tag}\nsha=${sha}\n`;
  const mod = (filename: string, status = "modified") => ({
    filename,
    status,
    sha: `${filename.length.toString(16).padStart(2, "0")}${"f".repeat(38)}`,
  });
  const REQUIRED = ["scripts", "overlay", "lint"];
  const RUN = 7;
  /** ci.yml's push run on the staged branch at its head, passed. */
  const ciRun = (o: Record<string, unknown> = {}) => ({
    id: RUN,
    path: CI_WORKFLOW,
    event: "push",
    head_branch: BRANCH,
    head_sha: COMMIT,
    status: "completed",
    conclusion: "success",
    run_attempt: 1,
    ...o,
  });
  /** A job of that run; full unless `short` (the pin-only short path ran). */
  const job = (
    name: string,
    o: { conclusion?: string; short?: boolean } = {},
  ) => ({
    name,
    status: "completed",
    conclusion: o.conclusion ?? "success",
    steps: [
      {
        name: "pin-only bot PR? (decided by the base commit's script)",
        status: "completed",
        conclusion: "success",
      },
      {
        name: PIN_ONLY_STEP,
        status: "completed",
        conclusion: o.short ? "success" : "skipped",
      },
    ],
  });
  type LandWorld = {
    parents?: string[];
    files?: { filename: string; status: string; sha: string }[];
    ahead?: number;
    pinText?: string;
    syncedText?: string;
    /** main's sha, read in turn; the last one repeats. */
    mains?: string[];
    mainPin?: string;
    moved?: { status?: string; behind_by?: number; files?: string[] };
    /** stderr of each PATCH of main in turn; "" is success. */
    patches?: string[];
    /** A lost PATCH response after the server already advanced main. */
    accepted?: boolean;
    cleanupError?: boolean;
    incompleteJobs?: boolean;
    staleJobs?: boolean;
    /** CI can change between the full job read and the write. */
    newerRuns?: ReturnType<typeof ciRun>[];
    /** stderr of the POST that creates a ref; "" is success. */
    createRef?: string;
    author?: string;
    committer?: string;
    verified?: boolean;
    required?: string[];
    /** ci.yml's runs the runs query lists. */
    runs?: ReturnType<typeof ciRun>[];
    /** the jobs of each run, by id; a run not listed has REQUIRED, all full. */
    jobs?: Record<number, ReturnType<typeof job>[]>;
    /** stderr of a failed read of ci.yml's runs, or of a run's jobs. */
    runsError?: string;
    jobsError?: string;
    refs?: string[];
    gate?: GateWorld;
    landBot?: string;
  };
  const landWorld = (o: LandWorld) => {
    const calls: { by: "read" | "write"; args: string[] }[] = [];
    const bodies: unknown[] = [];
    let reads = 0;
    let patch = 0;
    let landed = false;
    let ciReads = 0;
    const ok = (v: unknown) => ({
      code: 0,
      stdout: typeof v === "string" ? v : JSON.stringify(v),
      stderr: "",
    });
    const fail = (stderr: string) => ({ code: 1, stdout: "", stderr });
    const answer = (args: string[]) => {
      const method = args[1] === "-X" ? (args[2] ?? "") : "GET";
      const path =
        args[1] === "-X" || args[1] === "--paginate"
          ? (args[3] ?? "")
          : (args[1] ?? "");
      if (method === "PATCH" && path.endsWith("git/refs/heads/main")) {
        const err = o.patches?.[patch++] ?? "";
        landed = !err || o.accepted === true;
        return err ? fail(err) : ok({ object: { sha: "x" } });
      }
      if (method === "PATCH" || method === "DELETE") return ok("");
      const g = method === "GET" ? gateAnswer(o.gate, path) : undefined;
      if (g) return g;
      if (method === "POST" && path.endsWith("git/refs"))
        return o.createRef ? fail(o.createRef) : ok("");
      if (path.endsWith("git/matching-refs/heads/pin-land/"))
        return ok((o.refs ?? [`refs/heads/${BRANCH}`]).map((ref) => ({ ref })));
      if (path.endsWith("git/ref/heads/main")) {
        if (landed) return ok(COMMIT);
        const m = o.mains ?? [BASE];
        return ok(`${m[Math.min(reads++, m.length - 1)]}\n`);
      }
      if (path.endsWith(`git/ref/heads/${BRANCH}`))
        return landed && o.cleanupError ? fail("HTTP 404") : ok(`${COMMIT}\n`);
      if (path.endsWith(`repos/${REPO}/commits/${COMMIT}`))
        return ok({
          author: { login: o.author ?? "open-artifacts-release[bot]" },
          committer: { login: o.committer ?? "web-flow" },
          parents: (o.parents ?? [BASE]).map((sha) => ({ sha })),
          commit: {
            message: `chore(pin): bump PUBLIC_PIN to ${TAG}`,
            verification: { verified: o.verified ?? true },
          },
        });
      if (path.endsWith(`repos/${PUB}/commits/refs/tags/${TAG}`))
        return ok(`${NEW_SHA}\n`);
      if (path.endsWith(`git/commits/${COMMIT}`))
        return ok({
          sha: COMMIT,
          message: `chore(pin): bump PUBLIC_PIN to ${TAG}`,
          tree: { sha: "1".repeat(40) },
          parents: (o.parents ?? [BASE]).map((sha) => ({ sha })),
        });
      if (path.endsWith(`git/commits/${MAIN2}`))
        return ok({
          sha: MAIN2,
          message: "m",
          tree: { sha: "2".repeat(40) },
          parents: [],
        });
      if (path.endsWith(`compare/${BASE}...${COMMIT}`))
        return ok({
          status: "ahead",
          ahead_by: o.ahead ?? 1,
          behind_by: 0,
          files: o.files ?? [mod("PUBLIC_PIN"), mod("SYNCED_FROM")],
        });
      if (path.includes(`compare/${BASE}...`))
        return ok({
          status: o.moved?.status ?? "ahead",
          ahead_by: 1,
          behind_by: o.moved?.behind_by ?? 0,
          files: (o.moved?.files ?? ["apps/x/src/a.ts"]).map((f) => mod(f)),
        });
      if (path.endsWith(`contents/PUBLIC_PIN?ref=${COMMIT}`))
        return ok(o.pinText ?? pinAt(TAG, NEW_SHA));
      if (path.endsWith(`contents/SYNCED_FROM?ref=${COMMIT}`))
        return ok(o.syncedText ?? pinAt(TAG, NEW_SHA));
      if (path.includes("contents/PUBLIC_PIN?ref="))
        return ok(o.mainPin ?? PIN);
      if (path.endsWith("rules/branches/main"))
        return ok([
          {
            type: "required_status_checks",
            parameters: {
              required_status_checks: (o.required ?? REQUIRED).map(
                (context) => ({ context }),
              ),
            },
          },
        ]);
      if (path.includes("actions/workflows/ci.yml/runs?"))
        return o.runsError
          ? fail(o.runsError)
          : ok({
              workflow_runs: (ciReads++ > 0 && o.newerRuns) ||
                o.runs || [ciRun()],
            });
      const jr = /actions\/runs\/(\d+)(?:\/attempts\/(\d+))?\/jobs\?/.exec(
        path,
      );
      if (jr && o.jobsError) return fail(o.jobsError);
      if (jr) {
        const jobs = o.jobs?.[Number(jr[1])] ?? REQUIRED.map((n) => job(n));
        return ok([
          {
            total_count: jobs.length + (o.incompleteJobs ? 1 : 0),
            jobs: jobs.map((j, i) => ({
              ...j,
              id: i + 1,
              run_id: Number(jr[1]),
              run_attempt: Number(jr[2]),
              head_sha: o.staleJobs ? BASE : COMMIT,
            })),
          },
        ]);
      }
      if (path.endsWith("git/trees") || path.endsWith("git/commits")) {
        const i = args.indexOf("--input");
        bodies.push(JSON.parse(readFileSync(args[i + 1] ?? "", "utf8")));
        return ok(`${path.endsWith("git/trees") ? "3".repeat(40) : REBUILT}\n`);
      }
      throw new Error(`unexpected ${args.join(" ")}`);
    };
    const exec: Exec = (_c, args) => {
      calls.push({ by: "write", args });
      return answer(args);
    };
    const read: Exec = (_c, args) => {
      calls.push({ by: "read", args });
      return answer(args);
    };
    const one = () =>
      landBranch({
        exec,
        read,
        repo: REPO,
        publicRepo: PUB,
        branch: BRANCH,
        landBot: o.landBot,
      });
    const all = () => land({ exec, read, repo: REPO, publicRepo: PUB });
    const doStage = () =>
      stage({
        exec,
        repo: REPO,
        base: BASE,
        commit: COMMIT,
        tag: TAG,
        sha: NEW_SHA,
      });
    return { exec, read, calls, bodies, one, all, doStage };
  };
  type Calls = ReturnType<typeof landWorld>["calls"];
  const writes = (calls: Calls) =>
    calls.filter((c) => c.args[1] === "-X").map((c) => c.args);
  const mainMoves = (calls: Calls) =>
    writes(calls).filter((a) => a[3]?.endsWith("git/refs/heads/main"));

  describe("stage", () => {
    it("pushes the pin commit to pin-land/<tag> and never moves main", () => {
      const w = landWorld({});
      expect(w.doStage()).toEqual({ branch: BRANCH, sha: COMMIT });
      expect(writes(w.calls)).toEqual([
        [
          "api",
          "-X",
          "POST",
          `repos/${REPO}/git/refs`,
          "-f",
          `ref=refs/heads/${BRANCH}`,
          "-f",
          `sha=${COMMIT}`,
        ],
      ]);
      expect(landBranchOf(TAG)).toBe(BRANCH);
    });

    it("never overwrites a concurrent retest, or stages on a stale base", () => {
      const w = landWorld({
        createRef: "gh: Reference already exists (HTTP 422)",
      });
      expect(() => w.doStage()).toThrow("Reference already exists");
      expect(writes(w.calls).map((a) => a[2])).toEqual(["POST"]);
      const stale = landWorld({ mains: [MAIN2] });
      expect(() => stale.doStage()).toThrow("main moved");
      expect(writes(stale.calls)).toEqual([]);
    });

    it.each([
      [
        "a surfaces-port file",
        {
          files: [
            mod("PUBLIC_PIN"),
            mod("SYNCED_FROM"),
            mod("tests/redline/test/cases-added.ts"),
          ],
        },
        "land without a person",
      ],
      [
        "an added lockfile",
        {
          files: [
            mod("PUBLIC_PIN"),
            mod("SYNCED_FROM"),
            mod("pnpm-lock.yaml", "added"),
          ],
        },
        "is added",
      ],
      ["a parent that is not the base", { parents: [MAIN2] }, "not just"],
      ["two commits ahead", { ahead: 2 }, "not one commit ahead"],
      [
        "a PUBLIC_PIN for another tag",
        { pinText: pinAt("v0.137.1", NEW_SHA) },
        "not v0.137.0",
      ],
    ] as [string, LandWorld, string][])("refuses %s", (_n, o, msg) => {
      const w = landWorld(o);
      expect(() => w.doStage()).toThrow(msg);
      expect(writes(w.calls)).toHaveLength(0);
    });

    it("refuses arguments that are not a tag or full shas", () => {
      const { exec } = landWorld({});
      const base = {
        exec,
        repo: REPO,
        base: BASE,
        commit: COMMIT,
        tag: TAG,
        sha: NEW_SHA,
      };
      expect(() => stage({ ...base, tag: "latest" })).toThrow("vX.Y.Z");
      expect(() => stage({ ...base, commit: "abc" })).toThrow("--commit");
      expect(() => stage({ ...base, sha: "" })).toThrow("--sha");
    });
  });

  describe("landBranch", () => {
    it("green on the exact sha, main still its parent: fast-forwards main, never with force, then drops the branch", () => {
      const w = landWorld({});
      expect(w.one()).toEqual({ action: "landed", sha: COMMIT });
      expect(writes(w.calls)).toEqual([
        [
          "api",
          "-X",
          "PATCH",
          `repos/${REPO}/git/refs/heads/main`,
          "-f",
          `sha=${COMMIT}`,
          "-F",
          "force=false",
        ],
        ["api", "-X", "DELETE", `repos/${REPO}/git/refs/heads/${BRANCH}`],
      ]);
      // every read goes through the read token, every write through the App's
      for (const c of w.calls)
        expect(c.by).toBe(c.args[1] === "-X" ? "write" : "read");
      // ci.yml's push run on this branch at this sha, its jobs against main's ruleset
      const paths = w.calls.map((c) => c.args.join(" "));
      expect(
        paths.some((p) => p.includes(`repos/${REPO}/rules/branches/main`)),
      ).toBe(true);
      expect(
        paths.some((p) =>
          p.includes(
            `repos/${REPO}/actions/workflows/ci.yml/runs?event=push&branch=pin-land%2Fv0.137.0&head_sha=${COMMIT}`,
          ),
        ),
      ).toBe(true);
      expect(
        paths.some((p) =>
          p.includes(
            `repos/${REPO}/actions/runs/${RUN}/attempts/1/jobs?per_page=100`,
          ),
        ),
      ).toBe(true);
      // check names on the sha are not the evidence any more
      expect(paths.some((p) => p.includes("check-runs"))).toBe(false);
    });

    it.each([
      ["there is no CI run yet", { runs: [] }],
      ["the attempt is missing", { runs: [ciRun({ run_attempt: undefined })] }],
      [
        "the push run is still running",
        { runs: [ciRun({ status: "in_progress", conclusion: null })] },
      ],
      [
        "the only green run on the branch and sha is a PR run (#468: every check green, lint and e2e skipped)",
        { runs: [ciRun({ event: "pull_request" })] },
      ],
      [
        "the only green push run is for another branch",
        { runs: [ciRun({ head_branch: "pin-land/v0.136.9" })] },
      ],
      [
        "the only green push run is for another sha",
        { runs: [ciRun({ head_sha: MAIN2 })] },
      ],
      [
        "the only green push run is another workflow's",
        { runs: [ciRun({ path: ".github/workflows/other.yml" })] },
      ],
      [
        "a newer push run on the same sha is still running",
        {
          runs: [
            ciRun(),
            ciRun({ id: RUN + 1, status: "queued", conclusion: null }),
          ],
        },
      ],
    ] as [string, LandWorld][])(
      "waits when %s, and writes nothing",
      (_n, o) => {
        const w = landWorld(o);
        expect(w.one()).toMatchObject({ action: "waiting" });
        expect(writes(w.calls)).toHaveLength(0);
      },
    );

    it.each(["failure", "cancelled", "timed_out"])(
      "a push run that ended %s on an unmoved main throws (red, the blocker issue), and waits for main to move",
      (conclusion) => {
        const w = landWorld({ runs: [ciRun({ conclusion })] });
        expect(() => w.one()).toThrow(
          `ci.yml run ${RUN} on ${BRANCH} at ${COMMIT} is ${conclusion}`,
        );
        expect(() => w.one()).toThrow("when main moves");
        expect(() => w.one()).not.toThrow("for a person");
        expect(writes(w.calls)).toHaveLength(0);
      },
    );

    // #729: pin-land/v0.331.0 went red (a public type change needed a cloud
    // port); the port merged (cloud #737), but the red branch was never
    // retested, so the pin stayed for a person. A red branch whose main has
    // moved is rebuilt on main's head, like a green one, and CI decides again.
    it.each([
      ["a failed run", { runs: [ciRun({ conclusion: "failure" })] }],
      [
        "a required job that failed",
        {
          jobs: {
            [RUN]: [
              job("scripts"),
              job("overlay", { conclusion: "failure" }),
              job("lint"),
            ],
          },
        },
      ],
    ] as [string, Partial<LandWorld>][])(
      "%s on a moved main: rebuilt on main's head for CI, main does not move",
      (_n, o) => {
        const w = landWorld({
          ...o,
          mains: [MAIN2],
          createRef: "gh: Reference already exists (HTTP 422)",
        });
        expect(w.one()).toMatchObject({ action: "retest", sha: REBUILT });
        expect(mainMoves(w.calls)).toHaveLength(0);
        const moved = writes(w.calls).find(
          (a) => a[2] === "PATCH" && a[3]?.endsWith(BRANCH),
        );
        expect(moved).toContain(`sha=${REBUILT}`);
      },
    );

    it("a red run on a main moved under a lockfile-sensitive path drops the branch, so the next run regenerates", () => {
      const w = landWorld({
        runs: [ciRun({ conclusion: "failure" })],
        mains: [MAIN2],
        moved: { files: ["pnpm-lock.yaml"] },
      });
      expect(() => w.one()).toThrow("lockfile-sensitive");
      expect(writes(w.calls).map((a) => a[2])).toEqual(["DELETE"]);
    });

    // #739 review: only a CI verdict read in full is red. A failed read of the
    // runs or jobs is an error before any ref write, never a drop or rebuild.
    it.each([
      ["the runs read", { runsError: "gh: HTTP 403" }, ["pnpm-lock.yaml"]],
      ["the runs read", { runsError: "gh: HTTP 403" }, ["apps/x.ts"]],
      ["the jobs read", { jobsError: "gh: HTTP 403" }, ["pnpm-lock.yaml"]],
      ["the jobs read", { jobsError: "gh: HTTP 403" }, ["apps/x.ts"]],
    ] as [string, Partial<LandWorld>, string[]][])(
      "a failed %s on a moved main (%#) throws that error and writes nothing",
      (_n, o, files) => {
        const w = landWorld({ ...o, mains: [MAIN2], moved: { files } });
        expect(() => w.one()).toThrow("HTTP 403");
        expect(writes(w.calls)).toHaveLength(0);
      },
    );

    // #739 review: a required job GitHub reports with no conclusion (or not
    // completed) on a finished run is no verdict: wait and read again, never
    // drop or rebuild the staged branch.
    it.each([
      [{ status: "completed", conclusion: null }, ["pnpm-lock.yaml"]],
      [{ status: "completed", conclusion: null }, ["apps/x.ts"]],
      [{ status: "in_progress", conclusion: null }, ["pnpm-lock.yaml"]],
    ] as [Record<string, unknown>, string[]][])(
      "a required job read as %o on a moved main (%#) waits and writes nothing",
      (state, files) => {
        const w = landWorld({
          jobs: {
            [RUN]: [
              job("scripts"),
              { ...job("overlay"), ...state } as unknown as ReturnType<
                typeof job
              >,
              job("lint"),
            ],
          },
          mains: [MAIN2],
          moved: { files },
        });
        expect(w.one()).toMatchObject({ action: "waiting" });
        expect(writes(w.calls)).toHaveLength(0);
      },
    );

    it("a red run on a moved main still waits while the release gate is shut", () => {
      const w = landWorld({
        runs: [ciRun({ conclusion: "failure" })],
        mains: [MAIN2],
        gate: { busy: ["release.yml"] },
      });
      expect(w.one()).toMatchObject({ action: "waiting" });
      expect(writes(w.calls)).toHaveLength(0);
    });

    it("the newest push run on the sha decides: an older green one does not count", () => {
      const w = landWorld({
        runs: [ciRun(), ciRun({ id: RUN + 1, conclusion: "failure" })],
      });
      expect(() => w.one()).toThrow(`run ${RUN + 1}`);
      expect(writes(w.calls)).toHaveLength(0);
      const ok = landWorld({
        runs: [ciRun({ id: RUN + 1 }), ciRun({ conclusion: "failure" })],
      });
      expect(ok.one()).toEqual({ action: "landed", sha: COMMIT });
    });

    it.each([
      [
        "a required job was skipped",
        [
          job("scripts"),
          job("overlay"),
          job("lint", { conclusion: "skipped" }),
        ],
        "required job lint is skipped",
      ],
      [
        "a required job failed",
        [
          job("scripts"),
          job("overlay"),
          job("lint", { conclusion: "failure" }),
        ],
        "required job lint is failure",
      ],
      [
        "a required job took the pin-only short path",
        [job("scripts"), job("overlay"), job("lint", { short: true })],
        "job lint in ci.yml run 7",
      ],
      [
        "a job behind a required one took the pin-only short path",
        [...REQUIRED.map((n) => job(n)), job("overlay (a)", { short: true })],
        "pin-only short path",
      ],
    ] as [string, ReturnType<typeof job>[], string][])(
      "a passed run where %s throws, and moves nothing",
      (_n, jobs, msg) => {
        const w = landWorld({ jobs: { [RUN]: jobs } });
        expect(() => w.one()).toThrow(msg);
        expect(writes(w.calls)).toHaveLength(0);
      },
    );

    // #729: GitHub can report a finished job's step as status "pending" with
    // conclusion null for a while (run 47244194417: overlay-typecheck at land
    // time, later read "skipped"). Unknown is never a verdict: land waits,
    // writes nothing and logs why; once the step reads skipped, it lands.
    it("a step GitHub left pending (conclusion null) is unknown: waits, writes nothing, then lands once it reads skipped", () => {
      const pending = (name: string) =>
        ({
          ...job(name),
          steps: [
            {
              name: "pin-only bot PR? (decided by the base commit's script)",
              status: "completed",
              conclusion: "success",
            },
            { name: PIN_ONLY_STEP, status: "pending", conclusion: null },
          ],
        }) as unknown as ReturnType<typeof job>;
      const w = landWorld({
        jobs: {
          [RUN]: [
            ...REQUIRED.map((n) => (n === "overlay" ? pending(n) : job(n))),
            pending("overlay (root-0)"),
          ],
        },
        mains: [MAIN2],
        moved: { files: ["pnpm-lock.yaml"] },
      });
      expect(w.one()).toMatchObject({ action: "waiting" });
      expect(writes(w.calls)).toHaveLength(0);
      expect(landWorld({}).one()).toEqual({ action: "landed", sha: COMMIT });
    });

    it("a required job missing from the run is unknown: waits, writes nothing", () => {
      const w = landWorld({
        jobs: { [RUN]: [job("scripts"), job("overlay")] },
        mains: [MAIN2],
        moved: { files: ["pnpm-lock.yaml"] },
      });
      expect(w.one()).toMatchObject({
        action: "waiting",
        why: expect.stringContaining("required job lint is missing"),
      });
      expect(writes(w.calls)).toHaveLength(0);
    });

    it("fails closed when main's required checks cannot be read", () => {
      const w = landWorld({ required: [] });
      expect(() => w.one()).toThrow("required checks could not be read");
      expect(writes(w.calls)).toHaveLength(0);
    });

    it("ignores PR-only required checks (pr-title) in ci.yml's push run, while still requiring every CI check", () => {
      expect(PR_ONLY_REQUIRED_CHECKS).toEqual(["pr-title"]);
      const ok = landWorld({ required: [...REQUIRED, "pr-title"] });
      expect(ok.one()).toEqual({ action: "landed", sha: COMMIT });
      const onlyPr = landWorld({ required: ["pr-title"] });
      expect(() => onlyPr.one()).toThrow("required checks could not be read");
      const other = landWorld({ required: [...REQUIRED, "other-ci-job"] });
      // missing is unknown (#729): it waits, writes nothing, and never lands
      expect(other.one()).toMatchObject({
        action: "waiting",
        why: expect.stringContaining("required job other-ci-job is missing"),
      });
      expect(writes(other.calls)).toHaveLength(0);
    });

    it.each([
      ["another author", { author: "someone" }],
      ["an unverified commit", { verified: false }],
      ["another committer", { committer: "someone" }],
    ] as [string, LandWorld][])(
      "refuses %s, and leaves the branch",
      (_n, o) => {
        const w = landWorld(o);
        expect(() => w.one()).toThrow("verified commit");
        expect(writes(w.calls)).toHaveLength(0);
      },
    );

    it.each([
      [
        "a surfaces-port file (a person ports it)",
        {
          files: [
            mod("PUBLIC_PIN"),
            mod("SYNCED_FROM"),
            mod("tests/redline/live/manifest.json"),
          ],
        },
        "land without a person",
      ],
      [
        "any other path",
        { files: [mod("PUBLIC_PIN"), mod("SYNCED_FROM"), mod("apps/x/a.ts")] },
        "land without a person",
      ],
      [
        "no SYNCED_FROM change",
        { files: [mod("PUBLIC_PIN")] },
        "does not change SYNCED_FROM",
      ],
      ["two parents", { parents: [BASE, MAIN2] }, "not one"],
      [
        "a SYNCED_FROM for another sha than the public tag's",
        { syncedText: pinAt(TAG, OLD_SHA) },
        "not v0.137.0",
      ],
    ] as [string, LandWorld, string][])("refuses %s", (_n, o, msg) => {
      const w = landWorld(o);
      expect(() => w.one()).toThrow(msg);
      expect(writes(w.calls)).toHaveLength(0);
    });

    describe("the release pipeline gate (release-gate.ts gateRefusal)", () => {
      it.each([
        ["a gate workflow is busy", { busy: ["release.yml"] }],
        [
          "the newest release run failed and its rerun is still to come",
          { newest: { conclusion: "failure", attempt: 1 } },
        ],
      ] as [string, GateWorld][])(
        "waits when %s, and writes nothing",
        (_n, gate) => {
          const w = landWorld({ gate });
          const r = w.one();
          expect(r).toMatchObject({ action: "waiting" });
          expect(r.action === "waiting" && r.why).toContain("candidate open");
          expect(r).not.toHaveProperty("parked");
          expect(writes(w.calls)).toHaveLength(0);
        },
      );

      it("a moved main is not rebuilt while the gate is shut", () => {
        const w = landWorld({
          mains: [MAIN2],
          gate: { busy: ["release.yml"] },
        });
        expect(w.one()).toMatchObject({ action: "waiting" });
        expect(writes(w.calls)).toHaveLength(0);
      });

      it.each([
        [
          "prod failed on its last attempt",
          { conclusion: "failure", attempt: 2 },
        ],
        [
          "staging failed on its last attempt",
          { conclusion: "failure", attempt: 3 },
        ],
        ["green with nothing in flight", { conclusion: "success" }],
      ] as [string, Partial<ReleaseRun>][])(
        "a failed release never parks the next pin (#727): %s, it lands",
        (_n, newest) => {
          const w = landWorld({ gate: { newest } });
          expect(w.one()).toEqual({ action: "landed", sha: COMMIT });
          expect(mainMoves(w.calls)).toHaveLength(1);
          // No search for a prod deploy of main's pin.
          expect(
            w.calls.some((c) => c.args.some((a) => /status=success/.test(a))),
          ).toBe(false);
        },
      );

      it("reads the gate with the read token, on main's current pin", () => {
        const w = landWorld({});
        expect(w.one()).toMatchObject({ action: "landed" });
        const gate = w.calls.filter((c) =>
          c.args.some((a) => a.includes("/actions/workflows/")),
        );
        expect(gate.length).toBeGreaterThan(0);
        for (const c of gate) expect(c.by).toBe("read");
      });

      it("a gate that cannot be read throws, and moves nothing", () => {
        const w = landWorld({ gate: { fail: true } });
        expect(() => w.one()).toThrow("404");
        expect(writes(w.calls)).toHaveLength(0);
      });
    });

    describe("a branch the land App rebuilt", () => {
      const LAND_BOT = "oa-pin-land[bot]";
      it("its own verified commit lands", () => {
        const w = landWorld({ author: LAND_BOT, landBot: LAND_BOT });
        expect(w.one()).toEqual({ action: "landed", sha: COMMIT });
      });

      it.each([
        ["no land bot is named", { author: LAND_BOT }],
        [
          "the land bot is another",
          { author: LAND_BOT, landBot: "other[bot]" },
        ],
        [
          "it is unverified",
          { author: LAND_BOT, landBot: LAND_BOT, verified: false },
        ],
        [
          "another committer",
          { author: LAND_BOT, landBot: LAND_BOT, committer: "someone" },
        ],
        ["the land bot is not a bot login", { author: "x", landBot: "x" }],
      ] as [string, LandWorld][])("refuses it when %s", (_n, o) => {
        const w = landWorld(o);
        expect(() => w.one()).toThrow("verified commit");
        expect(writes(w.calls)).toHaveLength(0);
      });
    });

    it("main already at this pin or newer: drops the branch, moves nothing", () => {
      for (const mainPin of [pinAt(TAG, NEW_SHA), pinAt("v0.138.0", NEW_SHA)]) {
        const w = landWorld({ mainPin });
        expect(w.one()).toMatchObject({ action: "already" });
        expect(writes(w.calls).map((a) => a[2])).toEqual(["DELETE"]);
      }
    });

    it("a main moved on unrelated paths: the same blobs on main's head go back to the branch for CI, main does not move", () => {
      const files = [
        mod("PUBLIC_PIN"),
        mod("SYNCED_FROM"),
        mod("pnpm-lock.yaml"),
      ];
      const w = landWorld({
        mains: [MAIN2],
        files,
        createRef: "gh: Reference already exists (HTTP 422)",
      });
      expect(w.one()).toMatchObject({ action: "retest", sha: REBUILT });
      expect(w.bodies[0]).toEqual({
        base_tree: "2".repeat(40),
        tree: files.map((f) => ({
          path: f.filename,
          mode: "100644",
          type: "blob",
          sha: f.sha,
        })),
      });
      expect(w.bodies[1]).toEqual({
        message: `chore(pin): bump PUBLIC_PIN to ${TAG}`,
        tree: "3".repeat(40),
        parents: [MAIN2],
      });
      expect(mainMoves(w.calls)).toHaveLength(0);
      const moved = writes(w.calls).find(
        (a) => a[2] === "PATCH" && a[3]?.endsWith(BRANCH),
      );
      expect(moved).toContain(`sha=${REBUILT}`);
    });

    it.each([
      "package.json",
      "packages/provision/package.json",
      "pnpm-lock.yaml",
      "SYNCED_FROM",
      "private-paths.txt",
      "tests/redline/package.json",
    ])(
      "a main moved under %s: drops the branch and throws, so the next run regenerates",
      (f) => {
        const w = landWorld({ mains: [MAIN2], moved: { files: [f] } });
        expect(() => w.one()).toThrow("lockfile-sensitive");
        expect(writes(w.calls).map((a) => a[2])).toEqual(["DELETE"]);
      },
    );

    it("a main that is not ahead of the parent is refused", () => {
      const w = landWorld({
        mains: [MAIN2],
        moved: { status: "diverged", behind_by: 1 },
      });
      expect(() => w.one()).toThrow("not ahead");
      expect(mainMoves(w.calls)).toHaveLength(0);
    });

    const NFF = "gh: Update is not a fast forward (HTTP 422)";

    it("a lost race to main rebuilds on the new main for CI, and lands nothing untested", () => {
      const w = landWorld({
        mains: [BASE, BASE, MAIN2],
        patches: [NFF],
        createRef: "gh: Reference already exists (HTTP 422)",
      });
      expect(w.one()).toMatchObject({ action: "retest", sha: REBUILT });
      expect(mainMoves(w.calls)).toHaveLength(1);
    });

    it("any other refusal of the main update throws", () => {
      const w = landWorld({
        patches: ["gh: Repository rule violations found (HTTP 422)"],
      });
      expect(() => w.one()).toThrow("rule violations");
      expect(writes(w.calls)).toHaveLength(1);
    });

    it("reads back an accepted update after a lost response and never patches twice", () => {
      const w = landWorld({ patches: ["HTTP 502"], accepted: true });
      expect(w.one()).toEqual({ action: "landed", sha: COMMIT });
      expect(mainMoves(w.calls)).toHaveLength(1);
    });

    it("keeps a verified landing even if the staged branch disappeared during cleanup", () => {
      const w = landWorld({ cleanupError: true });
      expect(w.one()).toEqual({ action: "landed", sha: COMMIT });
      expect(writes(w.calls)).toHaveLength(1);
    });

    it("refuses partial job pages and green jobs from another head", () => {
      for (const opts of [{ incompleteJobs: true }, { staleJobs: true }]) {
        const w = landWorld(opts);
        expect(() => w.one()).toThrow("incomplete or mismatched");
        expect(writes(w.calls)).toHaveLength(0);
      }
    });

    it("does not repeat an ambiguous write when main is unchanged", () => {
      const w = landWorld({ patches: ["HTTP 502"] });
      expect(() => w.one()).toThrow("502");
      expect(mainMoves(w.calls)).toHaveLength(1);
    });

    it("holds if a rerun or a new push starts before the write", () => {
      for (const newer of [ciRun({ run_attempt: 2 }), ciRun({ id: 8 })]) {
        const w = landWorld({ newerRuns: [newer] });
        expect(w.one().action).toBe("waiting");
        expect(writes(w.calls)).toEqual([]);
      }
    });

    it("will not land a pin superseded during the job read", () => {
      const w = landWorld({
        refs: [`refs/heads/${BRANCH}`, "refs/heads/pin-land/v0.137.1"],
      });
      expect(w.one().action).toBe("waiting");
      expect(writes(w.calls)).toEqual([]);
    });

    it("detects movement before the write and again while rebuilding", () => {
      const w = landWorld({ mains: [BASE, MAIN2, "f".repeat(40)] });
      expect(w.one()).toMatchObject({
        action: "waiting",
        why: expect.stringContaining("during rebuild"),
      });
      expect(writes(w.calls)).toEqual([]);
    });

    it("refuses a branch that is not pin-land/vX.Y.Z", () => {
      const { exec, read } = landWorld({});
      expect(() =>
        landBranch({
          exec,
          read,
          repo: REPO,
          publicRepo: PUB,
          branch: "pin-land/x",
        }),
      ).toThrow("not pin-land/vX.Y.Z");
    });
  });

  describe("land", () => {
    it("takes every staged branch, and reports one's error without skipping the rest", () => {
      const w = landWorld({
        refs: [`refs/heads/pin-land/nope`, `refs/heads/${BRANCH}`],
      });
      const r = w.all();
      expect(r).toHaveLength(2);
      expect(r[0]).toMatchObject({ branch: "pin-land/nope" });
      expect(r[0]?.error).toContain("not pin-land/vX.Y.Z");
      expect(r[1]).toEqual({
        branch: BRANCH,
        result: { action: "landed", sha: COMMIT },
      });
    });

    it("with three pins staged, only the newest is landed; the others are dropped and nothing is red (#727)", () => {
      const older = ["pin-land/v0.136.10", "pin-land/v0.136.9"];
      const w = landWorld({
        refs: [...older, BRANCH].map((b) => `refs/heads/${b}`),
      });
      const r = w.all();
      expect(r).toEqual([
        {
          branch: older[0],
          result: { action: "dropped", why: `superseded by ${TAG}` },
        },
        {
          branch: older[1],
          result: { action: "dropped", why: `superseded by ${TAG}` },
        },
        { branch: BRANCH, result: { action: "landed", sha: COMMIT } },
      ]);
      expect(r.some((x) => x.error)).toBe(false);
      const deletes = writes(w.calls).filter((a) => a[2] === "DELETE");
      expect(deletes.map((a) => a[3])).toEqual(
        [...older, BRANCH].map((b) => `repos/${REPO}/git/refs/heads/${b}`),
      );
      // The older pins are never read, rebuilt or landed.
      for (const b of older)
        expect(
          w.calls.some((c) =>
            c.args.some((a) => a.endsWith(`git/ref/heads/${b}`)),
          ),
        ).toBe(false);
      expect(mainMoves(w.calls)).toHaveLength(1);
    });

    it("with three pins staged on a moved main, only the newest is rebuilt", () => {
      const older = ["pin-land/v0.136.10", "pin-land/v0.136.9"];
      const w = landWorld({
        mains: [MAIN2],
        refs: [BRANCH, ...older].map((b) => `refs/heads/${b}`),
      });
      const r = w.all();
      expect(r.filter((x) => x.result?.action === "dropped")).toHaveLength(2);
      expect(r.find((x) => x.branch === BRANCH)?.result).toMatchObject({
        action: "retest",
        sha: REBUILT,
      });
      expect(r.some((x) => x.error)).toBe(false);
      expect(
        w.bodies.filter((b) => (b as { base_tree?: unknown }).base_tree),
      ).toHaveLength(1);
    });

    it("fetches attempt-specific jobs matching run_attempt so recorded ciRunAttempt never diverges from jobs", () => {
      const captured: unknown[] = [];
      const w = landWorld({
        runs: [
          ciRun({
            run_attempt: 2,
            html_url: `https://github.com/${REPO}/actions/runs/${RUN}`,
          }),
        ],
        jobs: {
          [RUN]: [
            job("scripts"),
            job("overlay", { conclusion: "failure" }),
            job("lint"),
          ],
        },
      });
      expect(() =>
        landBranch({
          exec: w.exec,
          read: w.read,
          repo: REPO,
          publicRepo: PUB,
          branch: BRANCH,
          onTriageContext: (ctx) => captured.push(ctx),
        }),
      ).toThrow("required job overlay is failure");
      const paths = w.calls.map((c) => c.args.join(" "));
      expect(
        paths.some((p) =>
          p.includes(
            `repos/${REPO}/actions/runs/${RUN}/attempts/2/jobs?per_page=100`,
          ),
        ),
      ).toBe(true);
      expect(paths.some((p) => p.includes("filter=latest"))).toBe(false);
      expect(captured.at(-1)).toEqual({
        branch: BRANCH,
        base: BASE,
        publicTag: TAG,
        publicSha: NEW_SHA,
        stagedSha: COMMIT,
        branchHeadSha: COMMIT,
        ciRunId: RUN,
        ciRunAttempt: 2,
        ciRunUrl: `https://github.com/${REPO}/actions/runs/${RUN}/attempts/2`,
      });
    });

    it.each([
      ["landed", {}, BASE, COMMIT],
      [
        "retest",
        { mains: [MAIN2], runs: [ciRun({ conclusion: "failure" })] },
        MAIN2,
        REBUILT,
      ],
      ["waiting", { runs: [] }, BASE, COMMIT],
      ["failed", { runs: [ciRun({ conclusion: "failure" })] }, BASE, COMMIT],
    ] as [string, LandWorld, string, string][])(
      "preserves %s with the actual staged SHA and base",
      (action, opts, base, stagedSha) => {
        const w = landWorld(opts);
        const captured: PinLandTriageContext[] = [];
        land({
          exec: w.exec,
          read: w.read,
          repo: REPO,
          publicRepo: PUB,
          onTriageContext: (ctx) => captured.push(ctx),
        });
        expect(captured).toHaveLength(1);
        expect(captured[0]).toMatchObject({
          action,
          publicTag: TAG,
          publicSha: NEW_SHA,
          base,
          stagedSha,
          branchHeadSha: COMMIT,
        });
        const summary = landSummary(captured[0]);
        for (const value of [action, TAG, NEW_SHA, base, stagedSha])
          expect(summary).toContain(value);
        if (action === "retest") expect(summary).toContain(COMMIT);
        if (["retest", "failed"].includes(action)) {
          const url = `https://github.com/${REPO}/actions/runs/${RUN}/attempts/1`;
          expect(captured[0].ciRunUrl).toBe(url);
          expect(summary).toContain(url);
        }
      },
    );

    it("nothing staged is nothing to do", () => {
      const w = landWorld({ refs: [] });
      expect(w.all()).toEqual([]);
      expect(writes(w.calls)).toHaveLength(0);
    });

    it.each(["idle", "failed"])(
      "writes matching %s facts from the CLI even on an early exit",
      (action) => {
        const dir = mkdtempSync(join(tmpdir(), "pin-lander-output-"));
        try {
          const summary = join(dir, "summary.md");
          const triage = join(dir, "pin-land-triage.json");
          writeFileSync(join(dir, "gh"), "#!/bin/sh\necho '[]'\n", {
            mode: 0o755,
          });
          const result = spawnSync(
            process.execPath,
            [
              "--experimental-strip-types",
              join(dirname(fileURLToPath(import.meta.url)), "pin-bump.ts"),
              "land",
              "--repo",
              REPO,
            ],
            {
              env: {
                PATH: dir,
                READ_TOKEN: action === "failed" ? "" : "test-token",
                PIN_LAND_RUN_ATTEMPT: "3",
                PIN_LAND_TRIAGE_OUT: triage,
                GITHUB_STEP_SUMMARY: summary,
              },
            },
          );
          expect(result.status).toBe(action === "failed" ? 1 : 0);
          const context = JSON.parse(readFileSync(triage, "utf8"));
          expect(context).toEqual({ action, runAttempt: 3 });
          expect(readFileSync(summary, "utf8")).toEqual(landSummary(context));
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      },
    );

    it("keeps the successful outcome distinct from a malformed ref error", () => {
      const captured: unknown[] = [];
      const w = landWorld({
        refs: [`refs/heads/pin-land/nope`, `refs/heads/${BRANCH}`],
      });
      const r = land({
        exec: w.exec,
        read: w.read,
        repo: REPO,
        publicRepo: PUB,
        onTriageContext: (ctx) => captured.push(ctx),
      });
      expect(r).toHaveLength(2);
      expect(r[0]?.error).toContain("not pin-land/vX.Y.Z");
      expect(r[1]).toEqual({
        branch: BRANCH,
        result: { action: "landed", sha: COMMIT },
      });
      expect(captured).toEqual([
        {
          branch: BRANCH,
          branchHeadSha: COMMIT,
          base: BASE,
          publicTag: TAG,
          publicSha: NEW_SHA,
          stagedSha: COMMIT,
          action: "landed",
        },
      ]);
    });

    it("emits triage context when the staged branch itself fails", () => {
      const captured: unknown[] = [];
      const w = landWorld({
        refs: [`refs/heads/pin-land/nope`, `refs/heads/${BRANCH}`],
        runs: [
          ciRun({
            conclusion: "failure",
            run_attempt: 1,
            html_url: `https://github.com/${REPO}/actions/runs/${RUN}`,
          }),
        ],
      });
      const r = land({
        exec: w.exec,
        read: w.read,
        repo: REPO,
        publicRepo: PUB,
        onTriageContext: (ctx) => captured.push(ctx),
      });
      expect(r[0]?.error).toContain("not pin-land/vX.Y.Z");
      expect(r[1]?.error).toContain("is failure");
      expect(captured).toEqual([
        {
          branch: BRANCH,
          branchHeadSha: COMMIT,
          ciRunId: RUN,
          ciRunAttempt: 1,
          action: "failed",
          base: BASE,
          publicTag: TAG,
          publicSha: NEW_SHA,
          stagedSha: COMMIT,
          ciRunUrl: `https://github.com/${REPO}/actions/runs/${RUN}/attempts/1`,
        },
      ]);
    });
  });

  it("lands only the files a pin-only bump may touch", () => {
    expect(DIRECT_FILES).toEqual(GATE_PIN_FILES);
  });
});

describe("lockfileSensitive", () => {
  it("names the install inputs and the pin, and nothing else", () => {
    for (const p of [
      "package.json",
      "apps/scheduler/package.json",
      "tests/redline/package.json",
      ".nvmrc",
      ".pnpmfile.cjs",
      "PUBLIC_PIN",
      "private-paths.txt",
      "scripts/overlay.sh",
    ])
      expect(lockfileSensitive(p)).toBe(true);
    for (const p of [
      "apps/scheduler/src/fleet.ts",
      "tests/redline/live/manifest.json",
      "tests/redline/src/surfaces.ts",
      "README.md",
      ".github/workflows/ci.yml",
      "scripts/ci/private-paths.txt.bak",
    ])
      expect(lockfileSensitive(p)).toBe(false);
  });
});

describe("lockfile seeding and verification (mergeLockfiles / verifyMergedLockfile)", () => {
  const PRIVATE_PATHS = parsePrivatePaths(`
    # comment line
    apps/admin/
    packages/provision   # trailing comment
    tests/redline
  `);

  it("parsePrivatePaths and isPrivatePath match exact paths and subpaths only", () => {
    expect(PRIVATE_PATHS).toEqual([
      "apps/admin",
      "packages/provision",
      "tests/redline",
    ]);
    expect(isPrivatePath("apps/admin", PRIVATE_PATHS)).toBe(true);
    expect(isPrivatePath("apps/admin/sub", PRIVATE_PATHS)).toBe(true);
    expect(isPrivatePath("apps/admin-v2", PRIVATE_PATHS)).toBe(false);
    expect(isPrivatePath("apps/server", PRIVATE_PATHS)).toBe(false);
    expect(isPrivatePath(".", PRIVATE_PATHS)).toBe(false);
  });

  const PUBLIC_LOCK = [
    "lockfileVersion: '9.0'",
    "",
    "settings:",
    "  autoInstallPeers: true",
    "  excludeLinksFromLockfile: false",
    "",
    "overrides:",
    "  foo: 2.0.0",
    "",
    "importers:",
    "",
    "  .:",
    "    devDependencies:",
    "      vitest:",
    "        specifier: ^4.1.12",
    "        version: 4.1.12",
    "",
    "  apps/server:",
    "    devDependencies:",
    "      '@cloudflare/vitest-plugin':",
    "        specifier: ^1.4.11",
    "        version: 1.4.11(vitest@4.1.12)",
    "",
    "  packages/new-public: {}",
    "",
    "packages:",
    "",
    "  '@cloudflare/vitest-plugin@1.4.11':",
    "    resolution: {integrity: sha512-NEW==}",
    "",
    "  'shared-pkg@1.0.0':",
    "    resolution: {integrity: sha512-PUB-WINS==}",
    "",
    "snapshots:",
    "",
    "  '@cloudflare/vitest-plugin@1.4.11(vitest@4.1.12)': {}",
    "",
    "  'shared-pkg@1.0.0':",
    "    dependencies:",
    "      from-public: 1.0.0",
    "",
  ].join("\n");

  const PRIVATE_LOCK = [
    "lockfileVersion: '9.0'",
    "",
    "settings:",
    "  autoInstallPeers: false",
    "",
    "importers:",
    "",
    "  .:",
    "    devDependencies:",
    "      vitest:",
    "        specifier: ^4.1.12",
    "        version: 4.1.12",
    "",
    "  apps/admin:",
    "    dependencies:",
    "      priv-only:",
    "        specifier: ^2.3.4",
    "        version: 2.3.4",
    "",
    "  apps/server:",
    "    devDependencies:",
    "      '@cloudflare/vitest-plugin':",
    "        specifier: ^1.4.4",
    "        version: 1.4.4(vitest@4.1.12)",
    "",
    "  packages/removed-public:",
    "    dependencies:",
    "      gone:",
    "        specifier: 1.0.0",
    "        version: 1.0.0",
    "",
    "packages:",
    "",
    "  '@cloudflare/vitest-plugin@1.4.4':",
    "    resolution: {integrity: sha512-OLD==}",
    "",
    "  'priv-only@2.3.4':",
    "    resolution: {integrity: sha512-PRIV==}",
    "",
    "  'shared-pkg@1.0.0':",
    "    resolution: {integrity: sha512-PRIV-STALE==}",
    "",
    "snapshots:",
    "",
    "  'priv-only@2.3.4': {}",
    "",
    "  'shared-pkg@1.0.0':",
    "    dependencies:",
    "      from-private: 0.1.0",
    "",
  ].join("\n");

  it("keeps public non-private importers, top-level sections, and resolutions while preserving private importers and private-only packages", () => {
    const merged = mergeLockfiles({
      publicLock: PUBLIC_LOCK,
      privateLock: PRIVATE_LOCK,
      privatePaths: PRIVATE_PATHS,
    });
    const parsed = parse(merged) as {
      settings: Record<string, unknown>;
      overrides: Record<string, unknown>;
      importers: Record<string, unknown>;
      packages: Record<string, { resolution: { integrity: string } }>;
      snapshots: Record<string, unknown>;
    };
    // Public settings & overrides win
    expect(parsed.settings).toEqual({
      autoInstallPeers: true,
      excludeLinksFromLockfile: false,
    });
    expect(parsed.overrides).toEqual({ foo: "2.0.0" });

    // Non-private importers come from public (bumped apps/server, added new-public, dropped removed-public)
    expect(Object.keys(parsed.importers).sort()).toEqual([
      ".",
      "apps/admin",
      "apps/server",
      "packages/new-public",
    ]);
    expect(parsed.importers["apps/server"]).toEqual({
      devDependencies: {
        "@cloudflare/vitest-plugin": {
          specifier: "^1.4.11",
          version: "1.4.11(vitest@4.1.12)",
        },
      },
    });
    // Private importer kept verbatim from private lockfile
    expect(parsed.importers["apps/admin"]).toEqual({
      dependencies: {
        "priv-only": { specifier: "^2.3.4", version: "2.3.4" },
      },
    });
    // Packages & snapshots: public wins on collision, private-only entries retained
    expect(parsed.packages["shared-pkg@1.0.0"]?.resolution.integrity).toBe(
      "sha512-PUB-WINS==",
    );
    expect(parsed.packages["@cloudflare/vitest-plugin@1.4.11"]).toBeDefined();
    expect(parsed.packages["priv-only@2.3.4"]).toBeDefined();
    expect(parsed.snapshots["shared-pkg@1.0.0"]).toEqual({
      dependencies: { "from-public": "1.0.0" },
    });
    expect(parsed.snapshots["priv-only@2.3.4"]).toEqual({});

    expect(
      verifyMergedLockfile({
        publicLock: PUBLIC_LOCK,
        mergedLock: merged,
        privatePaths: PRIVATE_PATHS,
      }),
    ).toEqual([]);
  });

  it("handles pre-split public lockfiles (private importer in both takes private's), quoted keys with colons, CRLF, and missing public packages/snapshots", () => {
    const pubLock = [
      "lockfileVersion: '9.0'",
      "",
      "importers:",
      "",
      "  .: {}",
      "",
      "  apps/admin:",
      "    dependencies:",
      "      stale-from-public:",
      "        specifier: 0.0.1",
      "        version: 0.0.1",
      "",
    ].join("\r\n");
    const privLock = [
      "lockfileVersion: '9.0'",
      "",
      "importers:",
      "",
      "  .: {}",
      "",
      "  apps/admin:",
      "    dependencies:",
      "      cloud-dep:",
      "        specifier: ^1.0.0",
      "        version: 1.0.0",
      "",
      "packages:",
      "",
      "  'pkg@https://example.com/a.tgz':",
      "    resolution: {tarball: https://example.com/a.tgz}",
      "",
      '  "double-quoted@1.0.0":',
      "    resolution: {integrity: sha512-DQ==}",
      "",
      "snapshots:",
      "",
      "  'pkg@https://example.com/a.tgz': {}",
      "",
    ].join("\r\n");
    const merged = mergeLockfiles({
      publicLock: pubLock,
      privateLock: privLock,
      privatePaths: PRIVATE_PATHS,
    });
    const parsed = parse(merged) as {
      importers: Record<string, unknown>;
      packages: Record<string, unknown>;
      snapshots: Record<string, unknown>;
    };
    expect(parsed.importers["apps/admin"]).toEqual({
      dependencies: {
        "cloud-dep": { specifier: "^1.0.0", version: "1.0.0" },
      },
    });
    expect(parsed.packages["pkg@https://example.com/a.tgz"]).toBeDefined();
    expect(parsed.packages["double-quoted@1.0.0"]).toBeDefined();
    expect(parsed.snapshots["pkg@https://example.com/a.tgz"]).toEqual({});
    expect(
      verifyMergedLockfile({
        publicLock: pubLock,
        mergedLock: merged,
        privatePaths: PRIVATE_PATHS,
      }),
    ).toEqual([]);
  });

  it("verifyMergedLockfile reports drifted, missing, or extra non-private importers", () => {
    const baseMerged = mergeLockfiles({
      publicLock: PUBLIC_LOCK,
      privateLock: PRIVATE_LOCK,
      privatePaths: PRIVATE_PATHS,
    });
    const drifted = baseMerged.replace(
      "version: 1.4.11(vitest@4.1.12)",
      "version: 1.11.1(vitest@4.1.12)",
    );
    expect(
      verifyMergedLockfile({
        publicLock: PUBLIC_LOCK,
        mergedLock: drifted,
        privatePaths: PRIVATE_PATHS,
      }),
    ).toEqual(["importers:apps/server"]);

    const extraPublic = baseMerged.replace(
      "  packages/new-public: {}",
      "  packages/new-public: {}\n\n  packages/unexpected: {}",
    );
    expect(
      verifyMergedLockfile({
        publicLock: PUBLIC_LOCK,
        mergedLock: extraPublic,
        privatePaths: PRIVATE_PATHS,
      }),
    ).toEqual(["importers:packages/unexpected"]);
  });

  it("verifyMergedLockfile catches transitive snapshot drift, package integrity drift, and settings/overrides/catalogs drift", () => {
    const baseMerged = mergeLockfiles({
      publicLock: PUBLIC_LOCK,
      privateLock: PRIVATE_LOCK,
      privatePaths: PRIVATE_PATHS,
    });

    // Transitive snapshot dependency drift
    const snapshotDrift = baseMerged.replace(
      "from-public: 1.0.0",
      "from-public: 1.0.1",
    );
    expect(
      verifyMergedLockfile({
        publicLock: PUBLIC_LOCK,
        mergedLock: snapshotDrift,
        privatePaths: PRIVATE_PATHS,
      }),
    ).toEqual(["snapshots:shared-pkg@1.0.0"]);

    // Missing public snapshot entry
    const missingSnapshot = baseMerged.replace(
      "  '@cloudflare/vitest-plugin@1.4.11(vitest@4.1.12)': {}\n\n",
      "",
    );
    expect(
      verifyMergedLockfile({
        publicLock: PUBLIC_LOCK,
        mergedLock: missingSnapshot,
        privatePaths: PRIVATE_PATHS,
      }),
    ).toEqual(["snapshots:@cloudflare/vitest-plugin@1.4.11(vitest@4.1.12)"]);

    // Package integrity/resolution drift
    const pkgDrift = baseMerged.replace(
      "resolution: {integrity: sha512-PUB-WINS==}",
      "resolution: {integrity: sha512-TAMPERED==}",
    );
    expect(
      verifyMergedLockfile({
        publicLock: PUBLIC_LOCK,
        mergedLock: pkgDrift,
        privatePaths: PRIVATE_PATHS,
      }),
    ).toEqual(["packages:shared-pkg@1.0.0"]);

    // Missing public package entry
    const missingPkg = baseMerged.replace(
      "  '@cloudflare/vitest-plugin@1.4.11':\n    resolution: {integrity: sha512-NEW==}\n\n",
      "",
    );
    expect(
      verifyMergedLockfile({
        publicLock: PUBLIC_LOCK,
        mergedLock: missingPkg,
        privatePaths: PRIVATE_PATHS,
      }),
    ).toEqual(["packages:@cloudflare/vitest-plugin@1.4.11"]);

    // Settings drift
    const settingsDrift = baseMerged.replace(
      "autoInstallPeers: true",
      "autoInstallPeers: false",
    );
    expect(
      verifyMergedLockfile({
        publicLock: PUBLIC_LOCK,
        mergedLock: settingsDrift,
        privatePaths: PRIVATE_PATHS,
      }),
    ).toEqual(["section:settings"]);

    // Overrides drift
    const overridesDrift = baseMerged.replace("foo: 2.0.0", "foo: 3.0.0");
    expect(
      verifyMergedLockfile({
        publicLock: PUBLIC_LOCK,
        mergedLock: overridesDrift,
        privatePaths: PRIVATE_PATHS,
      }),
    ).toEqual(["section:overrides"]);

    // Unexpected extra top-level section (e.g. catalogs added only in merged)
    const extraCatalogs = baseMerged.replace(
      "importers:",
      "catalogs:\n  default:\n    react: ^19.0.0\n\nimporters:",
    );
    expect(
      verifyMergedLockfile({
        publicLock: PUBLIC_LOCK,
        mergedLock: extraCatalogs,
        privatePaths: PRIVATE_PATHS,
      }),
    ).toEqual(["section:catalogs"]);

    // Public catalogs section drifted in merged
    const pubWithCatalogs = PUBLIC_LOCK.replace(
      "overrides:",
      "catalogs:\n  default:\n    react: ^19.3.1\n\noverrides:",
    );
    const mergedWithCatalogs = mergeLockfiles({
      publicLock: pubWithCatalogs,
      privateLock: PRIVATE_LOCK,
      privatePaths: PRIVATE_PATHS,
    });
    expect(
      verifyMergedLockfile({
        publicLock: pubWithCatalogs,
        mergedLock: mergedWithCatalogs,
        privatePaths: PRIVATE_PATHS,
      }),
    ).toEqual([]);
    expect(
      verifyMergedLockfile({
        publicLock: pubWithCatalogs,
        mergedLock: mergedWithCatalogs.replace(
          "react: ^19.3.1",
          "react: ^19.4.0",
        ),
        privatePaths: PRIVATE_PATHS,
      }),
    ).toEqual(["section:catalogs"]);
  });

  it("refuses non-empty inline YAML flow maps on importers/packages/snapshots instead of silently dropping entries", () => {
    const inlineSnapshots = [
      "lockfileVersion: '9.0'",
      "",
      "importers:",
      "  .: {}",
      "",
      "packages: {}",
      "",
      "snapshots: {a@1.0.0: {}}",
      "",
    ].join("\n");
    expect(() =>
      mergeLockfiles({
        publicLock: inlineSnapshots,
        privateLock: PRIVATE_LOCK,
        privatePaths: PRIVATE_PATHS,
      }),
    ).toThrow("unsupported inline value in snapshots section");
    expect(() =>
      verifyMergedLockfile({
        publicLock: inlineSnapshots,
        mergedLock: PUBLIC_LOCK,
        privatePaths: PRIVATE_PATHS,
      }),
    ).toThrow("unsupported inline value in snapshots section");

    const inlinePackages = [
      "lockfileVersion: '9.0'",
      "",
      "importers:",
      "  .: {}",
      "",
      "packages: {a@1.0.0: {resolution: {integrity: sha512-x}}}",
      "",
      "snapshots: {}",
      "",
    ].join("\n");
    expect(() =>
      mergeLockfiles({
        publicLock: inlinePackages,
        privateLock: PRIVATE_LOCK,
        privatePaths: PRIVATE_PATHS,
      }),
    ).toThrow("unsupported inline value in packages section");

    const inlineImporters = [
      "lockfileVersion: '9.0'",
      "",
      "importers: {.: {}}",
      "",
    ].join("\n");
    expect(() =>
      mergeLockfiles({
        publicLock: inlineImporters,
        privateLock: PRIVATE_LOCK,
        privatePaths: PRIVATE_PATHS,
      }),
    ).toThrow("unsupported inline value in importers section");

    // Empty inline flow maps `{}` are still accepted cleanly.
    const emptyMaps = [
      "lockfileVersion: '9.0'",
      "",
      "importers:",
      "  .: {}",
      "",
      "packages: {}",
      "",
      "snapshots: { }",
      "",
    ].join("\n");
    const merged = mergeLockfiles({
      publicLock: emptyMaps,
      privateLock: PRIVATE_LOCK,
      privatePaths: PRIVATE_PATHS,
    });
    expect(
      verifyMergedLockfile({
        publicLock: emptyMaps,
        mergedLock: merged,
        privatePaths: PRIVATE_PATHS,
      }),
    ).toEqual([]);
  });

  it("decodes YAML double-quoted scalar escapes (including \\x2e) and treats equivalent key quoting as identical", () => {
    expect(parseLockfileMapKey('  "\\x2e":')).toBe(".");
    expect(parseLockfileMapKey('  "\\x2e": {}')).toBe(".");
    expect(parseLockfileMapKey('  "\\u002e":')).toBe(".");
    expect(parseLockfileMapKey('  "\\U0000002e":')).toBe(".");
    expect(parseLockfileMapKey('  "\\U0001f600": {}')).toBe("😀");
    expect(parseLockfileMapKey('  "a\\"b\\\\c\\nd\\te\\/f\\ g":')).toBe(
      'a"b\\c\nd\te/f g',
    );
    expect(parseLockfileMapKey("  '.': {}")).toBe(".");
    expect(parseLockfileMapKey("  .: {}")).toBe(".");
    expect(parseLockfileMapKey("  'it''s': {}")).toBe("it's");
    expect(() => parseLockfileMapKey('  "\\x2g":')).toThrow(
      "invalid \\x escape",
    );
    expect(() => parseLockfileMapKey('  "\\U00110000":')).toThrow(
      "out-of-range Unicode escape",
    );
    expect(() => parseLockfileMapKey('  "\\q":')).toThrow("unknown escape");

    const baseMerged = mergeLockfiles({
      publicLock: PUBLIC_LOCK,
      privateLock: PRIVATE_LOCK,
      privatePaths: PRIVATE_PATHS,
    });

    // Equivalent quoting across importers, packages, and snapshots causes zero drift:
    // `.` vs `'.'` vs `"\x2e"`, `'shared-pkg@1.0.0'` vs `"shared-pkg@1.0.0"` vs `shared-pkg@1.0.0`
    const requotedMerged = baseMerged
      .replace("  .:", "  '.':")
      .replace("  packages/new-public: {}", "  'packages/new-public': {}")
      .replace(
        "  'shared-pkg@1.0.0':\n    resolution:",
        '  "shared-pkg@1.0.0":\n    resolution:',
      )
      .replace(
        "  'shared-pkg@1.0.0':\n    dependencies:",
        "  shared-pkg@1.0.0:\n    dependencies:",
      );
    expect(
      verifyMergedLockfile({
        publicLock: PUBLIC_LOCK,
        mergedLock: requotedMerged,
        privatePaths: PRIVATE_PATHS,
      }),
    ).toEqual([]);

    // Public using hex-2E double-quoted key `"\x2e"` matches plain `.` in merged without throwing or false drift
    const hexDotPublic = PUBLIC_LOCK.replace("  .:", '  "\\x2e":');
    const mergedFromHexDot = mergeLockfiles({
      publicLock: hexDotPublic,
      privateLock: PRIVATE_LOCK,
      privatePaths: PRIVATE_PATHS,
    });
    expect(
      verifyMergedLockfile({
        publicLock: hexDotPublic,
        mergedLock: mergedFromHexDot.replace('  "\\x2e":', "  .:"),
        privatePaths: PRIVATE_PATHS,
      }),
    ).toEqual([]);

    // Body drift under equivalent quoting is still caught
    const quotedWithBodyDrift = requotedMerged.replace(
      "version: 4.1.12",
      "version: 4.1.99",
    );
    expect(
      verifyMergedLockfile({
        publicLock: PUBLIC_LOCK,
        mergedLock: quotedWithBodyDrift,
        privatePaths: PRIVATE_PATHS,
      }),
    ).toEqual(["importers:."]);
  });

  // pin-bump run 48692545235 (v0.419.1): public's private-paths.txt never names
  // a package born here after the split, so its importer was dropped, re-resolved,
  // and reported as drift.
  const CLOUD_IMPORTER = [
    "  apps/gateway:",
    "    dependencies:",
    "      cloud-dep:",
    "        specifier: ^3.0.0",
    "        version: 3.0.0",
  ].join("\n");
  const PRIVATE_LOCK_WITH_CLOUD = PRIVATE_LOCK.replace(
    "  apps/server:",
    `${CLOUD_IMPORTER}\n\n  apps/server:`,
  );

  it("treats cloud-owned importers as private: kept verbatim from privateLock and not reported as drift", () => {
    const merged = mergeLockfiles({
      publicLock: PUBLIC_LOCK,
      privateLock: PRIVATE_LOCK_WITH_CLOUD,
      privatePaths: PRIVATE_PATHS,
      cloudOwned: ["apps/gateway"],
    });
    expect(merged).toContain(CLOUD_IMPORTER);
    expect(
      verifyMergedLockfile({
        publicLock: PUBLIC_LOCK,
        mergedLock: merged,
        privatePaths: PRIVATE_PATHS,
        cloudOwned: ["apps/gateway"],
      }),
    ).toEqual([]);

    // Without cloudOwned (the failure): the importer is dropped at merge, and
    // the one pnpm regenerates is drift public does not have.
    const dropped = mergeLockfiles({
      publicLock: PUBLIC_LOCK,
      privateLock: PRIVATE_LOCK_WITH_CLOUD,
      privatePaths: PRIVATE_PATHS,
    });
    expect(dropped).not.toContain("apps/gateway");
    expect(
      verifyMergedLockfile({
        publicLock: PUBLIC_LOCK,
        mergedLock: merged,
        privatePaths: PRIVATE_PATHS,
      }),
    ).toEqual(["importers:apps/gateway"]);
  });

  it("cloud-owned paths do not relax public checks: public drift and public shipping a cloud-owned importer still fail", () => {
    const merged = mergeLockfiles({
      publicLock: PUBLIC_LOCK,
      privateLock: PRIVATE_LOCK_WITH_CLOUD,
      privatePaths: PRIVATE_PATHS,
      cloudOwned: ["apps/gateway"],
    });
    expect(
      verifyMergedLockfile({
        publicLock: PUBLIC_LOCK,
        mergedLock: merged
          .replace(
            "version: 1.4.11(vitest@4.1.12)",
            "version: 1.11.1(vitest@4.1.12)",
          )
          .replace("from-public: 1.0.0", "from-public: 1.0.2"),
        privatePaths: PRIVATE_PATHS,
        cloudOwned: ["apps/gateway"],
      }),
    ).toEqual(["importers:apps/server", "snapshots:shared-pkg@1.0.0"]);

    const publicShips = PUBLIC_LOCK.replace(
      "  packages/new-public: {}",
      `${CLOUD_IMPORTER}\n\n  packages/new-public: {}`,
    );
    expect(() =>
      mergeLockfiles({
        publicLock: publicShips,
        privateLock: PRIVATE_LOCK_WITH_CLOUD,
        privatePaths: PRIVATE_PATHS,
        cloudOwned: ["apps/gateway"],
      }),
    ).toThrow("public lockfile ships cloud-owned importer(s): apps/gateway");
    // Identical bodies on both sides still fail: public may not own the path.
    expect(
      verifyMergedLockfile({
        publicLock: publicShips,
        mergedLock: merged,
        privatePaths: PRIVATE_PATHS,
        cloudOwned: ["apps/gateway"],
      }),
    ).toEqual(["importers:apps/gateway"]);
  });

  it("CLOUD_OWNED_PATHS names apps/mcp-gateway (overlay.test.sh keeps it equal to equivalence.sh CLOUD_OWNED)", () => {
    expect(CLOUD_OWNED_PATHS).toContain("apps/mcp-gateway");
  });

  it("CLI merge-lockfile and verify-lockfile keep a CLOUD_OWNED_PATHS importer public's list does not name", () => {
    const script = join(dirname(fileURLToPath(import.meta.url)), "pin-bump.ts");
    const dir = mkdtempSync(join(tmpdir(), "pin-bump-lock-cloud-"));
    try {
      const gateway = CLOUD_IMPORTER.replace(
        "apps/gateway",
        "apps/mcp-gateway",
      );
      const pubFile = join(dir, "public.yaml");
      const privFile = join(dir, "private.yaml");
      const pathsFile = join(dir, "private-paths.txt");
      const outFile = join(dir, "out.yaml");
      writeFileSync(pubFile, PUBLIC_LOCK);
      writeFileSync(
        privFile,
        PRIVATE_LOCK.replace("  apps/server:", `${gateway}\n\n  apps/server:`),
      );
      writeFileSync(pathsFile, "apps/admin\npackages/provision\n");
      const run = (args: string[]) =>
        spawnSync(
          process.execPath,
          ["--experimental-strip-types", script, ...args],
          { encoding: "utf8" },
        );
      const m = run([
        "merge-lockfile",
        "--public",
        pubFile,
        "--private",
        privFile,
        "--private-paths",
        pathsFile,
        "--out",
        outFile,
      ]);
      expect(m.status, m.stderr).toBe(0);
      expect(readFileSync(outFile, "utf8")).toContain(gateway);
      const v = run([
        "verify-lockfile",
        "--public",
        pubFile,
        "--merged",
        outFile,
        "--private-paths",
        pathsFile,
      ]);
      expect(v.status, v.stderr).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // Public reaches aws4fetch@1.0.20 only via unstorage's optionalDependencies
  // (optional: true); cloud's packages/provision requires it, so pnpm drops the
  // flag on re-resolution. Only that one-way change is allowed, and only in snapshots.
  const OPTIONAL_PUBLIC_LOCK = PUBLIC_LOCK.replace(
    "snapshots:\n",
    [
      "snapshots:",
      "",
      "  aws4fetch@1.0.20:",
      "    optional: true",
      "",
      "  multi@2.0.0:",
      "    dependencies:",
      "      dep-a: 1.0.0",
      "    optional: true",
      "    optionalDependencies:",
      "      dep-b: 2.0.0",
      "    transitivePeerDependencies:",
      "      - peer-c",
      "",
    ].join("\n"),
  );
  const optionalMerged = () =>
    mergeLockfiles({
      publicLock: OPTIONAL_PUBLIC_LOCK,
      privateLock: PRIVATE_LOCK,
      privatePaths: PRIVATE_PATHS,
    });
  const verifyOptional = (
    mergedLock: string,
    publicLock = OPTIONAL_PUBLIC_LOCK,
  ) =>
    verifyMergedLockfile({
      publicLock,
      mergedLock,
      privatePaths: PRIVATE_PATHS,
    });
  const dropSole = (l: string) =>
    l.replace(
      "  aws4fetch@1.0.20:\n    optional: true\n",
      "  aws4fetch@1.0.20: {}\n",
    );
  const dropMulti = (l: string) =>
    l.replace(
      "      dep-a: 1.0.0\n    optional: true\n",
      "      dep-a: 1.0.0\n",
    );

  it("verifyMergedLockfile allows a public optional: true snapshot to lose only that flag ({} and multi-field)", () => {
    const merged = optionalMerged();
    expect(merged).toContain("  aws4fetch@1.0.20:\n    optional: true\n");
    expect(verifyOptional(merged)).toEqual([]);
    const sole = dropSole(merged);
    expect(sole).not.toBe(merged);
    expect(verifyOptional(sole)).toEqual([]);
    const multi = dropMulti(merged);
    expect(multi).not.toBe(merged);
    expect(verifyOptional(multi)).toEqual([]);
    expect(verifyOptional(dropMulti(sole))).toEqual([]);
  });

  it("verifyMergedLockfile rejects a required public snapshot becoming optional: true", () => {
    // Public required, merged optional: the reverse of the allowed case.
    const requiredPublic = dropMulti(dropSole(OPTIONAL_PUBLIC_LOCK));
    const merged = mergeLockfiles({
      publicLock: requiredPublic,
      privateLock: PRIVATE_LOCK,
      privatePaths: PRIVATE_PATHS,
    });
    expect(verifyOptional(merged, requiredPublic)).toEqual([]);
    expect(
      verifyOptional(
        merged
          .replace(
            "  aws4fetch@1.0.20: {}\n",
            "  aws4fetch@1.0.20:\n    optional: true\n",
          )
          .replace(
            "      dep-a: 1.0.0\n",
            "      dep-a: 1.0.0\n    optional: true\n",
          )
          .replace(
            "      from-public: 1.0.0\n",
            "      from-public: 1.0.0\n    optional: true\n",
          ),
        requiredPublic,
      ),
    ).toEqual([
      "snapshots:aws4fetch@1.0.20",
      "snapshots:multi@2.0.0",
      "snapshots:shared-pkg@1.0.0",
    ]);
  });

  it("verifyMergedLockfile rejects dropping optional: true alongside any other snapshot or packages change", () => {
    const merged = optionalMerged();
    // Dependency altered while optional: true is dropped.
    expect(
      verifyOptional(dropMulti(merged).replace("dep-a: 1.0.0", "dep-a: 1.0.1")),
    ).toEqual(["snapshots:multi@2.0.0"]);
    // Another field removed while optional: true is dropped.
    expect(
      verifyOptional(
        dropMulti(merged).replace(
          "    transitivePeerDependencies:\n      - peer-c\n",
          "",
        ),
      ),
    ).toEqual(["snapshots:multi@2.0.0"]);
    // A field added while optional: true is dropped.
    expect(
      verifyOptional(
        dropSole(merged).replace(
          "  aws4fetch@1.0.20: {}\n",
          "  aws4fetch@1.0.20:\n    dependencies:\n      evil: 6.6.6\n",
        ),
      ),
    ).toEqual(["snapshots:aws4fetch@1.0.20"]);
    // optional: false is not a drop.
    expect(
      verifyOptional(
        merged.replace(
          "  aws4fetch@1.0.20:\n    optional: true\n",
          "  aws4fetch@1.0.20:\n    optional: false\n",
        ),
      ),
    ).toEqual(["snapshots:aws4fetch@1.0.20"]);
    // packages entries never get the relaxation, alone or with a valid drop.
    const optionalPkgPublic = OPTIONAL_PUBLIC_LOCK.replace(
      "    resolution: {integrity: sha512-PUB-WINS==}\n",
      "    resolution: {integrity: sha512-PUB-WINS==}\n    optional: true\n",
    );
    const pkgMerged = mergeLockfiles({
      publicLock: optionalPkgPublic,
      privateLock: PRIVATE_LOCK,
      privatePaths: PRIVATE_PATHS,
    });
    expect(verifyOptional(pkgMerged, optionalPkgPublic)).toEqual([]);
    const pkgDropped = pkgMerged.replace(
      "    resolution: {integrity: sha512-PUB-WINS==}\n    optional: true\n",
      "    resolution: {integrity: sha512-PUB-WINS==}\n",
    );
    expect(pkgDropped).not.toBe(pkgMerged);
    expect(verifyOptional(pkgDropped, optionalPkgPublic)).toEqual([
      "packages:shared-pkg@1.0.0",
    ]);
    expect(verifyOptional(dropSole(pkgDropped), optionalPkgPublic)).toEqual([
      "packages:shared-pkg@1.0.0",
    ]);
    expect(
      verifyOptional(
        dropSole(merged).replace(
          "resolution: {integrity: sha512-PUB-WINS==}",
          "resolution: {integrity: sha512-TAMPERED==}",
        ),
      ),
    ).toEqual(["packages:shared-pkg@1.0.0"]);
  });

  it("refuses lockfiles missing an importers section", () => {
    expect(() =>
      mergeLockfiles({
        publicLock: "lockfileVersion: '9.0'\n",
        privateLock: PRIVATE_LOCK,
        privatePaths: PRIVATE_PATHS,
      }),
    ).toThrow("public lockfile has no importers section");
    expect(() =>
      mergeLockfiles({
        publicLock: PUBLIC_LOCK,
        privateLock: "lockfileVersion: '9.0'\n",
        privatePaths: PRIVATE_PATHS,
      }),
    ).toThrow("private lockfile has no importers section");
  });

  it("CLI merge-lockfile and verify-lockfile subcommands work end-to-end and fail closed on drift or empty private-paths", () => {
    const script = join(dirname(fileURLToPath(import.meta.url)), "pin-bump.ts");
    const dir = mkdtempSync(join(tmpdir(), "pin-bump-lock-cli-"));
    try {
      const pubFile = join(dir, "public.yaml");
      const privFile = join(dir, "private.yaml");
      const pathsFile = join(dir, "private-paths.txt");
      const emptyPaths = join(dir, "empty-paths.txt");
      const outFile = join(dir, "out.yaml");
      writeFileSync(pubFile, PUBLIC_LOCK);
      writeFileSync(privFile, PRIVATE_LOCK);
      writeFileSync(pathsFile, "apps/admin\npackages/provision\n");
      writeFileSync(emptyPaths, "# only comments\n\n");

      const m = spawnSync(
        process.execPath,
        [
          "--experimental-strip-types",
          script,
          "merge-lockfile",
          "--public",
          pubFile,
          "--private",
          privFile,
          "--private-paths",
          pathsFile,
          "--out",
          outFile,
        ],
        { encoding: "utf8" },
      );
      expect(m.status, m.stderr).toBe(0);

      const vOk = spawnSync(
        process.execPath,
        [
          "--experimental-strip-types",
          script,
          "verify-lockfile",
          "--public",
          pubFile,
          "--merged",
          outFile,
          "--private-paths",
          pathsFile,
        ],
        { encoding: "utf8" },
      );
      expect(vOk.status, vOk.stderr).toBe(0);

      const cleanMerged = readFileSync(outFile, "utf8");

      // Importer drift fails verify-lockfile loudly
      writeFileSync(outFile, cleanMerged.replace("1.4.11", "1.11.1"));
      const vBad = spawnSync(
        process.execPath,
        [
          "--experimental-strip-types",
          script,
          "verify-lockfile",
          "--public",
          pubFile,
          "--merged",
          outFile,
          "--private-paths",
          pathsFile,
        ],
        { encoding: "utf8" },
      );
      expect(vBad.status).not.toBe(0);
      expect(vBad.stderr).toContain("importers:apps/server");

      // Transitive snapshot drift also fails verify-lockfile loudly
      writeFileSync(
        outFile,
        cleanMerged.replace("from-public: 1.0.0", "from-public: 1.0.2"),
      );
      const vBadSnap = spawnSync(
        process.execPath,
        [
          "--experimental-strip-types",
          script,
          "verify-lockfile",
          "--public",
          pubFile,
          "--merged",
          outFile,
          "--private-paths",
          pathsFile,
        ],
        { encoding: "utf8" },
      );
      expect(vBadSnap.status).not.toBe(0);
      expect(vBadSnap.stderr).toContain("snapshots:shared-pkg@1.0.0");

      // Empty private-paths fails closed
      const mEmpty = spawnSync(
        process.execPath,
        [
          "--experimental-strip-types",
          script,
          "merge-lockfile",
          "--public",
          pubFile,
          "--private",
          privFile,
          "--private-paths",
          emptyPaths,
          "--out",
          outFile,
        ],
        { encoding: "utf8" },
      );
      expect(mEmpty.status).not.toBe(0);
      expect(mEmpty.stderr).toContain("private-paths list is empty");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("commitPin (Git Data API blob/tree propagation retry, run 51259232014)", () => {
  const BASE = "b".repeat(40);
  const BASE_TREE = "1".repeat(40);
  const TREE = "2".repeat(40);
  const COMMIT = "3".repeat(40);
  const TAG = "v0.628.0";

  const makeFixtureDir = () => {
    const dir = mkdtempSync(join(tmpdir(), "pin-commit-"));
    writeFileSync(join(dir, "PUBLIC_PIN"), `tag=${TAG}\nsha=${NEW_SHA}\n`);
    writeFileSync(join(dir, "SYNCED_FROM"), `tag=${TAG}\nsha=${NEW_SHA}\n`);
    writeFileSync(join(dir, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
    // Extra generated/untracked files must never be staged.
    writeFileSync(join(dir, "generated-policy.json"), '{"ignored":true}\n');
    return dir;
  };

  it("creates blobs for DIRECT_FILES only, then tree and App-signed commit with exact message on BASE", () => {
    const dir = makeFixtureDir();
    try {
      const blobShas: Record<string, string> = {
        PUBLIC_PIN: "a".repeat(40),
        SYNCED_FROM: "c".repeat(40),
        "pnpm-lock.yaml": "d".repeat(40),
      };
      const requests: { path: string; body?: unknown }[] = [];
      let blobIdx = 0;
      const exec: Exec = (_cmd, args) => {
        const path = args[1] ?? "";
        const inputIdx = args.indexOf("--input");
        const body =
          inputIdx >= 0
            ? JSON.parse(readFileSync(args[inputIdx + 1] ?? "", "utf8"))
            : undefined;
        requests.push({ path, body });
        if (path === `repos/${REPO}/git/blobs`) {
          const name = DIRECT_FILES[blobIdx++] ?? "";
          return { code: 0, stdout: `${blobShas[name]}\n`, stderr: "" };
        }
        if (path === `repos/${REPO}/git/commits/${BASE}`) {
          return {
            code: 0,
            stdout: JSON.stringify({
              sha: BASE,
              message: "prev",
              tree: { sha: BASE_TREE },
              parents: [],
            }),
            stderr: "",
          };
        }
        if (path === `repos/${REPO}/git/trees`) {
          return { code: 0, stdout: `${TREE}\n`, stderr: "" };
        }
        if (path === `repos/${REPO}/git/commits`) {
          return { code: 0, stdout: `${COMMIT}\n`, stderr: "" };
        }
        throw new Error(`unexpected ${args.join(" ")}`);
      };

      expect(commitPin({ exec, repo: REPO, base: BASE, tag: TAG, dir })).toBe(
        COMMIT,
      );

      const blobReqs = requests.filter(
        (r) => r.path === `repos/${REPO}/git/blobs`,
      );
      expect(blobReqs).toHaveLength(3);
      expect(
        blobReqs.map((r) =>
          Buffer.from(
            (r.body as { content: string }).content,
            "base64",
          ).toString("utf8"),
        ),
      ).toEqual([
        `tag=${TAG}\nsha=${NEW_SHA}\n`,
        `tag=${TAG}\nsha=${NEW_SHA}\n`,
        "lockfileVersion: '9.0'\n",
      ]);

      const treeReq = requests.find(
        (r) => r.path === `repos/${REPO}/git/trees`,
      );
      expect(treeReq?.body).toEqual({
        base_tree: BASE_TREE,
        tree: [
          {
            path: "PUBLIC_PIN",
            mode: "100644",
            type: "blob",
            sha: blobShas.PUBLIC_PIN,
          },
          {
            path: "SYNCED_FROM",
            mode: "100644",
            type: "blob",
            sha: blobShas.SYNCED_FROM,
          },
          {
            path: "pnpm-lock.yaml",
            mode: "100644",
            type: "blob",
            sha: blobShas["pnpm-lock.yaml"],
          },
        ],
      });

      const commitReq = requests.find(
        (r) => r.path === `repos/${REPO}/git/commits`,
      );
      expect(commitReq?.body).toEqual({
        message: `chore(pin): bump PUBLIC_PIN to ${TAG}`,
        tree: TREE,
        parents: [BASE],
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("retries transient HTTP 422 blob-propagation errors on git/trees and tree-propagation errors on git/commits with bounded exponential backoff", () => {
    const dir = makeFixtureDir();
    const sleeps: number[] = [];
    vi.spyOn(sleeper, "sleep").mockImplementation((ms) => {
      sleeps.push(ms);
    });
    try {
      let treeAttempts = 0;
      let commitAttempts = 0;
      const exec: Exec = (_cmd, args) => {
        const path = args[1] ?? "";
        if (path === `repos/${REPO}/git/blobs`)
          return { code: 0, stdout: `${"a".repeat(40)}\n`, stderr: "" };
        if (path === `repos/${REPO}/git/commits/${BASE}`)
          return {
            code: 0,
            stdout: JSON.stringify({
              sha: BASE,
              message: "prev",
              tree: { sha: BASE_TREE },
              parents: [],
            }),
            stderr: "",
          };
        if (path === `repos/${REPO}/git/trees`) {
          treeAttempts++;
          if (treeAttempts <= 2) {
            return {
              code: 1,
              stdout: "",
              stderr:
                "gh: tree.sha 32c71b7d64f921ca1e99ecdf29f8f286f2e26bfa is not a valid blob (HTTP 422)",
            };
          }
          return { code: 0, stdout: `${TREE}\n`, stderr: "" };
        }
        if (path === `repos/${REPO}/git/commits`) {
          commitAttempts++;
          if (commitAttempts === 1) {
            return {
              code: 1,
              stdout: "",
              stderr: `gh: Tree ${TREE} is not a valid tree (HTTP 422)`,
            };
          }
          return { code: 0, stdout: `${COMMIT}\n`, stderr: "" };
        }
        throw new Error(`unexpected ${args.join(" ")}`);
      };

      expect(commitPin({ exec, repo: REPO, base: BASE, tag: TAG, dir })).toBe(
        COMMIT,
      );
      expect(treeAttempts).toBe(3);
      expect(commitAttempts).toBe(2);
      expect(sleeps).toEqual([
        GIT_DATA_BACKOFF_MS[0],
        GIT_DATA_BACKOFF_MS[1],
        GIT_DATA_BACKOFF_MS[0],
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("retries transient 5xx/network errors on git/blobs and git/trees and bounds retries when propagation never recovers", () => {
    const dir = makeFixtureDir();
    const sleeps: number[] = [];
    vi.spyOn(sleeper, "sleep").mockImplementation((ms) => {
      sleeps.push(ms);
    });
    try {
      let blobCalls = 0;
      let treeCalls = 0;
      const exec: Exec = (_cmd, args) => {
        const path = args[1] ?? "";
        if (path === `repos/${REPO}/git/blobs`) {
          blobCalls++;
          if (blobCalls === 1) {
            return {
              code: 1,
              stdout: "",
              stderr: "gh: Server Error (HTTP 502)",
            };
          }
          return { code: 0, stdout: `${"a".repeat(40)}\n`, stderr: "" };
        }
        if (path === `repos/${REPO}/git/commits/${BASE}`)
          return {
            code: 0,
            stdout: JSON.stringify({
              sha: BASE,
              message: "prev",
              tree: { sha: BASE_TREE },
              parents: [],
            }),
            stderr: "",
          };
        if (path === `repos/${REPO}/git/trees`) {
          treeCalls++;
          return {
            code: 1,
            stdout: "",
            stderr:
              "gh: tree.sha 32c71b7d64f921ca1e99ecdf29f8f286f2e26bfa is not a valid blob (HTTP 422)",
          };
        }
        throw new Error(`unexpected ${args.join(" ")}`);
      };

      expect(() =>
        commitPin({ exec, repo: REPO, base: BASE, tag: TAG, dir }),
      ).toThrow(/is not a valid blob \(HTTP 422\)/);
      expect(blobCalls).toBe(4); // 1 failed + 3 succeeded
      expect(treeCalls).toBe(GIT_DATA_BACKOFF_MS.length + 1);
      expect(sleeps).toEqual([2000, ...GIT_DATA_BACKOFF_MS]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each([
    ["HTTP 403", "gh: Resource not accessible by integration (HTTP 403)"],
    ["HTTP 404", "gh: Not Found (HTTP 404)"],
    ["non-propagation HTTP 422", "gh: Validation Failed (HTTP 422)"],
  ])("fails fast on %s without retrying", (_label, stderr) => {
    const dir = makeFixtureDir();
    const sleeps: number[] = [];
    vi.spyOn(sleeper, "sleep").mockImplementation((ms) => {
      sleeps.push(ms);
    });
    try {
      let treeCalls = 0;
      const exec: Exec = (_cmd, args) => {
        const path = args[1] ?? "";
        if (path === `repos/${REPO}/git/blobs`)
          return { code: 0, stdout: `${"a".repeat(40)}\n`, stderr: "" };
        if (path === `repos/${REPO}/git/commits/${BASE}`)
          return {
            code: 0,
            stdout: JSON.stringify({
              sha: BASE,
              message: "prev",
              tree: { sha: BASE_TREE },
              parents: [],
            }),
            stderr: "",
          };
        if (path === `repos/${REPO}/git/trees`) {
          treeCalls++;
          return { code: 1, stdout: "", stderr };
        }
        throw new Error(`unexpected ${args.join(" ")}`);
      };

      expect(() =>
        commitPin({ exec, repo: REPO, base: BASE, tag: TAG, dir }),
      ).toThrow();
      expect(treeCalls).toBe(1);
      expect(sleeps).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("isGitDataPropagationError matches only HTTP 422 blob/tree propagation messages", () => {
    expect(
      isGitDataPropagationError(
        "gh: tree.sha 32c71b7d64f921ca1e99ecdf29f8f286f2e26bfa is not a valid blob (HTTP 422)",
      ),
    ).toBe(true);
    expect(
      isGitDataPropagationError("gh: Tree abc is not a valid tree (HTTP 422)"),
    ).toBe(true);
    expect(isGitDataPropagationError("gh: Validation Failed (HTTP 422)")).toBe(
      false,
    );
    expect(
      isGitDataPropagationError("gh: Reference already exists (HTTP 422)"),
    ).toBe(false);
    expect(
      isGitDataPropagationError("gh: is not a valid blob (HTTP 403)"),
    ).toBe(false);
    expect(
      isGitDataPropagationError("gh: is not a valid tree (HTTP 404)"),
    ).toBe(false);
  });

  it("refuses invalid --tag or --base before making any API call", () => {
    const exec: Exec = () => {
      throw new Error("should not call gh");
    };
    expect(() =>
      commitPin({ exec, repo: REPO, base: BASE, tag: "latest" }),
    ).toThrow("vX.Y.Z");
    expect(() =>
      commitPin({ exec, repo: REPO, base: "abc", tag: TAG }),
    ).toThrow("--base");
  });
});
