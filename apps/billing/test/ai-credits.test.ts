import { applyD1Migrations } from "cloudflare:test";
import { env as testEnv } from "cloudflare:workers";
import type { D1Migration } from "@cloudflare/vitest-plugin";
import { keyId, publicFromPkcs8, signRequest } from "@oa/auth-core";
import { signStripePayload } from "@oa/billing-core";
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
import billing, { type Env, pricesCollide } from "../src/index.js";

// Hosted AI prepaid credit top-ups & auto-reload (open-artifacts#5212, Offer v2 #1014):
// - POST /ai/topup-checkout creates a one-time payment Stripe Checkout session
//   for Offer v2 packs ($10 / 1,500 cr = 7_500_000 µUSD, $24 / 4,000 cr = 20_000_000 µUSD)
//   using pinned optional STRIPE_PRICE_AI_TOPUP_10/_24 vars, failing closed (503 config)
//   when unset, and refusing legacy ($5/$20) packs on new checkouts.
// - POST /stripe/webhook verifies paid mode=payment metadata.kind=ai_topup
//   checkouts for Offer v2 ($10/$24) and grandfathered in-flight legacy ($5/$20)
//   packs, writes immutable idempotent grants into ai_topups without touching
//   subscription tiers, and ignores invalid or cross-tenant events.
// - GET /ai/topups lists confirmed grants scoped strictly to the gate install.
// - POST /ai/auto-reload stores validated auto-reload preferences and causes
//   subsequent top-up checkouts to request off-session card setup.

const db = (testEnv as unknown as { BILLING_DB: D1Database }).BILLING_DB;
const registry = (testEnv as unknown as { BROKER_REGISTRY: KVNamespace })
  .BROKER_REGISTRY;
const SECRET = "sk_test_FAKEfakeFAKEfake0123456789";
const WHSEC = "whsec_test_ai_credits_0123456789abcdef";

const baseEnv = (over: Partial<Env> = {}): Env => ({
  BILLING_DB: db,
  BROKER_REGISTRY: registry,
  OA_ENV: "staging",
  STRIPE_SECRET_KEY: SECRET,
  STRIPE_WEBHOOK_SECRET: WHSEC,
  STRIPE_PRICE_TEAM: "price_team1",
  STRIPE_PRICE_BUSINESS: "price_business1",
  STRIPE_PRICE_SOLO_MONTHLY: "price_soloM1",
  STRIPE_PRICE_SOLO_YEARLY: "price_soloY1",
  STRIPE_PRICE_TEAM_YEARLY: "",
  STRIPE_PRICE_BUSINESS_YEARLY: "",
  STRIPE_PRICE_AI_TOPUP_5: "price_aiTopup5",
  STRIPE_PRICE_AI_TOPUP_20: "price_aiTopup20",
  STRIPE_PRICE_AI_TOPUP_10: "price_aiTopup10",
  STRIPE_PRICE_AI_TOPUP_24: "price_aiTopup24",
  ...over,
});

const A = "iabc123def45";
const B = "izzz999yyy88";
const CUS_A = "cus_AiTopupA01";
const CUS_B = "cus_AiTopupB02";
const HOST_A = "acme.open-artifacts-staging.app";
const ORIGIN = "https://billing.oa.internal";
const INTERNET = { "cf-connecting-ip": "1.2.3.4" };
const NOW = Date.UTC(2026, 11, 19, 12, 0);
const T = Math.floor(NOW / 1000);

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
const KEYS: Record<string, string> = { [A]: pk(11), [B]: pk(12) };

type StripeCall = {
  method: string;
  path: string;
  key: string | null;
  form: Record<string, string>;
};

