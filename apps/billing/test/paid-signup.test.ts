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
  type CreatePaidSignupCheckoutInput,
  type Env,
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
          url: sessionUrl,
          status: "open",
        });
      }
      return new Response("unexpected", { status: 500 });
    });
}

describe("BillingOperatorRpc.createPaidSignupCheckout", () => {
  it("creates Solo monthly and yearly sessions with no free trial and exposes zero Stripe IDs", async () => {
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
      expect(res).toEqual({
        ok: true,
        checkoutUrl: `https://checkout.stripe.com/c/pay/cs_test_Solo00${idx}`,
        expiresAt: (NOW_SEC + 1800) * 1000,
      });
      // Strip the checkoutUrl path token before checking for raw IDs in returned keys.
      expect(Object.keys(res).sort()).toEqual([
        "checkoutUrl",
        "expiresAt",
        "ok",
      ]);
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
        expires_at: String(NOW_SEC + 1800),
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
        owner_sub: "sub_user_001",
        checkout_email: "founder@example.com",
        slug: "acme-studio",
        tier: "solo",
        billing_interval: interval,
        seat_count: 1,
        stripe_customer_id: `cus_Solo00${idx}`,
        stripe_checkout_session_id: `cs_test_Solo00${idx}`,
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
  ) {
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
  }

  const checkoutEvent = (opts: {
    id: string;
    type?:
      | "checkout.session.completed"
      | "checkout.session.async_payment_succeeded"
      | "checkout.session.expired";
    livemode?: boolean;
    intentId?: string;
    customer?: string;
    sessionId?: string;
    subscription?: string | null;
    paymentStatus?: string;
    kind?: string;
  }) =>
    JSON.stringify({
      id: opts.id,
      object: "event",
      type: opts.type ?? "checkout.session.completed",
      livemode: opts.livemode ?? false,
      created: NOW_SEC,
      data: {
        object: {
          id: opts.sessionId ?? "cs_test_WhPaid001",
          object: "checkout.session",
          mode: "subscription",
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
      expect(u.search).toBe("?expand[]=default_payment_method");
      return Response.json({
        id: "sub_WhPaid001",
        status: "active",
        current_period_end: PERIOD_END_SEC,
        default_payment_method: {
          id: "pm_card_001",
          card: { fingerprint: RAW_FINGERPRINT },
        },
        items: {
          data: [
            {
              quantity: 1,
              price: {
                id: "price_soloM1",
                unit_amount: 500,
                currency: "usd",
                billing_scheme: "per_unit",
                recurring: {
                  interval: "month",
                  interval_count: 1,
                  usage_type: "licensed",
                },
              },
            },
          ],
        },
      });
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

    // Seed a paid row and send a delayed expired event -> must stay 'paid'
    await seedOpenCheckout(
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
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json({ id: "cus_ExpPaid1" }),
    );
    expect(
      await rpc().bindPaidSignupInstall("intent_exp_paid", INSTALL_A),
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
    await seedOpenCheckout(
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
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const p = new URL(String(input)).pathname;
      if (p === "/v1/customers/cus_BoundWh1")
        return Response.json({ id: "cus_BoundWh1" });
      return Response.json({ id: "sub_BoundWh1" });
    });
    expect(
      await rpc().bindPaidSignupInstall("intent_already_bound", INSTALL_A),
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

    // Now reconcile=true catches a completed checkout before webhook arrival
    const seenUrls: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const u = new URL(String(input));
      seenUrls.push(`${u.pathname}${u.search}`);
      return Response.json({
        id: "cs_test_Rec001",
        status: "complete",
        payment_status: "paid",
        customer: "cus_Rec001",
        currency: "usd",
        metadata: {
          kind: "paid_signup",
          intent_id: "intent_rec_0001",
          slug: "acme-studio",
          tier: "team",
          interval: "year",
          seat_count: "4",
        },
        subscription: {
          id: "sub_Rec001",
          status: "active",
          current_period_end: PERIOD_END_SEC,
          default_payment_method: {
            id: "pm_rec_1",
            card: { fingerprint: RAW_FP },
          },
          items: {
            data: [
              {
                quantity: 4,
                price: {
                  id: "price_teamY1",
                  unit_amount: 10000,
                  currency: "usd",
                  billing_scheme: "per_unit",
                  recurring: {
                    interval: "year",
                    interval_count: 1,
                    usage_type: "licensed",
                  },
                },
              },
            ],
          },
        },
      });
    });

    const reconciled = await rpc().getPaidSignupStatus("intent_rec_0001", {
      reconcile: true,
    });
    expect(seenUrls).toEqual([
      "/v1/checkout/sessions/cs_test_Rec001?expand[]=subscription&expand[]=subscription.default_payment_method",
    ]);
    const expectedHash = await hashCardFingerprint(RAW_FP, SECRET);
    expect(reconciled).toEqual({
      ok: true,
      status: "paid",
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
      Response.json({ id: "cs_test_RecExp1", status: "expired" }),
    );
    expect(
      await rpc().getPaidSignupStatus("intent_rec_exp1", { reconcile: true }),
    ).toMatchObject({ ok: true, status: "expired" });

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
    tier: "solo" | "team";
    interval: "month" | "year";
    seatCount: number;
    customerId: string;
    sessionId: string;
    subscriptionId: string;
    priceId: string;
    unitAmountCents: number;
  }) {
    await db
      .prepare(
        `INSERT INTO paid_signups (
          intent_id, owner_sub, checkout_email, slug, tier, billing_interval,
          seat_count, stripe_customer_id, stripe_checkout_session_id,
          stripe_subscription_id, status, price_id, unit_amount_cents,
          currency, current_period_end, expires_at, paid_at, created_at, updated_at
        ) VALUES (?1, 'sub_u1', 'owner@example.com', 'my-ws', ?2, ?3, ?4, ?5, ?6, ?7, 'paid', ?8, ?9, 'usd', ?10, ?11, ?12, ?12, ?12)`,
      )
      .bind(
        opts.intentId,
        opts.tier,
        opts.interval,
        opts.seatCount,
        opts.customerId,
        opts.sessionId,
        opts.subscriptionId,
        opts.priceId,
        opts.unitAmountCents,
        PERIOD_END_SEC * 1000,
        NOW + 1_800_000,
        NOW,
      )
      .run();
  }

  it("binds a paid Solo intent atomically into tiers and GET /tier immediately reflects active Solo with pricing snapshot and NO trial", async () => {
    await seedPaidIntent({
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
    const metaCalls: { path: string; installId: string | null }[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const u = new URL(String(input));
      const body = new URLSearchParams(String(init?.body ?? ""));
      metaCalls.push({
        path: u.pathname,
        installId: body.get("metadata[install_id]"),
      });
      return Response.json({
        id: u.pathname.endsWith("cus_BindSolo1")
          ? "cus_BindSolo1"
          : "sub_BindSolo1",
      });
    });

    const bound = await rpc().bindPaidSignupInstall(
      "intent_bind_solo1",
      INSTALL_A,
    );
    expect(bound).toEqual({ ok: true, tier: "solo", status: "active" });
    assertNoStripeIds(bound);
    expect(metaCalls).toEqual([
      { path: "/v1/customers/cus_BindSolo1", installId: INSTALL_A },
      { path: "/v1/subscriptions/sub_BindSolo1", installId: INSTALL_A },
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

    // Idempotent repeat bind for same installId
    expect(
      await rpc().bindPaidSignupInstall("intent_bind_solo1", INSTALL_A),
    ).toEqual({ ok: true, tier: "solo", status: "active" });

    // Different installId refused with already_bound, writes nothing to INSTALL_B
    expect(
      await rpc().bindPaidSignupInstall("intent_bind_solo1", INSTALL_B),
    ).toEqual({ ok: false, error: "already_bound" });
    expect(await tierRow(INSTALL_B)).toBeNull();
  });

  it("binds a paid Team intent with seatCount > 1 and survives Stripe metadata-update failure gracefully", async () => {
    await seedPaidIntent({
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
    // Simulate Stripe down during best-effort metadata update
    vi.spyOn(globalThis, "fetch").mockRejectedValue(
      new Error("stripe network down"),
    );

    const envPerMember = baseEnv({ PER_MEMBER_FROM: String(NOW - 86_400_000) });
    const res = await rpc(envPerMember).bindPaidSignupInstall(
      "intent_bind_team1",
      INSTALL_A,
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

  it("refuses unpaid, expired, missing, and malformed inputs", async () => {
    mockCheckoutCreation({
      customerId: "cus_Unpaid1",
      sessionId: "cs_test_Unpaid1",
      sessionUrl: "https://checkout.stripe.com/c/pay/cs_test_Unpaid1",
    });
    await rpc().createPaidSignupCheckout(
      validReq({ intentId: "intent_unpaid_01" }),
    );
    vi.restoreAllMocks();

    expect(
      await rpc().bindPaidSignupInstall("intent_unpaid_01", INSTALL_A),
    ).toEqual({ ok: false, error: "not_paid" });
    expect(await tierRow(INSTALL_A)).toBeNull();

    await db
      .prepare(
        "UPDATE paid_signups SET status = 'expired' WHERE intent_id = 'intent_unpaid_01'",
      )
      .run();
    expect(
      await rpc().bindPaidSignupInstall("intent_unpaid_01", INSTALL_A),
    ).toEqual({ ok: false, error: "not_paid" });

    expect(
      await rpc().bindPaidSignupInstall("intent_does_not_exist", INSTALL_A),
    ).toEqual({ ok: false, error: "not_found" });

    expect(await rpc().bindPaidSignupInstall("bad", INSTALL_A)).toEqual({
      ok: false,
      error: "bad_request",
    });
    expect(
      await rpc().bindPaidSignupInstall("intent_unpaid_01", "bad_install"),
    ).toEqual({ ok: false, error: "bad_request" });
  });
});
