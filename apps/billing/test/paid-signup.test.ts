import { applyD1Migrations, createExecutionContext } from "cloudflare:test";
import { env as testEnv } from "cloudflare:workers";
import type { D1Migration } from "@cloudflare/vitest-plugin";
import { signStripePayload } from "@oa/billing-core";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import billing, {
  BillingOperatorRpc,
  type BindPaidSignupInstallAssignment,
  type CreatePaidSignupCheckoutInput,
  type Env,
  isTerminalPaidSignupStatus,
} from "../src/index.js";
import { hashCardFingerprint } from "../src/paid-signup.js";

const db = (testEnv as unknown as { BILLING_DB: D1Database }).BILLING_DB;
const registry = (testEnv as unknown as { BROKER_REGISTRY: KVNamespace })
  .BROKER_REGISTRY;

const SECRET = "whsec_test_paid_signup_0123456789abcdef";
const TEST_KEY = "sk_test_FAKEfakeFAKEfake0123456789";
const LIVE_KEY = `${"rk"}_live_${"FAKEfakeFAKEfake0123456789"}`;
const ORIGIN = "https://billing.oa.internal";
const INTERNET = { "cf-connecting-ip": "1.2.3.4" };

const INSTALL_A = "iabc123def45";
const INSTALL_B = "izzz999yyy88";
const NOW = Date.UTC(2026, 11, 15, 12, 0, 0);
const NOW_SEC = Math.floor(NOW / 1000);
const PAID_SIGNUP_TTL_SEC = 31 * 60;
const PERIOD_END_SEC = NOW_SEC + 30 * 86_400;

const baseEnv = (overrides: Partial<Env> = {}): Env => ({
  BILLING_DB: db,
  BROKER_REGISTRY: registry,
  OA_ENV: "staging",
  STRIPE_SECRET_KEY: TEST_KEY,
  STRIPE_WEBHOOK_SECRET: SECRET,
  STRIPE_PRICE_TEAM: "price_teamM1",
  STRIPE_PRICE_BUSINESS: "price_bizM1",
  STRIPE_PRICE_SOLO_MONTHLY: "price_soloM1",
  STRIPE_PRICE_SOLO_YEARLY: "price_soloY1",
  STRIPE_PRICE_TEAM_YEARLY: "price_teamY1",
  STRIPE_PRICE_BUSINESS_YEARLY: "price_bizY1",
  ...overrides,
});

const rpc = (e: Env = baseEnv()) =>
  new BillingOperatorRpc(createExecutionContext(), e);

const validReq = (
  overrides: Partial<CreatePaidSignupCheckoutInput> = {},
): CreatePaidSignupCheckoutInput => ({
  intentId: "intent_abc12345",
  ownerSub: "sub_user_001",
  ownerEmail: "Founder@Example.com",
  slug: "acme-studio",
  tier: "solo",
  interval: "month",
  seatCount: 1,
  successUrl:
    "https://signup.open-artifacts-staging.app/paid/return?intent=intent_abc12345",
  cancelUrl:
    "https://signup.open-artifacts-staging.app/paid/cancel?intent=intent_abc12345",
  ...overrides,
});

const paidSignupRow = (intentId: string) =>
  db
    .prepare("SELECT * FROM paid_signups WHERE intent_id = ?1")
    .bind(intentId)
    .first<Record<string, unknown>>();

const tierRow = (installId: string) =>
  db
    .prepare("SELECT * FROM tiers WHERE install_id = ?1")
    .bind(installId)
    .first<Record<string, unknown>>();

function validSubscriptionObj(opts: {
  id: string;
  customer: string;
  tier: "solo" | "team";
  interval: "month" | "year";
  seatCount: number;
  status?: string;
  trialEnd?: number | null;
  omitTrialEnd?: boolean;
  fingerprint?: string;
  priceId?: string;
  unitAmount?: number;
  currency?: string;
  intervalCount?: number | null;
  omitIntervalCount?: boolean;
  hasMore?: boolean;
  omitHasMore?: boolean;
  items?: unknown[];
}) {
  const defaultPriceId =
    opts.tier === "solo"
      ? opts.interval === "month"
        ? "price_soloM1"
        : "price_soloY1"
      : opts.interval === "month"
        ? "price_teamM1"
        : "price_teamY1";
  const defaultAmount =
    opts.tier === "solo"
      ? opts.interval === "month"
        ? 500
        : 5000
      : opts.interval === "month"
        ? 1000
        : 10000;
  const recurring: Record<string, unknown> = {
    interval: opts.interval,
    usage_type: "licensed",
  };
  if (!opts.omitIntervalCount) {
    recurring.interval_count =
      opts.intervalCount === undefined ? 1 : opts.intervalCount;
  }
  const itemsObj: Record<string, unknown> = {
    data: opts.items ?? [
      {
        quantity: opts.seatCount,
        price: {
          id: opts.priceId ?? defaultPriceId,
          unit_amount: opts.unitAmount ?? defaultAmount,
          currency: opts.currency ?? "usd",
          billing_scheme: "per_unit",
          recurring,
        },
      },
    ],
  };
  if (!opts.omitHasMore) {
    itemsObj.has_more = opts.hasMore ?? false;
  }
  const sub: Record<string, unknown> = {
    id: opts.id,
    customer: opts.customer,
    status: opts.status ?? "active",
    current_period_end: PERIOD_END_SEC,
    ...(opts.fingerprint
      ? {
          default_payment_method: {
            id: "pm_card_001",
            card: { fingerprint: opts.fingerprint },
          },
        }
      : {}),
    items: itemsObj,
  };
  if (!opts.omitTrialEnd) {
    sub.trial_end = opts.trialEnd ?? null;
  }
  return sub;
}

async function signedWebhook(
  body: string,
  opts: { secret?: string; ts?: number } = {},
) {
  const sig = await signStripePayload(
    body,
    opts.secret ?? SECRET,
    opts.ts ?? NOW_SEC,
  );
  return new Request(`${ORIGIN}/stripe/webhook`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "stripe-signature": sig,
      ...INTERNET,
    },
    body,
  });
}

const callFetch = (req: Request, e: Env = baseEnv()) =>
  billing.fetch(req as Parameters<typeof billing.fetch>[0], e);

const getTier = async (installId: string, e: Env = baseEnv()) => {
  const res = await callFetch(
    new Request(`${ORIGIN}/tier`, {
      headers: { "x-oa-gate-install": installId },
    }),
    e,
  );
  expect(res.status).toBe(200);
  return (await res.json()) as Record<string, unknown>;
};

const assertNoStripeIds = (value: unknown) => {
  const s = JSON.stringify(value);
  expect(s).not.toMatch(/cus_[A-Za-z0-9]+/);
  expect(s).not.toMatch(/sub_[A-Za-z0-9]+/);
  expect(s).not.toMatch(/cs_[A-Za-z0-9_]+/);
};

beforeAll(async () => {
  const m = (testEnv as unknown as { TEST_MIGRATIONS: D1Migration[] })
    .TEST_MIGRATIONS;
  await applyD1Migrations(db, m);
});

beforeEach(async () => {
  await db.batch([
    db.prepare("DELETE FROM paid_signups"),
    db.prepare("DELETE FROM tiers"),
    db.prepare("DELETE FROM stripe_events"),
  ]);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function mockCheckoutCreation(opts: {
  customerId?: string;
  sessionId?: string;
  sessionUrl?: string;
  onCall?: (call: {
    method: string;
    url: URL;
    body: URLSearchParams | null;
    idempotencyKey: string | null;
  }) => void;
}) {
  const customerId = opts.customerId ?? "cus_PaidSignup001";
  const sessionId = opts.sessionId ?? "cs_test_PaidSignup001";
  const sessionUrl =
    opts.sessionUrl ??
    "https://checkout.stripe.com/c/pay/cs_test_PaidSignup001";
  return vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      const method = init?.method ?? "GET";
      const body =
        typeof init?.body === "string" ? new URLSearchParams(init.body) : null;
      const idempotencyKey = new Headers(init?.headers).get("idempotency-key");
      opts.onCall?.({ method, url, body, idempotencyKey });
      if (method === "POST" && url.pathname === "/v1/customers") {
        return Response.json({ id: customerId });
      }
      if (method === "POST" && url.pathname === "/v1/checkout/sessions") {
        return Response.json({
          id: sessionId,
          url: sessionUrl,
          status: "open",
        });
      }
      if (
        method === "GET" &&
        url.pathname === `/v1/checkout/sessions/${sessionId}`
      ) {
        return Response.json({
          id: sessionId,
          customer: customerId,
          url: sessionUrl,
          status: "open",
        });
      }
      return new Response("unexpected", { status: 500 });
    });
}