function fakeStripe() {
  const calls: StripeCall[] = [];
  let seq = 0;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(
      typeof input === "string" || input instanceof URL
        ? input
        : (input as Request).url,
    );
    if (url.origin !== "https://api.stripe.com")
      throw new Error(`unexpected fetch ${url.origin}`);
    const h = new Headers(init?.headers);
    const c: StripeCall = {
      method: String(init?.method ?? "GET"),
      path: url.pathname,
      key: h.get("idempotency-key"),
      form: Object.fromEntries(new URLSearchParams(String(init?.body ?? ""))),
    };
    calls.push(c);
    seq += 1;
    if (c.path === "/v1/customers") {
      return Response.json({ id: `cus_Created${seq}` });
    }
    if (c.path === "/v1/checkout/sessions") {
      const id = `cs_test_ai_${seq}`;
      const packUsd = Number(c.form["metadata[pack_usd]"] ?? "10");
      return Response.json({
        id,
        url: `https://checkout.stripe.com/c/pay/${id}`,
        ...(c.form["expand[0]"] === "line_items"
          ? {
              line_items: {
                data: [
                  {
                    quantity: 1,
                    price: {
                      id: c.form["line_items[0][price]"],
                      unit_amount: packUsd * 100,
                      currency: "usd",
                    },
                  },
                ],
              },
            }
          : {}),
      });
    }
    return Response.json({ error: { message: "unexpected" } }, { status: 404 });
  });
  return calls;
}

const call = (req: Request, e: Env = baseEnv()) =>
  billing.fetch(req as Parameters<typeof billing.fetch>[0], e);

async function signedPost(
  path: string,
  body: Record<string, unknown>,
  opts: {
    install?: string;
    signer?: string;
    appHost?: string | null;
    env?: Env;
    headers?: Record<string, string>;
    bodyInstall?: string;
  } = {},
) {
  const install = opts.install ?? A;
  const signer = opts.signer ?? install;
  const text = JSON.stringify({
    install: opts.bodyInstall ?? install,
    ts: NOW,
    ...body,
  });
  const key = KEYS[signer] as string;
  const kid = await keyId(await publicFromPkcs8(key));
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "x-oa-gate-install": install,
    "x-oa-kid": kid,
    "x-oa-sig": await signRequest(key, path, kid, text),
    ...opts.headers,
  };
  if (opts.appHost !== null)
    headers["x-oa-gate-app-host"] = opts.appHost ?? HOST_A;
  return call(
    new Request(`${ORIGIN}${path}`, { method: "POST", headers, body: text }),
    opts.env ?? baseEnv(),
  );
}

async function seedCustomers() {
  await db
    .prepare(
      "INSERT INTO tiers (install_id, tier, status, stripe_customer_id, version, updated_at) VALUES (?1, 'free', 'active', ?2, 1, 0), (?3, 'solo', 'active', ?4, 1, 0)",
    )
    .bind(A, CUS_A, B, CUS_B)
    .run();
}

function topupWebhookBody(
  over: {
    id?: string;
    type?: string;
    livemode?: boolean;
    created?: number;
    sessionId?: string;
    customer?: string;
    paymentStatus?: string;
    currency?: string;
    amountSubtotal?: number;
    amountTotal?: number;
    paymentIntent?: string;
    metadata?: Record<string, string | undefined>;
  } = {},
) {
  const packUsd = over.metadata?.pack_usd ?? "10";
  const cents =
    packUsd === "24"
      ? 2400
      : packUsd === "20"
        ? 2000
        : packUsd === "10"
          ? 1000
          : 500;
  const micro =
    packUsd === "24" || packUsd === "20"
      ? "20000000"
      : packUsd === "10"
        ? "7500000"
        : "5000000";
  return JSON.stringify({
    id: over.id ?? "evt_AiTopup001",
    object: "event",
    type: over.type ?? "checkout.session.completed",
    livemode: over.livemode ?? false,
    created: over.created ?? T,
    data: {
      object: {
        id: over.sessionId ?? "cs_test_ai_paid_1",
        object: "checkout.session",
        mode: "payment",
        customer: over.customer ?? CUS_A,
        payment_status: over.paymentStatus ?? "paid",
        currency: over.currency ?? "usd",
        ...(over.amountSubtotal !== undefined
          ? { amount_subtotal: over.amountSubtotal }
          : { amount_subtotal: cents }),
        amount_total: over.amountTotal ?? cents,
        payment_intent: over.paymentIntent ?? "pi_test_ai_1",
        metadata: {
          kind: "ai_topup",
          install_id: A,
          pack_usd: packUsd,
          credit_micro_usd: micro,
          scope_id: "workspace",
          user_id: "usr_alice_1",
          ...over.metadata,
        },
      },
    },
  });
}

async function sendWebhook(body: string, e: Env = baseEnv()) {
  const sig = await signStripePayload(body, WHSEC, T);
  return call(
    new Request(`${ORIGIN}/stripe/webhook`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "stripe-signature": sig,
        ...INTERNET,
      },
      body,
    }),
    e,
  );
}

