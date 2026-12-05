// biome-ignore-all lint/suspicious/noTemplateCurlyInString: literal workflow expressions
// The release watcher: one automatic rerun of failed jobs, one issue per tag.
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { reading } from "./gh-reading.ts";
import type { Exec } from "./gh-retry.ts";
import {
  collect,
  decide,
  parsePin,
  parseRunName,
  workflowOf,
} from "./release-watch.ts";

const RUN = "https://github.com/o/r/actions/runs/42";
const base = {
  status: "completed",
  conclusion: "failure",
  attempt: 1,
  runName: "release",
  tag: "v0.330.0",
  runUrl: RUN,
  failedJobs: [{ name: "staging", failedStep: "Deploy workers" }],
  versions: "api 1234\nweb 5678",
};

describe("decide", () => {
  it("reruns on an attempt 1 failure and names tag, stage, step, run and versions", () => {
    const d = decide(base);
    expect(d.action).toBe("rerun");
    expect(d.tag).toBe("v0.330.0");
    expect(d.title).toBe("release failed: v0.330.0");
    expect(d.body).toContain("attempt 1 failed");
    expect(d.body).toContain("rerunning the failed jobs once");
    expect(d.body).toContain("v0.330.0");
    expect(d.body).toContain("staging");
    expect(d.body).toContain("Deploy workers");
    expect(d.body).toContain(RUN);
    expect(d.body).toContain("api 1234");
  });

  it("says versions were not recorded when there are none", () => {
    const d = decide({ ...base, versions: undefined });
    expect(d.body).toContain("per-Worker versions: not recorded");
  });

  it("gives up on an attempt 2 failure and reruns nothing", () => {
    const d = decide({ ...base, attempt: 2 });
    expect(d.action).toBe("gaveup");
    expect(d.body).toContain("gave up");
    expect(d.body).toContain("Deploy workers");
    expect(d.body).toContain(RUN);
  });

  it("closes the issue on a success, with the run link", () => {
    const d = decide({ ...base, conclusion: "success", attempt: 2 });
    expect(d.action).toBe("close");
    expect(d.title).toBe("release failed: v0.330.0");
    expect(d.body).toContain(RUN);
  });

  it("treats a success with no earlier failure as a harmless close", () => {
    const d = decide({ ...base, conclusion: "success", attempt: 1 });
    expect(d.action).toBe("close");
  });

  it("does nothing for a cancelled run, and says so", () => {
    const d = decide({ ...base, conclusion: "cancelled" });
    expect(d.action).toBe("none");
    expect(d.log).toBe("cancelled: left alone");
    expect(decide({ ...base, conclusion: "skipped" }).action).toBe("none");
  });

  it("names the raw values when it does nothing for an unknown reading", () => {
    const d = decide({ ...base, status: "in_progress", conclusion: null });
    expect(d.action).toBe("none");
    expect(d.log).toContain("in_progress");
    expect(d.log).toContain("null");
  });

  it("titles a drill run apart", () => {
    const d = decide({ ...base, runName: "release (drill)" });
    expect(d.tag).toBe("v0.330.0");
    expect(d.title).toBe("release drill failed: v0.330.0");
    expect(d.action).toBe("rerun");
  });

  it("throws on a run name or tag it cannot read", () => {
    expect(() => decide({ ...base, runName: "something else" })).toThrow();
    expect(() => decide({ ...base, tag: "latest" })).toThrow();
    expect(parseRunName("release (drill)")).toEqual({ drill: true });
    expect(parseRunName("release")).toEqual({ drill: false });
  });

  it("reads the tag from PUBLIC_PIN text", () => {
    expect(parsePin("# c\ntag=v0.329.0\nsha=abc\n")).toBe("v0.329.0");
    expect(() => parsePin("nothing here")).toThrow();
    expect(() => parsePin("tag=bad")).toThrow();
  });
});

const STATUSES = [
  "completed",
  "in_progress",
  "queued",
  "waiting",
  "requested",
  "pending",
  null,
  undefined,
];
const CONCLUSIONS = [
  "success",
  "failure",
  "timed_out",
  "cancelled",
  "startup_failure",
  "skipped",
  "neutral",
  "action_required",
  "stale",
  null,
  undefined,
  "garbage",
];

