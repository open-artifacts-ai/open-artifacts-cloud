// The release watcher: one automatic rerun of failed jobs, one issue per tag.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import type { Exec } from "./gh-retry.ts";
import { collect, decide, parsePin, parseRunName } from "./release-watch.ts";

const RUN = "https://github.com/o/r/actions/runs/42";
const base = {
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

  it("does nothing for a cancelled run", () => {
    expect(decide({ ...base, conclusion: "cancelled" }).action).toBe("none");
    expect(decide({ ...base, conclusion: "skipped" }).action).toBe("none");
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

describe("collect", () => {
  const jobs = {
    jobs: [
      {
        name: "build",
        conclusion: "success",
        steps: [{ name: "Build", conclusion: "success" }],
      },
      {
        name: "staging",
        conclusion: "failure",
        steps: [
          { name: "Set up job", conclusion: "success" },
          { name: "Deploy workers", conclusion: "failure" },
        ],
      },
    ],
  };
  const input = {
    repo: "o/r",
    runId: "42",
    conclusion: "failure",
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
    expect(calls.flat().join(" ")).toContain("filter=latest");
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

  it("throws on an unreadable answer", () => {
    const bad: Exec = () => ({ code: 0, stdout: "not json", stderr: "" });
    expect(() => collect(input, bad, () => "x")).toThrow();
    const badPin: Exec = () => ({ code: 0, stdout: "junk", stderr: "" });
    expect(() => collect(input, badPin, () => "x")).toThrow();
    const none: Exec = () => ({
      code: 0,
      stdout: JSON.stringify({ jobs: [] }),
      stderr: "",
    });
    expect(() => collect(input, none, () => "x")).toThrow();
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
  it("runs only when release completes, on main of the cloud repo", () => {
    expect(Object.keys(wf.on)).toEqual(["workflow_run"]);
    expect(wf.on.workflow_run).toEqual({
      workflows: ["release"],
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

  it("reruns only failed jobs, only when the action is rerun", () => {
    const job = wf.jobs.rerun;
    expect(String(job.if)).toContain("== 'rerun'");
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