beforeAll(async () => {
  await applyD1Migrations(
    db,
    (testEnv as unknown as { TEST_MIGRATIONS: D1Migration[] }).TEST_MIGRATIONS,
  );
});

beforeEach(async () => {
  await db.batch([
    db.prepare("DELETE FROM tiers"),
    db.prepare("DELETE FROM stripe_events"),
    db.prepare("DELETE FROM ai_topups"),
    db.prepare("DELETE FROM ai_auto_reload"),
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
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("POST /ai/topup-checkout", () => {
  it("creates a one-time payment Stripe Checkout session for Offer v2 $10 (1,500 cr) and $24 (4,000 cr) packs", async () => {
    await seedCustomers();
    const calls = fakeStripe();
    const r10 = await signedPost("/ai/topup-checkout", {
      packUsd: 10,
      amountCents: 1000,
      creditMicroUsd: 7_500_000,
      userId: "usr_alice_1",
      scopeId: "workspace",
    });
    expect(r10.status).toBe(200);
    expect(await r10.json()).toEqual({
      url: "https://checkout.stripe.com/c/pay/cs_test_ai_1",
      sessionId: "cs_test_ai_1",
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      method: "POST",
      path: "/v1/checkout/sessions",
      key: `ai-topup-${A}-10-${NOW}`,
    });
    expect(calls[0]?.form).toMatchObject({
      mode: "payment",
      customer: CUS_A,
      "line_items[0][price]": "price_aiTopup10",
      "line_items[0][quantity]": "1",
      success_url: `https://${HOST_A}/settings/plan?ai_topup=done`,
      cancel_url: `https://${HOST_A}/settings/plan?ai_topup=cancel`,
      "metadata[kind]": "ai_topup",
      "metadata[install_id]": A,
      "metadata[pack_usd]": "10",
      "metadata[pack_credits]": "1500",
      "metadata[credit_micro_usd]": "7500000",
      "metadata[scope_id]": "workspace",
      "metadata[user_id]": "usr_alice_1",
      "payment_intent_data[metadata][kind]": "ai_topup",
      "payment_intent_data[metadata][install_id]": A,
      "payment_intent_data[metadata][pack_usd]": "10",
    });
    expect(
      calls[0]?.form["payment_intent_data[setup_future_usage]"],
    ).toBeUndefined();

    const r24 = await signedPost("/ai/topup-checkout", {
      packUsd: 24,
      amountCents: 2400,
      creditMicroUsd: 20_000_000,
      userId: "usr_alice_1",
      scopeId: "workspace",
    });
    expect(r24.status).toBe(200);
    expect(calls[1]?.form["line_items[0][price]"]).toBe("price_aiTopup24");
    expect(calls[1]?.form["metadata[pack_usd]"]).toBe("24");
    expect(calls[1]?.form["metadata[pack_credits]"]).toBe("4000");
    expect(calls[1]?.form["metadata[credit_micro_usd]"]).toBe("20000000");
  });

  it("requests off-session card setup only when auto-reload is enabled for the install", async () => {
    await seedCustomers();
    const calls = fakeStripe();
    const save = await signedPost("/ai/auto-reload", {
      enabled: true,
      thresholdMicroUsd: 1_000_000,
      packUsd: 10,
      monthlyCapMicroUsd: 25_000_000,
      scopeId: "workspace",
      userId: "usr_alice_1",
    });
    expect(save.status).toBe(200);
    expect(await save.json()).toEqual({ ok: true, enabled: true });

    const r = await signedPost("/ai/topup-checkout", {
      packUsd: 10,
      amountCents: 1000,
      creditMicroUsd: 7_500_000,
      userId: "usr_alice_1",
      scopeId: "workspace",
    });
    expect(r.status).toBe(200);
    expect(calls[0]?.form["payment_intent_data[setup_future_usage]"]).toBe(
      "off_session",
    );
  });

  it("fails closed with 503 config when the pack's Stripe price id is unset", async () => {
    await seedCustomers();
    const calls = fakeStripe();
    const r = await signedPost(
      "/ai/topup-checkout",
      {
        packUsd: 10,
        amountCents: 1000,
        creditMicroUsd: 7_500_000,
        userId: "usr_alice_1",
        scopeId: "workspace",
      },
      { env: baseEnv({ STRIPE_PRICE_AI_TOPUP_10: "" }) },
    );
    expect(r.status).toBe(503);
    expect(await r.json()).toEqual({ error: "config" });
    expect(calls).toHaveLength(0);
  });

  it("validates pack (refusing legacy $5/$20), amounts, app host, signature, install match, strict keys, and gate boundary", async () => {
    await seedCustomers();
    const calls = fakeStripe();
    const valid = {
      packUsd: 10,
      amountCents: 1000,
      creditMicroUsd: 7_500_000,
      userId: "usr_alice_1",
      scopeId: "workspace",
    };

    expect(
      (
        await signedPost("/ai/topup-checkout", {
          ...valid,
          packUsd: 5,
          amountCents: 500,
          creditMicroUsd: 5_000_000,
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await signedPost("/ai/topup-checkout", {
          ...valid,
          packUsd: 20,
          amountCents: 2000,
          creditMicroUsd: 20_000_000,
        })
      ).status,
    ).toBe(400);
    expect(
      (await signedPost("/ai/topup-checkout", { ...valid, amountCents: 1100 }))
        .status,
    ).toBe(400);
    expect(
      (
        await signedPost("/ai/topup-checkout", {
          ...valid,
          creditMicroUsd: 10_000_000,
        })
      ).status,
    ).toBe(400);
    expect(
      (await signedPost("/ai/topup-checkout", { ...valid, extra: 1 })).status,
    ).toBe(400);
    expect(
      (
        await signedPost("/ai/topup-checkout", valid, {
          appHost: "evil.example.com",
        })
      ).status,
    ).toBe(500);
    expect(
      (await signedPost("/ai/topup-checkout", valid, { signer: B })).status,
    ).toBe(401);
    expect(
      (await signedPost("/ai/topup-checkout", valid, { bodyInstall: B }))
        .status,
    ).toBe(403);
    expect(
      (await signedPost("/ai/topup-checkout", valid, { headers: INTERNET }))
        .status,
    ).toBe(404);
    expect(calls).toHaveLength(0);
  });
});

describe("POST /ai/auto-reload", () => {
  it("persists and updates Offer v2 settings and rejects invalid caps, legacy packs, and bounds", async () => {
    const r1 = await signedPost("/ai/auto-reload", {
      enabled: true,
      thresholdMicroUsd: 1_000_000,
      packUsd: 24,
      monthlyCapMicroUsd: 100_000_000,
      scopeId: "workspace",
      userId: "usr_alice_1",
    });
    expect(r1.status).toBe(200);
    expect(await r1.json()).toEqual({ ok: true, enabled: true });

    const row = await db
      .prepare("SELECT * FROM ai_auto_reload WHERE install_id = ?1")
      .bind(A)
      .first();
    expect(row).toMatchObject({
      install_id: A,
      enabled: 1,
      threshold_micro_usd: 1_000_000,
      pack_usd: 24,
      monthly_cap_micro_usd: 100_000_000,
      scope_id: "workspace",
      user_id: "usr_alice_1",
      updated_at: NOW,
    });

    // Monthly cap below pack size while enabled is rejected.
    expect(
      (
        await signedPost("/ai/auto-reload", {
          enabled: true,
          thresholdMicroUsd: 1_000_000,
          packUsd: 24,
          monthlyCapMicroUsd: 20_000_000,
          scopeId: "workspace",
        })
      ).status,
    ).toBe(400);

    // Out-of-range threshold and legacy/unsupported packs rejected.
    expect(
      (
        await signedPost("/ai/auto-reload", {
          enabled: false,
          thresholdMicroUsd: 10,
          packUsd: 10,
          monthlyCapMicroUsd: 25_000_000,
          scopeId: "workspace",
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await signedPost("/ai/auto-reload", {
          enabled: false,
          thresholdMicroUsd: 1_000_000,
          packUsd: 5,
          monthlyCapMicroUsd: 25_000_000,
          scopeId: "workspace",
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await signedPost("/ai/auto-reload", {
          enabled: false,
          thresholdMicroUsd: 1_000_000,
          packUsd: 15,
          monthlyCapMicroUsd: 25_000_000,
          scopeId: "workspace",
        })
      ).status,
    ).toBe(400);

    // Disabling keeps the row updated cleanly (even with a legacy $5 monthly cap).
    const r2 = await signedPost("/ai/auto-reload", {
      enabled: false,
      thresholdMicroUsd: 500_000,
      packUsd: 10,
      monthlyCapMicroUsd: 5_000_000,
      scopeId: "workspace",
    });
    expect(r2.status).toBe(200);
    expect(await r2.json()).toEqual({ ok: true, enabled: false });
    expect(
      await db
        .prepare(
          "SELECT enabled, pack_usd FROM ai_auto_reload WHERE install_id = ?1",
        )
        .bind(A)
        .first(),
    ).toEqual({ enabled: 0, pack_usd: 10 });
  });
});

describe("POST /stripe/webhook + GET /ai/topups", () => {
  it("records a confirmed top-up grant without touching tiers, isolates tenants, and deduplicates replays", async () => {
    await seedCustomers();
    const beforeTier = await db
      .prepare("SELECT * FROM tiers WHERE install_id = ?1")
      .bind(A)
      .first();

    const r = await sendWebhook(topupWebhookBody());
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ received: true });

    // Subscription state is untouched.
    expect(
      await db
        .prepare("SELECT * FROM tiers WHERE install_id = ?1")
        .bind(A)
        .first(),
    ).toEqual(beforeTier);

    // Install A sees its grant.
    const listA = await call(
      new Request(`${ORIGIN}/ai/topups`, {
        method: "GET",
        headers: { "x-oa-gate-install": A },
      }),
    );
    expect(listA.status).toBe(200);
    expect(await listA.json()).toEqual({
      grants: [
        {
          grantId: "topup_cs_test_ai_paid_1",
          packUsd: 10,
          creditMicroUsd: 7_500_000,
          kind: "prepaid_topup",
          sessionId: "cs_test_ai_paid_1",
          eventId: "evt_AiTopup001",
          userId: "usr_alice_1",
          createdAt: T * 1000,
        },
      ],
    });

    // Install B sees no grants.
    const listB = await call(
      new Request(`${ORIGIN}/ai/topups`, {
        method: "GET",
        headers: { "x-oa-gate-install": B },
      }),
    );
    expect(listB.status).toBe(200);
    expect(await listB.json()).toEqual({ grants: [] });

    // Replay of same event OR async_payment_succeeded for same session never duplicates.
    expect((await sendWebhook(topupWebhookBody())).status).toBe(200);
    expect(
      (
        await sendWebhook(
          topupWebhookBody({
            id: "evt_AiTopup002",
            type: "checkout.session.async_payment_succeeded",
          }),
        )
      ).status,
    ).toBe(200);

    // Same PaymentIntent on a different session/event is also deduplicated.
    expect(
      (
        await sendWebhook(
          topupWebhookBody({
            id: "evt_AiTopup002b",
            sessionId: "cs_test_ai_paid_1_dup_pi",
            paymentIntent: "pi_test_ai_1",
          }),
        )
      ).status,
    ).toBe(200);

    const count = await db
      .prepare("SELECT COUNT(*) AS n FROM ai_topups")
      .first<{ n: number }>();
    expect(count?.n).toBe(1);

    // Tax-inclusive amount_total above subtotal is accepted when subtotal matches Offer v2 $24 pack.
    expect(
      (
        await sendWebhook(
          topupWebhookBody({
            id: "evt_AiTopup003",
            sessionId: "cs_test_ai_paid_tax",
            paymentIntent: "pi_test_ai_tax",
            amountSubtotal: 2400,
            amountTotal: 2598,
            metadata: { pack_usd: "24", credit_micro_usd: "20000000" },
          }),
        )
      ).status,
    ).toBe(200);
    // Grandfathered in-flight legacy $5 and $20 webhooks are honored cleanly.
    expect(
      (
        await sendWebhook(
          topupWebhookBody({
            id: "evt_AiTopupLegacy5",
            sessionId: "cs_test_ai_legacy_5",
            paymentIntent: "pi_test_ai_legacy_5",
            amountSubtotal: 500,
            amountTotal: 500,
            metadata: { pack_usd: "5", credit_micro_usd: "5000000" },
          }),
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await sendWebhook(
          topupWebhookBody({
            id: "evt_AiTopupLegacy20",
            sessionId: "cs_test_ai_legacy_20",
            paymentIntent: "pi_test_ai_legacy_20",
            amountSubtotal: 2000,
            amountTotal: 2000,
            metadata: { pack_usd: "20", credit_micro_usd: "20000000" },
          }),
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await db
          .prepare("SELECT COUNT(*) AS n FROM ai_topups")
          .first<{ n: number }>()
      )?.n,
    ).toBe(4);
    const grants = (
      await (
        await call(
          new Request(`${ORIGIN}/ai/topups`, {
            method: "GET",
            headers: { "x-oa-gate-install": A },
          }),
        )
      ).json<{
        grants: Array<{
          sessionId: string;
          packUsd: number;
          creditMicroUsd: number;
        }>;
      }>()
    ).grants;
    expect(
      grants.map((g) => [g.sessionId, g.packUsd, g.creditMicroUsd]).sort(),
    ).toEqual([
      ["cs_test_ai_legacy_20", 20, 20_000_000],
      ["cs_test_ai_legacy_5", 5, 5_000_000],
      ["cs_test_ai_paid_1", 10, 7_500_000],
      ["cs_test_ai_paid_tax", 24, 20_000_000],
    ]);
  });

  it("returns the 500 newest grants when an install exceeds 500 lifetime top-ups", async () => {
    await seedCustomers();
    const stmt = db.prepare(
      "INSERT INTO ai_topups (grant_id, install_id, stripe_session_id, stripe_event_id, stripe_payment_intent_id, pack_usd, credit_micro_usd, kind, user_id, scope_id, created_at) VALUES (?1, ?2, ?3, ?4, ?5, 5, 5000000, 'prepaid_topup', 'usr_alice_1', 'workspace', ?6)",
    );
    const batch = [];
    for (let i = 1; i <= 505; i++) {
      const pad = String(i).padStart(4, "0");
      batch.push(
        stmt.bind(
          `topup_cs_old_${pad}`,
          A,
          `cs_old_${pad}`,
          `evt_old_${pad}`,
          `pi_old_${pad}`,
          (T - 1000 + i) * 1000,
        ),
      );
    }
    await db.batch(batch);

    // Grant #506 lands via webhook at T (newer than all 505 historical grants).
    expect(
      (
        await sendWebhook(
          topupWebhookBody({
            id: "evt_AiTopup506",
            sessionId: "cs_test_ai_506",
            paymentIntent: "pi_test_ai_506",
            created: T,
          }),
        )
      ).status,
    ).toBe(200);

    const res = await call(
      new Request(`${ORIGIN}/ai/topups`, {
        method: "GET",
        headers: { "x-oa-gate-install": A },
      }),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      grants: Array<{ grantId: string; createdAt: number }>;
    };
    expect(body.grants).toHaveLength(500);
    expect(body.grants[0]?.grantId).toBe("topup_cs_test_ai_506");
    expect(body.grants[1]?.grantId).toBe("topup_cs_old_0505");
    expect(body.grants[499]?.grantId).toBe("topup_cs_old_0007");
  });

  it("ignores unpaid, wrong-currency, wrong-amount, wrong-livemode, and cross-tenant top-up webhooks; 409s young unknown customers", async () => {
    await seedCustomers();
    // Unpaid
    expect(
      (
        await sendWebhook(
          topupWebhookBody({
            id: "evt_BadUnpaid",
            sessionId: "cs_bad_unpaid",
            paymentStatus: "unpaid",
          }),
        )
      ).status,
    ).toBe(200);
    // Wrong currency
    expect(
      (
        await sendWebhook(
          topupWebhookBody({
            id: "evt_BadEur",
            sessionId: "cs_bad_eur",
            currency: "eur",
          }),
        )
      ).status,
    ).toBe(200);
    // Wrong amount
    expect(
      (
        await sendWebhook(
          topupWebhookBody({
            id: "evt_BadAmt",
            sessionId: "cs_bad_amt",
            amountSubtotal: 100,
            amountTotal: 100,
          }),
        )
      ).status,
    ).toBe(200);
    // Wrong credit_micro_usd (e.g. legacy 1:1 math on Offer v2 $10 pack)
    expect(
      (
        await sendWebhook(
          topupWebhookBody({
            id: "evt_BadMicro",
            sessionId: "cs_bad_micro",
            paymentIntent: "pi_bad_micro",
            amountSubtotal: 1000,
            amountTotal: 1000,
            metadata: { pack_usd: "10", credit_micro_usd: "10000000" },
          }),
        )
      ).status,
    ).toBe(200);
    // Wrong pack_credits metadata on Offer v2 $10 pack
    expect(
      (
        await sendWebhook(
          topupWebhookBody({
            id: "evt_BadPackCredits",
            sessionId: "cs_bad_pack_credits",
            paymentIntent: "pi_bad_pack_credits",
            amountSubtotal: 1000,
            amountTotal: 1000,
            metadata: {
              pack_usd: "10",
              pack_credits: "2000",
              credit_micro_usd: "7500000",
            },
          }),
        )
      ).status,
    ).toBe(200);
    // Cross-tenant: customer CUS_A with install_id B
    expect(
      (
        await sendWebhook(
          topupWebhookBody({
            id: "evt_BadTenant",
            sessionId: "cs_bad_tenant",
            customer: CUS_A,
            metadata: { install_id: B },
          }),
        )
      ).status,
    ).toBe(200);
    // Wrong livemode on staging
    expect(
      (
        await sendWebhook(
          topupWebhookBody({
            id: "evt_BadLive",
            sessionId: "cs_bad_live",
            livemode: true,
          }),
        )
      ).status,
    ).toBe(200);
    // Oversized session id (would produce 129-char grantId)
    expect(
      (
        await sendWebhook(
          topupWebhookBody({
            id: "evt_BadLongSession",
            sessionId: `cs_${"a".repeat(120)}`,
            paymentIntent: "pi_bad_long_sess",
          }),
        )
      ).status,
    ).toBe(200);
    // Non-positive created timestamp
    expect(
      (
        await sendWebhook(
          topupWebhookBody({
            id: "evt_BadCreated",
            sessionId: "cs_bad_created",
            paymentIntent: "pi_bad_created",
            created: 0,
          }),
        )
      ).status,
    ).toBe(200);

    expect(
      (
        await db
          .prepare("SELECT COUNT(*) AS n FROM ai_topups")
          .first<{ n: number }>()
      )?.n,
    ).toBe(0);

    // Young unknown customer retries with 409.
    const unk = await sendWebhook(
      topupWebhookBody({
        id: "evt_UnknownCus",
        sessionId: "cs_unknown_cus",
        customer: "cus_Nobody999",
      }),
    );
    expect(unk.status).toBe(409);
    expect(await unk.json()).toEqual({ error: "unknown_customer" });
  });

  it("refuses internet requests on GET /ai/topups and detects colliding AI top-up prices", async () => {
    const r = await call(
      new Request(`${ORIGIN}/ai/topups`, {
        method: "GET",
        headers: { ...INTERNET, "x-oa-gate-install": A },
      }),
    );
    expect(r.status).toBe(404);

    const e = baseEnv();
    expect(pricesCollide(e)).toBe(false);
    expect(
      pricesCollide({
        ...e,
        STRIPE_PRICE_AI_TOPUP_20: e.STRIPE_PRICE_AI_TOPUP_5,
      }),
    ).toBe(true);
    expect(
      pricesCollide({
        ...e,
        STRIPE_PRICE_AI_TOPUP_24: e.STRIPE_PRICE_AI_TOPUP_10,
      }),
    ).toBe(true);
    expect(
      pricesCollide({
        ...e,
        STRIPE_PRICE_SOLO_MONTHLY_LEGACY: e.STRIPE_PRICE_TEAM,
      }),
    ).toBe(true);
    expect(
      pricesCollide({
        ...e,
        STRIPE_PRICE_SOLO_MONTHLY_LEGACY: e.STRIPE_PRICE_SOLO_MONTHLY,
      }),
    ).toBe(true);
    expect(
      pricesCollide({
        ...e,
        STRIPE_PRICE_SOLO_YEARLY_LEGACY: e.STRIPE_PRICE_SOLO_YEARLY,
      }),
    ).toBe(true);
    expect(
      pricesCollide({
        ...e,
        STRIPE_PRICE_AI_TOPUP_10: e.STRIPE_PRICE_SOLO_MONTHLY,
      }),
    ).toBe(true);
    expect(
      pricesCollide({ ...e, STRIPE_PRICE_AI_TOPUP_10: e.STRIPE_PRICE_TEAM }),
    ).toBe(true);
    expect(
      pricesCollide({ ...e, STRIPE_PRICE_AI_TOPUP_5: e.STRIPE_PRICE_TEAM }),
    ).toBe(true);
  });
});
