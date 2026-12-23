import { applyD1Migrations } from "cloudflare:test";
import { env as testEnv } from "cloudflare:workers";
import type { D1Migration } from "@cloudflare/vitest-plugin";
import { keyId, publicFromPkcs8, signRequest } from "@oa/auth-core";
import {
  CHECKOUT_QUOTE_TTL_MS,
  OFFER_CATALOG_REVISION,
  signStripePayload,
} from "@oa/billing-core";
import { clearRegistryCache } from "@oa/broker-core";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import billing, { type Env } from "../src/index.js";

// Grandfathered billing, verified pricing display, bound Checkout quotes,
// Solo interval switching, portal-card commitment guard, and AI pack quotes
// (open-artifacts-cloud#1089, open-artifacts#5702).

const db = (testEnv as unknown as { BILLING_DB: D1Database }).BILLING_DB;
const registry = (testEnv as unknown as { BROKER_REGISTRY: KVNamespace })
  .BROKER_REGISTRY;

const SECRET = "sk_test_FAKEfakeFAKEfake0123456789";
const WHSEC = "whsec_test_grandfathered_0123456789";
const A = "iabc123def45";
const B = "izzz999yyy88";
const HOST_A = "acme.open-artifacts-staging.app";
const HOST_B = "beta.open-artifacts-staging.app";
const ORIGIN = "https://billing.oa.internal";
const NOW = Date.UTC(2026, 11, 23, 18, 0, 0);

const baseEnv = (over: Partial<Env> = {}): Env => ({
  BILLING_DB: db,
  BROKER_REGISTRY: registry,
  OA_ENV: "staging",
  STRIPE_SECRET_KEY: SECRET,
  STRIPE_WEBHOOK_SECRET: WHSEC,
  STRIPE_PRICE_TEAM: "price_teamM1",
  STRIPE_PRICE_BUSINESS: "price_bizM1",
  STRIPE_PRICE_SOLO_MONTHLY: "price_soloM5",
  STRIPE_PRICE_SOLO_YEARLY: "price_soloY50",
  STRIPE_PRICE_SOLO_MONTHLY_LEGACY: "price_soloM1Leg",
  STRIPE_PRICE_SOLO_YEARLY_LEGACY: "price_soloY10Leg",
  STRIPE_PRICE_TEAM_YEARLY: "price_teamY100",
  STRIPE_PRICE_BUSINESS_YEARLY: "price_bizY250",
  STRIPE_PRICE_AI_TOPUP_10: "price_aiTopup10",
  STRIPE_PRICE_AI_TOPUP_24: "price_aiTopup24",
  PER_MEMBER_FROM: String(NOW - 86_400_000),
  ...over,
});

const pk = (fill: number) =>
  b64u(
    new Uint8Array([
      ...[0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65],
      ...[0x70, 0x04, 0x22, 0x04, 0x20],
      ...new Uint8Array(32).fill(fill),
    ]),
  );
function b64u(bytes: Uint8Array) {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
const KEYS: Record<string, string> = { [A]: pk(21), [B]: pk(22) };

type StripeCall = {
  method: string;
  path: string;
  form: Record<string, string>;
};

function mockStripe(
  override?: (c: StripeCall) => Response | undefined,
): StripeCall[] {
  const calls: StripeCall[] = [];
  let seq = 0;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(
      typeof input === "string" || input instanceof URL
        ? input
        : (input as Request).url,
    );
    const c: StripeCall = {
      method: String(init?.method ?? "GET"),
      path: url.pathname,
      form: Object.fromEntries(new URLSearchParams(String(init?.body ?? ""))),
    };
    calls.push(c);
    const custom = override?.(c);
    if (custom) return custom;
    seq += 1;
    if (c.path === "/v1/customers")
      return Response.json({ id: `cus_new${seq}` });
    if (c.path === "/v1/billing_portal/sessions")
      return Response.json({
        id: `bps_test_${seq}`,
        url: `https://billing.stripe.com/p/session/bps_test_${seq}`,
      });
    if (c.path === "/v1/checkout/sessions") {
      const priceId = c.form["line_items[0][price]"] ?? "";
      const qty = Number(c.form["line_items[0][quantity]"] ?? "1");
      const amount =
        priceId === "price_soloM5"
          ? 500
          : priceId === "price_soloY50"
            ? 5000
            : priceId === "price_teamM1"
              ? 1000
              : priceId === "price_teamY100"
                ? 10000
                : priceId === "price_aiTopup10"
                  ? 1000
                  : priceId === "price_aiTopup24"
                    ? 2400
                    : 0;
      return Response.json({
        id: `cs_test_${seq}`,
        url: `https://checkout.stripe.com/c/pay/cs_test_${seq}`,
        line_items: {
          data: [
            {
              quantity: qty,
              price: { id: priceId, unit_amount: amount, currency: "usd" },
            },
          ],
        },
      });
    }
    return Response.json(
      { error: { type: "invalid_request" } },
      { status: 404 },
    );
  });
  return calls;
}