describe("BillingOperatorRpc.createPaidSignupCheckout", () => {
  it("creates Solo monthly and yearly sessions with 31m TTL, opaque billingRef, no trial, and zero Stripe IDs", async () => {
    for (const [idx, interval, expectedPrice] of [
      [1, "month", "price_soloM1"],
      [2, "year", "price_soloY1"],
    ] as const) {
      const seen: {
        method: string;
        path: string;
        body: Record<string, string> | null;
        key: string | null;
      }[] = [];
      mockCheckoutCreation({
        customerId: `cus_Solo00${idx}`,
        sessionId: `cs_test_Solo00${idx}`,
        sessionUrl: `https://checkout.stripe.com/c/pay/cs_test_Solo00${idx}`,
        onCall: ({ method, url, body, idempotencyKey }) => {
          seen.push({
            method,
            path: url.pathname,
            body: body ? Object.fromEntries(body.entries()) : null,
            key: idempotencyKey,
          });
        },
      });
      const intentId = `intent_solo_${interval}_${idx}`;
      const res = await rpc().createPaidSignupCheckout(
        validReq({ intentId, tier: "solo", interval, seatCount: 1 }),
      );
      expect(res.ok).toBe(true);
      if (!res.ok) throw new Error("expected ok");
      expect(res.billingRef).toMatch(/^psref_[0-9a-f]{24}$/);
      expect(res.checkoutUrl).toBe(
        `https://checkout.stripe.com/c/pay/cs_test_Solo00${idx}`,
      );
      expect(res.expiresAt).toBe((NOW_SEC + PAID_SIGNUP_TTL_SEC) * 1000);
      expect(Object.keys(res).sort()).toEqual([
        "billingRef",
        "checkoutUrl",
        "expiresAt",
        "ok",
      ]);
      assertNoStripeIds({ billingRef: res.billingRef });

      expect(seen).toHaveLength(2);
      expect(seen[0]).toMatchObject({
        method: "POST",
        path: "/v1/customers",
        key: `paid-signup-cust-${intentId}`,
        body: {
          email: "founder@example.com",
          "metadata[kind]": "paid_signup",
          "metadata[intent_id]": intentId,
          "metadata[slug]": "acme-studio",
        },
      });
      const csBody = seen[1]?.body ?? {};
      expect(seen[1]?.key).toBe(`paid-signup-cs-${intentId}`);
      expect(csBody).toMatchObject({
        mode: "subscription",
        customer: `cus_Solo00${idx}`,
        "line_items[0][price]": expectedPrice,
        "line_items[0][quantity]": "1",
        expires_at: String(NOW_SEC + PAID_SIGNUP_TTL_SEC),
        "metadata[kind]": "paid_signup",
        "metadata[intent_id]": intentId,
        "metadata[slug]": "acme-studio",
        "metadata[tier]": "solo",
        "metadata[interval]": interval,
        "metadata[seat_count]": "1",
        "subscription_data[metadata][kind]": "paid_signup",
        "subscription_data[metadata][intent_id]": intentId,
        "subscription_data[metadata][slug]": "acme-studio",
        "subscription_data[metadata][tier]": "solo",
        "subscription_data[metadata][interval]": interval,
      });
      expect(csBody).not.toHaveProperty("subscription_data[trial_period_days]");
      expect(csBody).not.toHaveProperty("subscription_data[trial_end]");

      expect(await paidSignupRow(intentId)).toMatchObject({
        intent_id: intentId,
        billing_ref: res.billingRef,
        owner_sub: "sub_user_001",
        checkout_email: "founder@example.com",
        slug: "acme-studio",
        tier: "solo",
        billing_interval: interval,
        seat_count: 1,
        stripe_customer_id: `cus_Solo00${idx}`,
        stripe_checkout_session_id: `cs_test_Solo00${idx}`,
        checkout_url: `https://checkout.stripe.com/c/pay/cs_test_Solo00${idx}`,
        status: "checkout_open",
      });
      vi.restoreAllMocks();
    }
  });

  it("creates Team monthly and yearly sessions with seatCount > 1 and no free trial", async () => {
    for (const [idx, interval, seatCount, expectedPrice] of [
      [1, "month", 5, "price_teamM1"],
      [2, "year", 12, "price_teamY1"],
    ] as const) {
      let csBody: Record<string, string> = {};
      mockCheckoutCreation({
        customerId: `cus_Team00${idx}`,
        sessionId: `cs_test_Team00${idx}`,
        sessionUrl: `https://checkout.stripe.com/c/pay/cs_test_Team00${idx}`,
        onCall: ({ url, body }) => {
          if (url.pathname === "/v1/checkout/sessions" && body)
            csBody = Object.fromEntries(body.entries());
        },
      });
      const intentId = `intent_team_${interval}_${idx}`;
      const res = await rpc().createPaidSignupCheckout(
        validReq({ intentId, tier: "team", interval, seatCount }),
      );
      expect(res.ok).toBe(true);
      expect(csBody["line_items[0][price]"]).toBe(expectedPrice);
      expect(csBody["line_items[0][quantity]"]).toBe(String(seatCount));
      expect(csBody["metadata[seat_count]"]).toBe(String(seatCount));
      expect(csBody).not.toHaveProperty("subscription_data[trial_period_days]");
      expect(csBody).not.toHaveProperty("subscription_data[trial_end]");
      vi.restoreAllMocks();
    }
  });

  it("rejects Solo seatCount !== 1 and Team seatCount outside 1..500", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    for (const badSeat of [0, -1, 2, 1.5, Number.NaN]) {
      expect(
        await rpc().createPaidSignupCheckout(
          validReq({ tier: "solo", seatCount: badSeat }),
        ),
      ).toEqual({ ok: false, error: "bad_request" });
    }
    for (const badSeat of [0, -5, 501, 2.5, Number.POSITIVE_INFINITY]) {
      expect(
        await rpc().createPaidSignupCheckout(
          validReq({ tier: "team", seatCount: badSeat }),
        ),
      ).toEqual({ ok: false, error: "bad_request" });
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("blocks open-redirect and cross-environment successUrl/cancelUrl values", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const badStagingUrls = [
      "https://evil.example/return",
      "https://signup.open-artifacts-staging.app.evil.com/return",
      "http://signup.open-artifacts-staging.app/return",
      "https://user:pass@signup.open-artifacts-staging.app/return",
      "https://signup.open-artifacts-staging.app:8443/return",
      "https://signup.open-artifacts.app/return", // prod host rejected on staging
      "https://acme.open-artifacts-staging.app/return",
      "javascript:alert(1)",
      "https://signup.open-artifacts-staging.app\\@evil.com/return",
    ];
    for (const u of badStagingUrls) {
      expect(
        await rpc().createPaidSignupCheckout(validReq({ successUrl: u })),
        `successUrl=${u}`,
      ).toEqual({ ok: false, error: "bad_request" });
      expect(
        await rpc().createPaidSignupCheckout(validReq({ cancelUrl: u })),
        `cancelUrl=${u}`,
      ).toEqual({ ok: false, error: "bad_request" });
    }
    // Staging URL rejected on prod
    const prodEnv = baseEnv({ OA_ENV: "prod", STRIPE_SECRET_KEY: LIVE_KEY });
    expect(await rpc(prodEnv).createPaidSignupCheckout(validReq())).toEqual({
      ok: false,
      error: "bad_request",
    });
    expect(fetchSpy).not.toHaveBeenCalled();

    // Prod URL accepted on prod with rk_live_ key
    mockCheckoutCreation({
      customerId: "cus_Prod001",
      sessionId: "cs_live_Prod001",
      sessionUrl: "https://checkout.stripe.com/c/pay/cs_live_Prod001",
    });
    const prodOk = await rpc(prodEnv).createPaidSignupCheckout(
      validReq({
        intentId: "intent_prod_0001",
        successUrl: "https://signup.open-artifacts.app/paid/return?i=1",
        cancelUrl: "https://signup.open-artifacts.app/paid/cancel?i=1",
      }),
    );
    expect(prodOk).toMatchObject({ ok: true });
  });

  it("rejects missing/unconfigured Stripe prices without calling Stripe", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const envNoYearly = baseEnv({ STRIPE_PRICE_TEAM_YEARLY: "" });
    expect(
      await rpc(envNoYearly).createPaidSignupCheckout(
        validReq({ tier: "team", interval: "year", seatCount: 3 }),
      ),
    ).toEqual({ ok: false, error: "unavailable" });
    const envNoSolo = baseEnv({ STRIPE_PRICE_SOLO_MONTHLY: "not_a_price" });
    expect(
      await rpc(envNoSolo).createPaidSignupCheckout(
        validReq({ tier: "solo", interval: "month", seatCount: 1 }),
      ),
    ).toEqual({ ok: false, error: "unavailable" });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("is idempotent on repeat calls with matching params and returns conflict on mismatch", async () => {
    const paths: string[] = [];
    mockCheckoutCreation({
      customerId: "cus_Idem001",
      sessionId: "cs_test_Idem001",
      sessionUrl: "https://checkout.stripe.com/c/pay/cs_test_Idem001",
      onCall: ({ method, url }) => paths.push(`${method} ${url.pathname}`),
    });
    const req = validReq({ intentId: "intent_idem_0001" });
    const first = await rpc().createPaidSignupCheckout(req);
    const second = await rpc().createPaidSignupCheckout(req);
    expect(first).toEqual(second);
    expect(paths).toEqual([
      "POST /v1/customers",
      "POST /v1/checkout/sessions",
      "GET /v1/checkout/sessions/cs_test_Idem001",
    ]);

    // Parameter mismatch on same intentId -> conflict (no Stripe call)
    const beforeLen = paths.length;
    for (const mutated of [
      { ...req, tier: "team" as const, seatCount: 2 },
      { ...req, interval: "year" as const },
      { ...req, slug: "other-slug" },
      { ...req, ownerSub: "sub_other_999" },
      { ...req, ownerEmail: "other@example.com" },
    ]) {
      expect(await rpc().createPaidSignupCheckout(mutated)).toEqual({
        ok: false,
        error: "conflict",
      });
    }
    expect(paths).toHaveLength(beforeLen);
  });

  it("Audit repro #4: keeps expires_at >= 1,800s (31m - 2s = 1,858s) when clock advances +2s during customer creation", async () => {
    let sentExpiresAtSec: number | null = null;
    let remainingAtPostSec: number | null = null;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      const method = init?.method ?? "GET";
      if (method === "POST" && url.pathname === "/v1/customers") {
        // Simulate a 2-second Stripe customer creation call
        vi.advanceTimersByTime(2_000);
        return Response.json({ id: "cus_SlowCust1" });
      }
      if (method === "POST" && url.pathname === "/v1/checkout/sessions") {
        const body = new URLSearchParams(String(init?.body ?? ""));
        sentExpiresAtSec = Number(body.get("expires_at"));
        remainingAtPostSec = sentExpiresAtSec - Math.floor(Date.now() / 1000);
        return Response.json({
          id: "cs_test_SlowCust1",
          url: "https://checkout.stripe.com/c/pay/cs_test_SlowCust1",
          status: "open",
        });
      }
      return new Response("unexpected", { status: 500 });
    });

    const res = await rpc().createPaidSignupCheckout(
      validReq({ intentId: "intent_slow_cust1" }),
    );
    expect(res.ok).toBe(true);
    expect(sentExpiresAtSec).toBe(NOW_SEC + 1860);
    expect(remainingAtPostSec).toBe(1858);
    expect(remainingAtPostSec).toBeGreaterThanOrEqual(1800);
  });

  it("Audit repro #5a: recovers a lost POST /v1/checkout/sessions reply via list-by-customer on retry at +3s (and even +90s)", async () => {
    const req = validReq({ intentId: "intent_lost_list1" });
    let postAttempts = 0;
    const createdSessions: Record<string, unknown>[] = [];
    const seenKeys = new Map<string, string>();

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      const method = init?.method ?? "GET";
      const key = new Headers(init?.headers).get("idempotency-key");
      const bodyStr = typeof init?.body === "string" ? init.body : "";
      if (key) {
        const prev = seenKeys.get(key);
        if (prev !== undefined && prev !== bodyStr) {
          return Response.json(
            { error: { type: "idempotency_error" } },
            { status: 400 },
          );
        }
        seenKeys.set(key, bodyStr);
      }
      if (method === "POST" && url.pathname === "/v1/customers") {
        return Response.json({ id: "cus_LostList1" });
      }
      if (method === "POST" && url.pathname === "/v1/checkout/sessions") {
        postAttempts += 1;
        // Stripe created the session, then network dropped the reply!
        createdSessions.push({
          id: "cs_test_LostList1",
          customer: "cus_LostList1",
          url: "https://checkout.stripe.com/c/pay/cs_test_LostList1",
          status: "open",
          metadata: { kind: "paid_signup", intent_id: req.intentId },
        });
        throw new Error("network reset before reply");
      }
      if (
        method === "GET" &&
        url.pathname === "/v1/checkout/sessions" &&
        url.searchParams.get("customer") === "cus_LostList1"
      ) {
        return Response.json({ data: createdSessions, has_more: false });
      }
      return new Response("unexpected", { status: 500 });
    });

    // Attempt 1 fails after Stripe created both customer and checkout session.
    const first = await rpc().createPaidSignupCheckout(req);
    expect(first).toEqual({ ok: false, error: "unavailable" });
    expect(await paidSignupRow(req.intentId)).toMatchObject({
      status: "pending_checkout",
      stripe_customer_id: "cus_LostList1",
      stripe_checkout_session_id: null,
      expires_at: (NOW_SEC + 1860) * 1000,
    });

    // Attempt 2 arrives +3s later -> recovers the exact session via list-by-customer!
    vi.advanceTimersByTime(3_000);
    const second = await rpc().createPaidSignupCheckout(req);
    expect(second).toMatchObject({
      ok: true,
      checkoutUrl: "https://checkout.stripe.com/c/pay/cs_test_LostList1",
      expiresAt: (NOW_SEC + 1860) * 1000,
    });
    expect(postAttempts).toBe(1);
    expect(await paidSignupRow(req.intentId)).toMatchObject({
      status: "checkout_open",
      stripe_checkout_session_id: "cs_test_LostList1",
      checkout_url: "https://checkout.stripe.com/c/pay/cs_test_LostList1",
    });
  });

  it("Audit repro #5b: retry at +3s after lost POST reply sends identical persisted expires_at under strict Stripe idempotency contract", async () => {
    const req = validReq({ intentId: "intent_lost_idem1" });
    const seenPostByKey = new Map<string, string>();
    const expiresSent: string[] = [];
    let sessionPosts = 0;

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      const method = init?.method ?? "GET";
      const key = new Headers(init?.headers).get("idempotency-key");
      const bodyStr = typeof init?.body === "string" ? init.body : "";
      if (method === "POST" && key) {
        const prev = seenPostByKey.get(key);
        if (prev !== undefined && prev !== bodyStr) {
          // Strict Stripe Idempotency-Key enforcement: any param diff is 400!
          return Response.json(
            { error: { type: "idempotency_error" } },
            { status: 400 },
          );
        }
        seenPostByKey.set(key, bodyStr);
      }
      if (method === "POST" && url.pathname === "/v1/customers") {
        return Response.json({ id: "cus_LostIdem1" });
      }
      if (
        method === "GET" &&
        url.pathname === "/v1/checkout/sessions" &&
        url.searchParams.get("customer") === "cus_LostIdem1"
      ) {
        // Simulate session not yet visible in list (or first POST dropped before commit)
        return Response.json({ data: [], has_more: false });
      }
      if (method === "POST" && url.pathname === "/v1/checkout/sessions") {
        sessionPosts += 1;
        const params = new URLSearchParams(bodyStr);
        expiresSent.push(params.get("expires_at") ?? "");
        if (sessionPosts === 1) throw new Error("lost reply");
        return Response.json({
          id: "cs_test_LostIdem1",
          url: "https://checkout.stripe.com/c/pay/cs_test_LostIdem1",
          status: "open",
        });
      }
      return new Response("unexpected", { status: 500 });
    });

    expect(await rpc().createPaidSignupCheckout(req)).toEqual({
      ok: false,
      error: "unavailable",
    });

    // Advance clock +3s -> retry MUST send the exact same persisted expires_at!
    vi.advanceTimersByTime(3_000);
    const recovered = await rpc().createPaidSignupCheckout(req);
    expect(recovered).toMatchObject({
      ok: true,
      checkoutUrl: "https://checkout.stripe.com/c/pay/cs_test_LostIdem1",
      expiresAt: (NOW_SEC + 1860) * 1000,
    });
    expect(expiresSent).toEqual([
      String(NOW_SEC + 1860),
      String(NOW_SEC + 1860),
    ]);
  });

  it("Audit repro #5c: pending retry with <1,800s left and no existing session marks expired instead of posting <30m session", async () => {
    const req = validReq({ intentId: "intent_lost_exp01" });
    let postedSession = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      const method = init?.method ?? "GET";
      if (method === "POST" && url.pathname === "/v1/customers") {
        return Response.json({ id: "cus_LostExp1" });
      }
      if (method === "POST" && url.pathname === "/v1/checkout/sessions") {
        postedSession += 1;
        throw new Error("network down");
      }
      if (method === "GET" && url.pathname === "/v1/checkout/sessions") {
        return Response.json({ data: [], has_more: false });
      }
      return new Response("unexpected", { status: 500 });
    });

    expect(await rpc().createPaidSignupCheckout(req)).toEqual({
      ok: false,
      error: "unavailable",
    });
    expect(postedSession).toBe(1);

    // Advance +90s -> remaining is 1,770s (< 1,800s) and no session exists
    vi.advanceTimersByTime(90_000);
    expect(await rpc().createPaidSignupCheckout(req)).toEqual({
      ok: false,
      error: "expired",
    });
    expect(postedSession).toBe(1); // Did NOT post a guaranteed-rejected <30m session
    expect((await paidSignupRow(req.intentId))?.status).toBe("expired");
  });

  it("Audit repro #6: refuses reuse of cancelled, expired, failed, paid, bound, and pending-async sessions on retry", async () => {
    // 1) Terminal & settled DB states refuse reuse without calling Stripe
    for (const status of [
      "cancelled",
      "expired",
      "failed",
      "paid",
      "bound",
    ] as const) {
      const intentId = `intent_term_${status}`;
      await db
        .prepare(
          `INSERT INTO paid_signups (
            intent_id, billing_ref, owner_sub, checkout_email, slug, tier,
            billing_interval, seat_count, status, expires_at, created_at, updated_at
          ) VALUES (?1, ?2, 'sub_user_001', 'founder@example.com', 'acme-studio', 'solo', 'month', 1, ?3, ?4, ?5, ?5)`,
        )
        .bind(intentId, `psref_${status}_0000000000`, status, NOW + 60_000, NOW)
        .run();
      const fetchSpy = vi.spyOn(globalThis, "fetch");
      expect(
        await rpc().createPaidSignupCheckout(validReq({ intentId })),
        status,
      ).toEqual({ ok: false, error: "invalid_state" });
      expect(fetchSpy).not.toHaveBeenCalled();
      vi.restoreAllMocks();
    }

    // 2) Open DB row whose Stripe session is complete + unpaid (pending async) -> transitions to payment_pending and refuses reuse
    const asyncReq = validReq({ intentId: "intent_async_reuse" });
    mockCheckoutCreation({
      customerId: "cus_AsyncReuse1",
      sessionId: "cs_test_AsyncReuse1",
      sessionUrl: "https://checkout.stripe.com/c/pay/cs_test_AsyncReuse1",
    });
    expect((await rpc().createPaidSignupCheckout(asyncReq)).ok).toBe(true);
    vi.restoreAllMocks();

    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json({
        id: "cs_test_AsyncReuse1",
        status: "complete",
        payment_status: "unpaid",
        customer: "cus_AsyncReuse1",
        metadata: { kind: "paid_signup", intent_id: asyncReq.intentId },
      }),
    );
    expect(await rpc().createPaidSignupCheckout(asyncReq)).toEqual({
      ok: false,
      error: "payment_pending",
    });
    expect((await paidSignupRow(asyncReq.intentId))?.status).toBe(
      "payment_pending",
    );
    vi.restoreAllMocks();

    // Subsequent retry while payment_pending refuses reuse without calling Stripe
    const pendingSpy = vi.spyOn(globalThis, "fetch");
    expect(await rpc().createPaidSignupCheckout(asyncReq)).toEqual({
      ok: false,
      error: "payment_pending",
    });
    expect(pendingSpy).not.toHaveBeenCalled();
    vi.restoreAllMocks();

    // 3) Open DB row whose Stripe session expired -> marks expired and refuses reuse
    const expReq = validReq({ intentId: "intent_exp_reuse1" });
    mockCheckoutCreation({
      customerId: "cus_ExpReuse1",
      sessionId: "cs_test_ExpReuse1",
      sessionUrl: "https://checkout.stripe.com/c/pay/cs_test_ExpReuse1",
    });
    expect((await rpc().createPaidSignupCheckout(expReq)).ok).toBe(true);
    vi.restoreAllMocks();

    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json({
        id: "cs_test_ExpReuse1",
        customer: "cus_ExpReuse1",
        status: "expired",
      }),
    );
    expect(await rpc().createPaidSignupCheckout(expReq)).toEqual({
      ok: false,
      error: "expired",
    });
    expect((await paidSignupRow(expReq.intentId))?.status).toBe("expired");
    vi.restoreAllMocks();

    // 4) Open DB row whose Stripe session is complete + paid -> verifies, marks paid, refuses reuse with already_paid
    const paidReq = validReq({ intentId: "intent_paid_reuse" });
    mockCheckoutCreation({
      customerId: "cus_PaidReuse1",
      sessionId: "cs_test_PaidReuse1",
      sessionUrl: "https://checkout.stripe.com/c/pay/cs_test_PaidReuse1",
    });
    expect((await rpc().createPaidSignupCheckout(paidReq)).ok).toBe(true);
    vi.restoreAllMocks();

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const u = new URL(String(input));
      if (u.pathname === "/v1/checkout/sessions/cs_test_PaidReuse1") {
        return Response.json({
          id: "cs_test_PaidReuse1",
          status: "complete",
          payment_status: "paid",
          customer: "cus_PaidReuse1",
          subscription: "sub_PaidReuse1",
          metadata: { kind: "paid_signup", intent_id: paidReq.intentId },
        });
      }
      if (u.pathname === "/v1/subscriptions/sub_PaidReuse1") {
        return Response.json(
          validSubscriptionObj({
            id: "sub_PaidReuse1",
            customer: "cus_PaidReuse1",
            tier: "solo",
            interval: "month",
            seatCount: 1,
          }),
        );
      }
      return new Response("unexpected", { status: 500 });
    });
    expect(await rpc().createPaidSignupCheckout(paidReq)).toEqual({
      ok: false,
      error: "already_paid",
    });
    expect((await paidSignupRow(paidReq.intentId))?.status).toBe("paid");
  });
});

