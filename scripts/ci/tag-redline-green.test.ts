import { describe, expect, it } from "vitest";
import type { Exec } from "./gh-retry.ts";
import {
  checkTagRedline,
  main,
  REQUIRED_LEGACY_REDLINE_JOBS,
  REQUIRED_RELEASE_REDLINE_JOBS,
  redlineVerdict,
} from "./tag-redline-green.ts";

// The staging-first protection (cloud #729): a prod deploy of a tag, by hand
// or by the release run, refuses unless a non-drill release.yml run (push or
// workflow_dispatch) at the tag's commit — or a legacy redline-staging.yml
// workflow_dispatch run for that tag — has every required redline job green.
// Every status goes through reading(): unknown or missing refuses.

const SHA = "a".repeat(40);
const job = (
  name: string,
  status: string | null,
  conclusion: string | null,
) => ({
  name,
  status,
  conclusion,
});
const ok = (name: string) => job(name, "completed", "success");
const allRelease = () => REQUIRED_RELEASE_REDLINE_JOBS.map((n) => ok(n));
const allLegacy = () => REQUIRED_LEGACY_REDLINE_JOBS.map((n) => ok(n));

describe("redlineVerdict", () => {
  it("is green only when all required redline jobs read success", () => {
    expect(
      redlineVerdict([job("build", "completed", "failure"), ...allRelease()])
        .ok,
    ).toBe(true);
    expect(redlineVerdict(allLegacy(), REQUIRED_LEGACY_REDLINE_JOBS).ok).toBe(
      true,
    );
  });
  it("fails closed when any required job (platform-tags, t19, or redline) is missing", () => {
    // Only platform-tags present while t19 and redline are absent.
    expect(redlineVerdict([ok("redline / platform-tags")]).ok).toBe(false);
    // Missing t19.
    expect(
      redlineVerdict([ok("redline / platform-tags"), ok("redline / redline")])
        .ok,
    ).toBe(false);
    // Missing redline.
    expect(
      redlineVerdict([ok("redline / platform-tags"), ok("redline / t19")]).ok,
    ).toBe(false);
    // Missing platform-tags.
    expect(
      redlineVerdict([ok("redline / t19"), ok("redline / redline")]).ok,
    ).toBe(false);
    // Duplicated required job.
    expect(redlineVerdict([...allRelease(), ok("redline / redline")]).ok).toBe(
      false,
    );
  });
  it("refuses a failed, skipped, running or unreadable required redline job", () => {
    for (const bad of [
      job("redline / redline", "completed", "failure"),
      job("redline / redline", "completed", "cancelled"),
      job("redline / redline", "completed", "skipped"),
      job("redline / redline", "in_progress", null),
      job("redline / redline", "queued", null),
      job("redline / redline", "completed", null),
      job("redline / redline", null, null),
      job("redline / redline", "completed", "neutral"),
    ])
      expect(
        redlineVerdict([
          ok("redline / platform-tags"),
          ok("redline / t19"),
          bad,
        ]).ok,
        JSON.stringify(bad),
      ).toBe(false);
  });
  it("refuses when an extra redline job is not green", () => {
    expect(
      redlineVerdict([
        ...allRelease(),
        job("redline / extra", "completed", "failure"),
      ]).ok,
    ).toBe(false);
  });
  it("refuses when there is no redline job", () => {
    expect(redlineVerdict([]).ok).toBe(false);
    expect(redlineVerdict([ok("redline-staging")]).ok).toBe(false);
    expect(redlineVerdict([ok("not redline")]).ok).toBe(false);
  });
  it("accepts modern release.yml shape where redline / caller is skipped because caller / caller succeeded", () => {
    const modernReleaseJobs = [
      ok("caller / caller"),
      job("caller / platform-tags", "completed", "skipped"),
      job("caller / fixtures", "completed", "skipped"),
      job("caller / t19", "completed", "skipped"),
      job("caller / redline", "completed", "skipped"),
      job("caller / finish-fixtures", "completed", "skipped"),
      job("redline / caller", "completed", "skipped"),
      ok("redline / platform-tags"),
      ok("redline / fixtures"),
      ok("redline / t19"),
      ok("redline / redline"),
      ok("redline / finish-fixtures"),
      job("redline-fault", "completed", "skipped"),
    ];
    expect(redlineVerdict(modernReleaseJobs)).toEqual({ ok: true });
  });
  it("refuses skipped redline / caller when caller / caller is missing", () => {
    const v = redlineVerdict([
      ...allRelease(),
      job("redline / caller", "completed", "skipped"),
    ]);
    expect(v.ok).toBe(false);
    if (!v.ok) {
      expect(v.why).toContain("redline / caller");
      expect(v.why).toContain("caller / caller");
    }
  });
  it("refuses skipped redline / caller when caller / caller is not green or is duplicated", () => {
    for (const callerJobs of [
      [job("caller / caller", "completed", "failure")],
      [job("caller / caller", "completed", "skipped")],
      [job("caller / caller", "completed", "cancelled")],
      [job("caller / caller", "in_progress", null)],
      [ok("caller / caller"), ok("caller / caller")],
    ]) {
      const v = redlineVerdict([
        ...callerJobs,
        ...allRelease(),
        job("redline / caller", "completed", "skipped"),
      ]);
      expect(v.ok, JSON.stringify(callerJobs)).toBe(false);
      if (!v.ok) {
        expect(v.why).toContain("redline / caller");
        expect(v.why).toContain("caller / caller");
      }
    }
  });
  it("refuses non-skipped, non-success redline / caller even when caller / caller succeeded", () => {
    for (const bad of [
      job("redline / caller", "completed", "failure"),
      job("redline / caller", "completed", "cancelled"),
      job("redline / caller", "in_progress", null),
      job("redline / caller", "completed", null),
    ]) {
      expect(
        redlineVerdict([ok("caller / caller"), ...allRelease(), bad]).ok,
        JSON.stringify(bad),
      ).toBe(false);
    }
  });
  it("refuses any other skipped redline / * job even when caller / caller succeeded", () => {
    for (const skipped of [
      job("redline / fixtures", "completed", "skipped"),
      job("redline / finish-fixtures", "completed", "skipped"),
      job("redline / extra", "completed", "skipped"),
    ]) {
      expect(
        redlineVerdict([ok("caller / caller"), ...allRelease(), skipped]).ok,
        JSON.stringify(skipped),
      ).toBe(false);
    }
  });
  it("does not apply the release caller / caller exception to legacy redline-staging.yml verdicts", () => {
    expect(
      redlineVerdict(
        [
          ok("caller / caller"),
          ...allLegacy(),
          job("redline / caller", "completed", "skipped"),
        ],
        REQUIRED_LEGACY_REDLINE_JOBS,
      ).ok,
    ).toBe(false);
  });
});

