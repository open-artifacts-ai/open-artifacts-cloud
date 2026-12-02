import { describe, expect, it } from "vitest";
import {
  FLEET_SMOKE_CLEANUP_MS,
  FLEET_SMOKE_TIMEOUT_HALTS,
  FLEET_TICK_DEADLINE_MS,
} from "../src/provapi/fleet.js";
import {
  SMOKE_BUDGET_MS,
  SMOKE_CALL_MS,
  SMOKE_CLEANUP_CALL_MS,
  type SmokeFetch,
  smoke,
} from "../src/provapi/smoke.js";

// cloud#685: a slow canary halted the whole rollout twice, and the log could
// not say which call had been slow or how. These pin the two changes that make
// that visible and make a timeout its own thing.

const base = {
  installId: "iabc",
  appHost: "canary.test",
  token: "pat",
  shareTo: undefined,
  share: false,
  bus: false,
  brokerOrigin: undefined,
  version: "0.305.0",
} as const;

describe("smoke budgets (#685)", () => {
  it("gives each call 8 s and the run 25 s, from a 10 s/3 s budget that failed 80 times a week", () => {
    expect(SMOKE_CALL_MS).toBe(8_000);
    expect(SMOKE_BUDGET_MS).toBe(25_000);
    // The cleanup is timed on its own short timeout, so the tick reserves 6 s
    // for it instead of two full call timeouts.
    expect(SMOKE_CLEANUP_CALL_MS).toBe(3_000);
    expect(FLEET_SMOKE_CLEANUP_MS).toBe(6_000);
    // The run still fits the fleet tick with the cleanup taken off.
    expect(
      FLEET_TICK_DEADLINE_MS - FLEET_SMOKE_CLEANUP_MS,
    ).toBeGreaterThanOrEqual(SMOKE_CALL_MS * 2);
  });

  it("needs three timeouts to halt", () => {
    expect(FLEET_SMOKE_TIMEOUT_HALTS).toBe(3);
  });
});

describe("smoke failures name their cause (#685)", () => {
  const fetchOf = (fn: SmokeFetch) => fn;

  it("a call that does not answer is a timeout, with its path and elapsed ms", async () => {
    const r = await smoke({
      ...base,
      // /healthz never answers.
      fetch: fetchOf(() => new Promise<Response>(() => {})),
      callMs: 20,
    });
    expect(r).toMatchObject({
      ok: false,
      kind: "timeout",
      check: "health",
    });
    expect(r.ok ? undefined : r.detail?.path).toBe("/healthz");
    expect(r.ok ? undefined : r.detail?.status).toBeUndefined();
    expect(r.ok ? undefined : (r.detail?.ms ?? -1)).toBeGreaterThanOrEqual(0);
  });

  it("a 5xx is transport, not a timeout, and carries its status", async () => {
    const r = await smoke({
      ...base,
      fetch: fetchOf(async () => new Response("nope", { status: 503 })),
      callMs: 20,
    });
    expect(r).toMatchObject({ ok: false, kind: "transport", check: "health" });
    expect(r.ok ? undefined : r.detail).toMatchObject({
      path: "/healthz",
      status: 503,
    });
  });

  it("a 429 is transport too", async () => {
    const r = await smoke({
      ...base,
      fetch: fetchOf(async () => new Response("slow down", { status: 429 })),
      callMs: 20,
    });
    expect(r).toMatchObject({ ok: false, kind: "transport", check: "health" });
    expect(r.ok ? undefined : r.detail?.status).toBe(429);
  });

  it("a network error is a timeout: the canary never answered", async () => {
    const r = await smoke({
      ...base,
      fetch: fetchOf(async () => {
        throw new TypeError("network down");
      }),
      callMs: 20,
    });
    expect(r).toMatchObject({ ok: false, kind: "timeout", check: "health" });
    expect(r.ok ? undefined : r.detail).toMatchObject({ path: "/healthz" });
  });

  it("the PAT is never in the detail, and neither is a body", async () => {
    const r = await smoke({
      ...base,
      token: "smoke-pat-123",
      fetch: fetchOf(async () => new Response("secret-body", { status: 500 })),
      callMs: 20,
    });
    const shown = JSON.stringify(r);
    expect(shown).not.toContain("smoke-pat-123");
    expect(shown).not.toContain("secret-body");
  });
});