describe("Stripe webhooks for paid_signup", () => {
  const RAW_FINGERPRINT = "fp_raw_secret_card_12345";

  async function seedOpenCheckout(
    intentId = "intent_wh_0001",
    tier: "solo" | "team" = "solo",
    interval: "month" | "year" = "month",
    seatCount = 1,
    customerId = "cus_WhPaid001",
    sessionId = "cs_test_WhPaid001",
  ): Promise<string> {
    mockCheckoutCreation({
      customerId,
      sessionId,
      sessionUrl: `https://checkout.stripe.com/c/pay/${sessionId}`,
    });
    const created = await rpc().createPaidSignupCheckout(
      validReq({ intentId, tier, interval, seatCount }),
    );
    expect(created.ok).toBe(true);
    vi.restoreAllMocks();
    if (!created.ok) throw new Error("expected ok");
    return created.billingRef;
  }

  const checkoutEvent = (opts: {
    id: string;
    type?:
      | "checkout.session.completed"
      | "checkout.session.async_payment_succeeded"
      | "checkout.session.async_payment_failed"
      | "checkout.session.expired";
    livemode?: boolean;
    intentId?: string;
    customer?: string;
    sessionId?: string;
    subscription?: string | null;
    paymentStatus?: string;
    sessionStatus?: string;
    kind?: string;
    created?: number;
  }) =>
    JSON.stringify({
      id: opts.id,
      object: "event",
      type: opts.type ?? "checkout.session.completed",
      livemode: opts.livemode ?? false,
      created: opts.created ?? NOW_SEC,
      data: {
        object: {
          id: opts.sessionId ?? "cs_test_WhPaid001",
          object: "checkout.session",
          mode: "subscription",
          ...(opts.sessionStatus === undefined
            ? {}
            : { status: opts.sessionStatus }),
          customer: opts.customer ?? "cus_WhPaid001",
          ...(opts.subscription === null
            ? {}
            : { subscription: opts.subscription ?? "sub_WhPaid001" }),
          payment_status: opts.paymentStatus ?? "paid",
          currency: "usd",
          metadata: {
            ...(opts.kind === undefined
              ? { kind: "paid_signup" }
              : { kind: opts.kind }),
            intent_id: opts.intentId ?? "intent_wh_0001",
            slug: "acme-studio",
            tier: "solo",
            interval: "month",
            seat_count: "1",
          },
        },
      },
    });

  it("ignores livemode mismatch without modifying DB or calling Stripe", async () => {
    await seedOpenCheckout();
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    // Live event sent to staging -> ignored
    const r1 = await callFetch(
      await signedWebhook(
        checkoutEvent({ id: "evt_LiveOnStg1", livemode: true }),
      ),
      baseEnv({ OA_ENV: "staging" }),
    );
    expect(r1.status).toBe(200);
    expect(await r1.json()).toEqual({ received: true });
    expect((await paidSignupRow("intent_wh_0001"))?.status).toBe(
      "checkout_open",
    );

    // Test event sent to prod -> ignored
    const r2 = await callFetch(
      await signedWebhook(
        checkoutEvent({ id: "evt_TestOnProd1", livemode: false }),
      ),
      baseEnv({ OA_ENV: "prod", STRIPE_SECRET_KEY: LIVE_KEY }),
    );
    expect(r2.status).toBe(200);
    expect((await paidSignupRow("intent_wh_0001"))?.status).toBe(
      "checkout_open",
    );
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("transitions checkout_open -> paid with pricing snapshot and HMAC-SHA-256 card_fingerprint_hash (never raw fingerprint)", async () => {
    await seedOpenCheckout("intent_wh_0001", "solo", "month", 1);
    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => {
      logs.push(a.map(String).join(" "));
    });
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const u = new URL(String(input));
      expect(u.pathname).toBe("/v1/subscriptions/sub_WhPaid001");
      expect(u.search).toBe(
        "?expand[]=default_payment_method&expand[]=items.data.price",
      );
      return Response.json(
        validSubscriptionObj({
          id: "sub_WhPaid001",
          customer: "cus_WhPaid001",
          tier: "solo",
          interval: "month",
          seatCount: 1,
          fingerprint: RAW_FINGERPRINT,
        }),
      );
    });

    const res = await callFetch(
      await signedWebhook(checkoutEvent({ id: "evt_PaidDone1" })),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ received: true });

    const expectedHash = await hashCardFingerprint(RAW_FINGERPRINT, SECRET);
    expect(expectedHash).toMatch(/^[0-9a-f]{64}$/);
    const row = await paidSignupRow("intent_wh_0001");
    expect(row).toMatchObject({
      status: "paid",
      stripe_subscription_id: "sub_WhPaid001",
      card_fingerprint_hash: expectedHash,
      price_id: "price_soloM1",
      unit_amount_cents: 500,
      currency: "usd",
      current_period_end: PERIOD_END_SEC * 1000,
      paid_at: NOW_SEC * 1000,
    });
    // Raw fingerprint must never appear in DB row, status RPC, or logs
    expect(JSON.stringify(row)).not.toContain(RAW_FINGERPRINT);
    expect(logs.join("\n")).not.toContain(RAW_FINGERPRINT);
    expect(logs.join("\n")).not.toMatch(/cus_|sub_|cs_/);

    const status = await rpc().getPaidSignupStatus("intent_wh_0001");
    expect(status).toEqual({
      ok: true,
      status: "paid",
      terminal: false,
      tier: "solo",
      interval: "month",
      seatCount: 1,
      installId: null,
      cardFingerprintHash: expectedHash,
      paidAt: NOW_SEC * 1000,
    });
    assertNoStripeIds(status);
    expect(JSON.stringify(status)).not.toContain(RAW_FINGERPRINT);
  });

  it("Audit repro #1: rejects 4-seat Team yearly intent receiving 1-seat Solo monthly ($5, qty 1) on BOTH webhook and direct reconcile, and cannot bind", async () => {
    const billingRef = await seedOpenCheckout(
      "intent_team4_spoof",
      "team",
      "year",
      4,
      "cus_TeamSpoof1",
      "cs_test_TeamSpoof1",
    );
    const errors: string[] = [];
    vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => {
      errors.push(a.map(String).join(" "));
    });

    const soloMonthlySub = validSubscriptionObj({
      id: "sub_SpoofSolo1",
      customer: "cus_TeamSpoof1",
      tier: "solo",
      interval: "month",
      seatCount: 1,
    });

    // 1) Webhook path rejects mismatched 1-seat Solo monthly subscription
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json(soloMonthlySub),
    );
    const whRes = await callFetch(
      await signedWebhook(
        checkoutEvent({
          id: "evt_TeamSpoofWh1",
          intentId: "intent_team4_spoof",
          customer: "cus_TeamSpoof1",
          sessionId: "cs_test_TeamSpoof1",
          subscription: "sub_SpoofSolo1",
        }),
      ),
    );
    expect(whRes.status).toBe(200);
    expect((await paidSignupRow("intent_team4_spoof"))?.status).toBe(
      "checkout_open",
    );
    expect(errors).toContain("billing paid_signup_mismatch");
    expect(errors.join("\n")).not.toMatch(/cus_|sub_|cs_/);
    vi.restoreAllMocks();

    // 2) Direct reconcile path ALSO rejects mismatched 1-seat Solo monthly subscription
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const u = new URL(String(input));
      if (u.pathname === "/v1/checkout/sessions/cs_test_TeamSpoof1") {
        return Response.json({
          id: "cs_test_TeamSpoof1",
          status: "complete",
          payment_status: "paid",
          customer: "cus_TeamSpoof1",
          subscription: "sub_SpoofSolo1",
          metadata: {
            kind: "paid_signup",
            intent_id: "intent_team4_spoof",
          },
        });
      }
      if (u.pathname === "/v1/subscriptions/sub_SpoofSolo1") {
        return Response.json(soloMonthlySub);
      }
      return new Response("unexpected", { status: 500 });
    });
    const rec = await rpc().getPaidSignupStatus("intent_team4_spoof", {
      reconcile: true,
    });
    expect(rec).toMatchObject({ ok: true, status: "checkout_open" });
    vi.restoreAllMocks();

    // 3) Cannot bind because it was never marked paid
    expect(
      await rpc().bindPaidSignupInstall("intent_team4_spoof", INSTALL_A, {
        slug: "acme-studio",
        ownerSub: "sub_user_001",
        billingRef,
      }),
    ).toEqual({ ok: false, error: "not_paid" });
    expect(await tierRow(INSTALL_A)).toBeNull();
  });

  it("Audit repro #2: rejects wrong customer, empty items, trialing, trial_end, unpaid, past_due, wrong currency/amount, and payment_status=unpaid", async () => {
    const cases: {
      name: string;
      paymentStatus?: string;
      expectedStatus?: string;
      sub?: Record<string, unknown>;
    }[] = [
      {
        name: "different_customer",
        sub: validSubscriptionObj({
          id: "sub_Bad1",
          customer: "cus_OtherCustomer999",
          tier: "solo",
          interval: "month",
          seatCount: 1,
        }),
      },
      {
        name: "empty_items",
        sub: validSubscriptionObj({
          id: "sub_Bad2",
          customer: "cus_BadCase",
          tier: "solo",
          interval: "month",
          seatCount: 1,
          items: [],
        }),
      },
      {
        name: "two_items",
        sub: validSubscriptionObj({
          id: "sub_Bad2b",
          customer: "cus_BadCase",
          tier: "solo",
          interval: "month",
          seatCount: 1,
          items: [
            {
              quantity: 1,
              price: {
                id: "price_soloM1",
                unit_amount: 500,
                currency: "usd",
                recurring: { interval: "month", interval_count: 1 },
              },
            },
            {
              quantity: 1,
              price: {
                id: "price_soloM1",
                unit_amount: 500,
                currency: "usd",
                recurring: { interval: "month", interval_count: 1 },
              },
            },
          ],
        }),
      },
      {
        name: "status_trialing",
        sub: validSubscriptionObj({
          id: "sub_Bad3",
          customer: "cus_BadCase",
          tier: "solo",
          interval: "month",
          seatCount: 1,
          status: "trialing",
        }),
      },
      {
        name: "active_with_trial_end",
        sub: validSubscriptionObj({
          id: "sub_Bad3b",
          customer: "cus_BadCase",
          tier: "solo",
          interval: "month",
          seatCount: 1,
          status: "active",
          trialEnd: NOW_SEC + 86_400,
        }),
      },
      {
        name: "status_unpaid",
        sub: validSubscriptionObj({
          id: "sub_Bad4",
          customer: "cus_BadCase",
          tier: "solo",
          interval: "month",
          seatCount: 1,
          status: "unpaid",
        }),
      },
      {
        name: "status_past_due",
        sub: validSubscriptionObj({
          id: "sub_Bad5",
          customer: "cus_BadCase",
          tier: "solo",
          interval: "month",
          seatCount: 1,
          status: "past_due",
        }),
      },
      {
        name: "wrong_currency",
        sub: validSubscriptionObj({
          id: "sub_Bad6",
          customer: "cus_BadCase",
          tier: "solo",
          interval: "month",
          seatCount: 1,
          currency: "eur",
        }),
      },
      {
        name: "wrong_unit_amount",
        sub: validSubscriptionObj({
          id: "sub_Bad7",
          customer: "cus_BadCase",
          tier: "solo",
          interval: "month",
          seatCount: 1,
          unitAmount: 100,
        }),
      },
      {
        name: "wrong_interval_count",
        sub: validSubscriptionObj({
          id: "sub_Bad8",
          customer: "cus_BadCase",
          tier: "solo",
          interval: "month",
          seatCount: 1,
          intervalCount: 3,
        }),
      },
      {
        name: "pending_async_payment_unpaid",
        paymentStatus: "unpaid",
        expectedStatus: "payment_pending",
        sub: {
          id: "sub_BadAsync",
          customer: "cus_BadCase",
          status: "incomplete",
        },
      },
    ];

    for (const [idx, c] of cases.entries()) {
      const intentId = `intent_bad_${idx}_${c.name.slice(0, 12)}`;
      const customerId = `cus_BadCase${idx}`;
      const sessionId = `cs_test_BadCase${idx}`;
      const subId = `sub_BadCase${idx}`;
      const expectedStatus = c.expectedStatus ?? "checkout_open";
      await seedOpenCheckout(
        intentId,
        "solo",
        "month",
        1,
        customerId,
        sessionId,
      );

      const subPayload = c.sub
        ? {
            ...c.sub,
            id: subId,
            customer:
              c.name === "different_customer"
                ? "cus_OtherCustomer999"
                : customerId,
          }
        : undefined;

      // Test via webhook
      vi.spyOn(globalThis, "fetch").mockResolvedValue(
        Response.json(subPayload ?? {}),
      );
      const res = await callFetch(
        await signedWebhook(
          checkoutEvent({
            id: `evt_Bad_${idx}`,
            intentId,
            customer: customerId,
            sessionId,
            subscription: subId,
            paymentStatus: c.paymentStatus ?? "paid",
          }),
        ),
      );
      expect(res.status, c.name).toBe(200);
      expect((await paidSignupRow(intentId))?.status, `webhook:${c.name}`).toBe(
        expectedStatus,
      );
      vi.restoreAllMocks();

      // Also test via direct reconcile=true
      vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
        const u = new URL(String(input));
        if (u.pathname === `/v1/checkout/sessions/${sessionId}`) {
          return Response.json({
            id: sessionId,
            status: "complete",
            payment_status: c.paymentStatus ?? "paid",
            customer: customerId,
            subscription: subId,
            metadata: { kind: "paid_signup", intent_id: intentId },
          });
        }
        return Response.json(subPayload ?? {});
      });
      const rec = await rpc().getPaidSignupStatus(intentId, {
        reconcile: true,
      });
      expect(rec, `reconcile:${c.name}`).toMatchObject({
        ok: true,
        status: expectedStatus,
        terminal: false,
      });
      vi.restoreAllMocks();
    }
  });

  it("handles checkout.session.expired without regressing paid or bound rows", async () => {
    await seedOpenCheckout(
      "intent_exp_open",
      "solo",
      "month",
      1,
      "cus_ExpOpen1",
      "cs_test_ExpOpen1",
    );
    const r1 = await callFetch(
      await signedWebhook(
        checkoutEvent({
          id: "evt_ExpOpen1",
          type: "checkout.session.expired",
          intentId: "intent_exp_open",
          customer: "cus_ExpOpen1",
          sessionId: "cs_test_ExpOpen1",
          subscription: null,
          paymentStatus: "unpaid",
        }),
      ),
    );
    expect(r1.status).toBe(200);
    expect((await paidSignupRow("intent_exp_open"))?.status).toBe("expired");
    expect(await rpc().getPaidSignupStatus("intent_exp_open")).toMatchObject({
      ok: true,
      status: "expired",
      terminal: true,
    });

    // Seed a paid row and send a delayed expired event -> must stay 'paid'
    const paidRef = await seedOpenCheckout(
      "intent_exp_paid",
      "solo",
      "month",
      1,
      "cus_ExpPaid1",
      "cs_test_ExpPaid1",
    );
    await db
      .prepare(
        "UPDATE paid_signups SET status = 'paid', stripe_subscription_id = 'sub_ExpPaid1', paid_at = ?1 WHERE intent_id = 'intent_exp_paid'",
      )
      .bind(NOW)
      .run();
    const r2 = await callFetch(
      await signedWebhook(
        checkoutEvent({
          id: "evt_ExpPaid1",
          type: "checkout.session.expired",
          intentId: "intent_exp_paid",
          customer: "cus_ExpPaid1",
          sessionId: "cs_test_ExpPaid1",
          subscription: null,
          paymentStatus: "unpaid",
        }),
      ),
    );
    expect(r2.status).toBe(200);
    expect((await paidSignupRow("intent_exp_paid"))?.status).toBe("paid");

    // Bind it and send another expired event -> must stay 'bound'
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const u = new URL(String(input));
      if (
        (init?.method ?? "GET") === "GET" &&
        u.pathname === "/v1/subscriptions/sub_ExpPaid1"
      ) {
        return Response.json(
          validSubscriptionObj({
            id: "sub_ExpPaid1",
            customer: "cus_ExpPaid1",
            tier: "solo",
            interval: "month",
            seatCount: 1,
          }),
        );
      }
      return Response.json({
        id: u.pathname.endsWith("cus_ExpPaid1")
          ? "cus_ExpPaid1"
          : "sub_ExpPaid1",
      });
    });
    expect(
      await rpc().bindPaidSignupInstall("intent_exp_paid", INSTALL_A, {
        slug: "acme-studio",
        ownerSub: "sub_user_001",
        billingRef: paidRef,
      }),
    ).toEqual({ ok: true, tier: "solo", status: "active" });
    vi.restoreAllMocks();

    const r3 = await callFetch(
      await signedWebhook(
        checkoutEvent({
          id: "evt_ExpBound1",
          type: "checkout.session.expired",
          intentId: "intent_exp_paid",
          customer: "cus_ExpPaid1",
          sessionId: "cs_test_ExpPaid1",
          subscription: null,
          paymentStatus: "unpaid",
        }),
      ),
    );
    expect(r3.status).toBe(200);
    expect((await paidSignupRow("intent_exp_paid"))?.status).toBe("bound");
  });

  it("lets normal handleStripeWebhook run when paid_signup is already bound, and leaves existing-install checkouts untouched", async () => {
    // 1) Already-bound paid signup receives delayed checkout.session.completed
    const boundRef = await seedOpenCheckout(
      "intent_already_bound",
      "team",
      "month",
      3,
      "cus_BoundWh1",
      "cs_test_BoundWh1",
    );
    await db
      .prepare(
        "UPDATE paid_signups SET status = 'paid', stripe_subscription_id = 'sub_BoundWh1', price_id = 'price_teamM1', unit_amount_cents = 1000, currency = 'usd', current_period_end = ?1, paid_at = ?2 WHERE intent_id = 'intent_already_bound'",
      )
      .bind(PERIOD_END_SEC * 1000, NOW)
      .run();
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const p = new URL(String(input)).pathname;
      if (
        (init?.method ?? "GET") === "GET" &&
        p === "/v1/subscriptions/sub_BoundWh1"
      ) {
        return Response.json(
          validSubscriptionObj({
            id: "sub_BoundWh1",
            customer: "cus_BoundWh1",
            tier: "team",
            interval: "month",
            seatCount: 3,
          }),
        );
      }
      if (p === "/v1/customers/cus_BoundWh1")
        return Response.json({ id: "cus_BoundWh1" });
      return Response.json({ id: "sub_BoundWh1" });
    });
    expect(
      await rpc().bindPaidSignupInstall("intent_already_bound", INSTALL_A, {
        slug: "acme-studio",
        ownerSub: "sub_user_001",
        billingRef: boundRef,
      }),
    ).toEqual({ ok: true, tier: "team", status: "active" });
    vi.restoreAllMocks();

    const boundRes = await callFetch(
      await signedWebhook(
        JSON.stringify({
          id: "evt_BoundLate1",
          object: "event",
          type: "checkout.session.completed",
          livemode: false,
          created: NOW_SEC + 5,
          data: {
            object: {
              id: "cs_test_BoundWh1",
              object: "checkout.session",
              mode: "subscription",
              customer: "cus_BoundWh1",
              subscription: "sub_BoundWh1",
              payment_status: "paid",
              metadata: {
                kind: "paid_signup",
                intent_id: "intent_already_bound",
                tier: "team",
              },
            },
          },
        }),
      ),
    );
    expect(boundRes.status).toBe(200);
    // paid_signups stays 'bound', and tiers was updated cleanly by handleStripeWebhook
    expect((await paidSignupRow("intent_already_bound"))?.status).toBe("bound");
    expect(await tierRow(INSTALL_A)).toMatchObject({
      tier: "team",
      status: "active",
      stripe_subscription_id: "sub_BoundWh1",
      version: 2,
      last_checkout_created: NOW_SEC + 5,
    });

    // 2) Normal existing-install checkout (no metadata.kind === "paid_signup") is untouched
    await db
      .prepare(
        "INSERT INTO tiers (install_id, tier, status, stripe_customer_id, version, updated_at) VALUES (?1, 'free', 'active', 'cus_Existing1', 1, 0)",
      )
      .bind(INSTALL_B)
      .run();
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json({
        id: "sub_Existing1",
        status: "active",
        current_period_end: PERIOD_END_SEC,
        items: {
          data: [
            {
              quantity: 1,
              price: {
                id: "price_teamM1",
                unit_amount: 1000,
                currency: "usd",
                recurring: { interval: "month", interval_count: 1 },
              },
            },
          ],
        },
      }),
    );
    const normalRes = await callFetch(
      await signedWebhook(
        JSON.stringify({
          id: "evt_NormalCk1",
          object: "event",
          type: "checkout.session.completed",
          livemode: false,
          created: NOW_SEC,
          data: {
            object: {
              id: "cs_test_NormalCk1",
              object: "checkout.session",
              mode: "subscription",
              customer: "cus_Existing1",
              subscription: "sub_Existing1",
              payment_status: "paid",
              metadata: { tier: "team" },
            },
          },
        }),
      ),
    );
    expect(normalRes.status).toBe(200);
    expect(await tierRow(INSTALL_B)).toMatchObject({
      tier: "team",
      status: "active",
      stripe_subscription_id: "sub_Existing1",
      version: 2,
    });
  });
});

