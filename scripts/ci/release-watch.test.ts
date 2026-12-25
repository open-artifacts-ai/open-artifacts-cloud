// biome-ignore-all lint/suspicious/noTemplateCurlyInString: literal workflow expressions
// The release watcher: one automatic rerun of failed jobs, one issue per tag.
import { readFileSync } from "node:fs";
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
    expect(d.body).toContain("failed jobs are eligible for a single retry");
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

  it("closes the issue on a success, with the run link and fleet coverage distinction (#1118)", () => {
    const d = decide({ ...base, conclusion: "success", attempt: 2 });
    expect(d.action).toBe("close");
    expect(d.title).toBe("release failed: v0.330.0");
    expect(d.body).toContain(RUN);
    expect(d.body).toContain("Platform deploy verified");
    expect(d.body).toContain("fleet_done");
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
  it("no green job or uploaded action authorizes a close", () => {
    for (const action of [
      "waiting",
      "retest",
      "already",
      "landed",
      "idle",
    ] as const) {
      const d = decide({
        ...pin,
        conclusion: "success",
        failedJobs: [],
        context: { action },
      });
      expect(d.action).toBe("none");
      expect(d.log).toContain(action);
    }
    expect(
      decide({ ...pin, workflow: "pin-bump", conclusion: "success" }).action,
    ).toBe("none");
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
      context: undefined,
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

  it("keeps the same evidence when parallel failures arrive in reverse order (#1027, #1033)", () => {
    const failed = { status: "completed", conclusion: "failure" };
    const job = (name: string, step: string) => ({
      ...failed,
      name,
      steps: [{ ...failed, name: step }],
    });
    const upgrade = job("redline / redline", "Upgrade rl-a");
    const handoff = job("redline / t19", "Wait for rl-a's sealed hook key");
    const page = (...jobs: ReturnType<typeof job>[]) =>
      JSON.stringify({ jobs });
    const first = page(upgrade, handoff);
    const reversed = [page(handoff), page(upgrade)].join("\n");
    expect(verdict(reversed)).toEqual(verdict(first));
    expect(verdict(reversed).action).toBe("rerun");
    const changed = job(upgrade.name, "Install dependencies");
    const read = (body: string) =>
      collect(input, jobsExec(body), () => "x").failedJobs;
    const artifacts = [handoff, upgrade].map((j, id) => ({
      name: `worker-versions-${j.name}`,
      id: id + 1,
    }));
    const versions = collect(
      input,
      (cmd, args) =>
        args.join(" ").includes("/artifacts")
          ? { code: 0, stdout: JSON.stringify({ artifacts }), stderr: "" }
          : jobsExec(reversed)(cmd, args),
      (id) => `from ${id}`,
    );
    expect(versions.versions).toBe(
      "redline / redline:\nfrom 2\nredline / t19:\nfrom 1",
    );
    expect(read(reversed)).toEqual(read(first));
    expect(read(page(changed, handoff))).not.toEqual(read(first));
    // Repeated job names must retain every failure and sort by step.
    expect(read(page(upgrade, changed))).toEqual([
      { name: upgrade.name, failedStep: "Install dependencies" },
      { name: upgrade.name, failedStep: "Upgrade rl-a" },
    ]);
  });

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
  it("shares one watcher across existing main events and a five-minute read-only sweep", () => {
    expect(wf.on).toEqual({
      workflow_run: {
        workflows: ["release", "pin-bump", "pin-land"],
        types: ["completed"],
        branches: ["main"],
      },
      schedule: [{ cron: "*/5 * * * *" }],
    });
    expect(wf.concurrency).toEqual({
      group: "release-watch",
      "cancel-in-progress": false,
    });
    expect(wf.permissions).toEqual({});
    expect(wf.jobs.observe.permissions).toEqual({
      actions: "read",
      contents: "read",
      issues: "read",
      checks: "read",
    });
    for (const job of Object.values(wf.jobs) as {
      if: string;
      steps: Step[];
    }[]) {
      expect(job.if).toContain("open-artifacts-ai/open-artifacts-cloud");
      expect(job.if).toContain("github.ref == 'refs/heads/main'");
      expect(job.steps[0].with?.ref).toBe("${{ github.sha }}");
      expect(job.steps[0].with?.["persist-credentials"]).toBe(false);
    }
  });

  it("leaves pin refs to the existing planner and lander under their original concurrency groups", () => {
    for (const name of ["pin-bump", "pin-land"]) {
      const file = readFileSync(
        join(
          dirname(fileURLToPath(import.meta.url)),
          `../../.github/workflows/${name}.yml`,
        ),
        "utf8",
      );
      const workflow = parse(file);
      expect(workflow.on.workflow_dispatch.inputs.recovery.required).toBe(
        false,
      );
      expect(workflow["run-name"]).toContain(`${name} recovery {0}`);
      expect(workflow.concurrency.group).toContain(`'${name}'`);
      expect(workflow.concurrency["cancel-in-progress"]).toBe(false);
      expect(JSON.stringify(workflow.jobs)).not.toContain("inputs.recovery");
      if (name === "pin-land") {
        const upload = workflow.jobs.land.steps.find((s: Step) =>
          s.uses?.includes("upload-artifact"),
        );
        expect(upload.if).toContain("always()");
        expect(upload.with.name).toBe(
          "pin-land-triage-${{ github.run_attempt }}",
        );
      }
    }
  });

  it("records the failure first without making repairs depend on notification or artifact delivery", () => {
    const { observe, issue, repair } = wf.jobs;
    expect(
      observe.steps.find((s: Step) => s.uses?.includes("upload-artifact"))[
        "continue-on-error"
      ],
    ).toBe(true);
    expect(text).not.toContain("download-artifact");
    expect(issue.needs).toBe("observe");
    expect(repair.needs).toEqual(["observe", "issue"]);
    expect(repair.if).toContain(
      "!cancelled() && needs.observe.result == 'success'",
    );
    expect(repair.if).not.toContain("needs.issue.result");
    for (const job of [issue, repair]) {
      expect(job.if).toContain("needs.observe.outputs.");
    }
    expect(issue.permissions).toEqual({
      ...observe.permissions,
      issues: "write",
    });
    expect(issue.steps.at(-1).env.GH_TOKEN).toBe("${{ github.token }}");
    expect(repair.permissions).toEqual(observe.permissions);
    expect(repair.environment).toBe("release-app");
    const app = repair.steps.find((s: Step) => s.id === "app");
    expect(app.uses).toMatch(/^actions\/create-github-app-token@[0-9a-f]{40}/);
    expect(app.with["permission-actions"]).toBe("write");
    expect(app.with["permission-contents"]).toBeUndefined();
    expect(repair.steps.at(-1).env.REPAIR_TOKEN).toBe(
      "${{ steps.app.outputs.token }}",
    );
    expect(text).not.toContain("PIN_LAND_APP");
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
