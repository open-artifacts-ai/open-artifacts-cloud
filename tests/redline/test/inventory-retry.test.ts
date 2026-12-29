import { describe, expect, it } from "vitest";
import {
  isModeLag,
  ModeLagDeadlineError,
  retryModeLag,
  retryTimeoutMs,
} from "../src/inventory-retry.ts";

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

  it("stops before sleeping past the deadline and passes remainingMs to each retry", async () => {
    let clock = 0;
    const sleeps: number[] = [];
    const seenRemaining: (number | undefined)[] = [];
    let calls = 0;
    const res = await retryModeLag(
      async (remainingMs) => {
        calls++;
        seenRemaining.push(remainingMs?.());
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
    expect(calls).toBe(3);
    expect(sleeps).toEqual([3_000, 3_000]);
    expect(seenRemaining).toEqual([undefined, 4_000, 1_000]);
  });

  it("starts zero retries when the clock is already at or past the 75s deadline (75,000 ms / 75,100 ms)", async () => {
    for (const elapsed of [75_000, 75_100]) {
      let clock = 0;
      const sleeps: number[] = [];
      let calls = 0;
      const res = await retryModeLag(
        async () => {
          calls++;
          clock += elapsed;
          return MODE_LAG;
        },
        {
          now: () => clock,
          wait: async (ms) => {
            sleeps.push(ms);
            clock += ms;
          },
        },
      );
      expect(res, `elapsed=${elapsed}`).toEqual(MODE_LAG);
      expect(calls, `elapsed=${elapsed}`).toBe(1);
      expect(sleeps, `elapsed=${elapsed}`).toEqual([]);
    }

    // Also if wait itself oversleeps to 75,000 ms or 75,100 ms, zero retry starts.
    for (const afterWait of [75_000, 75_100]) {
      let clock = 0;
      let calls = 0;
      const res = await retryModeLag(
        async () => {
          calls++;
          return calls === 1 ? MODE_LAG : OK;
        },
        {
          now: () => clock,
          wait: async () => {
            clock = afterWait;
          },
        },
      );
      expect(res, `afterWait=${afterWait}`).toEqual(MODE_LAG);
      expect(calls, `afterWait=${afterWait}`).toBe(1);
    }
  });

  it("refuses a late 200 from an in-flight retry that finishes past the 75s deadline (e.g. 60s retry finishing at 89s)", async () => {
    let clock = 0;
    const seenRemaining: (number | undefined)[] = [];
    let calls = 0;
    const res = await retryModeLag(
      async (remainingMs) => {
        calls++;
        seenRemaining.push(remainingMs?.());
        if (calls === 1) {
          clock = 26_000;
          return MODE_LAG;
        }
        // Retry starts at 29,000 ms (remainingMs = 46,000), takes 60,000 ms -> finishes at 89,000 ms.
        clock += 60_000;
        return OK;
      },
      {
        now: () => clock,
        wait: async (ms) => {
          clock += ms;
        },
      },
    );
    expect(res).toEqual(MODE_LAG);
    expect(calls).toBe(2);
    expect(seenRemaining).toEqual([undefined, 46_000]);
  });

  it("returns the last 503 mode_lag cleanly if a bounded retry aborts at or past the deadline, but rethrows earlier errors", async () => {
    let clock = 0;
    let calls = 0;
    const timedOut = await retryModeLag(
      async (remainingMs) => {
        calls++;
        if (calls === 1) {
          clock = 70_000;
          return MODE_LAG;
        }
        clock += remainingMs?.() ?? 0;
        throw new DOMException(
          "The operation was aborted due to timeout",
          "TimeoutError",
        );
      },
      {
        now: () => clock,
        wait: async (ms) => {
          clock += ms;
        },
      },
    );
    expect(timedOut).toEqual(MODE_LAG);
    expect(calls).toBe(2);

    let earlyClock = 0;
    let earlyCalls = 0;
    await expect(
      retryModeLag(
        async () => {
          earlyCalls++;
          if (earlyCalls === 1) return MODE_LAG;
          earlyClock += 500;
          throw new Error("boom before deadline");
        },
        {
          now: () => earlyClock,
          wait: async (ms) => {
            earlyClock += ms;
          },
        },
      ),
    ).rejects.toThrow("boom before deadline");
  });

  it("accepts a retry 200 that finishes at or before the 75,000 ms deadline (74,900 ms and 75,000 ms)", async () => {
    for (const finishAt of [74_900, 75_000]) {
      let clock = 0;
      const seenRemaining: (number | undefined)[] = [];
      let calls = 0;
      const res = await retryModeLag(
        async (remainingMs) => {
          calls++;
          seenRemaining.push(remainingMs?.());
          if (calls === 1) {
            clock = 70_000;
            return MODE_LAG;
          }
          clock = finishAt;
          return OK;
        },
        {
          now: () => clock,
          wait: async (ms) => {
            clock += ms;
          },
        },
      );
      expect(res, `finishAt=${finishAt}`).toEqual(OK);
      expect(calls, `finishAt=${finishAt}`).toBe(2);
      expect(seenRemaining, `finishAt=${finishAt}`).toEqual([undefined, 2_000]);
    }
  });

  it("skips sending the HTTP GET when delayed bearer refresh exhausts the 75s budget, and recalculates timeout when partially consumed", async () => {
    expect(retryTimeoutMs(15_000, undefined)).toBe(15_000);
    expect(() => retryTimeoutMs(15_000, () => 0)).toThrow(ModeLagDeadlineError);
    expect(() => retryTimeoutMs(15_000, () => -1_000)).toThrow(
      ModeLagDeadlineError,
    );

    // Exhausted budget: three 21s mode_lag replies at 0/24/48s; retry 4 enters at 72s,
    // bearer refresh takes 4s -> now=76s -> retryTimeoutMs throws before any 4th GET is sent.
    let clock = 0;
    let bearerCalls = 0;
    let getsSent = 0;
    const exhausted = await retryModeLag(
      async (remainingMs) => {
        bearerCalls++;
        if (bearerCalls === 4) clock += 4_000;
        retryTimeoutMs(15_000, remainingMs);
        getsSent++;
        clock += 21_000;
        return MODE_LAG;
      },
      {
        now: () => clock,
        wait: async (ms) => {
          clock += ms;
        },
      },
    );
    expect(exhausted).toEqual(MODE_LAG);
    expect(bearerCalls).toBe(4);
    expect(getsSent).toBe(3);

    // Partially consumed budget: retry 4 enters at 72s (3s left), bearer refresh takes 2s
    // -> now=74s -> GET is sent with recalculated timeoutMs = 1_000 (not stale 3_000).
    clock = 0;
    bearerCalls = 0;
    getsSent = 0;
    const timeouts: number[] = [];
    const partial = await retryModeLag(
      async (remainingMs) => {
        bearerCalls++;
        if (bearerCalls === 4) clock += 2_000;
        const timeoutMs = retryTimeoutMs(15_000, remainingMs);
        timeouts.push(timeoutMs);
        getsSent++;
        if (getsSent <= 3) {
          clock += 21_000;
          return MODE_LAG;
        }
        clock += 500;
        return OK;
      },
      {
        now: () => clock,
        wait: async (ms) => {
          clock += ms;
        },
      },
    );
    expect(partial).toEqual(OK);
    expect(getsSent).toBe(4);
    expect(timeouts).toEqual([15_000, 15_000, 15_000, 1_000]);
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