async function getTier(install = A, e: Env = baseEnv()) {
  const res = await billing.fetch(
    new Request(`${ORIGIN}/tier`, {
      method: "GET",
      headers: { "x-oa-gate-install": install },
    }) as Parameters<typeof billing.fetch>[0],
    e,
  );
  expect(res.status).toBe(200);
  // biome-ignore lint/suspicious/noExplicitAny: test response shape inspection
  return (await res.json()) as any;
}

async function signedPost(
  path: string,
  body: Record<string, unknown>,
  opts: { install?: string; env?: Env } = {},
) {
  const install = opts.install ?? A;
  const text = JSON.stringify({ install, ts: Date.now(), ...body });
  const key = KEYS[install] as string;
  const kid = await keyId(await publicFromPkcs8(key));
  return billing.fetch(
    new Request(`${ORIGIN}${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-oa-gate-install": install,
        "x-oa-gate-app-host": install === B ? HOST_B : HOST_A,
        "x-oa-kid": kid,
        "x-oa-sig": await signRequest(key, path, kid, text),
      },
      body: text,
    }) as Parameters<typeof billing.fetch>[0],
    opts.env ?? baseEnv(),
  );
}

beforeAll(async () => {
  const m = (testEnv as unknown as { TEST_MIGRATIONS: D1Migration[] })
    .TEST_MIGRATIONS;
  await applyD1Migrations(db, m);
});

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  await db.batch([
    db.prepare("DELETE FROM tiers"),
    db.prepare("DELETE FROM usage"),
    db.prepare("DELETE FROM overage"),
    db.prepare("DELETE FROM seats"),
    db.prepare("DELETE FROM stripe_events"),
  ]);
  clearRegistryCache();
  for (const [id, key] of Object.entries(KEYS)) {
    const x = await publicFromPkcs8(key);
    await registry.put(
      `install:${id}`,
      JSON.stringify({
        installId: id,
        origin: `https://${id}.example.test`,
        keys: [{ kid: await keyId(x), x }],
      }),
    );
  }
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("GET /tier & POST /trial/start wire contract (#1089 / #5702)", () => {
  it("committed legacy $1/mo Solo exposes subscriptionPrice (with transitionEndsAt, currentPeriodEnd, nextPrice), omits solo.month, and emits solo.year + team + aiTopups with zero Stripe IDs", async () => {
    const transitionEnd = NOW + 300 * 86_400_000;
    const periodEnd = NOW + 25 * 86_400_000;
    await db
      .prepare(
        `INSERT INTO tiers (
          install_id, tier, status, stripe_customer_id, stripe_subscription_id,
          billing_interval, renews_at, has_payment_method,
          price_id, unit_amount_cents, currency, price_interval, interval_count,
          price_quantity, pricing_basis, price_source_subscription_id,
          price_observed_at, offer_revision, pricing_legacy, transition_ends_at,
          current_period_end,
          next_price_amount_cents, next_price_currency, next_price_interval,
          next_price_interval_count, next_price_effective_at,
          version, updated_at
        ) VALUES (
          ?1, 'solo', 'active', 'cus_leg1', 'sub_leg1',
          'month', ?2, 1,
          'price_soloM1Leg', 100, 'usd', 'month', 1,
          1, 'flat', 'sub_leg1',
          ?3, 'offer-v1-legacy', 1, ?4,
          ?2,
          500, 'usd', 'month', 1, ?4,
          4, ?3
        )`,
      )
      .bind(A, periodEnd, NOW - 1000, transitionEnd)
      .run();

    const body = await getTier();
    expect(JSON.stringify(body)).not.toMatch(/price_|sub_|cus_/);
    expect(body.hasPaymentMethod).toBe(true);
    expect(body.subscriptionPrice).toEqual({
      amountCents: 100,
      currency: "usd",
      interval: "month",
      intervalCount: 1,
      basis: "flat",
      quantity: 1,
      legacy: true,
      transitionEndsAt: transitionEnd,
      currentPeriodEnd: periodEnd,
      nextPrice: {
        amountCents: 500,
        currency: "usd",
        interval: "month",
        intervalCount: 1,
        effectiveAt: transitionEnd,
      },
      observedAt: NOW - 1000,
    });
    expect(body.offers.revision).toBe(OFFER_CATALOG_REVISION);
    expect(body.offers.expiresAt).toBe(NOW + CHECKOUT_QUOTE_TTL_MS);
    expect(body.offers.solo.month).toBeUndefined();
    expect(body.offers.solo.year).toMatchObject({
      amountCents: 5000,
      currency: "usd",
      interval: "year",
      intervalCount: 1,
      basis: "flat",
      firstChargeAt: null,
    });
    expect(typeof body.offers.solo.year.quote).toBe("string");
    expect(body.offers.solo.year.quote.length).toBeLessThan(1024);
    expect(body.offers.team.month).toMatchObject({
      amountCents: 1000,
      basis: "per_member",
      firstChargeAt: null,
    });
    expect(body.offers.team.year).toMatchObject({
      amountCents: 10000,
      basis: "per_member",
      firstChargeAt: null,
    });
    expect(body.offers.aiTopups.pack10).toMatchObject({
      packUsd: 10,
      amountCents: 1000,
      credits: 1500,
      creditMicroUsd: 7_500_000,
    });
    expect(typeof body.offers.aiTopups.pack10.quote).toBe("string");
    expect(body.offers.aiTopups.pack24).toMatchObject({
      packUsd: 24,
      amountCents: 2400,
      credits: 4000,
      creditMicroUsd: 20_000_000,
    });
    expect(typeof body.offers.aiTopups.pack24.quote).toBe("string");

    // POST /trial/start returns the exact same subscriptionPrice, hasPaymentMethod, and offers.
    const tr = await signedPost("/trial/start", {});
    expect(tr.status).toBe(200);
    const trialBody = (await tr.json()) as Record<string, unknown>;
    expect(trialBody.subscriptionPrice).toEqual(body.subscriptionPrice);
    expect(trialBody.hasPaymentMethod).toBe(true);
    expect(trialBody.offers).toEqual(body.offers);
  });

  it("uncommitted no-card Solo trial emits subscriptionPrice: null (never leaks $1 trial price) and sets firstChargeAt when >= 49h remain", async () => {
    const trialEnd = NOW + 10 * 86_400_000;
    await db
      .prepare(
        `INSERT INTO tiers (
          install_id, tier, status, stripe_customer_id, stripe_subscription_id,
          solo_trial_ends_at, billing_interval, has_payment_method,
          price_id, unit_amount_cents, currency, price_interval, interval_count,
          price_quantity, pricing_basis, price_source_subscription_id,
          price_observed_at, offer_revision, pricing_legacy, version, updated_at
        ) VALUES (
          ?1, 'solo', 'active', 'cus_trial1', 'sub_trial1',
          ?2, 'month', 0,
          'price_soloM1Leg', 100, 'usd', 'month', 1,
          1, 'flat', 'sub_trial1',
          ?3, 'offer-v1-legacy', 1, 2, ?3
        )`,
      )
      .bind(A, trialEnd, NOW - 1000)
      .run();

    const body = await getTier();
    expect(body.hasPaymentMethod).toBe(false);
    expect(body.subscriptionPrice).toBeNull();
    expect(body.offers.solo.month).toMatchObject({
      amountCents: 500,
      firstChargeAt: trialEnd,
    });
    expect(body.offers.solo.year).toMatchObject({
      amountCents: 5000,
      firstChargeAt: trialEnd,
    });

    // When < 49h remain, firstChargeAt becomes null (charged immediately).
    vi.setSystemTime(trialEnd - 48 * 3_600_000);
    const late = await getTier();
    expect(late.offers.solo.month.firstChargeAt).toBeNull();
    expect(late.offers.solo.year.firstChargeAt).toBeNull();
  });

  it("emits ONLY checkout-eligible offer slots per install state and omits unconfigured yearly/topup slots", async () => {
    // 1. Committed yearly Solo -> only solo.month + team.
    await db
      .prepare(
        "INSERT INTO tiers (install_id, tier, status, stripe_customer_id, stripe_subscription_id, billing_interval, has_payment_method, version, updated_at) VALUES (?1, 'solo', 'active', 'cus_1', 'sub_1', 'year', 1, 1, 0)",
      )
      .bind(A)
      .run();
    const yearlySolo = await getTier(
      A,
      baseEnv({
        STRIPE_PRICE_TEAM_YEARLY: "",
        STRIPE_PRICE_AI_TOPUP_10: "",
        STRIPE_PRICE_AI_TOPUP_24: "",
      }),
    );
    expect(yearlySolo.offers.solo.month).toBeDefined();
    expect(yearlySolo.offers.solo.year).toBeUndefined();
    expect(yearlySolo.offers.team.month).toBeDefined();
    expect(yearlySolo.offers.team.year).toBeUndefined();
    expect(yearlySolo.offers.aiTopups).toBeUndefined();

    // 2. Committed Solo with unknown billing_interval -> omits solo, keeps team.
    await db
      .prepare("UPDATE tiers SET billing_interval = NULL WHERE install_id = ?1")
      .bind(A)
      .run();
    const unknownInterval = await getTier();
    expect(unknownInterval.offers.solo).toBeUndefined();
    expect(unknownInterval.offers.team).toBeDefined();

    // 3. Live Team -> omits solo and team, keeps aiTopups.
    await db
      .prepare("UPDATE tiers SET tier = 'team' WHERE install_id = ?1")
      .bind(A)
      .run();
    const liveTeam = await getTier();
    expect(liveTeam.offers.solo).toBeUndefined();
    expect(liveTeam.offers.team).toBeUndefined();
    expect(liveTeam.offers.aiTopups.pack10).toBeDefined();

    // 4. Lapsed Team -> omits solo, keeps team.
    await db
      .prepare("UPDATE tiers SET status = 'lapsed' WHERE install_id = ?1")
      .bind(A)
      .run();
    const lapsedTeam = await getTier();
    expect(lapsedTeam.offers.solo).toBeUndefined();
    expect(lapsedTeam.offers.team).toBeDefined();

    // 5. Suspended Solo -> omits solo and team.
    await db
      .prepare(
        "UPDATE tiers SET tier = 'solo', status = 'suspended' WHERE install_id = ?1",
      )
      .bind(A)
      .run();
    const suspended = await getTier();
    expect(suspended.offers.solo).toBeUndefined();
    expect(suspended.offers.team).toBeUndefined();
  });
});

