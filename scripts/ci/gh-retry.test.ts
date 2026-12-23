import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Exec, gh, sleeper } from "./gh-retry.ts";

const fail = (stderr: string) => ({ code: 1, stdout: "", stderr });
const ok = (stdout: string) => ({ code: 0, stdout, stderr: "" });

function script(results: ReturnType<typeof fail>[]) {
  let n = 0;
  const exec: Exec = () => results[n++] ?? ok("extra");
  return { exec, calls: () => n };
}

describe("gh retry", () => {
  const sleeps: number[] = [];
  beforeEach(() => {
    sleeps.length = 0;
    vi.spyOn(sleeper, "sleep").mockImplementation((ms) => {
      sleeps.push(ms);
    });
  });
  afterEach(() => vi.restoreAllMocks());

  it("a 502 then success returns the result", () => {
    const s = script([fail("gh: Server Error (HTTP 502)"), ok("fine")]);
    expect(gh(s.exec, ["api", "x"])).toBe("fine");
    expect(s.calls()).toBe(2);
    expect(sleeps).toEqual([2000]);
  });

  it("three 502s throw after 3 attempts", () => {
    const s = script(Array(5).fill(fail("gh: Server Error (HTTP 502)")));
    expect(() => gh(s.exec, ["api", "x"])).toThrow(/HTTP 502/);
    expect(s.calls()).toBe(3);
    expect(sleeps).toEqual([2000, 5000]);
  });

  it("a 404 throws on the first try", () => {
    const s = script([fail("gh: Not Found (HTTP 404)"), ok("no")]);
    expect(() => gh(s.exec, ["api", "x"])).toThrow(/404/);
    expect(s.calls()).toBe(1);
  });

  it.each([401, 403, 429])(
    "never retries a timeout mentioning HTTP %i",
    (code) => {
      const s = script([
        fail(`Gateway timeout (HTTP ${code})`),
        ok("unexpected"),
      ]);
      expect(() => gh(s.exec, ["api", "x"])).toThrow(String(code));
      expect(s.calls()).toBe(1);
      expect(sleeps).toEqual([]);
    },
  );

  it("GraphQL's 502 wording is transient too (pin-land, 11-25)", () => {
    const s = script([
      fail('non-200 OK status code: 502 Bad Gateway body: "<html>502</html>"'),
      ok("fine"),
    ]);
    expect(gh(s.exec, ["pr", "view", "1"])).toBe("fine");
    expect(s.calls()).toBe(2);
  });

  it("an idempotent write retries like a read", () => {
    const s = script([fail("gh: Server Error (HTTP 502)"), ok("armed")]);
    expect(
      gh(s.exec, ["pr", "merge", "1"], { write: true, idempotent: true }),
    ).toBe("armed");
    expect(s.calls()).toBe(2);
  });

  it("a write is not retried", () => {
    const s = script([fail("gh: Server Error (HTTP 502)"), ok("no")]);
    expect(() => gh(s.exec, ["pr", "create"], { write: true })).toThrow(/502/);
    expect(s.calls()).toBe(1);
  });

  it("an idempotent write with custom retryable and backoff retries matching 422s and fails fast on non-matching 4xx", () => {
    const retryable = (stderr: string) =>
      /HTTP 422/i.test(stderr) && /is not a valid blob/i.test(stderr);
    const s = script([
      fail(
        "gh: tree.sha 32c71b7d64f921ca1e99ecdf29f8f286f2e26bfa is not a valid blob (HTTP 422)",
      ),
      ok("tree-sha"),
    ]);
    expect(
      gh(s.exec, ["api", "repos/o/r/git/trees"], {
        write: true,
        idempotent: true,
        retryable,
        backoffMs: [1000, 2000],
      }),
    ).toBe("tree-sha");
    expect(s.calls()).toBe(2);
    expect(sleeps).toEqual([1000]);

    sleeps.length = 0;
    const bad = script([fail("gh: Validation Failed (HTTP 422)"), ok("no")]);
    expect(() =>
      gh(bad.exec, ["api", "repos/o/r/git/trees"], {
        write: true,
        idempotent: true,
        retryable,
        backoffMs: [1000, 2000],
      }),
    ).toThrow(/422/);
    expect(bad.calls()).toBe(1);
    expect(sleeps).toEqual([]);
  });

  it("a non-idempotent write ignores retryable", () => {
    const s = script([
      fail("gh: tree.sha abc is not a valid blob (HTTP 422)"),
      ok("no"),
    ]);
    expect(() =>
      gh(s.exec, ["api", "repos/o/r/git/trees"], {
        write: true,
        retryable: () => true,
        backoffMs: [1000],
      }),
    ).toThrow(/422/);
    expect(s.calls()).toBe(1);
    expect(sleeps).toEqual([]);
  });
});
