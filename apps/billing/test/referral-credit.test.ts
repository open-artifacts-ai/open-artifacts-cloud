import { applyD1Migrations, createExecutionContext } from "cloudflare:test";
import { env as testEnv } from "cloudflare:workers";
import type { D1Migration } from "@cloudflare/vitest-plugin";
import {
  creditReferralBalance,
  SOLO_MONTHLY_CENTS,
  TEAM_MONTHLY_CENTS,
} from "@oa/billing-core";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { BillingOperatorRpc, type Env } from "../src/index.js";

// BillingOperatorRpc.creditReferral (#862): an earned free month as Stripe
// customer balance, only on a live subscription.

const db = (testEnv as unknown as { BILLING_DB: D1Database }).BILLING_DB;
const env = {
  BILLING_DB: db,
  OA_ENV: "staging",
  STRIPE_SECRET_KEY: "sk_test_FAKEfakeFAKEfake0123456789",
} as unknown as Env;
const A = "iabc123def45";

beforeAll(() =>
  applyD1Migrations(
    db,
    (testEnv as unknown as { TEST_MIGRATIONS: D1Migration[] }).TEST_MIGRATIONS,
  ),
);
beforeEach(() => db.prepare("DELETE FROM tiers").run());
afterEach(() => vi.restoreAllMocks());

const seed = (tier: string, status: string, sub: string | null) =>
  db
    .prepare(
      "INSERT INTO tiers (install_id, tier, status, stripe_customer_id, stripe_subscription_id, version, updated_at) VALUES (?1, ?2, ?3, 'cus_x', ?4, 1, 0)",
    )
    .bind(A, tier, status, sub)
    .run();

const stripe = () =>
  vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(async () => Response.json({ id: "cbtxn_1" }));

const credit = (cents = 500, key = "earned-7", install = A) =>
  new BillingOperatorRpc(createExecutionContext(), env).creditReferral(
    install,
    cents,
    key,
  );

describe("creditReferral", () => {
  it("posts a negative balance transaction with a fixed idempotency key", async () => {
    await seed("solo", "active", "sub_x");
    const f = stripe();
    expect(await credit()).toEqual({ ok: true, transactionId: "cbtxn_1" });
    const [url, init] = f.mock.calls[0] as [string, RequestInit];
    expect(String(url)).toContain("/v1/customers/cus_x/balance_transactions");
    expect(new Headers(init.headers).get("idempotency-key")).toBe(
      "referral-credit:earned-7",
    );
    const form = new URLSearchParams(String(init.body));
    expect(form.get("amount")).toBe("-500");
    expect(form.get("currency")).toBe("usd");
  });

  it.each([
    ["no subscription", "solo", "active", null],
    ["past due", "team", "past_due", "sub_x"],
    ["trial", "trial", "active", "sub_x"],
  ])("leaves it banked: %s", async (_, tier, status, sub) => {
    await seed(tier, status, sub);
    const f = stripe();
    expect(await credit()).toEqual({ ok: false, error: "not_subscribed" });
    expect(f).not.toHaveBeenCalled();
  });

  it("refuses other amounts, keys and installs", async () => {
    await seed("solo", "active", "sub_x");
    const f = stripe();
    for (const r of [
      credit(5000),
      credit(-500),
      credit(500, "other"),
      credit(500, "earned-7", "nope"),
    ])
      expect(await r).toEqual({ ok: false, error: "bad_request" });
    expect(f).not.toHaveBeenCalled();
  });

  it("answers unavailable when Stripe fails", async () => {
    await seed("solo", "active", "sub_x");
    vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      Response.json({ error: {} }, { status: 500 }),
    );
    expect(await credit()).toEqual({ ok: false, error: "unavailable" });
  });

  it("takes the catalog's month prices, which provisioning mirrors", async () => {
    // apps/provisioning/src/routes/referrals.ts hardcodes these two.
    expect([SOLO_MONTHLY_CENTS, TEAM_MONTHLY_CENTS]).toEqual([500, 1000]);
    await seed("team", "active", "sub_x");
    stripe();
    expect(await credit(TEAM_MONTHLY_CENTS)).toMatchObject({ ok: true });
  });

  it("creditReferralBalance never debits", async () => {
    const f = stripe();
    for (const [amountCents, ledgerKey] of [
      [-500, "earned-1"],
      [0, "earned-1"],
      [1.5, "earned-1"],
      [500, ""],
    ] as const)
      await expect(
        creditReferralBalance({ customerId: "cus_x", amountCents, ledgerKey }, {
          secretKey: env.STRIPE_SECRET_KEY as string,
        } as never),
      ).rejects.toThrow(/amountCents|ledgerKey/);
    expect(f).not.toHaveBeenCalled();
  });
});