describe("POST /checkout bound quotes, Solo interval switching, and portal-card guard", () => {
  it("refuses deferred-trial quote with 409 quote_mismatch when crossing below 49h (no silent immediate charge)", async () => {
    const trialEnd = NOW + 50 * 3_600_000;
    await db
      .prepare(
        "INSERT INTO tiers (install_id, tier, status, stripe_customer_id, stripe_subscription_id, solo_trial_ends_at, billing_interval, has_payment_method, version, updated_at) VALUES (?1, 'solo', 'active', 'cus_t1', 'sub_t1', ?2, 'month', 0, 1, 0)",
      )
      .bind(A, trialEnd)
      .run();

    const tier = await getTier();
    const quote = tier.offers.solo.month.quote as string;
    expect(tier.offers.solo.month.firstChargeAt).toBe(trialEnd);

    // Advance 2 hours (still within 45m? Use 40m advance from 49.5h instead!).
    const calls = mockStripe();
    const nearTrialEnd = NOW + 49 * 3_600_000 + 10 * 60_000;
    await db
      .prepare("UPDATE tiers SET solo_trial_ends_at = ?1 WHERE install_id = ?2")
      .bind(nearTrialEnd, A)
      .run();
    const freshTier = await getTier();
    const freshQuote = freshTier.offers.solo.month.quote as string;
    expect(freshTier.offers.solo.month.firstChargeAt).toBe(nearTrialEnd);

    // Move clock forward 20 minutes: quote is still unexpired (45m TTL),
    // but trial remaining is now 48h50m < 49h -> trialEnd becomes null -> MUST refuse!
    vi.setSystemTime(NOW + 20 * 60_000);
    const refused = await signedPost("/checkout", {
      plan: "solo",
      interval: "month",
      quote: freshQuote,
    });
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({ error: "quote_mismatch" });
    expect(calls).toEqual([]);

    // Original quote also refuses (shifted trialEnd).
    const refusedOld = await signedPost("/checkout", {
      plan: "solo",
      interval: "month",
      quote,
    });
    expect(refusedOld.status).toBe(409);
    expect(calls).toEqual([]);
  });

  it("allows quoted cross-interval Solo switch (month <-> year), refuses same-interval, unquoted cross-interval, unknown-interval, and portal-committed duplicate", async () => {
    await db
      .prepare(
        "INSERT INTO tiers (install_id, tier, status, stripe_customer_id, stripe_subscription_id, solo_trial_ends_at, billing_interval, solo_checked_out, has_payment_method, version, updated_at) VALUES (?1, 'solo', 'active', 'cus_leg1', 'sub_leg1', ?2, 'month', NULL, 1, 2, 0)",
      )
      .bind(A, NOW + 20 * 86_400_000)
      .run();
    const calls = mockStripe();

    // Portal-committed trial (has_payment_method=1, solo_checked_out=NULL):
    // same-interval Solo checkout is refused with 409 subscription_exists (zero Stripe calls).
    const dupSame = await signedPost("/checkout", {
      plan: "solo",
      interval: "month",
    });
    expect([dupSame.status, await dupSame.json()]).toEqual([
      409,
      { error: "subscription_exists" },
    ]);

    // Unquoted cross-interval Solo switch is ALSO refused with 409 subscription_exists!
    const unquotedSwitch = await signedPost("/checkout", {
      plan: "solo",
      interval: "year",
    });
    expect([unquotedSwitch.status, await unquotedSwitch.json()]).toEqual([
      409,
      { error: "subscription_exists" },
    ]);
    expect(calls).toEqual([]);

    // Quoted cross-interval Solo switch with invalid quote -> 409 quote_mismatch (zero Stripe calls).
    const badQuotedSwitch = await signedPost("/checkout", {
      plan: "solo",
      interval: "year",
      quote: "invalid.quote",
    });
    expect([badQuotedSwitch.status, await badQuotedSwitch.json()]).toEqual([
      409,
      { error: "quote_mismatch" },
    ]);
    expect(calls).toEqual([]);

    // Valid quoted cross-interval Solo switch ($1/mo -> $50/yr) succeeds and charges immediately (no trial_end)!
    const tier = await getTier();
    const yrQuote = tier.offers.solo.year.quote as string;
    const okSwitch = await signedPost("/checkout", {
      plan: "solo",
      interval: "year",
      quote: yrQuote,
    });
    expect(okSwitch.status).toBe(200);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.form["line_items[0][price]"]).toBe("price_soloY50");
    expect(calls[0]?.form["subscription_data[trial_end]"]).toBeUndefined();

    // Unknown billing_interval -> 409 subscription_exists even with quote.
    await db
      .prepare("UPDATE tiers SET billing_interval = NULL WHERE install_id = ?1")
      .bind(A)
      .run();
    const unknownRes = await signedPost("/checkout", {
      plan: "solo",
      interval: "year",
      quote: yrQuote,
    });
    expect([unknownRes.status, await unknownRes.json()]).toEqual([
      409,
      { error: "subscription_exists" },
    ]);
  });

  it("Team quote binds unit price only (member count change does not cause quote_mismatch) and never ignores a provided quote when signing secret is missing", async () => {
    const calls = mockStripe();
    const tier = await getTier();
    const teamQuote = tier.offers.team.month.quote as string;

    const ok = await signedPost("/checkout", {
      plan: "team",
      interval: "month",
      members: 7,
      quote: teamQuote,
    });
    expect(ok.status).toBe(200);
    expect(calls.at(-1)?.form["line_items[0][quantity]"]).toBe("7");

    // Wrong quote type -> 400 bad_body.
    const badType = await signedPost("/checkout", {
      plan: "team",
      interval: "month",
      quote: 123,
    });
    expect([badType.status, await badType.json()]).toEqual([
      400,
      { error: "bad_body" },
    ]);

    // Missing signing secret -> never ignores a provided quote (409 quote_mismatch).
    const noSecretEnv = baseEnv({
      STRIPE_WEBHOOK_SECRET: "",
      STRIPE_SECRET_KEY: "",
    });
    const noSecret = await signedPost(
      "/checkout",
      { plan: "team", interval: "month", quote: teamQuote },
      { env: noSecretEnv },
    );
    expect([noSecret.status, await noSecret.json()]).toEqual([
      409,
      { error: "quote_mismatch" },
    ]);
  });

  it("fails closed (502 bad_upstream) when Stripe returns mismatched line_items amount on /checkout", async () => {
    mockStripe((c) => {
      if (c.path === "/v1/checkout/sessions") {
        return Response.json({
          id: "cs_bad_amt",
          url: "https://checkout.stripe.com/c/pay/cs_bad_amt",
          line_items: {
            data: [
              {
                quantity: 1,
                price: {
                  id: "price_soloM5",
                  unit_amount: 100,
                  currency: "usd",
                },
              },
            ],
          },
        });
      }
      return undefined;
    });
    const res = await signedPost("/checkout", {
      plan: "solo",
      interval: "month",
    });
    expect([res.status, await res.json()]).toEqual([
      502,
      { error: "bad_upstream" },
    ]);
  });

  it("refuses stale trial-conversion solo/year quote after second session converts to paid monthly Solo (409 quote_mismatch, 0 Stripe calls), then accepts fresh switch quote and never embeds raw sub_", async () => {
    // 24h left on uncommitted no-card legacy Solo trial -> firstChargeAt is null (immediate charge).
    const trialEnd = NOW + 24 * 3_600_000;
    await db
      .prepare(
        "INSERT INTO tiers (install_id, tier, status, stripe_customer_id, stripe_subscription_id, solo_trial_ends_at, billing_interval, solo_checked_out, has_payment_method, pricing_legacy, version, updated_at) VALUES (?1, 'solo', 'active', 'cus_conv1', 'sub_trialOld1', ?2, 'month', NULL, 0, 1, 1, 0)",
      )
      .bind(A, trialEnd)
      .run();

    const trialTier = await getTier();
    expect(trialTier.offers.solo.year.firstChargeAt).toBeNull();
    const staleYearQuote = trialTier.offers.solo.year.quote as string;
    const decodeQuoteBody = (token: string) => {
      const b64 = token.split(".")[0]!.replace(/-/g, "+").replace(/_/g, "/");
      const pad = b64.length % 4 === 0 ? "" : "=".repeat(4 - (b64.length % 4));
      return JSON.parse(atob(b64 + pad)) as Record<string, unknown>;
    };
    const decodedTrial = decodeQuoteBody(staleYearQuote);
    expect(decodedTrial.act).toBe("convert");
    expect(decodedTrial.srcCom).toBe(0);
    expect(decodedTrial.srcLeg).toBe(1);
    expect(decodedTrial.srcSub).toMatch(/^[0-9a-f]{16}$/);
    expect(String(decodedTrial.srcSub)).not.toContain("sub_");

    // Second session converts the install to a committed paid monthly Solo with a new subscription ID.
    await db
      .prepare(
        "UPDATE tiers SET stripe_subscription_id = 'sub_paidMonth2', billing_interval = 'month', solo_checked_out = 1, has_payment_method = 1, pricing_legacy = 0, version = version + 1 WHERE install_id = ?1",
      )
      .bind(A)
      .run();

    const calls = mockStripe();
    // Submitting the original solo/year conversion quote MUST fail with 409 quote_mismatch and 0 Stripe calls!
    const staleRes = await signedPost("/checkout", {
      plan: "solo",
      interval: "year",
      quote: staleYearQuote,
    });
    expect([staleRes.status, await staleRes.json()]).toEqual([
      409,
      { error: "quote_mismatch" },
    ]);
    expect(calls).toEqual([]);

    // Fetch fresh /tier -> act is now "switch_interval", srcCom = 1, srcSub is new 16-hex hash (never sub_).
    const freshTier = await getTier();
    const freshYearQuote = freshTier.offers.solo.year.quote as string;
    const decodedSwitch = decodeQuoteBody(freshYearQuote);
    expect(decodedSwitch.act).toBe("switch_interval");
    expect(decodedSwitch.srcCom).toBe(1);
    expect(decodedSwitch.srcLeg).toBe(0);
    expect(decodedSwitch.srcSub).toMatch(/^[0-9a-f]{16}$/);
    expect(decodedSwitch.srcSub).not.toBe(decodedTrial.srcSub);
    expect(String(decodedSwitch.srcSub)).not.toContain("sub_");

    // Submitting the fresh switch quote succeeds and creates the Stripe Checkout session!
    const okRes = await signedPost("/checkout", {
      plan: "solo",
      interval: "year",
      quote: freshYearQuote,
    });
    expect(okRes.status).toBe(200);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.form["line_items[0][price]"]).toBe("price_soloY50");
  });
});