describe("BillingOperatorRpc.getPaidSignupStatus", () => {
  const RAW_FP = "fp_reconcile_raw_98765";

  it("reads status without Stripe calls when reconcile is omitted/false, and reconciles directly with Stripe when reconcile=true", async () => {
    mockCheckoutCreation({
      customerId: "cus_Rec001",
      sessionId: "cs_test_Rec001",
      sessionUrl: "https://checkout.stripe.com/c/pay/cs_test_Rec001",
    });
    await rpc().createPaidSignupCheckout(
      validReq({
        intentId: "intent_rec_0001",
        tier: "team",
        interval: "year",
        seatCount: 4,
      }),
    );
    vi.restoreAllMocks();

    const noReconcileFetch = vi.spyOn(globalThis, "fetch");
    const openStatus = await rpc().getPaidSignupStatus("intent_rec_0001");
    expect(openStatus).toEqual({
      ok: true,
      status: "checkout_open",
      terminal: false,
      tier: "team",
      interval: "year",
      seatCount: 4,
      installId: null,
      cardFingerprintHash: null,
      paidAt: null,
    });
    assertNoStripeIds(openStatus);
    expect(noReconcileFetch).not.toHaveBeenCalled();
    vi.restoreAllMocks();

    // Now reconcile=true fetches the session AND live subscription to verify
    const seenUrls: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const u = new URL(String(input));
      seenUrls.push(`${u.pathname}${u.search}`);
      if (u.pathname === "/v1/checkout/sessions/cs_test_Rec001") {
        return Response.json({
          id: "cs_test_Rec001",
          status: "complete",
          payment_status: "paid",
          customer: "cus_Rec001",
          currency: "usd",
          subscription: "sub_Rec001",
          metadata: {
            kind: "paid_signup",
            intent_id: "intent_rec_0001",
            slug: "acme-studio",
            tier: "team",
            interval: "year",
            seat_count: "4",
          },
        });
      }
      if (u.pathname === "/v1/subscriptions/sub_Rec001") {
        return Response.json(
          validSubscriptionObj({
            id: "sub_Rec001",
            customer: "cus_Rec001",
            tier: "team",
            interval: "year",
            seatCount: 4,
            fingerprint: RAW_FP,
          }),
        );
      }
      return new Response("unexpected", { status: 500 });
    });

    const reconciled = await rpc().getPaidSignupStatus("intent_rec_0001", {
      reconcile: true,
    });
    expect(seenUrls).toEqual([
      "/v1/checkout/sessions/cs_test_Rec001?expand[]=subscription",
      "/v1/subscriptions/sub_Rec001?expand[]=default_payment_method&expand[]=items.data.price",
    ]);
    const expectedHash = await hashCardFingerprint(RAW_FP, SECRET);
    expect(reconciled).toEqual({
      ok: true,
      status: "paid",
      terminal: false,
      tier: "team",
      interval: "year",
      seatCount: 4,
      installId: null,
      cardFingerprintHash: expectedHash,
      paidAt: NOW,
    });
    assertNoStripeIds(reconciled);
    expect(JSON.stringify(reconciled)).not.toContain(RAW_FP);

    // Subsequent reconcile=true when already paid makes zero Stripe calls
    vi.restoreAllMocks();
    const afterSpy = vi.spyOn(globalThis, "fetch");
    expect(
      await rpc().getPaidSignupStatus("intent_rec_0001", { reconcile: true }),
    ).toEqual(reconciled);
    expect(afterSpy).not.toHaveBeenCalled();
  });

  it("reconcile=true marks checkout_open as expired when Stripe reports expired, and validates unknown/bad intents", async () => {
    mockCheckoutCreation({
      customerId: "cus_RecExp1",
      sessionId: "cs_test_RecExp1",
      sessionUrl: "https://checkout.stripe.com/c/pay/cs_test_RecExp1",
    });
    await rpc().createPaidSignupCheckout(
      validReq({ intentId: "intent_rec_exp1" }),
    );
    vi.restoreAllMocks();

    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json({
        id: "cs_test_RecExp1",
        customer: "cus_RecExp1",
        status: "expired",
      }),
    );
    expect(
      await rpc().getPaidSignupStatus("intent_rec_exp1", { reconcile: true }),
    ).toMatchObject({ ok: true, status: "expired", terminal: true });

    expect(await rpc().getPaidSignupStatus("intent_missing_999")).toEqual({
      ok: false,
      error: "not_found",
    });
    expect(await rpc().getPaidSignupStatus("bad")).toEqual({
      ok: false,
      error: "bad_request",
    });
  });
});

