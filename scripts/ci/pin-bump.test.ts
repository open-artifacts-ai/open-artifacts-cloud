// The pin-bump PR opener: one PR for the newest public release, never a
// second, never armed, and any API error is a thrown error (a red run).
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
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
  compareTags,
  DIRECT_FILES,
  type Exec,
  land,
  landBranch,
  landBranchOf,
  landReport,
  lockfileSensitive,
  PIN_ONLY_STEP,
  PR_ONLY_REQUIRED_CHECKS,
  planDirect,
  rewritePin,
  stage,
} from "./pin-bump.ts";
import {
  PIN_FILES as GATE_PIN_FILES,
  GATE_WORKFLOWS,
  newestRun,
  PARKED_TITLE_PREFIX,
  type ParkedRun,
  parkedReport,
  RECOVERY_COMMAND,
  readGate,
  readLatestRelease,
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
 * busy, the successful prod deploy titles, and the newest red-line runs. By
 * default the gate is open: nothing runs and main's pin v0.136.1 is on prod.
 */
type GateWorld = {
  busy?: string[];
  /** A finished cloud-release-prod run for main's pin, and its prod job's success count. */
  prod?: { run: boolean; jobs: number };
  gateRuns?: { t: string; c: string | null; a: number }[];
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
  // The cloud prod run's own job list; CI runs' job lists are the caller's.
  if (path.includes("actions/runs/501/jobs"))
    return { code: 0, stdout: `${g.prod?.jobs ?? 1}\n`, stderr: "" };
  const m = /\/actions\/workflows\/([^/]+)\/runs\?status=([a-z_]+)/.exec(path);
  if (!m) return undefined;
  const [, wf, status] = m;
  if (status === "queued" || status === "in_progress")
    return out((g.busy ?? []).includes(wf ?? "") ? 1 : 0);
  if (status === "success" && wf === "cloud-release-prod.yml") {
    const run = g.prod?.run ?? true;
    return out(
      run
        ? {
            n: 1,
            r: [
              {
                id: 501,
                t: "cloud-release-prod redline-staging v0.136.1",
              },
            ],
          }
        : { n: 0, r: [] },
    );
  }
  // #642/#686: only cloud-release-prod deploys prod now, so the legacy
  // deploy-hosted-platform list is empty (its shape is still read).
  if (wf === "deploy-hosted-platform.yml") return out({ n: 0, t: [] });
  return out(g.gateRuns ?? []);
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
  const step = (j: string, id: string) => stepsOf(j).find((s) => s.id === id);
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

  it("is event-only: by dispatch, when a pin lands on main and when a gate workflow ends, from main only", () => {
    // cloud #264: no schedule, no timer of any kind
    expect(Object.keys(w.on)).toEqual([
      "workflow_dispatch",
      "push",
      "workflow_run",
    ]);
    expect(w.on.schedule).toBeUndefined();
    expect(text).not.toMatch(/\bcron:/);
    // a pin PR merging, or land moving main, changes PUBLIC_PIN on main
    expect(w.on.push).toEqual({ branches: ["main"] });
    // a gate run on any branch: readGate counts them all (no branch filter)
    expect(w.on.workflow_run).toEqual({
      workflows: GATES,
      types: ["completed"],
    });
    for (const j of ["prepare", "stage", "report"])
      expect(jobs[j].if).toContain(MAIN);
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
    // CI only on pin-land/*
    expect(lw.on.workflow_run).toEqual({
      workflows: ["CI", ...GATES],
      types: ["completed"],
    });
    expect(Object.keys(landJobs)).toEqual(["land", "report", "parked"]);
    expect(landJobs.report.needs).toEqual(["land"]);
    for (const j of ["land", "report", "parked"])
      expect(landJobs[j].if).toContain(MAIN);
    for (const j of Object.keys(landJobs))
      for (const st of landSteps(j))
        expect(JSON.stringify(st)).not.toContain("github.event");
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

    it("is prepare, stage and report: no PR path and no arming (cloud #643)", () => {
      expect(Object.keys(jobs)).toEqual(["prepare", "stage", "report"]);
      expect(jobs.stage.needs).toBe("prepare");
      expect(jobs.report.needs).toEqual(["prepare", "stage"]);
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

    it("wakes on a dispatch, on a main push, and when a release gate ends", () => {
      expect(Object.keys(w.on)).toEqual([
        "workflow_dispatch",
        "push",
        "workflow_run",
      ]);
      // Only a release gate gates; CI and pr-title no longer open a PR path.
      expect(w.on.workflow_run).toEqual({
        workflows: GATES,
        types: ["completed"],
      });
      expect(w.on.workflow_run.branches).toBeUndefined();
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
  });

  describe("report", () => {
    const rep = stepsOf("report");
    it("has no checkout and no action, and runs whatever the others did", () => {
      expect(rep).toHaveLength(1);
      expect(rep[0].uses).toBeUndefined();
      expect(jobs.report.if).toContain("always()");
      // a job past its timeout is reported as cancelled: report must still run
      expect(jobs.report.if).not.toContain("cancelled");
    });

    // The RESULT expression is plain JS once the needs are bound.
    const resultOf =
      (r: Step) =>
      (
        prepare: string,
        stage: string,
        land = "skipped",
        reconcile = "skipped",
      ) => {
        const expr = String(r.env.RESULT)
          .replace(/^\$\{\{\s*|\s*\}\}$/g, "")
          .replaceAll("needs.prepare.result", "prepare")
          .replaceAll("needs.stage.result", "stage")
          .replaceAll("needs.land.result", "land")
          .replaceAll("needs.reconcile.result", "reconcile");
        return new Function(
          "prepare",
          "stage",
          "land",
          "reconcile",
          `return ${expr};`,
        )(prepare, stage, land, reconcile);
      };
    const result = resultOf(rep[0]);

    it("anything but success is red; a stage skipped for no bump is green", () => {
      expect(result("success", "success")).toBe("success");
      expect(result("success", "skipped")).toBe("success");
      expect(result("success", "failure")).toBe("failure");
      expect(result("success", "cancelled")).toBe("failure");
      expect(result("failure", "skipped")).toBe("failure");
      // a prepare past its timeout is reported cancelled, so it files an issue
      expect(result("cancelled", "skipped")).toBe("failure");
      // land is pin-land.yml's: it never colours this report
      expect(rep[0].env.RESULT).not.toContain("needs.land");
      expect(rep[0].env.RESULT).not.toContain("needs.reconcile");
    });

    it("pin-land.yml's report: a staged pin that cannot land is red, under its own title", () => {
      const lrep = landSteps("report");
      expect(lrep).toHaveLength(1);
      expect(lrep[0].uses).toBeUndefined();
      expect(landJobs.report.if).toContain("always()");
      expect(landJobs.report.if).not.toContain("cancelled");
      const lresult = resultOf(lrep[0]);
      expect(lresult("skipped", "skipped", "success")).toBe("success");
      expect(lresult("skipped", "skipped", "failure")).toBe("failure");
      // past its timeout, land is reported cancelled: red
      expect(lresult("skipped", "skipped", "cancelled")).toBe("failure");
      expect(lrep[0].run).toContain('title="pin-land failed"');
      // never the opener's issue: a green land must not close a red plan's
      expect(lrep[0].run).not.toContain("pin-bump failed");
      expect(lrep[0].run).toContain("The pin-land workflow failed: $RUN");
      expect(lrep[0].run).toContain('gh issue close "$open"');
    });

    it("pin-land.yml's parked job: one open blocker while the latest run failed, closed when a pin lands, nothing dispatched (#709)", () => {
      const steps = landSteps("parked");
      expect(steps).toHaveLength(1);
      expect(landJobs.parked.permissions).toEqual({ issues: "write" });
      expect(landJobs.parked.needs).toEqual(["land"]);
      const run = String(steps[0].run);
      expect(run).toContain('prefix="release parked:"');
      expect(run).toContain("gh issue create");
      expect(run).toContain('gh issue close "$n"');
      // the release-failure blocker is looked up, never hardcoded
      expect(run).toContain('.title == "hosted-release failed"');
      expect(run).toContain("--state all");
      expect(run).toContain("Release failure: #$rf");
      expect(run).not.toContain("#701");
      expect(run).not.toMatch(/gh workflow run|gh run rerun|sleep/);
      expect(landJobs.land.outputs.parked_action).toContain(
        "steps.land.outputs",
      );
    });

    const bin = mkdtempSync(join(tmpdir(), "fake-gh-"));
    const log = join(bin, "log");
    writeFileSync(
      join(bin, "gh"),
      `#!/usr/bin/env bash
echo "$*" >> "${log}"
case "$1 $2" in
  "api --paginate") echo "$FAKE_ISSUES" ;;
  "issue list") printf '%s' "\${FAKE_OPEN:-}" ;;
  "label list") printf '%s' "\${FAKE_LABELS:-}" ;;
esac
`,
      { mode: 0o755 },
    );
    const run = (result: string, env: Record<string, string> = {}) => {
      writeFileSync(log, "");
      const r = spawnSync("bash", ["-c", rep[0].run], {
        encoding: "utf8",
        env: {
          PATH: `${bin}:${process.env.PATH}`,
          REPO,
          RESULT: result,
          RUN: "https://github.com/x/y/actions/runs/1",
          ...env,
        },
      });
      expect(r.status, r.stderr).toBe(0);
      return readFileSync(log, "utf8").trim().split("\n");
    };

    it("red opens one blocker issue titled 'pin-bump failed' with the run URL", () => {
      const calls = run("failure", { FAKE_LABELS: "blocker\nbug" });
      const create = calls.find((c) => c.startsWith("issue create")) ?? "";
      expect(create).toContain("--title pin-bump failed");
      expect(create).toContain("--label blocker");
      expect(create).toContain("actions/runs/1");
      expect(calls.filter((c) => c.startsWith("issue create"))).toHaveLength(1);
      expect(calls.some((c) => c.startsWith("label create"))).toBe(false);
    });

    it("creates the blocker label only when it is missing", () => {
      const calls = run("failure", { FAKE_LABELS: "bug" });
      expect(calls.some((c) => c.startsWith("label create blocker"))).toBe(
        true,
      );
    });

    it("a repeated failure leaves the existing blocker untouched", () => {
      const calls = run("failure", { FAKE_OPEN: "12" });
      expect(calls.some((c) => c.startsWith("issue create"))).toBe(false);
      expect(calls.every((c) => c.startsWith("issue list"))).toBe(true);
    });

    it("green closes the open issue, and does nothing when none is open", () => {
      const closed = run("success", { FAKE_OPEN: "12" });
      expect(closed.some((c) => c.startsWith("issue close 12"))).toBe(true);
      const none = run("success");
      expect(none.every((c) => c.startsWith("issue list"))).toBe(true);
    });

    it("looks only among open issues labelled blocker, by the exact title", () => {
      const list = run("success")[0] ?? "";
      expect(list).toContain("--state open");
      expect(list).toContain("--label blocker");
      expect(list).toContain("pin-bump failed");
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
      { busy: ["redline-staging.yml"] },
      { prod: { run: false, jobs: 0 } },
      {
        prod: { run: false, jobs: 0 },
        gateRuns: [{ t: "redline-staging v0.136.1", c: "failure", a: 1 }],
      },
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
        conclusion: "success",
      },
      { name: PIN_ONLY_STEP, conclusion: o.short ? "success" : "skipped" },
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
    refs?: string[];
    gate?: GateWorld;
    landBot?: string;
  };
  const landWorld = (o: LandWorld) => {
    const calls: { by: "read" | "write"; args: string[] }[] = [];
    const bodies: unknown[] = [];
    let reads = 0;
    let patch = 0;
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
        const m = o.mains ?? [BASE];
        return ok(`${m[Math.min(reads++, m.length - 1)]}\n`);
      }
      if (path.endsWith(`git/ref/heads/${BRANCH}`)) return ok(`${COMMIT}\n`);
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
      if (path.endsWith(`repos/${PUB}/commits/${TAG}`))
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
        return ok({ workflow_runs: o.runs ?? [ciRun()] });
      const jr = /actions\/runs\/(\d+)\/jobs\?/.exec(path);
      if (jr)
        return ok([
          {
            jobs: o.jobs?.[Number(jr[1])] ?? REQUIRED.map((n) => job(n)),
          },
        ]);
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

    it("moves a leftover branch with force, never main", () => {
      const w = landWorld({
        createRef: "gh: Reference already exists (HTTP 422)",
      });
      w.doStage();
      const p = writes(w.calls).filter((a) => a[2] === "PATCH");
      expect(p).toHaveLength(1);
      expect(p[0]?.[3]).toBe(`repos/${REPO}/git/refs/heads/${BRANCH}`);
      expect(p[0]).toContain("force=true");
      expect(mainMoves(w.calls)).toHaveLength(0);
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
          p.includes(`repos/${REPO}/actions/runs/${RUN}/jobs?filter=latest`),
        ),
      ).toBe(true);
      // check names on the sha are not the evidence any more
      expect(paths.some((p) => p.includes("check-runs"))).toBe(false);
    });

    it.each([
      ["there is no CI run yet", { runs: [] }],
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
      "a push run that ended %s throws, and the branch stays for a person",
      (conclusion) => {
        const w = landWorld({ runs: [ciRun({ conclusion })] });
        expect(() => w.one()).toThrow(
          `ci.yml run ${RUN} on ${BRANCH} at ${COMMIT} is ${conclusion}`,
        );
        expect(writes(w.calls)).toHaveLength(0);
      },
    );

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
        "a required job is not in the run",
        [job("scripts"), job("overlay")],
        "required job lint is missing",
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
      expect(() => other.one()).toThrow("required job other-ci-job is missing");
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
        ["a gate workflow is busy", { busy: ["cloud-release-prod.yml"] }],
        ["main's pin is not on prod yet", { prod: { run: false, jobs: 0 } }],
      ] as [string, GateWorld][])(
        "waits when %s, green or not, and writes nothing",
        (_n, gate) => {
          const w = landWorld({ gate });
          const r = w.one();
          expect(r).toMatchObject({ action: "waiting" });
          expect(r.action === "waiting" && r.why).toContain("candidate open");
          expect(writes(w.calls)).toHaveLength(0);
        },
      );

      it("marks a pin parked only when main's pin has no prod deploy, not when merely busy (#709)", () => {
        const parked = landWorld({ gate: { prod: { run: false, jobs: 0 } } });
        expect(parked.one()).toMatchObject({
          action: "waiting",
          parked: { mainTag: expect.stringMatching(/^v\d+\.\d+\.\d+$/) },
        });
        const busy = landWorld({ gate: { busy: ["cloud-release-prod.yml"] } });
        expect(busy.one()).not.toHaveProperty("parked");
        const both = landWorld({
          gate: {
            busy: ["cloud-release-prod.yml"],
            prod: { run: false, jobs: 0 },
          },
        });
        expect(both.one()).not.toHaveProperty("parked");
      });

      it("a moved main is not rebuilt while the gate is shut", () => {
        const w = landWorld({
          mains: [MAIN2],
          gate: { busy: ["cloud-release-stage.yml"] },
        });
        expect(w.one()).toMatchObject({ action: "waiting" });
        expect(writes(w.calls)).toHaveLength(0);
      });

      it("main's pin rejected after its retry (#449) lands", () => {
        const w = landWorld({
          gate: {
            prod: { run: false, jobs: 0 },
            gateRuns: [{ t: "redline-staging v0.136.1", c: "failure", a: 2 }],
          },
        });
        expect(w.one()).toEqual({ action: "landed", sha: COMMIT });
        expect(mainMoves(w.calls)).toHaveLength(1);
      });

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
        mains: [BASE, MAIN2],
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

    it("a GitHub 5xx on the main update retries", () => {
      const w = landWorld({ patches: ["HTTP 502", ""] });
      expect(w.one()).toMatchObject({ action: "landed", sha: COMMIT });
      expect(mainMoves(w.calls)).toHaveLength(2);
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

    it("nothing staged is nothing to do", () => {
      const w = landWorld({ refs: [] });
      expect(w.all()).toEqual([]);
      expect(writes(w.calls)).toHaveLength(0);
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

describe("parked release report (#709)", () => {
  const run = (o: Partial<ParkedRun> = {}): ParkedRun => ({
    workflow: "cloud-release-stage.yml",
    id: 47044786640,
    url: "https://github.com/o/r/actions/runs/47044786640",
    conclusion: "failure",
    status: "completed",
    ...o,
  });
  const report = (latestRun: ParkedRun | null) =>
    parkedReport({ parkedTag: "v0.315.1", mainTag: "v0.315.0", latestRun });

  it("a failed latest run: names both tags and the run, prints the recovery command, opens an issue", () => {
    const r = report(run());
    for (const text of [r.summary, r.warning]) {
      expect(text).toContain("v0.315.1");
      expect(text).toContain("v0.315.0");
      expect(text).toContain("47044786640");
      expect(text).toContain("failure");
      expect(text).toContain(RECOVERY_COMMAND);
    }
    expect(RECOVERY_COMMAND).toBe(
      "gh workflow run cloud-release-stage.yml -R open-artifacts-ai/open-artifacts-cloud --ref main -f dry_run=false",
    );
    expect(r.issue.action).toBe("open");
    expect(r.issue.title).toBe("release parked: v0.315.1 behind v0.315.0");
    expect(r.issue.title.startsWith(PARKED_TITLE_PREFIX)).toBe(true);
    expect(r.issue.body).toContain(run().url);
    expect(r.issue.body).toContain("#707");
    expect(r.issue.body).toContain("hosted-release failed");
  });

  it.each(["cancelled", "timed_out"])("a %s latest run opens an issue", (c) => {
    expect(report(run({ conclusion: c })).issue.action).toBe("open");
  });

  it("a successful latest run: reported, but no issue", () => {
    const r = report(run({ conclusion: "success" }));
    expect(r.issue.action).toBe("none");
    expect(r.summary).toContain("success");
  });

  it("an in-progress latest run: reported, any open issue left alone", () => {
    const r = report(run({ conclusion: null, status: "in_progress" }));
    expect(r.issue.action).toBe("keep");
    expect(r.summary).toContain("in_progress");
  });

  it("no latest run found: reported, no issue", () => {
    const r = report(null);
    expect(r.issue.action).toBe("none");
    expect(r.warning).toContain(
      "no cloud-release-stage or cloud-release-prod run",
    );
  });

  it("no user-facing text holds an em dash", () => {
    for (const l of [
      run(),
      null,
      run({ conclusion: null, status: "queued" }),
    ]) {
      const r = report(l);
      expect(JSON.stringify(r)).not.toContain("\u2014");
    }
  });

  it("newestRun takes the latest by creation time", () => {
    const a = { ...run({ id: 1 }), at: "2026-12-03T05:00:00Z" };
    const b = { ...run({ id: 2 }), at: "2026-12-03T06:00:00Z" };
    expect(newestRun([a, b])?.id).toBe(2);
    expect(newestRun([])).toBeNull();
  });

  describe("readLatestRelease", () => {
    const rows = (wf: string, at: string, id: number, conclusion = "failure") =>
      JSON.stringify([
        {
          workflow: wf,
          id,
          url: `u${id}`,
          conclusion,
          status: "completed",
          at,
        },
      ]);
    type Row = {
      wf: string;
      id: number;
      at: string;
      conclusion?: string | null;
      event?: string;
      /** conclusion of the run's hosted-dry-run job */
      dry?: string;
      /** PUBLIC_PIN tag at the run's head sha; main's tag when unset */
      pin?: string;
    };
    const sha = (id: number) => String(id).padStart(40, "a");
    const world = (all: Row[]) => {
      const seen: string[] = [];
      const exec = (_c: string, args: string[]) => {
        const path = args[1] ?? "";
        seen.push(args.join(" "));
        const jobs = /actions\/runs\/(\d+)\/jobs/.exec(path);
        if (jobs)
          return {
            code: 0,
            stdout: all.find((r) => r.id === Number(jobs[1]))?.dry ?? "",
            stderr: "",
          };
        const pinAt = /contents\/PUBLIC_PIN\?ref=([0-9a-f]{40})/.exec(path);
        if (pinAt) {
          const r = all.find((x) => sha(x.id) === pinAt[1]);
          return {
            code: 0,
            stdout: Buffer.from(
              `# pin\ntag=${r?.pin ?? "v0.315.0"}\nsha=x\n`,
            ).toString("base64"),
            stderr: "",
          };
        }
        const wf = /workflows\/([^/]+)\/runs/.exec(path)?.[1];
        const out = all
          .filter((r) => r.wf === wf)
          .map((r) => ({
            workflow: r.wf,
            id: r.id,
            url: `u${r.id}`,
            conclusion: r.conclusion === undefined ? "failure" : r.conclusion,
            status: "completed",
            at: r.at,
            event: r.event ?? "push",
            head_sha: sha(r.id),
          }));
        return { code: 0, stdout: JSON.stringify(out), stderr: "" };
      };
      return { exec, seen };
    };
    const STAGE = "cloud-release-stage.yml";
    const PROD = "cloud-release-prod.yml";
    const RED = "redline-staging.yml";
    it("reads each workflow once and takes the newest", () => {
      const w = world([
        { wf: STAGE, id: 1, at: "2026-12-03T05:49:00Z" },
        { wf: PROD, id: 2, at: "2026-12-03T06:10:00Z", conclusion: "success" },
      ]);
      const r = readLatestRelease(w.exec, "o/r", "v0.315.0");
      expect(r).toMatchObject({ id: 2, workflow: PROD });
      expect(w.seen).toHaveLength(4);
      expect(w.seen[0]).toContain("branch=main");
      expect(w.seen[2]).toContain(
        "cloud-release-prod redline-staging v0.315.0",
      );
      expect(w.seen[3]).toContain('"redline-staging v0.315.0"');
      expect(w.seen.every((x) => x.startsWith("api "))).toBe(true);
    });
    it("a dry-run dispatch newer than a failed push run is dropped: the failed run is chosen, action open", () => {
      const w = world([
        { wf: STAGE, id: 1, at: "2026-12-03T05:49:00Z" },
        {
          wf: STAGE,
          id: 3,
          at: "2026-12-03T07:00:00Z",
          conclusion: "success",
          event: "workflow_dispatch",
          dry: "success",
        },
      ]);
      const r = readLatestRelease(w.exec, "o/r", "v0.315.0");
      expect(r).toMatchObject({ id: 1, conclusion: "failure" });
      // one jobs read, for the dispatched run only
      expect(w.seen.filter((x) => x.includes("/jobs"))).toHaveLength(1);
      expect(
        parkedReport({
          parkedTag: "v0.315.1",
          mainTag: "v0.315.0",
          latestRun: r,
        }).issue.action,
      ).toBe("open");
    });
    it("a newer stage run of another pin is skipped; the older matching one is chosen", () => {
      const w = world([
        { wf: STAGE, id: 1, at: "2026-12-03T05:49:00Z" },
        { wf: STAGE, id: 5, at: "2026-12-03T08:00:00Z", pin: "v0.318.1" },
      ]);
      expect(readLatestRelease(w.exec, "o/r", "v0.315.0")).toMatchObject({
        id: 1,
      });
      // newest first: the other pin's run is read, then the match, then stop
      expect(w.seen.filter((x) => x.includes("/contents/"))).toHaveLength(2);
    });
    it("no stage run of this pin and no prod or red-line run: null", () => {
      const w = world([
        { wf: STAGE, id: 5, at: "2026-12-03T08:00:00Z", pin: "v0.318.1" },
      ]);
      expect(readLatestRelease(w.exec, "o/r", "v0.315.0")).toBeNull();
    });
    it("a dispatched real run (hosted-dry-run skipped) counts", () => {
      const w = world([
        { wf: STAGE, id: 1, at: "2026-12-03T05:49:00Z" },
        {
          wf: STAGE,
          id: 3,
          at: "2026-12-03T07:00:00Z",
          conclusion: "success",
          event: "workflow_dispatch",
          dry: "skipped",
        },
      ]);
      expect(readLatestRelease(w.exec, "o/r", "v0.315.0")).toMatchObject({
        id: 3,
      });
    });
    it("a failed red-line for main's tag, newest, opens an issue", () => {
      const w = world([
        { wf: STAGE, id: 1, at: "2026-12-03T05:00:00Z", conclusion: "success" },
        {
          wf: RED,
          id: 4,
          at: "2026-12-03T06:00:00Z",
          event: "workflow_dispatch",
        },
      ]);
      const r = readLatestRelease(w.exec, "o/r", "v0.315.0");
      expect(r).toMatchObject({ id: 4, workflow: RED, conclusion: "failure" });
      expect(
        parkedReport({
          parkedTag: "v0.315.1",
          mainTag: "v0.315.0",
          latestRun: r,
        }).issue.action,
      ).toBe("open");
    });
    it("rejects a pin without a valid tag and unreadable answers", () => {
      const exec = () => ({ code: 0, stdout: "{}", stderr: "" });
      expect(() => readLatestRelease(exec, "o/r", "main")).toThrow(
        "no valid tag",
      );
      expect(() => readLatestRelease(exec, "o/r", "v1.2.3")).toThrow();
    });
  });

  describe("landReport (the land CLI's output)", () => {
    const parkedRow = {
      branch: "pin-land/v0.315.1",
      result: {
        action: "waiting" as const,
        why: "candidate open: main's pin v0.315.0 has no successful prod deploy yet",
        parked: { mainTag: "v0.315.0" },
      },
    };
    it("a parked pin whose latest run failed: warning, summary and outputs", () => {
      const asked: string[] = [];
      const out = landReport([parkedRow], (t) => {
        asked.push(t);
        return run();
      });
      expect(asked).toEqual(["v0.315.0"]);
      expect(out.warnings).toHaveLength(1);
      expect(out.warnings[0]).toMatch(/^::warning::/);
      expect(out.warnings[0]).not.toContain("\n");
      expect(out.summary).toContain("v0.315.1");
      expect(out.outputs).toContain("landed=false\n");
      expect(out.outputs).toContain("parked_action=open\n");
      expect(out.outputs).toContain(
        "parked_title=release parked: v0.315.1 behind v0.315.0\n",
      );
      expect(out.outputs).toContain("parked_body<<PARKED_BODY_EOF\n");
      expect(out.outputs.endsWith("\nPARKED_BODY_EOF\n")).toBe(true);
    });
    it("a busy wait or a landed pin reads nothing and reports nothing parked", () => {
      const never = () => {
        throw new Error("must not read");
      };
      const busy = {
        branch: "pin-land/v0.315.1",
        result: { action: "waiting" as const, why: "candidate open: x" },
      };
      expect(landReport([busy], never)).toEqual({
        summary: "",
        warnings: [],
        outputs: "landed=false\nparked_action=none\n",
      });
      const landed = {
        branch: "pin-land/v0.315.1",
        result: { action: "landed" as const, sha: "a".repeat(40) },
      };
      expect(landReport([landed], never).outputs).toBe(
        "landed=true\nparked_action=none\n",
      );
    });
    it("an unreadable latest run is reported as none found, never fatal", () => {
      const out = landReport([parkedRow], () => {
        throw new Error("boom");
      });
      expect(out.outputs).toContain("parked_action=none\n");
      expect(out.warnings[0]).toContain("no cloud-release-stage");
    });
  });
});