type Api = Record<string, unknown>;
// An exec that answers gh api paths from a table; any other path is exit 1.
function fake(api: Api): { exec: Exec; calls: string[] } {
  const calls: string[] = [];
  const exec: Exec = (_cmd, args) => {
    const path = args[1] ?? "";
    calls.push(path);
    const hit = Object.keys(api).find((k) => path.startsWith(k));
    if (!hit) return { code: 1, stdout: "", stderr: "HTTP 404" };
    const v = api[hit];
    return {
      code: 0,
      stdout: typeof v === "string" ? v : JSON.stringify(v),
      stderr: "",
    };
  };
  return { exec, calls };
}
const R = "o/cloud";
const ref = { object: { type: "commit", sha: SHA } };
const run = (id: number, o: Record<string, unknown> = {}) => ({
  id,
  head_sha: SHA,
  event: "push",
  display_title: "release",
  ...o,
});
const legacyRun = (id: number, o: Record<string, unknown> = {}) => ({
  id,
  event: "workflow_dispatch",
  head_branch: "main",
  display_title: "redline-staging v1.2.3",
  status: "completed",
  conclusion: "success",
  head_repository: { full_name: R },
  ...o,
});
const base = (jobs: unknown, runs: unknown = [run(7)]): Api => ({
  [`repos/${R}/git/ref/tags/v1.2.3`]: ref,
  [`repos/${R}/actions/workflows/release.yml/runs`]: { workflow_runs: runs },
  [`repos/${R}/actions/runs/7/jobs`]: { jobs },
});