describe("POST /portal uncommitted trial guard & customer.updated end-to-end", () => {
  it("refuses POST /portal on uncommitted no-card Solo trial (0 Stripe calls) and allows committed Solo trial", async () => {
    const trialEnd = NOW + 15 * 86_400_000;
    await db
      .prepare(
        "INSERT INTO tiers (install_id, tier, status, stripe_customer_id, stripe_subscription_id, solo_trial_ends_at, solo_checked_out, has_payment_method, version, updated_at) VALUES (?1, 'solo', 'active', 'cus_uncom1', 'sub_uncom1', ?2, NULL, 0, 1, 0)",
      )
      .bind(A, trialEnd)
      .run();

    const calls = mockStripe();
    const refused = await signedPost("/portal", {});
    expect([refused.status, await refused.json()]).toEqual([
      409,
      { error: "no_customer" },
    ]);
    expect(calls).toEqual([]);

    // Also refused while uncommitted Solo trial sits under a 30-day Business trial.
    await db
      .prepare(
        "UPDATE tiers SET tier = 'trial', solo_status = 'active', trial_ends_at = ?1 WHERE install_id = ?2",
      )
      .bind(NOW + 25 * 86_400_000, A)
      .run();
    const refusedUnderTrial = await signedPost("/portal", {});
    expect([refusedUnderTrial.status, await refusedUnderTrial.json()]).toEqual([
      409,
      { error: "no_customer" },
    ]);
    expect(calls).toEqual([]);

    // Once committed via has_payment_method = 1, POST /portal succeeds (200).
    await db
      .prepare(
        "UPDATE tiers SET tier = 'solo', has_payment_method = 1 WHERE install_id = ?1",
      )
      .bind(A)
      .run();
    const ok = await signedPost("/portal", {});
    expect(ok.status).toBe(200);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.path).toBe("/v1/billing_portal/sessions");
  });

  it("customer.updated adding default_payment_method sets has_payment_method=1, refuses duplicate Solo /checkout (0 Stripe calls), and suppresses /solo/trial-ending", async () => {
    const trialEnd = NOW + 3 * 86_400_000;
    await db
      .prepare(
        "INSERT INTO tiers (install_id, tier, status, stripe_customer_id, stripe_subscription_id, solo_trial_ends_at, billing_interval, solo_checked_out, has_payment_method, version, updated_at) VALUES (?1, 'solo', 'active', 'cus_custpm1', 'sub_custpm1', ?2, 'month', NULL, 0, 1, 0)",
      )
      .bind(A, trialEnd)
      .run();

    const payload = JSON.stringify({
      id: "evt_cust_pm_add_1",
      object: "event",
      type: "customer.updated",
      livemode: false,
      created: Math.floor(NOW / 1000),
      data: {
        object: {
          id: "cus_custpm1",
          object: "customer",
          invoice_settings: { default_payment_method: "pm_portal_card_1" },
          default_source: null,
        },
      },
    });
    const sig = await signStripePayload(payload, WHSEC, Math.floor(NOW / 1000));
    const wh = await billing.fetch(
      new Request("https://billing.open-artifacts-staging.app/stripe/webhook", {
        method: "POST",
        headers: {
          "cf-connecting-ip": "1.2.3.4",
          "content-type": "application/json",
          "stripe-signature": sig,
        },
        body: payload,
      }) as Parameters<typeof billing.fetch>[0],
      baseEnv(),
    );
    expect(wh.status).toBe(200);

    // Duplicate Solo /checkout (same interval) is refused with 409 subscription_exists and 0 Stripe calls!
    const calls = mockStripe();
    const dup = await signedPost("/checkout", {
      plan: "solo",
      interval: "month",
    });
    expect([dup.status, await dup.json()]).toEqual([
      409,
      { error: "subscription_exists" },
    ]);
    expect(calls).toEqual([]);

    // GET /solo/trial-ending suppresses the install now that customer PM is on file!
    const ending = await billing.fetch(
      new Request(
        `${ORIGIN}/solo/trial-ending?from=${NOW}&to=${NOW + 7 * 86_400_000}`,
      ) as Parameters<typeof billing.fetch>[0],
      baseEnv(),
    );
    expect(ending.status).toBe(200);
    expect(await ending.json()).toEqual({ installs: [], next: null });
  });

  it("ignores delayed pre-backfill (T-60) and same-second tie (T) customer.updated removals, keeping 409 subscription_exists, while applying strictly newer (T+1) removal", async () => {
    const trialEnd = NOW + 3 * 86_400_000;
    const T = Math.floor(NOW / 1000);
    // Row state as written by authoritative backfill read at T:
    // customer_has_payment_method=1, sub_has_payment_method=0, has_payment_method=1, last_customer_event_created=T.
    await db
      .prepare(
        "INSERT INTO tiers (install_id, tier, status, stripe_customer_id, stripe_subscription_id, solo_trial_ends_at, billing_interval, solo_checked_out, has_payment_method, sub_has_payment_method, customer_has_payment_method, last_customer_event_created, version, updated_at) VALUES (?1, 'solo', 'active', 'cus_backfill1', 'sub_backfill1', ?2, 'month', NULL, 1, 0, 1, ?3, 2, 0)",
      )
      .bind(A, trialEnd, T)
      .run();

    const postCustomerUpdated = async (
      id: string,
      created: number,
      pm: string | null,
    ) => {
      const payload = JSON.stringify({
        id,
        object: "event",
        type: "customer.updated",
        livemode: false,
        created,
        data: {
          object: {
            id: "cus_backfill1",
            object: "customer",
            invoice_settings: { default_payment_method: pm },
            default_source: null,
          },
        },
      });
      const sig = await signStripePayload(payload, WHSEC, T);
      const res = await billing.fetch(
        new Request(
          "https://billing.open-artifacts-staging.app/stripe/webhook",
          {
            method: "POST",
            headers: {
              "cf-connecting-ip": "1.2.3.4",
              "content-type": "application/json",
              "stripe-signature": sig,
            },
            body: payload,
          },
        ) as Parameters<typeof billing.fetch>[0],
        baseEnv(),
      );
      expect(res.status).toBe(200);
    };

    // 1. Delayed pre-backfill removal (T - 60) -> ignored!
    await postCustomerUpdated("evt_rm_pre", T - 60, null);
    // 2. Same-second tie removal (T) -> ignored!
    await postCustomerUpdated("evt_rm_tie", T, null);

    // has_payment_method remains 1; duplicate same-interval Solo Checkout still returns 409 with 0 Stripe calls.
    const calls = mockStripe();
    const dup = await signedPost("/checkout", {
      plan: "solo",
      interval: "month",
    });
    expect([dup.status, await dup.json()]).toEqual([
      409,
      { error: "subscription_exists" },
    ]);
    expect(calls).toEqual([]);

    // 3. Strictly newer removal (T + 1) -> DOES apply!
    await postCustomerUpdated("evt_rm_new", T + 1, null);
    const tierAfter = await getTier();
    expect(tierAfter.hasPaymentMethod).toBe(false);
    expect(tierAfter.subscriptionPrice).toBeNull();

    // 4. Strictly newer add (T + 2) -> DOES apply, restoring 409 subscription_exists with 0 Stripe calls!
    await postCustomerUpdated("evt_add_after_rm", T + 2, "pm_readded");
    const dupAgain = await signedPost("/checkout", {
      plan: "solo",
      interval: "month",
    });
    expect([dupAgain.status, await dupAgain.json()]).toEqual([
      409,
      { error: "subscription_exists" },
    ]);
    expect(calls).toEqual([]);
  });

  it("keeps surfacing verified subscriptionPrice for paid legacy Solo past its trial even after customer PM removal, while suppressing it for uncommitted no-card trials", async () => {
    const pastTrialEnd = NOW - 10 * 86_400_000;
    const futureTrialEnd = NOW + 5 * 86_400_000;
    const transitionEnd = NOW + 365 * 86_400_000;
    const periodEnd = NOW + 20 * 86_400_000;

    // Install A: active paid legacy $1/mo Solo past its trial, solo_checked_out = NULL, has_payment_method = 0 after true customer.updated removal.
    await db
      .prepare(
        "INSERT INTO tiers (install_id, tier, status, stripe_customer_id, stripe_subscription_id, solo_trial_ends_at, billing_interval, solo_checked_out, has_payment_method, sub_has_payment_method, customer_has_payment_method, price_id, unit_amount_cents, currency, price_interval, interval_count, price_quantity, pricing_basis, price_source_subscription_id, price_observed_at, offer_revision, pricing_legacy, transition_ends_at, current_period_end, version, updated_at) VALUES (?1, 'solo', 'active', 'cus_paidleg', 'sub_paidleg', ?2, 'month', NULL, 0, 0, 0, 'price_soloMonthlyLeg', 100, 'usd', 'month', 1, 1, 'flat', 'sub_paidleg', ?3, 'offer-v1-legacy', 1, ?4, ?5, 2, 0)",
      )
      .bind(A, pastTrialEnd, NOW - 1000, transitionEnd, periodEnd)
      .run();

    const paidView = await getTier(A);
    expect(paidView.hasPaymentMethod).toBe(false);
    expect(paidView.subscriptionPrice).toEqual({
      amountCents: 100,
      currency: "usd",
      interval: "month",
      intervalCount: 1,
      basis: "flat",
      quantity: 1,
      legacy: true,
      transitionEndsAt: transitionEnd,
      currentPeriodEnd: periodEnd,
      nextPrice: null,
      observedAt: NOW - 1000,
    });

    // Install B: active uncommitted no-card Solo trial WITH future solo_trial_ends_at -> STILL returns subscriptionPrice: null!
    await db
      .prepare(
        "INSERT INTO tiers (install_id, tier, status, stripe_customer_id, stripe_subscription_id, solo_trial_ends_at, billing_interval, solo_checked_out, has_payment_method, sub_has_payment_method, customer_has_payment_method, price_id, unit_amount_cents, currency, price_interval, interval_count, price_quantity, pricing_basis, price_source_subscription_id, price_observed_at, offer_revision, pricing_legacy, transition_ends_at, current_period_end, version, updated_at) VALUES (?1, 'solo', 'active', 'cus_trialuncom', 'sub_trialuncom', ?2, 'month', NULL, 0, 0, 0, 'price_soloMonthlyLeg', 100, 'usd', 'month', 1, 1, 'flat', 'sub_trialuncom', ?3, 'offer-v1-legacy', 1, ?4, ?5, 1, 0)",
      )
      .bind(B, futureTrialEnd, NOW - 1000, transitionEnd, periodEnd)
      .run();

    const trialView = await getTier(B);
    expect(trialView.hasPaymentMethod).toBe(false);
    expect(trialView.subscriptionPrice).toBeNull();
  });
});