describe("decide over every reading", () => {
  it("acts only on an explicit result, for attempts 1, 2 and 3", () => {
    for (const st of STATUSES)
      for (const c of CONCLUSIONS)
        for (const attempt of [1, 2, 3]) {
          const r = reading(st, c);
          const want =
            r === "success"
              ? "close"
              : r === "failed" && c !== "cancelled"
                ? attempt === 1
                  ? "rerun"
                  : "gaveup"
                : "none";
          const d = decide({ ...base, status: st, conclusion: c, attempt });
          expect(d.action, `${st} ${c} ${attempt}`).toBe(want);
          if (want === "none") expect(d.log).not.toBe("");
        }
  });

  it("treats an attempt that is not a positive integer as unknown", () => {
    for (const attempt of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])
      for (const c of ["success", "failure"])
        expect(decide({ ...base, conclusion: c, attempt }).action).toBe("none");
  });
});

describe("pin-bump and pin-land runs", () => {
  const pin = {
    ...base,
    workflow: "pin-land" as const,
    runName: "pin-land",
    tag: "",
  };
  it("a red run writes one message on the issue for that workflow and reruns nothing", () => {
    for (const attempt of [1, 2]) {
      const d = decide({ ...pin, attempt });
      expect(d.action).toBe("pinfailed");
      expect(d.title).toBe("pin failed: pin-land");
      expect(d.body).toContain(RUN);
      expect(d.body).toContain("Deploy workers");
    }
    expect(decide({ ...pin, workflow: "pin-bump" }).title).toBe(
      "pin failed: pin-bump",
    );
  });
  it("a later green run of the same workflow closes the issue", () => {
    const d = decide({ ...pin, conclusion: "success", failedJobs: [] });
    expect(d.action).toBe("close");
    expect(d.title).toBe("pin failed: pin-land");
  });
  it("a cancelled or skipped run is left alone", () => {
    expect(decide({ ...pin, conclusion: "cancelled" }).action).toBe("none");
    expect(decide({ ...pin, conclusion: "skipped" }).action).toBe("none");
  });
  it("a green run in which no job ran closes nothing", () => {
    const d = decide({
      ...pin,
      conclusion: "success",
      failedJobs: [],
      ranAJob: false,
    });
    expect(d.action).toBe("none");
  });
  it("names the workflow from its file path", () => {
    expect(workflowOf(".github/workflows/pin-bump.yml")).toBe("pin-bump");
    expect(workflowOf(".github/workflows/pin-land.yml")).toBe("pin-land");
    expect(workflowOf(".github/workflows/release.yml")).toBe("release");
    expect(() => workflowOf(".github/workflows/ci.yml")).toThrow();
  });
  it("collect reads no PUBLIC_PIN for pin-bump, and fails open on pin-land triage enrichment", () => {
    const calls: string[][] = [];
    const ex: Exec = (_c, args) => {
      calls.push(args);
      const url = args.join(" ");
      if (url.includes("/jobs"))
        return {
          code: 0,
          stdout: JSON.stringify({
            jobs: [
              {
                name: "land",
                status: "completed",
                conclusion: "failure",
                steps: [
                  { name: "Land", status: "completed", conclusion: "failure" },
                ],
              },
            ],
          }),
          stderr: "",
        };
      if (url.includes("/artifacts"))
        return { code: 0, stdout: '{"artifacts":[]}', stderr: "" };
      return { code: 1, stdout: "", stderr: "unexpected" };
    };
    const bumpOut = collect(
      {
        repo: "o/r",
        runId: "41",
        status: "completed",
        conclusion: "failure",
        attempt: 1,
        runName: "pin-bump",
        workflow: "pin-bump",
        runUrl: RUN,
        headSha: "a".repeat(40),
      },
      ex,
      () => "x",
    );
    expect(bumpOut.failedJobs).toEqual([{ name: "land", failedStep: "Land" }]);
    expect(calls.flat().join(" ")).not.toContain("PUBLIC_PIN");

    const landOut = collect(
      {
        repo: "o/r",
        runId: "42",
        status: "completed",
        conclusion: "failure",
        attempt: 1,
        runName: "pin-land",
        workflow: "pin-land",
        runUrl: RUN,
        headSha: "a".repeat(40),
      },
      ex,
      () => "x",
    );
    expect(landOut.failedJobs).toEqual([{ name: "land", failedStep: "Land" }]);
    expect(landOut.pinLandTriage).toEqual({});
    const decided = decide(landOut);
    expect(decided.action).toBe("pinfailed");
    expect(decided.body).toContain(RUN);
    expect(decided.body).toContain("scripts/dev-overlay.sh");
  });
  it("reads the attempt-scoped pin-land-triage context artifact and queries that exact CI run attempt", () => {
    const calls: string[][] = [];
    const branchSha = "b".repeat(40);
    const oldPinSha = "1".repeat(40);
    const newPinSha = "2".repeat(40);
    const ex: Exec = (_c, args) => {
      calls.push(args);
      const url = args.join(" ");
      if (url.includes("/actions/runs/42/attempts/2/jobs")) {
        return {
          code: 0,
          stdout: JSON.stringify({
            jobs: [
              {
                name: "land",
                status: "completed",
                conclusion: "failure",
                steps: [
                  { name: "Land", status: "completed", conclusion: "failure" },
                ],
              },
            ],
          }),
          stderr: "",
        };
      }
      if (url.includes("/actions/runs/42/artifacts")) {
        return {
          code: 0,
          stdout: JSON.stringify({
            artifacts: [
              { id: 76, name: "pin-land-triage-1", expired: false },
              { id: 77, name: "pin-land-triage-2", expired: false },
            ],
          }),
          stderr: "",
        };
      }
      if (url.includes(`contents/PUBLIC_PIN?ref=${"a".repeat(40)}`)) {
        return {
          code: 0,
          stdout: `tag=v0.350.0\nsha=${oldPinSha}\n`,
          stderr: "",
        };
      }
      if (url.includes(`contents/PUBLIC_PIN?ref=${branchSha}`)) {
        return {
          code: 0,
          stdout: `tag=v0.351.0\nsha=${newPinSha}\n`,
          stderr: "",
        };
      }
      if (url.includes("/compare/")) {
        return {
          code: 0,
          stdout: JSON.stringify({ total_commits: 0, commits: [] }),
          stderr: "",
        };
      }
      if (url.includes("/actions/runs/9000/attempts/1/jobs")) {
        return {
          code: 0,
          stdout: JSON.stringify({
            jobs: [
              {
                name: "typecheck",
                status: "completed",
                conclusion: "failure",
                steps: [
                  {
                    name: "Run tsc",
                    status: "completed",
                    conclusion: "failure",
                  },
                ],
              },
            ],
          }),
          stderr: "",
        };
      }
      if (url.endsWith("/actions/runs/9000")) {
        return {
          code: 0,
          stdout: JSON.stringify({
            id: 9000,
            status: "completed",
            conclusion: "failure",
            run_attempt: 1,
            html_url: "https://github.com/o/r/actions/runs/9000",
          }),
          stderr: "",
        };
      }
      return { code: 1, stdout: "", stderr: `unexpected: ${url}` };
    };
    const readArt = (id: number, file?: string) => {
      expect(id).toBe(77);
      expect(file).toBe("pin-land-triage.json");
      return JSON.stringify({
        runAttempt: 2,
        branch: "pin-land/v0.351.0",
        branchHeadSha: branchSha,
        ciRunId: 9000,
        ciRunAttempt: 1,
        ciRunUrl: "https://github.com/o/r/actions/runs/9000",
      });
    };
    const out = collect(
      {
        repo: "o/r",
        runId: "42",
        status: "completed",
        conclusion: "failure",
        attempt: 2,
        runName: "pin-land",
        workflow: "pin-land",
        runUrl: RUN,
        headSha: "a".repeat(40),
      },
      ex,
      readArt,
    );
    expect(out.runUrl).toBe(`${RUN}/attempts/2`);
    expect(out.pinLandTriage?.branch).toBe("pin-land/v0.351.0");
    expect(out.pinLandTriage?.branchHeadSha).toBe(branchSha);
    expect(out.pinLandTriage?.ciRunUrl).toBe(
      "https://github.com/o/r/actions/runs/9000/attempts/1",
    );
    expect(out.pinLandTriage?.failedCiJobs).toEqual([
      { name: "typecheck", failedStep: "Run tsc" },
    ]);
    expect(calls.flat().join(" ")).toContain(
      "/actions/runs/42/attempts/2/jobs",
    );
    expect(calls.flat().join(" ")).toContain(
      "/actions/runs/9000/attempts/1/jobs",
    );
    expect(calls.flat().join(" ")).not.toContain("git/matching-refs");
  });

  it("ignores a triage context artifact whose runAttempt does not match the watched attempt", () => {
    const ex: Exec = (_c, args) => {
      const url = args.join(" ");
      if (url.includes("/actions/runs/42/attempts/2/jobs")) {
        return {
          code: 0,
          stdout: JSON.stringify({
            jobs: [
              {
                name: "land",
                status: "completed",
                conclusion: "failure",
                steps: [
                  { name: "Land", status: "completed", conclusion: "failure" },
                ],
              },
            ],
          }),
          stderr: "",
        };
      }
      if (url.includes("/actions/runs/42/artifacts")) {
        return {
          code: 0,
          stdout: JSON.stringify({
            artifacts: [{ id: 76, name: "pin-land-triage", expired: false }],
          }),
          stderr: "",
        };
      }
      if (url.includes("contents/PUBLIC_PIN")) {
        return {
          code: 0,
          stdout: `tag=v0.350.0\nsha=${"1".repeat(40)}\n`,
          stderr: "",
        };
      }
      return { code: 1, stdout: "", stderr: `unexpected: ${url}` };
    };
    const out = collect(
      {
        repo: "o/r",
        runId: "42",
        status: "completed",
        conclusion: "failure",
        attempt: 2,
        runName: "pin-land",
        workflow: "pin-land",
        runUrl: RUN,
        headSha: "a".repeat(40),
      },
      ex,
      () =>
        JSON.stringify({
          runAttempt: 1,
          branch: "pin-land/v0.351.0",
          branchHeadSha: "b".repeat(40),
        }),
    );
    expect(out.pinLandTriage?.branch).toBeUndefined();
  });
});

