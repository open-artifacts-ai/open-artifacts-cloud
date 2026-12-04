import { describe, expect, it } from "vitest";
import type { Exec } from "./gh-retry.ts";
import { checkTagRedline, main, redlineVerdict } from "./tag-redline-green.ts";

// The staging-first protection (cloud #729): a prod deploy of a tag, by hand
// or by the release run, refuses unless a release.yml push run at the tag's
// commit has its `redline` job (or its called `redline / *` jobs) green.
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
const ok = (name = "redline") => job(name, "completed", "success");

describe("redlineVerdict", () => {
  it("is green only when every redline job read success", () => {
    expect(
      redlineVerdict([job("build", "completed", "failure"), ok()]).ok,
    ).toBe(true);
    expect(redlineVerdict([ok("redline / a"), ok("redline / b")]).ok).toBe(
      true,
    );
  });
  it("refuses a failed, skipped, running or unreadable redline job", () => {
    for (const j of [
      job("redline", "completed", "failure"),
      job("redline", "completed", "cancelled"),
      job("redline", "completed", "skipped"),
      job("redline", "in_progress", null),
      job("redline", "queued", null),
      job("redline", "completed", null),
      job("redline", null, null),
      job("redline", "completed", "neutral"),
    ])
      expect(redlineVerdict([j]).ok, JSON.stringify(j)).toBe(false);
  });
  it("refuses when one called job is not green", () => {
    expect(
      redlineVerdict([
        ok("redline / a"),
        job("redline / b", "completed", "failure"),
      ]).ok,
    ).toBe(false);
  });
  it("refuses when there is no redline job", () => {
    expect(redlineVerdict([]).ok).toBe(false);
    expect(redlineVerdict([ok("redline-staging")]).ok).toBe(false);
    expect(redlineVerdict([ok("not redline")]).ok).toBe(false);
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
  ...o,
});
const base = (jobs: unknown, runs: unknown = [run(7)]): Api => ({
  [`repos/${R}/git/ref/tags/v1.2.3`]: ref,
  [`repos/${R}/actions/workflows/release.yml/runs`]: { workflow_runs: runs },
  [`repos/${R}/actions/runs/7/jobs`]: { jobs },
});

describe("checkTagRedline", () => {
  it("passes for a push run at the tag's commit with a green redline", () => {
    const { exec } = fake(base([ok()]));
    expect(checkTagRedline(exec, R, "v1.2.3")).toEqual({ ok: true, run: 7 });
  });
  it("peels an annotated tag to its commit", () => {
    const api = base([ok()]);
    api[`repos/${R}/git/ref/tags/v1.2.3`] = {
      object: { type: "tag", sha: "b".repeat(40) },
    };
    api[`repos/${R}/git/tags/${"b".repeat(40)}`] = {
      object: { type: "commit", sha: SHA },
    };
    expect(checkTagRedline(fake(api).exec, R, "v1.2.3").ok).toBe(true);
  });
  it("refuses a tag whose redline did not read green", () => {
    for (const j of [
      job("redline", "completed", "failure"),
      job("redline", "in_progress", null),
      job("redline", "completed", null),
    ])
      expect(checkTagRedline(fake(base([j])).exec, R, "v1.2.3").ok).toBe(false);
  });
  it("refuses when no release.yml push run is at the tag's commit", () => {
    for (const runs of [
      [],
      [run(7, { head_sha: "c".repeat(40) })],
      [run(7, { event: "workflow_dispatch" })],
    ])
      expect(
        checkTagRedline(fake(base([ok()], runs)).exec, R, "v1.2.3").ok,
      ).toBe(false);
  });
  it("refuses on any API error or unparsable answer", () => {
    expect(checkTagRedline(fake({}).exec, R, "v1.2.3").ok).toBe(false);
    const bad = base([ok()]);
    bad[`repos/${R}/actions/runs/7/jobs`] = "not json";
    expect(checkTagRedline(fake(bad).exec, R, "v1.2.3").ok).toBe(false);
    const noJobs = base(undefined);
    noJobs[`repos/${R}/actions/runs/7/jobs`] = {};
    expect(checkTagRedline(fake(noJobs).exec, R, "v1.2.3").ok).toBe(false);
  });
  it("passes when any run at the commit is green (a rerun after a red one)", () => {
    const api = base([ok()], [run(8), run(7)]);
    api[`repos/${R}/actions/runs/8/jobs`] = {
      jobs: [job("redline", "completed", "failure")],
    };
    expect(checkTagRedline(fake(api).exec, R, "v1.2.3")).toEqual({
      ok: true,
      run: 7,
    });
  });
  it("rejects a tag that is not a stable vX.Y.Z", () => {
    expect(checkTagRedline(fake(base([ok()])).exec, R, "v1.2.3-rc1").ok).toBe(
      false,
    );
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
    expect(main(["v1.2.3"], fake(base([ok()])).exec, R)).toBe(0);
    expect(
      main(
        ["v1.2.3"],
        fake(base([job("redline", "completed", "failure")])).exec,
        R,
      ),
    ).toBe(1);
  });
  it("a bad argument list is a usage error", () => {
    expect(main([], fake({}).exec, R)).toBe(2);
  });
});