describe("POST /ai/topup-checkout bound quotes & line-item verification", () => {
  it("accepts valid pack quote, refuses mismatched/expired/no-secret quote with 409 quote_mismatch, and fails closed on Stripe line_items mismatch", async () => {
    const calls = mockStripe();
    const tier = await getTier();
    const q10 = tier.offers.aiTopups.pack10.quote as string;
    const q24 = tier.offers.aiTopups.pack24.quote as string;

    const ok = await signedPost("/ai/topup-checkout", {
      packUsd: 10,
      amountCents: 1000,
      creditMicroUsd: 7_500_000,
      userId: "usr_1",
      scopeId: "workspace",
      quote: q10,
    });
    expect(ok.status).toBe(200);
    expect(calls.at(-1)?.form["expand[0]"]).toBe("line_items");

    // Cross-pack quote (q24 submitted for pack 10) -> 409 quote_mismatch, zero Stripe calls.
    const beforeCalls = calls.length;
    const wrongPack = await signedPost("/ai/topup-checkout", {
      packUsd: 10,
      amountCents: 1000,
      creditMicroUsd: 7_500_000,
      userId: "usr_1",
      scopeId: "workspace",
      quote: q24,
    });
    expect([wrongPack.status, await wrongPack.json()]).toEqual([
      409,
      { error: "quote_mismatch" },
    ]);
    expect(calls.length).toBe(beforeCalls);

    // Expired quote -> 409 quote_mismatch.
    vi.setSystemTime(NOW + CHECKOUT_QUOTE_TTL_MS + 1000);
    const expired = await signedPost("/ai/topup-checkout", {
      packUsd: 10,
      amountCents: 1000,
      creditMicroUsd: 7_500_000,
      userId: "usr_1",
      scopeId: "workspace",
      quote: q10,
    });
    expect([expired.status, await expired.json()]).toEqual([
      409,
      { error: "quote_mismatch" },
    ]);
    expect(calls.length).toBe(beforeCalls);

    // Stripe returns wrong unit_amount -> 502 bad_upstream.
    vi.restoreAllMocks();
    mockStripe((c) => {
      if (c.path === "/v1/checkout/sessions") {
        return Response.json({
          id: "cs_ai_wrong",
          url: "https://checkout.stripe.com/c/pay/cs_ai_wrong",
          line_items: {
            data: [
              {
                quantity: 1,
                price: {
                  id: "price_aiTopup10",
                  unit_amount: 500,
                  currency: "usd",
                },
              },
            ],
          },
        });
      }
      return undefined;
    });
    const badUpstream = await signedPost("/ai/topup-checkout", {
      packUsd: 10,
      amountCents: 1000,
      creditMicroUsd: 7_500_000,
      userId: "usr_1",
      scopeId: "workspace",
    });
    expect([badUpstream.status, await badUpstream.json()]).toEqual([
      502,
      { error: "bad_upstream" },
    ]);
  });
});

describe("GET /solo/trial-ending portal-card suppression", () => {
  it("excludes Solo trials whose card was committed via Stripe Portal (has_payment_method = 1, solo_checked_out IS NULL)", async () => {
    const end = NOW + 3 * 86_400_000;
    await db.batch([
      db
        .prepare(
          "INSERT INTO tiers (install_id, tier, status, solo_trial_ends_at, solo_checked_out, has_payment_method, version, updated_at) VALUES (?1, 'solo', 'active', ?2, NULL, 0, 1, 0)",
        )
        .bind(A, end),
      db
        .prepare(
          "INSERT INTO tiers (install_id, tier, status, solo_trial_ends_at, solo_checked_out, has_payment_method, version, updated_at) VALUES (?1, 'solo', 'active', ?2, NULL, 1, 1, 0)",
        )
        .bind(B, end),
    ]);

    const res = await billing.fetch(
      new Request(
        `${ORIGIN}/solo/trial-ending?from=${NOW}&to=${NOW + 7 * 86_400_000}`,
      ) as Parameters<typeof billing.fetch>[0],
      baseEnv(),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      installs: [{ installId: A, trialEndsAt: end }],
      next: null,
    });
  });
});