describe("BillingOperatorRpc.bindPaidSignupInstall", () => {
  async function seedPaidIntent(opts: {
    intentId: string;
    billingRef?: string;
    ownerSub?: string;
    slug?: string;
    tier: "solo" | "team";
    interval: "month" | "year";
    seatCount: number;
    customerId: string;
    sessionId: string;
    subscriptionId: string;
    priceId: string;
    unitAmountCents: number;
  }): Promise<BindPaidSignupInstallAssignment> {
    const billingRef = opts.billingRef ?? `psref_seed_${opts.intentId}`;
    const ownerSub = opts.ownerSub ?? "sub_u1";
    const slug = opts.slug ?? "my-ws";
    await db
      .prepare(
        `INSERT INTO paid_signups (
          intent_id, billing_ref, owner_sub, checkout_email, slug, tier,
          billing_interval, seat_count, stripe_customer_id,
          stripe_checkout_session_id, checkout_url, stripe_subscription_id,
          status, price_id, unit_amount_cents, currency, current_period_end,
          expires_at, paid_at, created_at, updated_at
        ) VALUES (?1, ?2, ?3, 'owner@example.com', ?4, ?5, ?6, ?7, ?8, ?9, 'https://checkout.stripe.com/c/pay/seed', ?10, 'paid', ?11, ?12, 'usd', ?13, ?14, ?15, ?15, ?15)`,
      )
      .bind(
        opts.intentId,
        billingRef,
        ownerSub,
        slug,
        opts.tier,
        opts.interval,
        opts.seatCount,
        opts.customerId,
        opts.sessionId,
        opts.subscriptionId,
        opts.priceId,
        opts.unitAmountCents,
        PERIOD_END_SEC * 1000,
        NOW + 1_860_000,
        NOW,
      )
      .run();
    return { slug, ownerSub, billingRef };
  }

  it("revalidates live subscription, binds paid Solo intent atomically into tiers, and replays idempotently with matching assignment", async () => {
    const assignment = await seedPaidIntent({
      intentId: "intent_bind_solo1",
      tier: "solo",
      interval: "year",
      seatCount: 1,
      customerId: "cus_BindSolo1",
      sessionId: "cs_test_BindSolo1",
      subscriptionId: "sub_BindSolo1",
      priceId: "price_soloY1",
      unitAmountCents: 5000,
    });
    const seen: {
      method: string;
      path: string;
      search: string;
      installId: string | null;
    }[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const u = new URL(String(input));
      const method = init?.method ?? "GET";
      const body =
        typeof init?.body === "string" ? new URLSearchParams(init.body) : null;
      seen.push({
        method,
        path: u.pathname,
        search: u.search,
        installId: body?.get("metadata[install_id]") ?? null,
      });
      if (
        method === "GET" &&
        u.pathname === "/v1/subscriptions/sub_BindSolo1"
      ) {
        return Response.json(
          validSubscriptionObj({
            id: "sub_BindSolo1",
            customer: "cus_BindSolo1",
            tier: "solo",
            interval: "year",
            seatCount: 1,
          }),
        );
      }
      return Response.json({
        id: u.pathname.endsWith("cus_BindSolo1")
          ? "cus_BindSolo1"
          : "sub_BindSolo1",
      });
    });

    const bound = await rpc().bindPaidSignupInstall(
      "intent_bind_solo1",
      INSTALL_A,
      assignment,
    );
    expect(bound).toEqual({ ok: true, tier: "solo", status: "active" });
    assertNoStripeIds(bound);
    expect(seen).toEqual([
      {
        method: "GET",
        path: "/v1/subscriptions/sub_BindSolo1",
        search: "?expand[]=items.data.price",
        installId: null,
      },
      {
        method: "POST",
        path: "/v1/customers/cus_BindSolo1",
        search: "",
        installId: INSTALL_A,
      },
      {
        method: "POST",
        path: "/v1/subscriptions/sub_BindSolo1",
        search: "",
        installId: INSTALL_A,
      },
    ]);

    expect(await paidSignupRow("intent_bind_solo1")).toMatchObject({
      status: "bound",
      install_id: INSTALL_A,
      bound_at: NOW,
    });

    const view = await getTier(INSTALL_A);
    expect(view).toMatchObject({
      tier: "solo",
      status: "active",
      trialEndsAt: null,
      soloTrialEndsAt: null,
      hasCustomer: true,
      soloCheckedOut: true,
      hasPaymentMethod: true,
      interval: "year",
      renewsAt: PERIOD_END_SEC * 1000,
      version: 1,
      subscriptionPrice: {
        amountCents: 5000,
        currency: "usd",
        interval: "year",
        intervalCount: 1,
        basis: "flat",
        quantity: 1,
        legacy: false,
        currentPeriodEnd: PERIOD_END_SEC * 1000,
        observedAt: NOW,
      },
    });
    assertNoStripeIds(view);

    // Audit repro #9: Idempotent repeat bind with matching (intentId, installId, assignment)
    const callsBeforeReplay = seen.length;
    expect(
      await rpc().bindPaidSignupInstall(
        "intent_bind_solo1",
        INSTALL_A,
        assignment,
      ),
    ).toEqual({ ok: true, tier: "solo", status: "active" });
    expect(seen).toHaveLength(callsBeforeReplay);

    // Different installId refused with already_bound, writes nothing to INSTALL_B
    expect(
      await rpc().bindPaidSignupInstall(
        "intent_bind_solo1",
        INSTALL_B,
        assignment,
      ),
    ).toEqual({ ok: false, error: "already_bound" });
    expect(await tierRow(INSTALL_B)).toBeNull();
  });

  it("binds a paid Team intent with seatCount > 1 and survives best-effort Stripe metadata-update failure gracefully", async () => {
    const assignment = await seedPaidIntent({
      intentId: "intent_bind_team1",
      tier: "team",
      interval: "month",
      seatCount: 7,
      customerId: "cus_BindTeam1",
      sessionId: "cs_test_BindTeam1",
      subscriptionId: "sub_BindTeam1",
      priceId: "price_teamM1",
      unitAmountCents: 1000,
    });
    const errors: string[] = [];
    vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => {
      errors.push(a.map(String).join(" "));
    });
    // Pre-bind live subscription GET succeeds; best-effort POST metadata updates fail
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const u = new URL(String(input));
      if (
        (init?.method ?? "GET") === "GET" &&
        u.pathname === "/v1/subscriptions/sub_BindTeam1"
      ) {
        return Response.json(
          validSubscriptionObj({
            id: "sub_BindTeam1",
            customer: "cus_BindTeam1",
            tier: "team",
            interval: "month",
            seatCount: 7,
          }),
        );
      }
      throw new Error("stripe network down");
    });

    const envPerMember = baseEnv({ PER_MEMBER_FROM: String(NOW - 86_400_000) });
    const res = await rpc(envPerMember).bindPaidSignupInstall(
      "intent_bind_team1",
      INSTALL_A,
      assignment,
    );
    expect(res).toEqual({ ok: true, tier: "team", status: "active" });
    expect(errors).toEqual([
      `billing paid_signup bind_customer_meta_failed ${INSTALL_A}`,
      `billing paid_signup bind_subscription_meta_failed ${INSTALL_A}`,
    ]);
    expect(errors.join("\n")).not.toMatch(/cus_|sub_|cs_/);

    const view = await getTier(INSTALL_A, envPerMember);
    expect(view).toMatchObject({
      tier: "team",
      status: "active",
      trialEndsAt: null,
      soloTrialEndsAt: null,
      hasCustomer: true,
      soloCheckedOut: false,
      hasPaymentMethod: true,
      interval: "month",
      renewsAt: PERIOD_END_SEC * 1000,
      subscriptionPrice: {
        amountCents: 1000,
        currency: "usd",
        interval: "month",
        intervalCount: 1,
        basis: "per_member",
        quantity: 7,
        legacy: false,
        currentPeriodEnd: PERIOD_END_SEC * 1000,
        observedAt: NOW,
      },
    });
  });

  it("Audit repro #3: rejects bind with subscription_inactive and marks cancelled if subscription was canceled between reconcile and bind", async () => {
    const assignment = await seedPaidIntent({
      intentId: "intent_canceled_prebind",
      tier: "team",
      interval: "month",
      seatCount: 3,
      customerId: "cus_CancelPre1",
      sessionId: "cs_test_CancelPre1",
      subscriptionId: "sub_CancelPre1",
      priceId: "price_teamM1",
      unitAmountCents: 1000,
    });
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json(
        validSubscriptionObj({
          id: "sub_CancelPre1",
          customer: "cus_CancelPre1",
          tier: "team",
          interval: "month",
          seatCount: 3,
          status: "canceled",
        }),
      ),
    );

    expect(
      await rpc().bindPaidSignupInstall(
        "intent_canceled_prebind",
        INSTALL_A,
        assignment,
      ),
    ).toEqual({ ok: false, error: "subscription_inactive" });
    expect(await tierRow(INSTALL_A)).toBeNull();
    expect((await paidSignupRow("intent_canceled_prebind"))?.status).toBe(
      "cancelled",
    );

    // Also reject non-active statuses like unpaid / past_due without writing tiers
    vi.restoreAllMocks();
    const assignment2 = await seedPaidIntent({
      intentId: "intent_unpaid_prebind",
      tier: "solo",
      interval: "month",
      seatCount: 1,
      customerId: "cus_UnpaidPre1",
      sessionId: "cs_test_UnpaidPre1",
      subscriptionId: "sub_UnpaidPre1",
      priceId: "price_soloM1",
      unitAmountCents: 500,
    });
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json(
        validSubscriptionObj({
          id: "sub_UnpaidPre1",
          customer: "cus_UnpaidPre1",
          tier: "solo",
          interval: "month",
          seatCount: 1,
          status: "unpaid",
        }),
      ),
    );
    expect(
      await rpc().bindPaidSignupInstall(
        "intent_unpaid_prebind",
        INSTALL_A,
        assignment2,
      ),
    ).toEqual({ ok: false, error: "subscription_inactive" });
    expect(await tierRow(INSTALL_A)).toBeNull();
    expect((await paidSignupRow("intent_unpaid_prebind"))?.status).toBe("paid");
  });

  it("Audit repro #7: fences destination installId against preexisting active Business comp (no Stripe IDs) and rolls back atomically", async () => {
    // Seed an unrelated active Business comp row with NO Stripe IDs on INSTALL_A
    await db
      .prepare(
        "INSERT INTO tiers (install_id, tier, status, version, updated_at) VALUES (?1, 'business', 'active', 3, ?2)",
      )
      .bind(INSTALL_A, NOW - 10_000)
      .run();
    const compBefore = await tierRow(INSTALL_A);

    const assignment = await seedPaidIntent({
      intentId: "intent_fence_comp1",
      tier: "solo",
      interval: "month",
      seatCount: 1,
      customerId: "cus_FenceComp1",
      sessionId: "cs_test_FenceComp1",
      subscriptionId: "sub_FenceComp1",
      priceId: "price_soloM1",
      unitAmountCents: 500,
    });

    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json(
        validSubscriptionObj({
          id: "sub_FenceComp1",
          customer: "cus_FenceComp1",
          tier: "solo",
          interval: "month",
          seatCount: 1,
        }),
      ),
    );

    expect(
      await rpc().bindPaidSignupInstall(
        "intent_fence_comp1",
        INSTALL_A,
        assignment,
      ),
    ).toEqual({ ok: false, error: "install_has_entitlement" });

    // Business comp row in tiers MUST be 100% untouched
    expect(await tierRow(INSTALL_A)).toEqual(compBefore);
    // paid_signups row MUST remain 'paid' with install_id = NULL (atomic rollback!)
    expect(await paidSignupRow("intent_fence_comp1")).toMatchObject({
      status: "paid",
      install_id: null,
      bound_at: null,
    });
  });

  it("Audit repro #8: rejects absent/malformed or mismatched slug, ownerSub, or billingRef", async () => {
    const assignment = await seedPaidIntent({
      intentId: "intent_assign_chk1",
      tier: "solo",
      interval: "month",
      seatCount: 1,
      customerId: "cus_AssignChk1",
      sessionId: "cs_test_AssignChk1",
      subscriptionId: "sub_AssignChk1",
      priceId: "price_soloM1",
      unitAmountCents: 500,
    });
    const fetchSpy = vi.spyOn(globalThis, "fetch");

    // Absent / malformed assignment -> bad_request
    for (const badAssignment of [
      undefined,
      null,
      {},
      { ...assignment, slug: "" },
      { ...assignment, slug: "BAD_SLUG!" },
      { ...assignment, ownerSub: "" },
      { ...assignment, billingRef: "" },
    ]) {
      expect(
        await rpc().bindPaidSignupInstall(
          "intent_assign_chk1",
          INSTALL_A,
          badAssignment as unknown as BindPaidSignupInstallAssignment,
        ),
        JSON.stringify(badAssignment),
      ).toEqual({ ok: false, error: "bad_request" });
    }

    // Mismatched slug / ownerSub / billingRef -> assignment_mismatch
    for (const wrongAssignment of [
      { ...assignment, slug: "other-ws" },
      { ...assignment, ownerSub: "sub_attacker_999" },
      { ...assignment, billingRef: "psref_wrong000000000000000000" },
    ]) {
      expect(
        await rpc().bindPaidSignupInstall(
          "intent_assign_chk1",
          INSTALL_A,
          wrongAssignment,
        ),
        JSON.stringify(wrongAssignment),
      ).toEqual({ ok: false, error: "assignment_mismatch" });
    }

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(await tierRow(INSTALL_A)).toBeNull();
    expect((await paidSignupRow("intent_assign_chk1"))?.status).toBe("paid");
  });

  it("refuses unpaid, expired, missing, and malformed inputs", async () => {
    mockCheckoutCreation({
      customerId: "cus_Unpaid1",
      sessionId: "cs_test_Unpaid1",
      sessionUrl: "https://checkout.stripe.com/c/pay/cs_test_Unpaid1",
    });
    const created = await rpc().createPaidSignupCheckout(
      validReq({ intentId: "intent_unpaid_01" }),
    );
    expect(created.ok).toBe(true);
    if (!created.ok) throw new Error("expected ok");
    vi.restoreAllMocks();

    const assignment: BindPaidSignupInstallAssignment = {
      slug: "acme-studio",
      ownerSub: "sub_user_001",
      billingRef: created.billingRef,
    };

    expect(
      await rpc().bindPaidSignupInstall(
        "intent_unpaid_01",
        INSTALL_A,
        assignment,
      ),
    ).toEqual({ ok: false, error: "not_paid" });
    expect(await tierRow(INSTALL_A)).toBeNull();

    await db
      .prepare(
        "UPDATE paid_signups SET status = 'expired' WHERE intent_id = 'intent_unpaid_01'",
      )
      .run();
    expect(
      await rpc().bindPaidSignupInstall(
        "intent_unpaid_01",
        INSTALL_A,
        assignment,
      ),
    ).toEqual({ ok: false, error: "not_paid" });

    expect(
      await rpc().bindPaidSignupInstall(
        "intent_does_not_exist",
        INSTALL_A,
        assignment,
      ),
    ).toEqual({ ok: false, error: "not_found" });

    expect(
      await rpc().bindPaidSignupInstall("bad", INSTALL_A, assignment),
    ).toEqual({
      ok: false,
      error: "bad_request",
    });
    expect(
      await rpc().bindPaidSignupInstall(
        "intent_unpaid_01",
        "bad_install",
        assignment,
      ),
    ).toEqual({ ok: false, error: "bad_request" });
  });
});

