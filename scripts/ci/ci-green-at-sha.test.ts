import { describe, expect, it } from "vitest";
import { ciGreenAtSha, main } from "./ci-green-at-sha.ts";
import type { Exec } from "./gh-retry.ts";
import { PIN_ONLY_STEP } from "./pin-only-step.ts";

// A flaky CI on main's push must not strand a commit that already passed CI in
// full: any completed ci.yml run at the EXACT sha, on any branch (the pin-land
// run that put the commit on main included), with every required job reading
// success through gh-reading.ts, proves it (cloud #729). Unknown or missing
// refuses.

const REPO = "o/cloud";
const SHA = "a".repeat(40);
const OTHER = "b".repeat(40);
const REQ = ["scripts", "lint", "e2e (admin)"];
const job = (
  name: string,
  status: unknown = "completed",
  conclusion: unknown = "success",
) => ({
  name,
  status,
  conclusion,
  run_attempt: 1,
  started_at: "2026-12-04T00:01:00Z",
  steps: [
    { name: "Set up job", status: "completed", conclusion: "success" },
    { name: PIN_ONLY_STEP, status: "completed", conclusion: "skipped" },
  ],
});
const green = () => REQ.map((n) => job(n));
const run = (id: number, o: Record<string, unknown> = {}) => ({
  id,
  head_sha: SHA,
  head_branch: "main",
  event: "push",
  status: "completed",
  conclusion: "success",
  created_at: "2026-12-04T00:00:00Z",
  run_attempt: 1,
  run_started_at: "2026-12-04T00:00:00Z",
  ...o,
});
type World = { runs: unknown[]; jobs: Record<number, unknown> };
function fake(w: World): { exec: Exec; calls: string[] } {
  const calls: string[] = [];
  const exec: Exec = (_c, args) => {
    const p = args.at(-1) ?? "";
    calls.push(p);
    if (p.includes("/workflows/ci.yml/runs"))
      return {
        code: 0,
        stdout: JSON.stringify({ workflow_runs: w.runs }),
        stderr: "",
      };
    const m = /actions\/runs\/(\d+)\/jobs/.exec(p);
    if (m && w.jobs[Number(m[1])] !== undefined) {
      const jobs = w.jobs[Number(m[1])] as unknown[];
      return {
        code: 0,
        stdout: JSON.stringify({ total_count: jobs.length, jobs }),
        stderr: "",
      };
    }
    return { code: 1, stdout: "", stderr: "HTTP 404" };
  };
  return { exec, calls };
}
const go = (w: World, sha = SHA) => ciGreenAtSha(fake(w).exec, REPO, sha, REQ);

