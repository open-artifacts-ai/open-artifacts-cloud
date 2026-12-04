// The one reading of a GitHub run, job or step result that the release path
// acts on (cloud #729). Only an explicit result acts: `completed` with
// `success`, with `skipped`, or with a conclusion that says it did not
// succeed (`failure`, `timed_out`, `cancelled`, `startup_failure`). Anything
// else (a status other than `completed`, a null, missing or unrecognized
// conclusion, `neutral`, `action_required`, `stale`) is unknown: change
// nothing, say so, and read again later. GitHub can report a finished job's
// step as pending with no conclusion for a while (run 47244194417), so unknown
// must never act. The same rule as pin-bump.ts's reading() (cloud #739); both
// import this module once both have landed.
export type Reading = "success" | "failed" | "skipped" | "unknown";

const FAILED_CONCLUSIONS = new Set([
  "failure",
  "timed_out",
  "cancelled",
  "startup_failure",
]);

export function reading(status: unknown, conclusion: unknown): Reading {
  if (status !== "completed") return "unknown";
  if (conclusion === "success") return "success";
  if (conclusion === "skipped") return "skipped";
  if (typeof conclusion === "string" && FAILED_CONCLUSIONS.has(conclusion))
    return "failed";
  return "unknown";
}