describe("Audit R2/R3 findings: strict subscription evidence & async payment lifecycle", () => {
  async function openIntent(opts: {
    intentId: string;
    customerId: string;
    sessionId: string;
    tier?: "solo" | "team";
    interval?: "month" | "year";
    seatCount?: number;
  }): Promise<string> {
    mockCheckoutCreation({
      customerId: opts.customerId,
      sessionId: opts.sessionId,
      sessionUrl: `https://checkout.stripe.com/c/pay/${opts.sessionId}`,
    });
    const created = await rpc().createPaidSignupCheckout(
      validReq({
        intentId: opts.intentId,
        tier: opts.tier ?? "solo",
        interval: opts.interval ?? "month",
        seatCount: opts.seatCount ?? 1,
      }),
    );
    expect(created.ok).toBe(true);
    vi.restoreAllMocks();
    if (!created.ok) throw new Error("expected ok");
    return created.billingRef;
  }

  const makeCheckoutWebhook = (opts: {
    id: string;
    type:
      | "checkout.session.completed"
      | "checkout.session.async_payment_succeeded"
      | "checkout.session.async_payment_failed"
      | "checkout.session.expired";
    intentId: string;
    customer: string;
    sessionId: string;
    subscription?: string | null;
    paymentStatus?: string;
    sessionStatus?: string;
    livemode?: boolean;
    createdSec?: number;
  }) =>
    JSON.stringify({
      id: opts.id,
      object: "event",
      type: opts.type,
      livemode: opts.livemode ?? false,
      created: opts.createdSec ?? Math.floor(Date.now() / 1000),
      data: {
        object: {
          id: opts.sessionId,
          object: "checkout.session",
          mode: "subscription",
          status: opts.sessionStatus ?? "complete",
          customer: opts.customer,
          ...(opts.subscription === null
            ? {}
            : { subscription: opts.subscription }),
          payment_status: opts.paymentStatus ?? "paid",
          currency: "usd",
          metadata: {
            kind: "paid_signup",
            intent_id: opts.intentId,
            slug: "acme-studio",
            tier: "solo",
            interval: "month",
            seat_count: "1",
          },
        },
      },
    });

  it("Finding 1: refuses incomplete subscription evidence (interval_count omitted/null, items.has_more true/omitted, trial_end omitted) across webhook, reconcile, and pre-bind", async () => {
    const variants: {
      name: string;
      build: (id: string, customer: string) => Record<string, unknown>;
    }[] = [
      {
        name: "interval_count_omitted",
        build: (id, customer) =>
          validSubscriptionObj({
            id,
            customer,
            tier: "solo",
            interval: "month",
            seatCount: 1,
            omitIntervalCount: true,
          }),
      },
      {
        name: "interval_count_null",
        build: (id, customer) =>
          validSubscriptionObj({
            id,
            customer,
            tier: "solo",
            interval: "month",
            seatCount: 1,
            intervalCount: null,
          }),
      },
      {
        name: "items_has_more_true",
        build: (id, customer) =>
          validSubscriptionObj({
            id,
            customer,
            tier: "solo",
            interval: "month",
            seatCount: 1,
            hasMore: true,
          }),
      },
      {
        name: "items_has_more_omitted",
        build: (id, customer) =>
          validSubscriptionObj({
            id,
            customer,
            tier: "solo",
            interval: "month",
            seatCount: 1,
            omitHasMore: true,
          }),
      },
      {
        name: "trial_end_omitted",
        build: (id, customer) =>
          validSubscriptionObj({
            id,
            customer,
            tier: "solo",
            interval: "month",
            seatCount: 1,
            omitTrialEnd: true,
          }),
      },
    ];

    for (const [idx, variant] of variants.entries()) {
      const intentId = `intent_inc_${idx}_${variant.name.slice(0, 10)}`;
      const customerId = `cus_IncEv${idx}`;
      const sessionId = `cs_test_IncEv${idx}`;
      const subId = `sub_IncEv${idx}`;
      const billingRef = await openIntent({
        intentId,
        customerId,
        sessionId,
      });
      const incompleteSub = variant.build(subId, customerId);

      // Path 1: Signed checkout.session.completed webhook -> refused, NOT marked 'paid'
      vi.spyOn(globalThis, "fetch").mockResolvedValue(
        Response.json(incompleteSub),
      );
      const whRes = await callFetch(
        await signedWebhook(
          makeCheckoutWebhook({
            id: `evt_IncWh_${idx}`,
            type: "checkout.session.completed",
            intentId,
            customer: customerId,
            sessionId,
            subscription: subId,
            paymentStatus: "paid",
          }),
        ),
      );
      expect(whRes.status, `webhook:${variant.name}`).toBe(200);
      expect(
        (await paidSignupRow(intentId))?.status,
        `webhook_status:${variant.name}`,
      ).toBe("checkout_open");
      vi.restoreAllMocks();

      // Path 2: Direct getPaidSignupStatus({ reconcile: true }) -> refused, NOT marked 'paid'
      vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
        const u = new URL(String(input));
        if (u.pathname === `/v1/checkout/sessions/${sessionId}`) {
          return Response.json({
            id: sessionId,
            status: "complete",
            payment_status: "paid",
            customer: customerId,
            subscription: subId,
            metadata: { kind: "paid_signup", intent_id: intentId },
          });
        }
        return Response.json(incompleteSub);
      });
      const rec = await rpc().getPaidSignupStatus(intentId, {
        reconcile: true,
      });
      expect(rec, `reconcile:${variant.name}`).toMatchObject({
        ok: true,
        status: "checkout_open",
        terminal: false,
      });
      vi.restoreAllMocks();

      // Path 3: Valid initial payment reaches 'paid', then pre-bind read returns
      // incomplete evidence -> bindPaidSignupInstall fails closed with zero tiers rows!
      vi.spyOn(globalThis, "fetch").mockResolvedValue(
        Response.json(
          validSubscriptionObj({
            id: subId,
            customer: customerId,
            tier: "solo",
            interval: "month",
            seatCount: 1,
          }),
        ),
      );
      const validWh = await callFetch(
        await signedWebhook(
          makeCheckoutWebhook({
            id: `evt_IncValid_${idx}`,
            type: "checkout.session.completed",
            intentId,
            customer: customerId,
            sessionId,
            subscription: subId,
            paymentStatus: "paid",
          }),
        ),
      );
      expect(validWh.status).toBe(200);
      expect((await paidSignupRow(intentId))?.status).toBe("paid");
      vi.restoreAllMocks();

      vi.spyOn(globalThis, "fetch").mockResolvedValue(
        Response.json(incompleteSub),
      );
      const bindRes = await rpc().bindPaidSignupInstall(intentId, INSTALL_A, {
        slug: "acme-studio",
        ownerSub: "sub_user_001",
        billingRef,
      });
      expect(bindRes, `prebind:${variant.name}`).toEqual({
        ok: false,
        error: "subscription_inactive",
      });
      expect(await tierRow(INSTALL_A), `tiers:${variant.name}`).toBeNull();
      expect(
        await paidSignupRow(intentId),
        `post_refused_bind:${variant.name}`,
      ).toMatchObject({
        status: "paid",
        install_id: null,
      });
      vi.restoreAllMocks();
    }
  });

  it("Finding 2a: isTerminalPaidSignupStatus returns true ONLY for expired, cancelled, and failed", () => {
    expect(isTerminalPaidSignupStatus("pending_checkout")).toBe(false);
    expect(isTerminalPaidSignupStatus("checkout_open")).toBe(false);
    expect(isTerminalPaidSignupStatus("payment_pending")).toBe(false);
    expect(isTerminalPaidSignupStatus("paid")).toBe(false);
    expect(isTerminalPaidSignupStatus("bound")).toBe(false);
    expect(isTerminalPaidSignupStatus("expired")).toBe(true);
    expect(isTerminalPaidSignupStatus("cancelled")).toBe(true);
    expect(isTerminalPaidSignupStatus("failed")).toBe(true);
  });

  it("Finding 2b: unpaid checkout at +30m transitions to payment_pending (terminal: false), refuses retry with payment_pending, and delayed async_payment_succeeded at +36m marks paid and binds cleanly", async () => {
    // 1) Webhook path: checkout completes unpaid at +30m -> payment_pending
    const intentWh = "intent_async_wh_ok1";
    const billingRefWh = await openIntent({
      intentId: intentWh,
      customerId: "cus_AsyncWhOk1",
      sessionId: "cs_test_AsyncWhOk1",
    });

    vi.advanceTimersByTime(30 * 60_000);
    const t30Sec = Math.floor(Date.now() / 1000);

    const unpaidWh = await callFetch(
      await signedWebhook(
        makeCheckoutWebhook({
          id: "evt_AsyncUnpaid30m",
          type: "checkout.session.completed",
          intentId: intentWh,
          customer: "cus_AsyncWhOk1",
          sessionId: "cs_test_AsyncWhOk1",
          subscription: "sub_AsyncWhOk1",
          paymentStatus: "unpaid",
          sessionStatus: "complete",
          createdSec: t30Sec,
        }),
        { ts: t30Sec },
      ),
    );
    expect(unpaidWh.status).toBe(200);
    expect((await paidSignupRow(intentWh))?.status).toBe("payment_pending");
    expect(await rpc().getPaidSignupStatus(intentWh)).toMatchObject({
      ok: true,
      status: "payment_pending",
      terminal: false,
      paidAt: null,
    });

    // Retry createPaidSignupCheckout while payment_pending -> { ok: false, error: "payment_pending" }
    const noStripe = vi.spyOn(globalThis, "fetch");
    expect(
      await rpc().createPaidSignupCheckout(validReq({ intentId: intentWh })),
    ).toEqual({
      ok: false,
      error: "payment_pending",
    });
    expect(noStripe).not.toHaveBeenCalled();
    vi.restoreAllMocks();

    // Direct reconcile while still unpaid & incomplete keeps payment_pending (terminal: false)
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json({
        id: "cs_test_AsyncWhOk1",
        status: "complete",
        payment_status: "unpaid",
        customer: "cus_AsyncWhOk1",
        subscription: {
          id: "sub_AsyncWhOk1",
          customer: "cus_AsyncWhOk1",
          status: "incomplete",
        },
        metadata: { kind: "paid_signup", intent_id: intentWh },
      }),
    );
    expect(
      await rpc().getPaidSignupStatus(intentWh, { reconcile: true }),
    ).toMatchObject({
      ok: true,
      status: "payment_pending",
      terminal: false,
    });
    vi.restoreAllMocks();

    // Delayed signed checkout.session.async_payment_succeeded at +36m -> paid (terminal: false)
    vi.advanceTimersByTime(6 * 60_000);
    const t36Sec = Math.floor(Date.now() / 1000);
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json(
        validSubscriptionObj({
          id: "sub_AsyncWhOk1",
          customer: "cus_AsyncWhOk1",
          tier: "solo",
          interval: "month",
          seatCount: 1,
        }),
      ),
    );
    const okWh = await callFetch(
      await signedWebhook(
        makeCheckoutWebhook({
          id: "evt_AsyncPaid36m",
          type: "checkout.session.async_payment_succeeded",
          intentId: intentWh,
          customer: "cus_AsyncWhOk1",
          sessionId: "cs_test_AsyncWhOk1",
          subscription: "sub_AsyncWhOk1",
          paymentStatus: "paid",
          sessionStatus: "complete",
          createdSec: t36Sec,
        }),
        { ts: t36Sec },
      ),
    );
    expect(okWh.status).toBe(200);
    expect(await rpc().getPaidSignupStatus(intentWh)).toMatchObject({
      ok: true,
      status: "paid",
      terminal: false,
      paidAt: t36Sec * 1000,
    });
    vi.restoreAllMocks();

    // Binds cleanly into tiers
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const u = new URL(String(input));
      if (
        (init?.method ?? "GET") === "GET" &&
        u.pathname === "/v1/subscriptions/sub_AsyncWhOk1"
      ) {
        return Response.json(
          validSubscriptionObj({
            id: "sub_AsyncWhOk1",
            customer: "cus_AsyncWhOk1",
            tier: "solo",
            interval: "month",
            seatCount: 1,
          }),
        );
      }
      return Response.json({
        id: u.pathname.endsWith("cus_AsyncWhOk1")
          ? "cus_AsyncWhOk1"
          : "sub_AsyncWhOk1",
      });
    });
    expect(
      await rpc().bindPaidSignupInstall(intentWh, INSTALL_A, {
        slug: "acme-studio",
        ownerSub: "sub_user_001",
        billingRef: billingRefWh,
      }),
    ).toEqual({ ok: true, tier: "solo", status: "active" });
    expect(await rpc().getPaidSignupStatus(intentWh)).toMatchObject({
      ok: true,
      status: "bound",
      terminal: false,
      installId: INSTALL_A,
    });
    vi.restoreAllMocks();

    // 2) Direct reconcile path: unpaid checkout -> payment_pending, then later paid -> paid
    const intentRec = "intent_async_rec_ok1";
    await openIntent({
      intentId: intentRec,
      customerId: "cus_AsyncRecOk1",
      sessionId: "cs_test_AsyncRecOk1",
    });
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json({
        id: "cs_test_AsyncRecOk1",
        status: "complete",
        payment_status: "unpaid",
        customer: "cus_AsyncRecOk1",
        subscription: {
          id: "sub_AsyncRecOk1",
          customer: "cus_AsyncRecOk1",
          status: "incomplete",
        },
        metadata: { kind: "paid_signup", intent_id: intentRec },
      }),
    );
    expect(
      await rpc().getPaidSignupStatus(intentRec, { reconcile: true }),
    ).toMatchObject({
      ok: true,
      status: "payment_pending",
      terminal: false,
    });
    vi.restoreAllMocks();

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const u = new URL(String(input));
      if (u.pathname === "/v1/checkout/sessions/cs_test_AsyncRecOk1") {
        return Response.json({
          id: "cs_test_AsyncRecOk1",
          status: "complete",
          payment_status: "paid",
          customer: "cus_AsyncRecOk1",
          subscription: "sub_AsyncRecOk1",
          metadata: { kind: "paid_signup", intent_id: intentRec },
        });
      }
      return Response.json(
        validSubscriptionObj({
          id: "sub_AsyncRecOk1",
          customer: "cus_AsyncRecOk1",
          tier: "solo",
          interval: "month",
          seatCount: 1,
        }),
      );
    });
    expect(
      await rpc().getPaidSignupStatus(intentRec, { reconcile: true }),
    ).toMatchObject({
      ok: true,
      status: "paid",
      terminal: false,
    });
  });

  it("Finding 2c: async_payment_failed webhook & reconcile detect failed (terminal: true), honor livemode, and never regress paid/bound", async () => {
    // 1) Signed async_payment_failed from payment_pending -> failed (terminal: true)
    const intentFail = "intent_async_fail_wh1";
    const failRef = await openIntent({
      intentId: intentFail,
      customerId: "cus_AsyncFailWh1",
      sessionId: "cs_test_AsyncFailWh1",
    });
    await db
      .prepare(
        "UPDATE paid_signups SET status = 'payment_pending' WHERE intent_id = ?1",
      )
      .bind(intentFail)
      .run();

    // Livemode mismatch ignored without modifying DB
    const wrongMode = await callFetch(
      await signedWebhook(
        makeCheckoutWebhook({
          id: "evt_AsyncFailWrongMode",
          type: "checkout.session.async_payment_failed",
          intentId: intentFail,
          customer: "cus_AsyncFailWh1",
          sessionId: "cs_test_AsyncFailWh1",
          subscription: "sub_AsyncFailWh1",
          paymentStatus: "unpaid",
          livemode: true,
        }),
      ),
      baseEnv({ OA_ENV: "staging" }),
    );
    expect(wrongMode.status).toBe(200);
    expect((await paidSignupRow(intentFail))?.status).toBe("payment_pending");

    // Matching signed async_payment_failed transitions payment_pending -> failed
    const failWh = await callFetch(
      await signedWebhook(
        makeCheckoutWebhook({
          id: "evt_AsyncFail1",
          type: "checkout.session.async_payment_failed",
          intentId: intentFail,
          customer: "cus_AsyncFailWh1",
          sessionId: "cs_test_AsyncFailWh1",
          subscription: "sub_AsyncFailWh1",
          paymentStatus: "unpaid",
        }),
      ),
    );
    expect(failWh.status).toBe(200);
    expect(await rpc().getPaidSignupStatus(intentFail)).toMatchObject({
      ok: true,
      status: "failed",
      terminal: true,
    });
    expect(
      await rpc().createPaidSignupCheckout(validReq({ intentId: intentFail })),
    ).toEqual({ ok: false, error: "invalid_state" });
    expect(
      await rpc().bindPaidSignupInstall(intentFail, INSTALL_A, {
        slug: "acme-studio",
        ownerSub: "sub_user_001",
        billingRef: failRef,
      }),
    ).toEqual({ ok: false, error: "not_paid" });

    // 2) async_payment_failed NEVER regresses 'paid' or 'bound'
    const intentPaid = "intent_async_no_reg1";
    const paidRef = await openIntent({
      intentId: intentPaid,
      customerId: "cus_AsyncNoReg1",
      sessionId: "cs_test_AsyncNoReg1",
    });
    await db
      .prepare(
        "UPDATE paid_signups SET status = 'paid', stripe_subscription_id = 'sub_AsyncNoReg1', paid_at = ?1 WHERE intent_id = ?2",
      )
      .bind(NOW, intentPaid)
      .run();
    const failOnPaid = await callFetch(
      await signedWebhook(
        makeCheckoutWebhook({
          id: "evt_AsyncFailOnPaid",
          type: "checkout.session.async_payment_failed",
          intentId: intentPaid,
          customer: "cus_AsyncNoReg1",
          sessionId: "cs_test_AsyncNoReg1",
          subscription: "sub_AsyncNoReg1",
          paymentStatus: "unpaid",
        }),
      ),
    );
    expect(failOnPaid.status).toBe(200);
    expect((await paidSignupRow(intentPaid))?.status).toBe("paid");

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const u = new URL(String(input));
      if (
        (init?.method ?? "GET") === "GET" &&
        u.pathname === "/v1/subscriptions/sub_AsyncNoReg1"
      ) {
        return Response.json(
          validSubscriptionObj({
            id: "sub_AsyncNoReg1",
            customer: "cus_AsyncNoReg1",
            tier: "solo",
            interval: "month",
            seatCount: 1,
          }),
        );
      }
      return Response.json({
        id: u.pathname.endsWith("cus_AsyncNoReg1")
          ? "cus_AsyncNoReg1"
          : "sub_AsyncNoReg1",
      });
    });
    expect(
      await rpc().bindPaidSignupInstall(intentPaid, INSTALL_A, {
        slug: "acme-studio",
        ownerSub: "sub_user_001",
        billingRef: paidRef,
      }),
    ).toEqual({ ok: true, tier: "solo", status: "active" });
    vi.restoreAllMocks();

    const failOnBound = await callFetch(
      await signedWebhook(
        makeCheckoutWebhook({
          id: "evt_AsyncFailOnBound",
          type: "checkout.session.async_payment_failed",
          intentId: intentPaid,
          customer: "cus_AsyncNoReg1",
          sessionId: "cs_test_AsyncNoReg1",
          subscription: "sub_AsyncNoReg1",
          paymentStatus: "unpaid",
        }),
      ),
    );
    expect(failOnBound.status).toBe(200);
    expect((await paidSignupRow(intentPaid))?.status).toBe("bound");

    // 3) Direct reconcile=true from payment_pending when Stripe subscription is
    //    'incomplete_expired' (expanded) or 'canceled' (unexpanded fallback) -> failed (terminal: true)
    for (const [idx, subStatus, expanded] of [
      [1, "incomplete_expired", true],
      [2, "canceled", false],
    ] as const) {
      const intentRecFail = `intent_rec_fail_${idx}`;
      const customerId = `cus_RecFail${idx}`;
      const sessionId = `cs_test_RecFail${idx}`;
      const subId = `sub_RecFail${idx}`;
      await openIntent({ intentId: intentRecFail, customerId, sessionId });
      await db
        .prepare(
          "UPDATE paid_signups SET status = 'payment_pending' WHERE intent_id = ?1",
        )
        .bind(intentRecFail)
        .run();

      vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
        const u = new URL(String(input));
        if (u.pathname === `/v1/checkout/sessions/${sessionId}`) {
          return Response.json({
            id: sessionId,
            status: "complete",
            payment_status: "unpaid",
            customer: customerId,
            subscription: expanded
              ? { id: subId, customer: customerId, status: subStatus }
              : subId,
            metadata: { kind: "paid_signup", intent_id: intentRecFail },
          });
        }
        if (u.pathname === `/v1/subscriptions/${subId}`) {
          return Response.json({
            id: subId,
            customer: customerId,
            status: subStatus,
          });
        }
        return new Response("unexpected", { status: 500 });
      });

      expect(
        await rpc().getPaidSignupStatus(intentRecFail, { reconcile: true }),
        `${subStatus}:expanded=${expanded}`,
      ).toMatchObject({
        ok: true,
        status: "failed",
        terminal: true,
      });
      vi.restoreAllMocks();
    }
  });

  it("Finding 2d: genuine checkout.session.expired webhook and reconcile seeing expired both report expired (terminal: true)", async () => {
    const intentWh = "intent_exp_term_wh";
    await openIntent({
      intentId: intentWh,
      customerId: "cus_ExpTermWh1",
      sessionId: "cs_test_ExpTermWh1",
    });
    const whRes = await callFetch(
      await signedWebhook(
        makeCheckoutWebhook({
          id: "evt_ExpTermWh1",
          type: "checkout.session.expired",
          intentId: intentWh,
          customer: "cus_ExpTermWh1",
          sessionId: "cs_test_ExpTermWh1",
          subscription: null,
          paymentStatus: "unpaid",
          sessionStatus: "expired",
        }),
      ),
    );
    expect(whRes.status).toBe(200);
    expect(await rpc().getPaidSignupStatus(intentWh)).toMatchObject({
      ok: true,
      status: "expired",
      terminal: true,
    });

    const intentRec = "intent_exp_term_rec";
    await openIntent({
      intentId: intentRec,
      customerId: "cus_ExpTermRec1",
      sessionId: "cs_test_ExpTermRec1",
    });
    await db
      .prepare(
        "UPDATE paid_signups SET status = 'payment_pending' WHERE intent_id = ?1",
      )
      .bind(intentRec)
      .run();
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json({
        id: "cs_test_ExpTermRec1",
        status: "expired",
        payment_status: "unpaid",
        customer: "cus_ExpTermRec1",
      }),
    );
    expect(
      await rpc().getPaidSignupStatus(intentRec, { reconcile: true }),
    ).toMatchObject({
      ok: true,
      status: "expired",
      terminal: true,
    });
  });

  it("Audit R3 #1: replay 404 on valid linked checkout_open Team order refuses reissue, stays checkout_open (terminal: false), and later signed async_payment_succeeded still marks paid", async () => {
    const intentId = "intent_r3_replay404";
    const customerId = "cus_R3Replay404";
    const sessionId = "cs_test_R3Replay404";
    const subId = "sub_R3Replay404";
    await openIntent({
      intentId,
      customerId,
      sessionId,
      tier: "team",
      interval: "month",
      seatCount: 4,
    });

    // Stripe returns 404 when retrieving the session during checkout replay
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json(
        {
          error: { type: "invalid_request_error", message: "No such session" },
        },
        { status: 404 },
      ),
    );
    expect(
      await rpc().createPaidSignupCheckout(
        validReq({ intentId, tier: "team", interval: "month", seatCount: 4 }),
      ),
    ).toEqual({ ok: false, error: "unavailable" });
    expect((await paidSignupRow(intentId))?.status).toBe("checkout_open");
    expect(await rpc().getPaidSignupStatus(intentId)).toMatchObject({
      ok: true,
      status: "checkout_open",
      terminal: false,
    });
    vi.restoreAllMocks();

    // Subsequent valid signed async_payment_succeeded STILL settles the order to 'paid'
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json(
        validSubscriptionObj({
          id: subId,
          customer: customerId,
          tier: "team",
          interval: "month",
          seatCount: 4,
        }),
      ),
    );
    const wh = await callFetch(
      await signedWebhook(
        makeCheckoutWebhook({
          id: "evt_R3Replay404Paid",
          type: "checkout.session.async_payment_succeeded",
          intentId,
          customer: customerId,
          sessionId,
          subscription: subId,
          paymentStatus: "paid",
        }),
      ),
    );
    expect(wh.status).toBe(200);
    expect(await rpc().getPaidSignupStatus(intentId)).toMatchObject({
      ok: true,
      status: "paid",
      terminal: false,
      tier: "team",
      seatCount: 4,
    });
  });

  it("Audit R3 #2: replay with session.status='open' at/past local deadline refuses reissue, keeps checkout_open (terminal: false), and later signed async_payment_succeeded still marks paid", async () => {
    const intentId = "intent_r3_open_late";
    const customerId = "cus_R3OpenLate1";
    const sessionId = "cs_test_R3OpenLate1";
    const subId = "sub_R3OpenLate1";
    await openIntent({ intentId, customerId, sessionId });

    // Advance past the local 31-minute deadline while Stripe still says 'open'
    vi.advanceTimersByTime(32 * 60_000);
    const t32Sec = Math.floor(Date.now() / 1000);

    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json({
        id: sessionId,
        customer: customerId,
        status: "open",
        url: `https://checkout.stripe.com/c/pay/${sessionId}`,
      }),
    );
    expect(
      await rpc().createPaidSignupCheckout(validReq({ intentId })),
    ).toEqual({ ok: false, error: "unavailable" });
    expect((await paidSignupRow(intentId))?.status).toBe("checkout_open");
    expect(await rpc().getPaidSignupStatus(intentId)).toMatchObject({
      ok: true,
      status: "checkout_open",
      terminal: false,
    });
    vi.restoreAllMocks();

    // Subsequent signed async_payment_succeeded STILL marks the order 'paid'
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json(
        validSubscriptionObj({
          id: subId,
          customer: customerId,
          tier: "solo",
          interval: "month",
          seatCount: 1,
        }),
      ),
    );
    const wh = await callFetch(
      await signedWebhook(
        makeCheckoutWebhook({
          id: "evt_R3OpenLatePaid",
          type: "checkout.session.async_payment_succeeded",
          intentId,
          customer: customerId,
          sessionId,
          subscription: subId,
          paymentStatus: "paid",
          createdSec: t32Sec,
        }),
        { ts: t32Sec },
      ),
    );
    expect(wh.status).toBe(200);
    expect(await rpc().getPaidSignupStatus(intentId)).toMatchObject({
      ok: true,
      status: "paid",
      terminal: false,
      paidAt: t32Sec * 1000,
    });
  });

  it("Audit R3 #3: list recovery finding a still-open matching session at/past local deadline links it as checkout_open (terminal: false), refuses reissue, and later signed async_payment_succeeded marks paid", async () => {
    const intentId = "intent_r3_list_open";
    const customerId = "cus_R3ListOpen1";
    const sessionId = "cs_test_R3ListOpen1";
    const subId = "sub_R3ListOpen1";
    const req = validReq({ intentId });

    // Seed pending_checkout with customer already created (lost session POST reply)
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      const method = init?.method ?? "GET";
      if (method === "POST" && url.pathname === "/v1/customers") {
        return Response.json({ id: customerId });
      }
      if (method === "POST" && url.pathname === "/v1/checkout/sessions") {
        throw new Error("lost reply after Stripe created session");
      }
      return new Response("unexpected", { status: 500 });
    });
    expect(await rpc().createPaidSignupCheckout(req)).toEqual({
      ok: false,
      error: "unavailable",
    });
    vi.restoreAllMocks();

    // Advance past the local deadline; list recovery finds the still-open session
    vi.advanceTimersByTime(32 * 60_000);
    const t32Sec = Math.floor(Date.now() / 1000);

    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json({
        data: [
          {
            id: sessionId,
            customer: customerId,
            status: "open",
            url: `https://checkout.stripe.com/c/pay/${sessionId}`,
            metadata: { kind: "paid_signup", intent_id: intentId },
          },
        ],
        has_more: false,
      }),
    );
    expect(await rpc().createPaidSignupCheckout(req)).toEqual({
      ok: false,
      error: "unavailable",
    });
    expect(await paidSignupRow(intentId)).toMatchObject({
      status: "checkout_open",
      stripe_checkout_session_id: sessionId,
      checkout_url: `https://checkout.stripe.com/c/pay/${sessionId}`,
    });
    expect(await rpc().getPaidSignupStatus(intentId)).toMatchObject({
      ok: true,
      status: "checkout_open",
      terminal: false,
    });
    vi.restoreAllMocks();

    // Subsequent signed async_payment_succeeded settles to 'paid'
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json(
        validSubscriptionObj({
          id: subId,
          customer: customerId,
          tier: "solo",
          interval: "month",
          seatCount: 1,
        }),
      ),
    );
    const wh = await callFetch(
      await signedWebhook(
        makeCheckoutWebhook({
          id: "evt_R3ListOpenPaid",
          type: "checkout.session.async_payment_succeeded",
          intentId,
          customer: customerId,
          sessionId,
          subscription: subId,
          paymentStatus: "paid",
          createdSec: t32Sec,
        }),
        { ts: t32Sec },
      ),
    );
    expect(wh.status).toBe(200);
    expect(await rpc().getPaidSignupStatus(intentId)).toMatchObject({
      ok: true,
      status: "paid",
      terminal: false,
    });
  });

  it("Audit R3 #4: list recovery ignores another customer's expired session with matching intent_id and refuses expiry on incomplete lists", async () => {
    // 4a: Another customer's expired session with matching metadata.intent_id is ignored
    const intentId = "intent_r3_foreign_exp";
    const customerId = "cus_R3OwnCust1";
    const req = validReq({ intentId });

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      const method = init?.method ?? "GET";
      if (method === "POST" && url.pathname === "/v1/customers") {
        return Response.json({ id: customerId });
      }
      if (method === "POST" && url.pathname === "/v1/checkout/sessions") {
        throw new Error("transient failure");
      }
      return new Response("unexpected", { status: 500 });
    });
    expect(await rpc().createPaidSignupCheckout(req)).toEqual({
      ok: false,
      error: "unavailable",
    });
    vi.restoreAllMocks();

    // Advance past <1,800s remaining; list returns a foreign customer's expired session
    vi.advanceTimersByTime(90_000);
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json({
        data: [
          {
            id: "cs_test_ForeignExp1",
            customer: "cus_ForeignOther999",
            status: "expired",
            metadata: { kind: "paid_signup", intent_id: intentId },
          },
        ],
        has_more: false,
      }),
    );
    expect(await rpc().createPaidSignupCheckout(req)).toEqual({
      ok: false,
      error: "unavailable",
    });
    expect(await paidSignupRow(intentId)).toMatchObject({
      status: "pending_checkout",
      stripe_checkout_session_id: null,
    });
    expect(await rpc().getPaidSignupStatus(intentId)).toMatchObject({
      ok: true,
      status: "pending_checkout",
      terminal: false,
    });
    vi.restoreAllMocks();

    // 4b: Incomplete list (has_more: true or omitted has_more) with <1,800s left MUST NOT expire
    for (const [idx, listBody] of [
      [1, { data: [], has_more: true }],
      [2, { data: [] }],
    ] as const) {
      vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json(listBody));
      expect(
        await rpc().createPaidSignupCheckout(req),
        `incomplete_list_${idx}`,
      ).toEqual({ ok: false, error: "unavailable" });
      expect(
        (await paidSignupRow(intentId))?.status,
        `incomplete_list_status_${idx}`,
      ).toBe("pending_checkout");
      vi.restoreAllMocks();
    }
  });

  it("Audit R3 #5: direct reconcile=true and replay receiving status='expired' with wrong session ID or wrong customer keep checkout_open (terminal: false)", async () => {
    const intentId = "intent_r3_wrong_exp";
    const customerId = "cus_R3WrongExp1";
    const sessionId = "cs_test_R3WrongExp1";
    await openIntent({ intentId, customerId, sessionId });

    const mismatchedSessions: {
      name: string;
      body: Record<string, unknown>;
    }[] = [
      {
        name: "wrong_session_id",
        body: {
          id: "cs_test_OtherSession999",
          customer: customerId,
          status: "expired",
        },
      },
      {
        name: "wrong_customer",
        body: {
          id: sessionId,
          customer: "cus_OtherCustomer999",
          status: "expired",
        },
      },
      {
        name: "missing_customer",
        body: {
          id: sessionId,
          status: "expired",
        },
      },
    ];

    for (const c of mismatchedSessions) {
      vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json(c.body));
      expect(
        await rpc().getPaidSignupStatus(intentId, { reconcile: true }),
        `reconcile:${c.name}`,
      ).toMatchObject({
        ok: true,
        status: "checkout_open",
        terminal: false,
      });
      expect(
        (await paidSignupRow(intentId))?.status,
        `reconcile_db:${c.name}`,
      ).toBe("checkout_open");

      expect(
        await rpc().createPaidSignupCheckout(validReq({ intentId })),
        `replay:${c.name}`,
      ).toEqual({ ok: false, error: "unavailable" });
      expect(
        (await paidSignupRow(intentId))?.status,
        `replay_db:${c.name}`,
      ).toBe("checkout_open");
      vi.restoreAllMocks();
    }
  });

  it("Audit R3 #6: unpaid completed checkout with expanded canceled subscription missing id or customer stays payment_pending (terminal: false, NOT failed)", async () => {
    const incompleteSubs: { name: string; sub: Record<string, unknown> }[] = [
      { name: "missing_id_and_customer", sub: { status: "canceled" } },
      {
        name: "missing_customer",
        sub: { id: "sub_R3NoCust1", status: "canceled" },
      },
      {
        name: "missing_id",
        sub: { customer: "cus_R3ExpSub", status: "incomplete_expired" },
      },
      {
        name: "wrong_customer",
        sub: {
          id: "sub_R3WrongCust1",
          customer: "cus_Other999",
          status: "canceled",
        },
      },
    ];

    for (const [idx, c] of incompleteSubs.entries()) {
      const intentId = `intent_r3_expsub_${idx}`;
      const customerId = `cus_R3ExpSub${idx}`;
      const sessionId = `cs_test_R3ExpSub${idx}`;
      await openIntent({ intentId, customerId, sessionId });

      const subPayload =
        c.name === "missing_id"
          ? { customer: customerId, status: "incomplete_expired" }
          : c.sub;

      vi.spyOn(globalThis, "fetch").mockResolvedValue(
        Response.json({
          id: sessionId,
          customer: customerId,
          status: "complete",
          payment_status: "unpaid",
          subscription: subPayload,
          metadata: { kind: "paid_signup", intent_id: intentId },
        }),
      );
      expect(
        await rpc().getPaidSignupStatus(intentId, { reconcile: true }),
        c.name,
      ).toMatchObject({
        ok: true,
        status: "payment_pending",
        terminal: false,
      });
      expect((await paidSignupRow(intentId))?.status, c.name).toBe(
        "payment_pending",
      );
      vi.restoreAllMocks();
    }
  });

  it("Audit R3 #7: unpaid completed checkout where fetched canceled subscription has wrong id or wrong customer stays payment_pending (terminal: false, NOT failed)", async () => {
    const cases = [
      {
        name: "wrong_sub_id",
        fetched: (customerId: string) => ({
          id: "sub_WrongSub999",
          customer: customerId,
          status: "canceled",
        }),
      },
      {
        name: "wrong_customer",
        fetched: () => ({
          id: "sub_Expected7",
          customer: "cus_WrongCust999",
          status: "canceled",
        }),
      },
      {
        name: "missing_customer",
        fetched: () => ({
          id: "sub_Expected7",
          status: "canceled",
        }),
      },
      {
        name: "missing_id",
        fetched: (customerId: string) => ({
          customer: customerId,
          status: "incomplete_expired",
        }),
      },
    ] as const;

    for (const [idx, c] of cases.entries()) {
      const intentId = `intent_r3_fetchsub_${idx}`;
      const customerId = `cus_R3FetchSub${idx}`;
      const sessionId = `cs_test_R3FetchSub${idx}`;
      const expectedSubId = "sub_Expected7";
      await openIntent({ intentId, customerId, sessionId });

      vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
        const u = new URL(String(input));
        if (u.pathname === `/v1/checkout/sessions/${sessionId}`) {
          return Response.json({
            id: sessionId,
            customer: customerId,
            status: "complete",
            payment_status: "unpaid",
            subscription: expectedSubId,
            metadata: { kind: "paid_signup", intent_id: intentId },
          });
        }
        if (u.pathname === `/v1/subscriptions/${expectedSubId}`) {
          return Response.json(c.fetched(customerId));
        }
        return new Response("unexpected", { status: 500 });
      });

      expect(
        await rpc().getPaidSignupStatus(intentId, { reconcile: true }),
        c.name,
      ).toMatchObject({
        ok: true,
        status: "payment_pending",
        terminal: false,
      });
      expect((await paidSignupRow(intentId))?.status, c.name).toBe(
        "payment_pending",
      );
      vi.restoreAllMocks();
    }
  });

  it("Audit R3 #8: unpaid completed checkout with canceled payment_intent for another customer (or missing id/customer) stays payment_pending, while matching canceled payment_intent marks failed", async () => {
    const badPis: { name: string; pi: Record<string, unknown> }[] = [
      {
        name: "wrong_customer",
        pi: {
          id: "pi_OtherCust999",
          customer: "cus_OtherCust999",
          status: "canceled",
        },
      },
      {
        name: "missing_customer",
        pi: { id: "pi_MissingCust1", status: "canceled" },
      },
      {
        name: "missing_id",
        pi: { customer: "cus_R3Pi", status: "canceled" },
      },
    ];

    for (const [idx, c] of badPis.entries()) {
      const intentId = `intent_r3_badpi_${idx}`;
      const customerId = `cus_R3Pi${idx}`;
      const sessionId = `cs_test_R3Pi${idx}`;
      await openIntent({ intentId, customerId, sessionId });

      const piPayload =
        c.name === "missing_id"
          ? { customer: customerId, status: "canceled" }
          : c.pi;

      vi.spyOn(globalThis, "fetch").mockResolvedValue(
        Response.json({
          id: sessionId,
          customer: customerId,
          status: "complete",
          payment_status: "unpaid",
          payment_intent: piPayload,
          metadata: { kind: "paid_signup", intent_id: intentId },
        }),
      );
      expect(
        await rpc().getPaidSignupStatus(intentId, { reconcile: true }),
        c.name,
      ).toMatchObject({
        ok: true,
        status: "payment_pending",
        terminal: false,
      });
      expect((await paidSignupRow(intentId))?.status, c.name).toBe(
        "payment_pending",
      );
      vi.restoreAllMocks();
    }

    // Positive control: matching id + customer + status='canceled' marks 'failed' (terminal: true)
    const intentGoodPi = "intent_r3_goodpi_1";
    const customerGoodPi = "cus_R3GoodPi1";
    const sessionGoodPi = "cs_test_R3GoodPi1";
    await openIntent({
      intentId: intentGoodPi,
      customerId: customerGoodPi,
      sessionId: sessionGoodPi,
    });
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json({
        id: sessionGoodPi,
        customer: customerGoodPi,
        status: "complete",
        payment_status: "unpaid",
        payment_intent: {
          id: "pi_R3GoodPi1",
          customer: customerGoodPi,
          status: "canceled",
        },
        metadata: { kind: "paid_signup", intent_id: intentGoodPi },
      }),
    );
    expect(
      await rpc().getPaidSignupStatus(intentGoodPi, { reconcile: true }),
    ).toMatchObject({
      ok: true,
      status: "failed",
      terminal: true,
    });
  });

  it("Audit R4 #1a: lost Checkout POST reply -> retry at +90s with open session missing id stays pending_checkout (terminal: false) and later valid retry transitions to checkout_open", async () => {
    const intentId = "intent_r4_missing_id";
    const customerId = "cus_R4MissingId1";
    const sessionId = "cs_test_R4MissingId1";
    const checkoutUrl = `https://checkout.stripe.com/c/pay/${sessionId}`;
    const req = validReq({ intentId });

    // 1. Initial attempt creates customer, loses Checkout POST reply
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      const method = init?.method ?? "GET";
      if (method === "POST" && url.pathname === "/v1/customers") {
        return Response.json({ id: customerId });
      }
      if (method === "POST" && url.pathname === "/v1/checkout/sessions") {
        throw new Error("lost reply after Stripe created session");
      }
      return new Response("unexpected", { status: 500 });
    });
    expect(await rpc().createPaidSignupCheckout(req)).toEqual({
      ok: false,
      error: "unavailable",
    });
    vi.restoreAllMocks();

    // 2. Retry at +90s (<1,800s left) gets has_more: false with 1 open object missing `id`
    vi.advanceTimersByTime(90_000);
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json({
        data: [
          {
            customer: customerId,
            status: "open",
            url: checkoutUrl,
            metadata: { kind: "paid_signup", intent_id: intentId },
          },
        ],
        has_more: false,
      }),
    );
    expect(await rpc().createPaidSignupCheckout(req)).toEqual({
      ok: false,
      error: "unavailable",
    });
    expect(await paidSignupRow(intentId)).toMatchObject({
      status: "pending_checkout",
      stripe_checkout_session_id: null,
    });
    expect(await rpc().getPaidSignupStatus(intentId)).toMatchObject({
      ok: true,
      status: "pending_checkout",
      terminal: false,
    });
    vi.restoreAllMocks();

    // 3. Subsequent retry once Stripe returns the valid `id` succeeds and transitions to checkout_open
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json({
        data: [
          {
            id: sessionId,
            customer: customerId,
            status: "open",
            url: checkoutUrl,
            metadata: { kind: "paid_signup", intent_id: intentId },
          },
        ],
        has_more: false,
      }),
    );
    const recovered = await rpc().createPaidSignupCheckout(req);
    expect(recovered).toMatchObject({
      ok: true,
      checkoutUrl,
      expiresAt: (NOW_SEC + 1860) * 1000,
    });
    expect(await paidSignupRow(intentId)).toMatchObject({
      status: "checkout_open",
      stripe_checkout_session_id: sessionId,
      checkout_url: checkoutUrl,
    });
  });

  it("Audit R4 #1b: lost Checkout POST reply -> retry at +90s with data: [null] stays pending_checkout (terminal: false) and later valid retry transitions to checkout_open", async () => {
    const intentId = "intent_r4_null_entry";
    const customerId = "cus_R4NullEntry1";
    const sessionId = "cs_test_R4NullEntry1";
    const checkoutUrl = `https://checkout.stripe.com/c/pay/${sessionId}`;
    const req = validReq({ intentId });

    // 1. Initial attempt creates customer, loses Checkout POST reply
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      const method = init?.method ?? "GET";
      if (method === "POST" && url.pathname === "/v1/customers") {
        return Response.json({ id: customerId });
      }
      if (method === "POST" && url.pathname === "/v1/checkout/sessions") {
        throw new Error("lost reply after Stripe created session");
      }
      return new Response("unexpected", { status: 500 });
    });
    expect(await rpc().createPaidSignupCheckout(req)).toEqual({
      ok: false,
      error: "unavailable",
    });
    vi.restoreAllMocks();

    // 2. Retry at +90s (<1,800s left) gets has_more: false, data: [null]
    vi.advanceTimersByTime(90_000);
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json({
        data: [null],
        has_more: false,
      }),
    );
    expect(await rpc().createPaidSignupCheckout(req)).toEqual({
      ok: false,
      error: "unavailable",
    });
    expect(await paidSignupRow(intentId)).toMatchObject({
      status: "pending_checkout",
      stripe_checkout_session_id: null,
    });
    expect(await rpc().getPaidSignupStatus(intentId)).toMatchObject({
      ok: true,
      status: "pending_checkout",
      terminal: false,
    });
    vi.restoreAllMocks();

    // 3. Subsequent retry with the valid session succeeds and transitions to checkout_open
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json({
        data: [
          {
            id: sessionId,
            customer: customerId,
            status: "open",
            url: checkoutUrl,
            metadata: { kind: "paid_signup", intent_id: intentId },
          },
        ],
        has_more: false,
      }),
    );
    const recovered = await rpc().createPaidSignupCheckout(req);
    expect(recovered).toMatchObject({
      ok: true,
      checkoutUrl,
      expiresAt: (NOW_SEC + 1860) * 1000,
    });
    expect(await paidSignupRow(intentId)).toMatchObject({
      status: "checkout_open",
      stripe_checkout_session_id: sessionId,
      checkout_url: checkoutUrl,
    });
  });

  it("Audit R4 #1c: genuine empty list (data: [], has_more: false) at +90s transitions pending_checkout -> expired (terminal: true)", async () => {
    const intentId = "intent_r4_genuine_empty";
    const customerId = "cus_R4Empty1";
    const req = validReq({ intentId });

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      const method = init?.method ?? "GET";
      if (method === "POST" && url.pathname === "/v1/customers") {
        return Response.json({ id: customerId });
      }
      if (method === "POST" && url.pathname === "/v1/checkout/sessions") {
        throw new Error("network failure before Stripe created session");
      }
      return new Response("unexpected", { status: 500 });
    });
    expect(await rpc().createPaidSignupCheckout(req)).toEqual({
      ok: false,
      error: "unavailable",
    });
    vi.restoreAllMocks();

    vi.advanceTimersByTime(90_000);
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json({ data: [], has_more: false }),
    );
    expect(await rpc().createPaidSignupCheckout(req)).toEqual({
      ok: false,
      error: "expired",
    });
    expect(await paidSignupRow(intentId)).toMatchObject({
      status: "expired",
      stripe_checkout_session_id: null,
    });
    expect(await rpc().getPaidSignupStatus(intentId)).toMatchObject({
      ok: true,
      status: "expired",
      terminal: true,
    });
  });
});
