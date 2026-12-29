import { describe, expect, it } from "vitest";
import { isModeLag, retryModeLag } from "../src/inventory-retry.ts";

describe("isModeLag", () => {
  it("matches only 503 with exact JSON body { error: 'mode_lag' }", () => {
    expect(isModeLag(503, JSON.stringify({ error: "mode_lag" }))).toBe(true);
    expect(isModeLag(503, ' { "error" : "mode_lag" } ')).toBe(true);
  });

  it("rejects every other status and body shape", () => {
    const bad: [number, string][] = [
      [500, JSON.stringify({ error: "internal" })],
      [500, JSON.stringify({ error: "mode_lag" })],
      [502, JSON.stringify({ error: "mode_lag" })],
      [200, JSON.stringify({ error: "mode_lag" })],
      [404, "Not found"],
      [503, JSON.stringify({ error: "schema_missing" })],
      [503, JSON.stringify({ error: "unavailable" })],
      [503, JSON.stringify({ error: "mode_lag", extra: 1 })],
      [503, JSON.stringify(["mode_lag"])],
      [503, "mode_lag"],
      [503, ""],
    ];
    for (const [status, text] of bad)
      expect(isModeLag(status, text), `${status} ${text}`).toBe(false);
  });
});

describe("retryModeLag", () => {
  const MODE_LAG = { status: 503, text: JSON.stringify({ error: "mode_lag" }) };
  const OK = { status: 200, text: JSON.stringify({ installs: [] }) };

  it("retries 503 mode_lag until 200 arrives within the deadline", async () => {
    let clock = 1_000;
    const sleeps: number[] = [];
    const answers = [MODE_LAG, MODE_LAG, OK];
    let calls = 0;
    const res = await retryModeLag(async () => answers[calls++] ?? OK, {
      deadlineMs: 10_000,
      pollMs: 3_000,
      now: () => clock,
      wait: async (ms) => {
        sleeps.push(ms);
        clock += ms;
      },
    });
    expect(res).toEqual(OK);
    expect(calls).toBe(3);
    expect(sleeps).toEqual([3_000, 3_000]);
  });

  it("stops at the deadline and returns the last 503 mode_lag if it persists", async () => {
    let clock = 0;
    const sleeps: number[] = [];
    let calls = 0;
    const res = await retryModeLag(
      async () => {
        calls++;
        return MODE_LAG;
      },
      {
        deadlineMs: 7_000,
        pollMs: 3_000,
        now: () => clock,
        wait: async (ms) => {
          sleeps.push(ms);
          clock += ms;
        },
      },
    );
    expect(res).toEqual(MODE_LAG);
    expect(calls).toBe(4);
    expect(sleeps).toEqual([3_000, 3_000, 1_000]);
  });

  it("never retries 500 internal, 503 schema_missing, 503 unavailable, non-JSON, or 404", async () => {
    const fatal = [
      { status: 500, text: JSON.stringify({ error: "internal" }) },
      { status: 503, text: JSON.stringify({ error: "schema_missing" }) },
      { status: 503, text: JSON.stringify({ error: "unavailable" }) },
      { status: 503, text: JSON.stringify({ error: "mode_lag", x: 1 }) },
      { status: 503, text: "mode_lag" },
      { status: 404, text: "Not found" },
    ];
    for (const answer of fatal) {
      let calls = 0;
      const sleeps: number[] = [];
      const res = await retryModeLag(
        async () => {
          calls++;
          return answer;
        },
        {
          deadlineMs: 10_000,
          pollMs: 3_000,
          now: () => 0,
          wait: async (ms) => {
            sleeps.push(ms);
          },
        },
      );
      expect(res, `${answer.status} ${answer.text}`).toEqual(answer);
      expect(calls, `${answer.status} ${answer.text}`).toBe(1);
      expect(sleeps, `${answer.status} ${answer.text}`).toEqual([]);
    }
  });
});