describe("ciGreenAtSha", () => {
  it("passes on main's own green push run", () => {
    expect(go({ runs: [run(1)], jobs: { 1: green() } })).toEqual({
      ok: true,
      run: 1,
    });
  });

  it("a green pin-land run at the same sha passes while main's push run is red", () => {
    const w: World = {
      runs: [
        run(2, {
          head_branch: "main",
          conclusion: "failure",
          created_at: "2026-12-04T01:00:00Z",
        }),
        run(1, { head_branch: "pin-land/v0.336.2", event: "push" }),
      ],
      jobs: {
        2: [
          job("scripts"),
          job("lint", "completed", "failure"),
          job("e2e (admin)"),
        ],
        1: green(),
      },
    };
    expect(go(w)).toEqual({ ok: true, run: 1 });
  });

  it("accepts a run on any branch and any event", () => {
    for (const o of [
      { head_branch: "feature" },
      { event: "pull_request" },
      { event: "merge_group" },
    ])
      expect(
        go({ runs: [run(1, o)], jobs: { 1: green() } }).ok,
        JSON.stringify(o),
      ).toBe(true);
  });

  it("a red-only sha refuses", () => {
    const red = [
      job("scripts"),
      job("lint", "completed", "failure"),
      job("e2e (admin)"),
    ];
    expect(
      go({
        runs: [
          run(1, { conclusion: "failure" }),
          run(2, { conclusion: "failure" }),
        ],
        jobs: { 1: red, 2: red },
      }).ok,
    ).toBe(false);
  });

  it("an unknown required job refuses", () => {
    for (const j of [
      job("lint", "in_progress", null),
      job("lint", "completed", null),
      job("lint", "completed", "neutral"),
      job("lint", "completed", "skipped"),
      job("lint", null, null),
      job("lint", "queued", null),
    ])
      expect(
        go({
          runs: [run(1)],
          jobs: { 1: [job("scripts"), j, job("e2e (admin)")] },
        }).ok,
        JSON.stringify(j),
      ).toBe(false);
  });

  it("a missing or duplicated required job refuses", () => {
    expect(
      go({ runs: [run(1)], jobs: { 1: [job("scripts"), job("lint")] } }).ok,
    ).toBe(false);
    expect(
      go({ runs: [run(1)], jobs: { 1: [...green(), job("lint")] } }).ok,
    ).toBe(false);
  });

  it("a run that concluded red refuses even when the required jobs read green", () => {
    expect(
      go({ runs: [run(1, { conclusion: "failure" })], jobs: { 1: green() } })
        .ok,
    ).toBe(false);
    expect(
      go({ runs: [run(1, { conclusion: null })], jobs: { 1: green() } }).ok,
    ).toBe(false);
  });

  it("red then green passes: an earlier red run never vetoes a later fully green one", () => {
    const red = [
      job("scripts"),
      job("lint", "completed", "failure"),
      job("e2e (admin)"),
    ];
    const w: World = {
      runs: [
        run(1, { conclusion: "failure", created_at: "2026-12-04T00:00:00Z" }),
        run(2, {
          head_branch: "pin-land/v1",
          created_at: "2026-12-04T01:00:00Z",
        }),
      ],
      jobs: { 1: red, 2: green() },
    };
    expect(go(w)).toEqual({ ok: true, run: 2 });
    // and a green run followed by a red one passes too
    w.runs = [
      run(1, { created_at: "2026-12-04T00:00:00Z" }),
      run(2, { conclusion: "failure", created_at: "2026-12-04T01:00:00Z" }),
    ];
    w.jobs = { 1: green(), 2: red };
    expect(go(w)).toEqual({ ok: true, run: 1 });
  });

  describe("reruns", () => {
    const at = (attempt: number, started: string) => (n: string) => ({
      ...job(n),
      run_attempt: attempt,
      started_at: started,
    });
    const rerun = { run_attempt: 2, run_started_at: "2026-12-04T02:00:00Z" };
    it("a whole-workflow rerun counts: every required job ran in the latest attempt", () => {
      const jobs = REQ.map(at(2, "2026-12-04T02:00:30Z"));
      expect(go({ runs: [run(1, rerun)], jobs: { 1: jobs } })).toEqual({
        ok: true,
        run: 1,
      });
    });
    it("a failed-only rerun refuses: a required job carried from an earlier attempt", () => {
      const jobs = [
        at(1, "2026-12-04T00:01:00Z")("scripts"),
        at(2, "2026-12-04T02:00:30Z")("lint"),
        at(1, "2026-12-04T00:01:00Z")("e2e (admin)"),
      ];
      const r = go({ runs: [run(1, rerun)], jobs: { 1: jobs } });
      expect(r.ok).toBe(false);
      expect(JSON.stringify(r)).toContain("failed-only rerun");
    });
    it("a job whose attempt matches but that started before the latest attempt refuses", () => {
      const jobs = REQ.map(at(2, "2026-12-04T00:01:00Z"));
      expect(go({ runs: [run(1, rerun)], jobs: { 1: jobs } }).ok).toBe(false);
    });
    it("a missing attempt or start time refuses", () => {
      for (const drop of ["run_attempt", "started_at"]) {
        const jobs = green().map((j) => ({ ...j, [drop]: undefined }));
        expect(go({ runs: [run(1)], jobs: { 1: jobs } }).ok, drop).toBe(false);
      }
      expect(
        go({
          runs: [run(1, { run_started_at: undefined })],
          jobs: { 1: green() },
        }).ok,
      ).toBe(false);
    });
  });

  describe("the run must be the full ci.yml, not the pin-only short path", () => {
    const withStep = (st: { status?: unknown; conclusion?: unknown }) =>
      green().map((j) =>
        j.name === "lint"
          ? {
              ...j,
              steps: [
                {
                  name: "Set up job",
                  status: "completed",
                  conclusion: "success",
                },
                { name: PIN_ONLY_STEP, ...st },
              ],
            }
          : j,
      );
    it("passes when the pin-only step was skipped", () => {
      const jobs = withStep({ status: "completed", conclusion: "skipped" });
      expect(go({ runs: [run(1)], jobs: { 1: jobs } }).ok).toBe(true);
    });
    it("refuses when the pin-only step ran, green or red", () => {
      for (const conclusion of ["success", "failure"]) {
        const r = go({
          runs: [run(1)],
          jobs: { 1: withStep({ status: "completed", conclusion }) },
        });
        expect(r.ok, conclusion).toBe(false);
        expect(JSON.stringify(r)).toContain("pin-only");
      }
    });
    it("refuses when the pin-only step is unknown", () => {
      for (const st of [
        { status: "pending", conclusion: null },
        { status: "completed", conclusion: null },
        { status: "in_progress", conclusion: null },
        {},
      ])
        expect(
          go({ runs: [run(1)], jobs: { 1: withStep(st) } }).ok,
          JSON.stringify(st),
        ).toBe(false);
    });
    it("refuses when lint has missing steps data", () => {
      const jobs = green().map((j) =>
        j.name === "lint" ? { ...j, steps: undefined } : j,
      );
      const r = go({ runs: [run(1)], jobs: { 1: jobs } });
      expect(r.ok).toBe(false);
      expect(JSON.stringify(r)).toContain("lint");
    });
    it("a pin-only run does not veto a later full green one", () => {
      const w: World = {
        runs: [
          run(1, { created_at: "2026-12-04T00:00:00Z" }),
          run(2, { created_at: "2026-12-04T01:00:00Z" }),
        ],
        jobs: {
          1: withStep({ status: "completed", conclusion: "success" }),
          2: green(),
        },
      };
      expect(go(w)).toEqual({ ok: true, run: 2 });
    });
  });

  it("a different sha refuses", () => {
    expect(
      go({ runs: [run(1, { head_sha: OTHER })], jobs: { 1: green() } }).ok,
    ).toBe(false);
    expect(go({ runs: [run(1)], jobs: { 1: green() } }, OTHER).ok).toBe(false);
  });

  it("a run that is not completed refuses, even with green jobs so far", () => {
    expect(
      go({
        runs: [run(1, { status: "in_progress", conclusion: null })],
        jobs: { 1: green() },
      }).ok,
    ).toBe(false);
    expect(
      go({
        runs: [run(1, { status: "queued", conclusion: null })],
        jobs: { 1: green() },
      }).ok,
    ).toBe(false);
  });

  it("no run, an API error or an unreadable job list refuses", () => {
    expect(go({ runs: [], jobs: {} }).ok).toBe(false);
    expect(go({ runs: [run(1)], jobs: {} }).ok).toBe(false);
    const bad: Exec = () => ({ code: 1, stdout: "", stderr: "HTTP 500 boom" });
    expect(ciGreenAtSha(bad, REPO, SHA, REQ).ok).toBe(false);
  });

  it("a job list that spans pages refuses", () => {
    const exec: Exec = (_c, args) =>
      (args.at(-1) ?? "").includes("/jobs")
        ? {
            code: 0,
            stdout: JSON.stringify({ total_count: 150, jobs: green() }),
            stderr: "",
          }
        : {
            code: 0,
            stdout: JSON.stringify({ workflow_runs: [run(1)] }),
            stderr: "",
          };
    expect(ciGreenAtSha(exec, REPO, SHA, REQ).ok).toBe(false);
  });

  it("asks for runs at the exact sha, any branch, latest attempt's jobs", () => {
    const { exec, calls } = fake({ runs: [run(1)], jobs: { 1: green() } });
    ciGreenAtSha(exec, REPO, SHA, REQ);
    expect(calls[0]).toContain(`head_sha=${SHA}`);
    expect(calls[0]).not.toContain("branch=");
    expect(calls.some((c) => c.includes("/jobs?filter=latest"))).toBe(true);
  });
});

describe("main", () => {
  it("exits 0 on green, 1 on refusal, 2 on a bad call", () => {
    expect(
      main(
        [REPO, SHA, ...REQ],
        fake({ runs: [run(1)], jobs: { 1: green() } }).exec,
      ),
    ).toBe(0);
    expect(main([REPO, SHA, ...REQ], fake({ runs: [], jobs: {} }).exec)).toBe(
      1,
    );
    expect(main([REPO], fake({ runs: [], jobs: {} }).exec)).toBe(2);
    expect(
      main([REPO, "nope", ...REQ], fake({ runs: [], jobs: {} }).exec),
    ).toBe(2);
  });
});