describe("reading in the watcher", () => {
  it("an unreadable conclusion changes nothing", () => {
    for (const conclusion of ["", "neutral", "stale", "weird"])
      expect(decide({ ...base, conclusion }).action, conclusion).toBe("none");
    expect(decide({ ...base, conclusion: "startup_failure" }).action).toBe(
      "rerun",
    );
  });
});

describe("collect", () => {
  const jobs = {
    jobs: [
      {
        name: "build",
        status: "completed",
        conclusion: "success",
        steps: [{ name: "Build", conclusion: "success" }],
      },
      {
        name: "staging",
        status: "completed",
        conclusion: "failure",
        steps: [
          { name: "Set up job", status: "completed", conclusion: "success" },
          {
            name: "Deploy workers",
            status: "completed",
            conclusion: "failure",
          },
        ],
      },
    ],
  };
  const input = {
    repo: "o/r",
    runId: "42",
    status: "completed",
    conclusion: "failure" as string | null,
    attempt: 1,
    runName: "release",
    runUrl: RUN,
    headSha: "a".repeat(40),
  };
  const fake =
    (arts: unknown, calls: string[][] = []): Exec =>
    (_cmd, args) => {
      calls.push(args);
      const url = args.join(" ");
      if (url.includes("contents/PUBLIC_PIN")) {
        calls.push(["pin", url]);
        return { code: 0, stdout: "tag=v0.330.0\nsha=x\n", stderr: "" };
      }
      if (url.includes("/jobs"))
        return { code: 0, stdout: JSON.stringify(jobs), stderr: "" };
      if (url.includes("/artifacts"))
        return { code: 0, stdout: JSON.stringify(arts), stderr: "" };
      return { code: 1, stdout: "", stderr: "unexpected" };
    };

  it("reads the failed job, its step and its versions artifact", () => {
    const calls: string[][] = [];
    const arts = {
      artifacts: [{ id: 9, name: "worker-versions-staging", expired: false }],
    };
    const out = collect(input, fake(arts, calls), (id) => `from ${id}`);
    expect(out.failedJobs).toEqual([
      { name: "staging", failedStep: "Deploy workers" },
    ]);
    expect(out.versions).toContain("from 9");
    expect(out.tag).toBe("v0.330.0");
    expect(calls.flat().join(" ")).toContain(`ref=${"a".repeat(40)}`);
    expect(calls.flat().join(" ")).toContain("vnd.github.raw+json");
    expect(calls.flat().join(" ")).toContain(
      "/actions/runs/42/attempts/1/jobs",
    );
    expect(out.runUrl).toBe(`${RUN}/attempts/1`);
  });

  it("leaves versions empty when no artifact exists", () => {
    const out = collect(input, fake({ artifacts: [] }), () => "x");
    expect(out.versions).toBeUndefined();
  });

  it("reads only the tag on a success", () => {
    const calls: string[][] = [];
    const out = collect(
      { ...input, conclusion: "success" },
      fake({ artifacts: [] }, calls),
      () => "x",
    );
    expect(out.failedJobs).toEqual([]);
    expect(out.tag).toBe("v0.330.0");
    expect(calls.flat().join(" ")).not.toContain("/jobs");
  });

  const jobsExec =
    (body: string): Exec =>
    (_c, args) => {
      const url = args.join(" ");
      if (url.includes("contents/PUBLIC_PIN"))
        return { code: 0, stdout: "tag=v0.330.0\n", stderr: "" };
      if (url.includes("/jobs")) return { code: 0, stdout: body, stderr: "" };
      return { code: 0, stdout: '{"artifacts":[]}', stderr: "" };
    };
  const verdict = (body: string) => {
    const out = collect(input, jobsExec(body), () => "x");
    return decide({ ...out, attempt: 1 });
  };

  it("does not rerun for a job completed with a null conclusion", () => {
    const body = JSON.stringify({
      jobs: [{ name: "staging", status: "completed", conclusion: null }],
    });
    const d = verdict(body);
    expect(d.action).toBe("none");
    expect(d.log).not.toBe("");
  });

  it("does not rerun for a pending step with no conclusion", () => {
    const body = JSON.stringify({
      jobs: [
        {
          name: "staging",
          status: "in_progress",
          conclusion: null,
          steps: [{ name: "Deploy workers", status: "pending" }],
        },
      ],
    });
    expect(verdict(body).action).toBe("none");
  });

  it("names a failed job whose failed step is unreadable as unknown, still rerunning", () => {
    const body = JSON.stringify({
      jobs: [
        {
          name: "staging",
          status: "completed",
          conclusion: "failure",
          steps: [{ name: "Deploy workers", status: "pending" }],
        },
      ],
    });
    const d = verdict(body);
    expect(d.action).toBe("rerun");
    expect(d.body).toContain("failed step: unknown");
  });

  it("does not rerun for an unreadable or wrongly shaped job list", () => {
    for (const body of ["not json", "{}", '{"jobs":"x"}', "[]", '{"jobs":[]}'])
      expect(verdict(body).action, body).toBe("none");
    const broken: Exec = (_c, args) =>
      args.join(" ").includes("PUBLIC_PIN")
        ? { code: 0, stdout: "tag=v0.330.0\n", stderr: "" }
        : { code: 1, stdout: "", stderr: "boom" };
    const out = collect(input, broken, () => "x");
    expect(decide({ ...out, attempt: 1 }).action).toBe("none");
  });

  it("keeps the action when the artifact cannot be read", () => {
    const arts = {
      artifacts: [{ id: 9, name: "worker-versions-staging", expired: false }],
    };
    const out = collect(input, fake(arts), () => {
      throw new Error("download failed");
    });
    expect(out.versions).toBeUndefined();
    expect(decide({ ...out, attempt: 1 }).action).toBe("rerun");
    const noList: Exec = (_c, args) => {
      const u = args.join(" ");
      if (u.includes("PUBLIC_PIN"))
        return { code: 0, stdout: "tag=v0.330.0\n", stderr: "" };
      if (u.includes("/jobs"))
        return { code: 0, stdout: JSON.stringify(jobs), stderr: "" };
      return { code: 0, stdout: "junk", stderr: "" };
    };
    const o2 = collect(input, noList, () => "x");
    expect(decide({ ...o2, attempt: 1 }).action).toBe("rerun");
    expect(decide({ ...o2, attempt: 1 }).body).toContain("not recorded");
  });

  it("throws only when the tag cannot be read", () => {
    const badPin: Exec = () => ({ code: 0, stdout: "junk", stderr: "" });
    expect(() => collect(input, badPin, () => "x")).toThrow();
  });
});