describe("checkTagRedline", () => {
  it("passes for a push run at the tag's commit with all required redline jobs green", () => {
    const { exec } = fake(base(allRelease()));
    expect(checkTagRedline(exec, R, "v1.2.3")).toEqual({ ok: true, run: 7 });
  });
  it("passes for a non-drill workflow_dispatch release.yml run at the tag's commit", () => {
    const { exec } = fake(
      base(allRelease(), [run(7, { event: "workflow_dispatch" })]),
    );
    expect(checkTagRedline(exec, R, "v1.2.3")).toEqual({ ok: true, run: 7 });
  });
  it("rejects a drill release.yml run even when all redline jobs are green", () => {
    const { exec } = fake(
      base(allRelease(), [
        run(7, {
          event: "workflow_dispatch",
          display_title: "release (drill)",
        }),
      ]),
    );
    expect(checkTagRedline(exec, R, "v1.2.3").ok).toBe(false);
  });
  it("accepts legacy redline-staging.yml recovery for pre-cutover tags", () => {
    const api: Api = {
      ...base([], []),
      [`repos/${R}/actions/workflows/redline-staging.yml/runs`]: {
        workflow_runs: [legacyRun(99)],
      },
      [`repos/${R}/actions/runs/99/jobs`]: { jobs: allLegacy() },
    };
    expect(checkTagRedline(fake(api).exec, R, "v1.2.3")).toEqual({
      ok: true,
      run: 99,
    });
  });
  it("never overrides a failed or pending release.yml run with a green legacy redline-staging.yml run", () => {
    for (const jobs of [
      [
        ok("redline / platform-tags"),
        ok("redline / t19"),
        job("redline / redline", "completed", "failure"),
      ],
      [
        ok("redline / platform-tags"),
        ok("redline / t19"),
        job("redline / redline", "in_progress", null),
      ],
    ]) {
      const api: Api = {
        ...base(jobs, [run(7)]),
        [`repos/${R}/actions/workflows/redline-staging.yml/runs`]: {
          workflow_runs: [legacyRun(99)],
        },
        [`repos/${R}/actions/runs/99/jobs`]: { jobs: allLegacy() },
      };
      const { exec, calls } = fake(api);
      expect(checkTagRedline(exec, R, "v1.2.3").ok).toBe(false);
      expect(calls.some((c) => c.includes("redline-staging.yml"))).toBe(false);
    }
  });
  it("paginates release.yml runs past page 1 so a failed non-drill run on page 2 blocks legacy fallback", () => {
    const drillPage1 = Array.from({ length: 100 }, (_, i) =>
      run(2000 + i, {
        event: "workflow_dispatch",
        display_title: "release (drill)",
      }),
    );
    const api: Api = {
      [`repos/${R}/git/ref/tags/v1.2.3`]: ref,
      [`repos/${R}/actions/workflows/release.yml/runs?head_sha=${SHA}&per_page=100&page=1`]:
        { total_count: 101, workflow_runs: drillPage1 },
      [`repos/${R}/actions/workflows/release.yml/runs?head_sha=${SHA}&per_page=100&page=2`]:
        { total_count: 101, workflow_runs: [run(7)] },
      [`repos/${R}/actions/runs/7/jobs`]: {
        jobs: [
          ok("redline / platform-tags"),
          ok("redline / t19"),
          job("redline / redline", "completed", "failure"),
        ],
      },
      [`repos/${R}/actions/workflows/redline-staging.yml/runs`]: {
        workflow_runs: [legacyRun(99)],
      },
      [`repos/${R}/actions/runs/99/jobs`]: { jobs: allLegacy() },
    };
    const { exec, calls } = fake(api);
    expect(checkTagRedline(exec, R, "v1.2.3").ok).toBe(false);
    expect(
      calls.some((c) => c.includes("release.yml/runs") && c.includes("page=2")),
    ).toBe(true);
    expect(calls.some((c) => c.includes("redline-staging.yml"))).toBe(false);
  });
  it("fails closed instead of falling back to legacy when release.yml pagination hits its page cap without exhausting runs", () => {
    const drillPage = Array.from({ length: 100 }, (_, i) =>
      run(3000 + i, {
        event: "workflow_dispatch",
        display_title: "release (drill)",
      }),
    );
    const api: Api = {
      [`repos/${R}/git/ref/tags/v1.2.3`]: ref,
      [`repos/${R}/actions/workflows/release.yml/runs`]: {
        total_count: 1001,
        workflow_runs: drillPage,
      },
      [`repos/${R}/actions/workflows/redline-staging.yml/runs`]: {
        workflow_runs: [legacyRun(99)],
      },
      [`repos/${R}/actions/runs/99/jobs`]: { jobs: allLegacy() },
    };
    const { exec, calls } = fake(api);
    expect(checkTagRedline(exec, R, "v1.2.3").ok).toBe(false);
    expect(calls.filter((c) => c.includes("release.yml/runs")).length).toBe(10);
    expect(calls.some((c) => c.includes("redline-staging.yml"))).toBe(false);
  });
  it("paginates legacy redline-staging.yml runs past page 1 for pre-cutover tags", () => {
    const page1 = Array.from({ length: 100 }, (_, i) =>
      legacyRun(1000 + i, { display_title: `redline-staging v0.0.${i}` }),
    );
    const api: Api = {
      ...base([], []),
      [`repos/${R}/actions/workflows/redline-staging.yml/runs?event=workflow_dispatch&branch=main&per_page=100&page=1`]:
        { total_count: 101, workflow_runs: page1 },
      [`repos/${R}/actions/workflows/redline-staging.yml/runs?event=workflow_dispatch&branch=main&per_page=100&page=2`]:
        { total_count: 101, workflow_runs: [legacyRun(99)] },
      [`repos/${R}/actions/runs/99/jobs`]: { jobs: allLegacy() },
    };
    const { exec, calls } = fake(api);
    expect(checkTagRedline(exec, R, "v1.2.3")).toEqual({
      ok: true,
      run: 99,
    });
    expect(calls.some((c) => c.includes("page=2"))).toBe(true);
  });
  it("refuses incomplete or mismatched legacy redline-staging.yml runs", () => {
    // Missing t19 in legacy run.
    const missingT19: Api = {
      ...base([], []),
      [`repos/${R}/actions/workflows/redline-staging.yml/runs`]: {
        workflow_runs: [legacyRun(99)],
      },
      [`repos/${R}/actions/runs/99/jobs`]: {
        jobs: [ok("platform-tags"), ok("redline")],
      },
    };
    expect(checkTagRedline(fake(missingT19).exec, R, "v1.2.3").ok).toBe(false);

    // Wrong tag title, non-main branch, or failed conclusion in legacy run.
    for (const bad of [
      { display_title: "redline-staging v1.2.4" },
      { head_branch: "feature" },
      { event: "schedule" },
      { conclusion: "failure" },
      { head_repository: { full_name: "other/repo" } },
    ]) {
      const api: Api = {
        ...base([], []),
        [`repos/${R}/actions/workflows/redline-staging.yml/runs`]: {
          workflow_runs: [legacyRun(99, bad)],
        },
        [`repos/${R}/actions/runs/99/jobs`]: { jobs: allLegacy() },
      };
      expect(
        checkTagRedline(fake(api).exec, R, "v1.2.3").ok,
        JSON.stringify(bad),
      ).toBe(false);
    }
  });
  it("peels an annotated tag to its commit", () => {
    const api = base(allRelease());
    api[`repos/${R}/git/ref/tags/v1.2.3`] = {
      object: { type: "tag", sha: "b".repeat(40) },
    };
    api[`repos/${R}/git/tags/${"b".repeat(40)}`] = {
      object: { type: "commit", sha: SHA },
    };
    expect(checkTagRedline(fake(api).exec, R, "v1.2.3").ok).toBe(true);
  });
  it("refuses a tag whose redline did not read green or is incomplete", () => {
    for (const jobs of [
      [ok("redline / platform-tags")],
      [
        ok("redline / platform-tags"),
        ok("redline / t19"),
        job("redline / redline", "completed", "failure"),
      ],
      [
        ok("redline / platform-tags"),
        ok("redline / t19"),
        job("redline / redline", "in_progress", null),
      ],
      [
        ok("redline / platform-tags"),
        ok("redline / t19"),
        job("redline / redline", "completed", null),
      ],
    ])
      expect(checkTagRedline(fake(base(jobs)).exec, R, "v1.2.3").ok).toBe(
        false,
      );
  });
  it("refuses when no non-drill release.yml run is at the tag's commit", () => {
    for (const runs of [
      [],
      [run(7, { head_sha: "c".repeat(40) })],
      [run(7, { event: "pull_request" })],
      [run(7, { display_title: "release (drill)" })],
    ])
      expect(
        checkTagRedline(fake(base(allRelease(), runs)).exec, R, "v1.2.3").ok,
      ).toBe(false);
  });
  it("refuses on any API error or unparsable answer", () => {
    expect(checkTagRedline(fake({}).exec, R, "v1.2.3").ok).toBe(false);
    const bad = base(allRelease());
    bad[`repos/${R}/actions/runs/7/jobs`] = "not json";
    expect(checkTagRedline(fake(bad).exec, R, "v1.2.3").ok).toBe(false);
    const noJobs = base(undefined);
    noJobs[`repos/${R}/actions/runs/7/jobs`] = {};
    expect(checkTagRedline(fake(noJobs).exec, R, "v1.2.3").ok).toBe(false);
  });
  it("passes when any run at the commit is green (a rerun after a red one)", () => {
    const api = base(allRelease(), [run(8), run(7)]);
    api[`repos/${R}/actions/runs/8/jobs`] = {
      jobs: [
        ok("redline / platform-tags"),
        ok("redline / t19"),
        job("redline / redline", "completed", "failure"),
      ],
    };
    expect(checkTagRedline(fake(api).exec, R, "v1.2.3")).toEqual({
      ok: true,
      run: 7,
    });
  });
  it("rejects a tag that is not a stable vX.Y.Z", () => {
    expect(
      checkTagRedline(fake(base(allRelease())).exec, R, "v1.2.3-rc1").ok,
    ).toBe(false);
  });
});

describe("main", () => {
  it("--needs judges the caller's own redline result without reading its jobs", () => {
    const { exec, calls } = fake({});
    expect(main(["v1.2.3", "--needs", "success"], exec, R)).toBe(0);
    expect(calls).toEqual([]);
    for (const r of ["failure", "skipped", "cancelled", "", "weird"])
      expect(main(["v1.2.3", "--needs", r], exec, R), r).toBe(1);
  });
  it("without --needs it reads the tag's run", () => {
    expect(main(["v1.2.3"], fake(base(allRelease())).exec, R)).toBe(0);
    expect(
      main(
        ["v1.2.3"],
        fake(
          base([
            ok("redline / platform-tags"),
            ok("redline / t19"),
            job("redline / redline", "completed", "failure"),
          ]),
        ).exec,
        R,
      ),
    ).toBe(1);
  });
  it("a bad argument list is a usage error", () => {
    expect(main([], fake({}).exec, R)).toBe(2);
  });
});
