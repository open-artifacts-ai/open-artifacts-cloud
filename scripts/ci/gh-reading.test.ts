import { describe, expect, it } from "vitest";
import { type Reading, reading } from "./gh-reading.ts";

// #729: the one reading every release-path decision goes through (pin-land, the gate, the watcher), over every
// status and conclusion the GitHub API can return for a run, job or step, and
// a few it cannot. Only an explicit result acts; everything else is unknown.
describe("reading (#729)", () => {
  const STATUSES = [
    "completed",
    "in_progress",
    "queued",
    "requested",
    "waiting",
    "pending",
    null,
    undefined,
    "something-new",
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
    "",
    "something-new",
  ];
  const expected = (st: unknown, c: unknown): Reading => {
    if (st !== "completed") return "unknown";
    if (c === "success") return "success";
    if (c === "skipped") return "skipped";
    if (
      c === "failure" ||
      c === "timed_out" ||
      c === "cancelled" ||
      c === "startup_failure"
    )
      return "failed";
    return "unknown";
  };
  const cases = STATUSES.flatMap((st) =>
    CONCLUSIONS.map((c) => [String(st), String(c), st, c] as const),
  );
  it.each(cases)("status %s, conclusion %s", (_a, _b, st, c) => {
    expect(reading(st, c)).toBe(expected(st, c));
  });
  it("acts only on completed", () => {
    for (const st of STATUSES.filter((x) => x !== "completed"))
      for (const c of CONCLUSIONS) expect(reading(st, c)).toBe("unknown");
  });
  it("a non-string conclusion is unknown", () => {
    for (const c of [0, 1, true, {}, []])
      expect(reading("completed", c)).toBe("unknown");
  });
});