const text = readFileSync(
  join(
    dirname(fileURLToPath(import.meta.url)),
    "../../.github/workflows/release-watch.yml",
  ),
  "utf8",
);
const wf = parse(text);
type Step = {
  id?: string;
  name?: string;
  uses?: string;
  run?: string;
  with?: Record<string, string>;
  env?: Record<string, string>;
};
const allSteps = (): Step[] =>
  Object.values(wf.jobs as Record<string, { steps: Step[] }>).flatMap(
    (j) => j.steps,
  );

describe("release-watch.yml", () => {
  it("runs only when release, pin-bump or pin-land completes, on main of the cloud repo", () => {
    expect(Object.keys(wf.on)).toEqual(["workflow_run"]);
    expect(wf.on.workflow_run).toEqual({
      workflows: ["release", "pin-bump", "pin-land"],
      types: ["completed"],
    });
    expect(wf.permissions).toEqual({});
    for (const job of Object.values(
      wf.jobs as Record<string, { if?: string }>,
    )) {
      expect(job.if ?? "").toContain("open-artifacts-ai/open-artifacts-cloud");
    }
    expect(String(wf.jobs.decide.if)).toContain(
      "github.event.workflow_run.head_branch == 'main'",
    );
  });

  it("serializes concurrency by workflow name so concurrent failures cannot create duplicate issues", () => {
    expect(wf.concurrency).toEqual({
      group: "release-watch-${{ github.event.workflow_run.name }}",
      "cancel-in-progress": false,
    });
  });

  it("reruns only failed jobs, only when the action is rerun", () => {
    const job = wf.jobs.rerun;
    expect(String(job.if)).toContain("== 'rerun'");
    expect(String(wf.jobs.decide.steps[2].env.STATUS)).toContain(
      "workflow_run.status",
    );
    for (const a of ["rerun", "gaveup", "pinfailed", "close"])
      expect(String(wf.jobs.issue.if)).toContain(a);
    expect(String(wf.jobs.issue.if)).not.toContain("!= 'none'");
    expect(job.environment).toBe("release-app");
    const steps = job.steps as Step[];
    const app = steps.find((s) => s.id === "app");
    expect(app?.uses).toMatch(/^actions\/create-github-app-token@[0-9a-f]{40}/);
    expect(app?.with?.["permission-actions"]).toBe("write");
    const rerun = steps.find((s) => s.run?.includes("gh run rerun"));
    expect(rerun?.env?.GH_TOKEN).toBe("${{ steps.app.outputs.token }}");
    expect(rerun?.run).toContain(
      'gh run rerun "$RUN_ID" --failed --repo "$REPO"',
    );
    for (const s of allSteps())
      for (const line of (s.run ?? "").split("\n"))
        if (line.includes("gh run rerun")) expect(line).toContain("--failed");
  });

  it("writes the issue with the default token and the blocker label", () => {
    const job = wf.jobs.issue;
    expect(job.permissions).toEqual({ issues: "write" });
    const step = (job.steps as Step[]).find((s) => s.run?.includes("gh issue"));
    expect(step?.env?.GH_TOKEN).toBe("${{ github.token }}");
    expect(step?.run).toContain("--label blocker");
    expect(step?.run).toContain("gh label create blocker");
  });

  it("paginates open blocker issues via slurp piped to jq (never --slurp with --jq) and delivers body via --body-file", () => {
    const job = wf.jobs.issue;
    const step = (job.steps as Step[]).find((s) => s.run?.includes("gh issue"));
    const run = step?.run ?? "";
    expect(run).toContain("gh api --paginate --slurp");
    expect(run).toContain("| jq -r");
    expect(run).not.toMatch(/gh api[^\n]*--slurp[^\n]*--jq/);
    expect(run).toContain("issues?state=open&labels=blocker&per_page=100");
    expect(run).toContain(".pull_request == null");
    expect(run).toContain(".title == env.TITLE");
    expect(run).not.toMatch(/gh issue list[^\n]*--limit 100/);
    expect(step?.env?.BODY).toBeUndefined();
    expect(step?.env?.BODY_FILE).toBeDefined();
    expect(run).toContain('--body-file "$BODY_FILE"');
    expect(run).not.toContain('--body "$BODY"');
    expect(run).not.toContain('--comment "$BODY"');
  });

  it("executes the exact issue-step shell script against a strict gh stub that rejects --slurp with --jq", () => {
    const job = wf.jobs.issue;
    const step = (job.steps as Step[]).find((s) => s.run?.includes("gh issue"));
    const run = step?.run ?? "";
    const dir = mkdtempSync(join(tmpdir(), "release-watch-shell-"));
    try {
      const logFile = join(dir, "gh.log");
      const bodyFile = join(dir, "body.md");
      writeFileSync(bodyFile, "pin-land failed body\nwith multiple lines\n");
      const fakeGh = join(dir, "gh");
      writeFileSync(
        fakeGh,
        `#!/usr/bin/env bash
set -euo pipefail
printf '%s\\n' "$*" >> "$FAKE_GH_LOG"
if [ "$1" = "api" ]; then
  has_slurp=0
  has_jq=0
  for arg in "$@"; do
    [ "$arg" = "--slurp" ] && has_slurp=1
    [ "$arg" = "--jq" ] && has_jq=1
  done
  if [ "$has_slurp" -eq 1 ] && [ "$has_jq" -eq 1 ]; then
    echo "cannot use --slurp with --jq" >&2
    exit 1
  fi
  printf '%s' "$FAKE_GH_PAGES"
  exit 0
fi
if [ "$1" = "label" ] && [ "$2" = "list" ]; then
  printf 'blocker\\n'
  exit 0
fi
exit 0
`,
      );
      chmodSync(fakeGh, 0o755);

      const pagesWithMatch = JSON.stringify([
        [
          {
            number: 10,
            title: "pin failed: pin-land",
            pull_request: { url: "https://api.github.com/repos/o/r/pulls/10" },
          },
          { number: 11, title: "other issue" },
        ],
        [{ number: 42, title: "pin failed: pin-land" }],
      ]);

      // 1. Existing issue on page 2 -> comments via --body-file (skipping PR #10)
      const r1 = spawnSync("bash", ["-c", run], {
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${dir}:${process.env.PATH ?? ""}`,
          REPO: "o/r",
          ACTION: "pinfailed",
          TITLE: "pin failed: pin-land",
          BODY_FILE: bodyFile,
          FAKE_GH_LOG: logFile,
          FAKE_GH_PAGES: pagesWithMatch,
        },
      });
      expect(r1.status, r1.stderr).toBe(0);
      const log1 = readFileSync(logFile, "utf8");
      expect(log1).toContain(
        `issue comment 42 --repo o/r --body-file ${bodyFile}`,
      );

      // 2. No matching issue -> creates via --body-file
      writeFileSync(logFile, "");
      const r2 = spawnSync("bash", ["-c", run], {
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${dir}:${process.env.PATH ?? ""}`,
          REPO: "o/r",
          ACTION: "pinfailed",
          TITLE: "pin failed: pin-land",
          BODY_FILE: bodyFile,
          FAKE_GH_LOG: logFile,
          FAKE_GH_PAGES: JSON.stringify([[]]),
        },
      });
      expect(r2.status, r2.stderr).toBe(0);
      const log2 = readFileSync(logFile, "utf8");
      expect(log2).toContain(
        `issue create --repo o/r --title pin failed: pin-land --label blocker --body-file ${bodyFile}`,
      );

      // 3. Close action -> comments via --body-file and closes issue #42
      writeFileSync(logFile, "");
      const r3 = spawnSync("bash", ["-c", run], {
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${dir}:${process.env.PATH ?? ""}`,
          REPO: "o/r",
          ACTION: "close",
          TITLE: "pin failed: pin-land",
          BODY_FILE: bodyFile,
          FAKE_GH_LOG: logFile,
          FAKE_GH_PAGES: pagesWithMatch,
        },
      });
      expect(r3.status, r3.stderr).toBe(0);
      const log3 = readFileSync(logFile, "utf8");
      expect(log3).toContain(
        `issue comment 42 --repo o/r --body-file ${bodyFile}`,
      );
      expect(log3).toContain("issue close 42 --repo o/r");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("has no sleep, pins every action by sha, and keeps event fields out of run text", () => {
    expect(text).not.toMatch(/\bsleep\b/);
    for (const s of allSteps()) {
      if (s.uses) expect(s.uses).toMatch(/@[0-9a-f]{40}$/);
      expect(s.run ?? "").not.toContain("${{");
      expect(s.run ?? "").not.toContain("github.event");
    }
    expect(text).toMatch(/uses: \S+@[0-9a-f]{40} # v/);
  });
});
