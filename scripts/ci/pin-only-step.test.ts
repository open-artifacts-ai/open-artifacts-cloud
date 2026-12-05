import { describe, expect, it } from "vitest";
import { PIN_ONLY_STEP, pinOnlyReading } from "./pin-only-step.ts";

// The one rule for "is this ci.yml run the full one": a pin-only step that ran
// means the short path; skipped means full; anything else is unknown. Both
// pin-bump.ts and ci-green-at-sha.ts call it.
const STATUSES = [
  "completed",
  "in_progress",
  "queued",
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
  "",
  "weird",
];
const job = (st: object) => ({
  name: "lint",
  steps: [
    { name: "Set up job", status: "completed", conclusion: "success" },
    { name: PIN_ONLY_STEP, ...st },
  ],
});

describe("pinOnlyReading", () => {
  it("is a table over every status and conclusion of the pin-only step", () => {
    for (const status of STATUSES)
      for (const conclusion of CONCLUSIONS) {
        const got = pinOnlyReading([job({ status, conclusion })]).kind;
        const want =
          status !== "completed"
            ? "unknown"
            : conclusion === "skipped"
              ? "full"
              : [
                    "success",
                    "failure",
                    "timed_out",
                    "cancelled",
                    "startup_failure",
                  ].includes(conclusion as string)
                ? "short"
                : "unknown";
        expect(got, `${String(status)}/${String(conclusion)}`).toBe(want);
      }
  });
  it("names the job, and fails closed when a gated job has missing or empty steps or lacks the pin-only step", () => {
    const setupOnly = [
      { name: "Set up job", status: "completed", conclusion: "success" },
    ];
    expect(
      pinOnlyReading([job({ status: "completed", conclusion: "success" })]),
    ).toEqual({ kind: "short", job: "lint" });
    expect(pinOnlyReading([{ name: "lint" }])).toEqual({
      kind: "unknown",
      job: "lint",
      status: "missing",
      conclusion: "missing",
    });
    expect(pinOnlyReading([{ name: "lint", steps: [] }])).toEqual({
      kind: "unknown",
      job: "lint",
      status: "missing",
      conclusion: "missing",
    });
    expect(pinOnlyReading([{ name: "lint", steps: setupOnly }])).toEqual({
      kind: "unknown",
      job: "lint",
      status: "missing",
      conclusion: "missing",
    });
    expect(pinOnlyReading([{ name: "e2e (admin)" }])).toEqual({
      kind: "unknown",
      job: "e2e (admin)",
      status: "missing",
      conclusion: "missing",
    });
    expect(pinOnlyReading([{ name: "overlay (provisioning)" }])).toEqual({
      kind: "unknown",
      job: "overlay (provisioning)",
      status: "missing",
      conclusion: "missing",
    });
    expect(
      pinOnlyReading([{ name: "overlay (provisioning)", steps: [] }]),
    ).toEqual({
      kind: "unknown",
      job: "overlay (provisioning)",
      status: "missing",
      conclusion: "missing",
    });
    expect(
      pinOnlyReading([{ name: "overlay (provisioning)", steps: setupOnly }]),
    ).toEqual({
      kind: "unknown",
      job: "overlay (provisioning)",
      status: "missing",
      conclusion: "missing",
    });
    expect(
      pinOnlyReading([
        {
          name: "overlay (provisioning)",
          steps: [
            ...setupOnly,
            {
              name: PIN_ONLY_STEP,
              status: "completed",
              conclusion: "skipped",
            },
          ],
        },
        { name: "overlay", steps: setupOnly },
      ]).kind,
    ).toBe("full");
    expect(pinOnlyReading([{ name: "a" }, { name: "b", steps: [] }]).kind).toBe(
      "full",
    );
    expect(pinOnlyReading([]).kind).toBe("full");
  });
});
