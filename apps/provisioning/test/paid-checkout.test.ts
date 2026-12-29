import { beforeEach, describe, expect, it, vi } from "vitest";
import { handle as appHandle } from "../src/app.js";
import { csrfToken } from "../src/auth/csrf.js";
import {
  createSignupSession,
  SIGNUP_COOKIE,
} from "../src/auth/signup-session.js";
import type {
  BillingBindPaidSignupInstallAssignment,
  BillingBindPaidSignupInstallResult,
  BillingCreatePaidSignupCheckoutInput,
  BillingCreatePaidSignupCheckoutResult,
  BillingPaidSignupStatusResult,
  Env,
} from "../src/env.js";
import worker from "../src/index.js";
import { SLUG_UNMAP_SETTLE_MS } from "../src/routes/reads.js";
import {
  fulfillPaidSignupIntent,
  reconcilePaidSignups,
} from "../src/signup/paid-fulfill.js";
import {
  attachCheckoutRef,
  getPaidIntentForOwner,
  hasActivePaidSlugHold,
  MAX_TEAM_SEATS,
  reservePaidSlugHold,
} from "../src/signup/paid-intents.js";
import { PAID_CHECKOUT_PATH } from "../src/signup/paid-routes.js";
import { platformDb } from "./db.js";
import {
  APP,
  ctx,
  db,
  fakeEnv,
  resetDb,
  SIGNUP,
  seedInstall,
} from "./fakes.js";

const flagOn = (): NonNullable<Env["PLATFORM_FLAGS"]> => ({
  paidMultiWorkspace: async () => true,
});
const flagOff = (): NonNullable<Env["PLATFORM_FLAGS"]> => ({
  paidMultiWorkspace: async () => false,
});
const flagThrows = (): NonNullable<Env["PLATFORM_FLAGS"]> => ({
  paidMultiWorkspace: async () => {
    throw new Error("quonfig rpc outage");
  },
});

const defaultIp = "192.0.2.55";

interface SessionAuth {
  cookie: string;
  csrf: string;
}

async function mintSignupAuth(
  env: Env,
  opts: {
    sub?: string;
    email?: string;
    hd?: string | null;
  } = {},
): Promise<SessionAuth> {
  const now = Date.now();
  const sid = await createSignupSession(
    env,
    {
      sub: opts.sub ?? "u-paid-1",
      email: opts.email ?? "alice@acme.test",
      hd: opts.hd === undefined ? "acme.test" : opts.hd,
      authAt: now,
    },
    now,
  );
  const csrf = await csrfToken(env, `signup\n${sid}`);
  return {
    cookie: `${SIGNUP_COOKIE}=${sid}`,
    csrf,
  };
}

function postCheckout(
  env: Env,
  body: unknown,
  auth?: SessionAuth,
  opts: { ip?: string; origin?: string; headers?: Record<string, string> } = {},
) {
  const h = new Headers({
    "content-type": "application/json",
    "cf-connecting-ip": opts.ip ?? defaultIp,
    origin: opts.origin ?? SIGNUP,
    ...(auth ? { cookie: auth.cookie, "x-csrf-token": auth.csrf } : {}),
    ...opts.headers,
  });
  return appHandle(
    new Request(`${SIGNUP}${PAID_CHECKOUT_PATH}`, {
      method: "POST",
      headers: h,
      body: JSON.stringify(body),
    }),
    env,
    ctx(),
  );
}

function getIntent(
  env: Env,
  intentId: string,
  auth?: SessionAuth,
  ip = defaultIp,
) {
  const h = new Headers({
    "cf-connecting-ip": ip,
    ...(auth ? { cookie: auth.cookie } : {}),
  });
  return appHandle(
    new Request(`${SIGNUP}/api/v1/signup/paid-intent/${intentId}`, {
      method: "GET",
      headers: h,
    }),
    env,
    ctx(),
  );
}

function makeBilling(
  over: {
    createPaidSignupCheckout?: (
      input: BillingCreatePaidSignupCheckoutInput,
    ) => Promise<BillingCreatePaidSignupCheckoutResult>;
    getPaidSignupStatus?: (
      intentId: string,
      opts?: { reconcile?: boolean },
    ) => Promise<BillingPaidSignupStatusResult>;
    bindPaidSignupInstall?: (
      intentId: string,
      installId: string,
      assignment: BillingBindPaidSignupInstallAssignment,
    ) => Promise<BillingBindPaidSignupInstallResult>;
  } = {},
): NonNullable<Env["BILLING"]> {
  return {
    setTier: async () => ({ ok: false, error: "unavailable" }),
    createPaidSignupCheckout:
      over.createPaidSignupCheckout ??
      (async (input) => ({
        ok: true,
        billingRef: `bref_${input.intentId}`,
        checkoutUrl: `https://checkout.stripe.com/c/pay/cs_test_${input.intentId}`,
        expiresAt: Date.now() + 31 * 60_000,
      })),
    getPaidSignupStatus:
      over.getPaidSignupStatus ??
      (async () => ({
        ok: true,
        status: "checkout_open",
        terminal: false,
        tier: "solo",
        interval: "month",
        seatCount: 1,
        installId: null,
        cardFingerprintHash: null,
        paidAt: null,
      })),
    bindPaidSignupInstall:
      over.bindPaidSignupInstall ??
      (async () => ({
        ok: true,
        tier: "solo",
        status: "active",
      })),
  };
}

function makePaidEnv(over: Partial<Env> = {}) {
  return fakeEnv({
    OA_ENV: "prod",
    SIGNUPS_ENABLED: "true",
    SIGNUP_WORKSPACE_CHOOSER: "1",
    PLATFORM_FLAGS: flagOn(),
    BILLING: makeBilling(),
    ...over,
  });
}

beforeEach(async () => {
  await platformDb();
  await resetDb();
});

describe("POST /api/v1/signup/paid-checkout", () => {
  it("fails closed with 404 when paidMultiWorkspace flag or SIGNUP_WORKSPACE_CHOOSER is off", async () => {
    const eFlagOff = makePaidEnv({ PLATFORM_FLAGS: flagOff() });
    const auth1 = await mintSignupAuth(eFlagOff.env);
    const r1 = await postCheckout(
      eFlagOff.env,
      {
        slug: "flag-off-slug",
        tier: "solo",
        interval: "month",
        seatCount: 1,
        turnstile: "tok",
      },
      auth1,
    );
    expect(r1.status).toBe(404);

    const eFlagThrows = makePaidEnv({ PLATFORM_FLAGS: flagThrows() });
    const auth2 = await mintSignupAuth(eFlagThrows.env);
    const r2 = await postCheckout(
      eFlagThrows.env,
      {
        slug: "flag-throw-slug",
        tier: "solo",
        interval: "month",
        seatCount: 1,
        turnstile: "tok",
      },
      auth2,
    );
    expect(r2.status).toBe(404);

    const eChooserOff = makePaidEnv({ SIGNUP_WORKSPACE_CHOOSER: undefined });
    const auth3 = await mintSignupAuth(eChooserOff.env);
    const r3 = await postCheckout(
      eChooserOff.env,
      {
        slug: "chooser-off-slug",
        tier: "solo",
        interval: "month",
        seatCount: 1,
        turnstile: "tok",
      },
      auth3,
    );
    expect(r3.status).toBe(404);
  });

  it("enforces auth (401), isTestUser refusal (403), admission (closed / invite), and Turnstile", async () => {
    const e = makePaidEnv({ OA_ENV: "staging" });

    // Unauthenticated -> 401
    const unauth = await postCheckout(e.env, {
      slug: "unauth-slug",
      tier: "solo",
      interval: "month",
      seatCount: 1,
      turnstile: "tok",
    });
    expect(unauth.status).toBe(401);

    // Staging OIDC test user (rl-test-*) -> 403 forbidden (P29 redline contract)
    const testUserAuth = await mintSignupAuth(e.env, {
      sub: "rl-test-p29-user",
      email: "p29@acme.test",
      hd: "acme.test",
    });
    const testUserRes = await postCheckout(
      e.env,
      {
        slug: "test-user-slug",
        tier: "solo",
        interval: "month",
        seatCount: 1,
        turnstile: "tok",
      },
      testUserAuth,
    );
    expect(testUserRes.status).toBe(403);
    expect((await testUserRes.json()) as unknown).toMatchObject({
      error: { code: "forbidden" },
    });

    // Closed signups -> signups_closed
    const eClosed = makePaidEnv({ SIGNUPS_ENABLED: "false" });
    const closedAuth = await mintSignupAuth(eClosed.env);
    const closedRes = await postCheckout(
      eClosed.env,
      {
        slug: "closed-slug",
        tier: "solo",
        interval: "month",
        seatCount: 1,
        turnstile: "tok",
      },
      closedAuth,
    );
    expect(closedRes.status).toBe(503);
    expect((await closedRes.json()) as unknown).toMatchObject({
      error: { code: "signups_closed" },
    });

    // Invite-only mode, unadmitted user -> 403 forbidden (not_invited)
    const eInvite = makePaidEnv({ SIGNUPS_ENABLED: "invite" });
    const inviteAuth = await mintSignupAuth(eInvite.env, {
      sub: "u-waitlisted",
      email: "waitlist@acme.test",
    });
    const inviteRes = await postCheckout(
      eInvite.env,
      {
        slug: "invite-slug",
        tier: "solo",
        interval: "month",
        seatCount: 1,
        turnstile: "tok",
      },
      inviteAuth,
    );
    expect(inviteRes.status).toBe(403);
    expect((await inviteRes.json()) as unknown).toMatchObject({
      error: { code: "forbidden", details: { reason: "not_invited" } },
    });

    // Missing or invalid Turnstile -> 403 turnstile_failed
    const eOpen = makePaidEnv();
    const openAuth = await mintSignupAuth(eOpen.env);
    const missingTs = await postCheckout(
      eOpen.env,
      {
        slug: "ts-missing",
        tier: "solo",
        interval: "month",
        seatCount: 1,
      },
      openAuth,
    );
    expect(missingTs.status).toBe(403);
    expect((await missingTs.json()) as unknown).toMatchObject({
      error: { code: "turnstile_failed" },
    });

    const emptyTs = await postCheckout(
      eOpen.env,
      {
        slug: "ts-empty",
        tier: "solo",
        interval: "month",
        seatCount: 1,
        turnstile: "",
      },
      openAuth,
    );
    expect(emptyTs.status).toBe(403);
    expect((await emptyTs.json()) as unknown).toMatchObject({
      error: { code: "turnstile_failed" },
    });
  });

  it("validates tier, interval, seatCount, unknown fields, and slug strictly (400 / 409)", async () => {
    const e = makePaidEnv();
    const auth = await mintSignupAuth(e.env);

    const badPayloads: Array<{
      body: Record<string, unknown>;
      status: number;
    }> = [
      {
        body: {
          slug: "bad-solo-qty",
          tier: "solo",
          interval: "month",
          seatCount: 2,
          turnstile: "tok",
        },
        status: 400,
      },
      {
        body: {
          slug: "bad-team-zero",
          tier: "team",
          interval: "month",
          seatCount: 0,
          turnstile: "tok",
        },
        status: 400,
      },
      {
        body: {
          slug: "bad-team-max",
          tier: "team",
          interval: "year",
          seatCount: MAX_TEAM_SEATS + 1,
          turnstile: "tok",
        },
        status: 400,
      },
      {
        body: {
          slug: "bad-tier",
          tier: "business",
          interval: "month",
          seatCount: 1,
          turnstile: "tok",
        },
        status: 400,
      },
      {
        body: {
          slug: "bad-interval",
          tier: "solo",
          interval: "week",
          seatCount: 1,
          turnstile: "tok",
        },
        status: 400,
      },
      {
        body: {
          slug: "extra-field",
          tier: "solo",
          interval: "month",
          seatCount: 1,
          turnstile: "tok",
          extra: true,
        },
        status: 400,
      },
      {
        body: {
          slug: "rl-fixture",
          tier: "solo",
          interval: "month",
          seatCount: 1,
          turnstile: "tok",
        },
        status: 400,
      },
    ];

    for (const [idx, c] of badPayloads.entries()) {
      const res = await postCheckout(e.env, c.body, auth, {
        ip: `192.0.2.${10 + idx}`,
      });
      expect(res.status, JSON.stringify(c.body)).toBe(c.status);
    }

    // Taken slug -> 409 slug_taken
    await seedInstall({ slug: "taken-ws" });
    const takenRes = await postCheckout(
      e.env,
      {
        slug: "taken-ws",
        tier: "solo",
        interval: "month",
        seatCount: 1,
        turnstile: "tok",
      },
      auth,
      { ip: "192.0.2.80" },
    );
    expect(takenRes.status).toBe(409);
    expect((await takenRes.json()) as unknown).toMatchObject({
      error: { code: "slug_taken" },
    });

    // Cooling slug (deleted by another owner within 30d, past 2m settle) -> 409 slug_taken (slug_cooling)
    const deletedAt = Date.now() - SLUG_UNMAP_SETTLE_MS - 60_000;
    const cooled = await seedInstall({
      slug: "cooling-ws",
      state: "deleted",
      ownerSub: "other-owner-sub",
      createdAt: deletedAt - 10_000,
      lifecycle: { deleted_at: deletedAt, purge_at: deletedAt },
    });
    await db
      .prepare("UPDATE installs SET updated_at = ?1 WHERE id = ?2")
      .bind(deletedAt, cooled.id)
      .run();

    const coolingRes = await postCheckout(
      e.env,
      {
        slug: "cooling-ws",
        tier: "solo",
        interval: "month",
        seatCount: 1,
        turnstile: "tok",
      },
      auth,
      { ip: "192.0.2.81" },
    );
    expect(coolingRes.status).toBe(409);
    expect((await coolingRes.json()) as unknown).toMatchObject({
      error: { code: "slug_taken", message: "slug_cooling" },
    });
  });

  it("creates valid Solo and Team checkouts, returns 201 no-store with zero leaked Stripe/billingRef IDs", async () => {
    const seenInputs: BillingCreatePaidSignupCheckoutInput[] = [];
    const e = makePaidEnv({
      BILLING: makeBilling({
        createPaidSignupCheckout: async (input) => {
          seenInputs.push(input);
          return {
            ok: true,
            billingRef: `bref_opaque_${input.slug}`,
            checkoutUrl: `https://checkout.stripe.com/c/pay/cs_live_secret_${input.slug}`,
            expiresAt: Date.now() + 31 * 60_000,
          };
        },
      }),
    });
    const auth = await mintSignupAuth(e.env, {
      sub: "u-buyer-1",
      email: "buyer@acme.test",
      hd: "acme.test",
    });

    const soloRes = await postCheckout(
      e.env,
      {
        slug: "  My-Solo-WS  ",
        tier: "solo",
        interval: "month",
        seatCount: 1,
        turnstile: "valid-tok",
      },
      auth,
      { ip: "192.0.2.90" },
    );
    expect(soloRes.status).toBe(201);
    expect(soloRes.headers.get("cache-control")).toBe("no-store");
    const soloText = await soloRes.text();
    expect(soloText).not.toContain("bref_opaque");
    expect(soloText).not.toContain("cus_");
    expect(soloText).not.toContain("sub_");
    const soloBody = JSON.parse(soloText) as Record<string, unknown>;
    expect(soloBody.intentId).toMatch(/^pi_[0-9a-f]{24}$/);
    expect(soloBody).toMatchObject({
      slug: "my-solo-ws",
      tier: "solo",
      interval: "month",
      seatCount: 1,
      checkoutUrl:
        "https://checkout.stripe.com/c/pay/cs_live_secret_my-solo-ws",
    });
    expect("billingRef" in soloBody).toBe(false);

    expect(seenInputs[0]).toMatchObject({
      intentId: soloBody.intentId,
      ownerSub: "u-buyer-1",
      ownerEmail: "buyer@acme.test",
      slug: "my-solo-ws",
      tier: "solo",
      interval: "month",
      seatCount: 1,
      successUrl: `https://signup.${APP}/?paid_intent=${soloBody.intentId}`,
      cancelUrl: `https://signup.${APP}/?paid_intent=${soloBody.intentId}&cancelled=1`,
    });

    const soloRow = await getPaidIntentForOwner(
      e.env,
      soloBody.intentId as string,
      "u-buyer-1",
    );
    expect(soloRow).toMatchObject({
      status: "checkout_open",
      billingRef: "bref_opaque_my-solo-ws",
      slug: "my-solo-ws",
      tier: "solo",
      billingInterval: "month",
      seatCount: 1,
    });

    // Team checkout (yearly, 5 seats)
    const teamRes = await postCheckout(
      e.env,
      {
        slug: "my-team-ws",
        tier: "team",
        interval: "year",
        seatCount: 5,
        turnstile: "valid-tok",
      },
      auth,
      { ip: "192.0.2.91" },
    );
    expect(teamRes.status).toBe(201);
    const teamBody = (await teamRes.json()) as Record<string, unknown>;
    expect(teamBody).toMatchObject({
      slug: "my-team-ws",
      tier: "team",
      interval: "year",
      seatCount: 5,
    });
    expect("billingRef" in teamBody).toBe(false);
  });

  it("releases hold on bad_request, preserves hold on unavailable unless Billing confirms not_found", async () => {
    // 1. bad_request releases pending_checkout hold
    const eBad = makePaidEnv({
      BILLING: makeBilling({
        createPaidSignupCheckout: async () => ({
          ok: false,
          error: "bad_request",
        }),
      }),
    });
    const auth = await mintSignupAuth(eBad.env);
    const badRes = await postCheckout(
      eBad.env,
      {
        slug: "bad-req-slug",
        tier: "solo",
        interval: "month",
        seatCount: 1,
        turnstile: "tok",
      },
      auth,
      { ip: "192.0.2.95" },
    );
    expect(badRes.status).toBe(400);
    expect(await hasActivePaidSlugHold(eBad.env, "bad-req-slug")).toBe(false);

    // 2. unavailable where Billing status is still unavailable -> hold PRESERVED
    const eKeep = makePaidEnv({
      BILLING: makeBilling({
        createPaidSignupCheckout: async () => ({
          ok: false,
          error: "unavailable",
        }),
        getPaidSignupStatus: async () => ({
          ok: false,
          error: "unavailable",
        }),
      }),
    });
    const keepRes = await postCheckout(
      eKeep.env,
      {
        slug: "keep-hold-slug",
        tier: "solo",
        interval: "month",
        seatCount: 1,
        turnstile: "tok",
      },
      auth,
      { ip: "192.0.2.96" },
    );
    expect(keepRes.status).toBe(503);
    expect(await hasActivePaidSlugHold(eKeep.env, "keep-hold-slug")).toBe(true);

    // 3. unavailable where Billing explicitly confirms not_found -> hold RELEASED
    const eRelease = makePaidEnv({
      BILLING: makeBilling({
        createPaidSignupCheckout: async () => {
          throw new Error("network timeout");
        },
        getPaidSignupStatus: async () => ({
          ok: false,
          error: "not_found",
        }),
      }),
    });
    const relRes = await postCheckout(
      eRelease.env,
      {
        slug: "release-notfound-slug",
        tier: "solo",
        interval: "month",
        seatCount: 1,
        turnstile: "tok",
      },
      auth,
      { ip: "192.0.2.97" },
    );
    expect(relRes.status).toBe(503);
    expect(
      await hasActivePaidSlugHold(eRelease.env, "release-notfound-slug"),
    ).toBe(false);
  });

  it("invokes Billing RPCs directly on a Workers RPC Proxy stub without .call/.apply/.bind", async () => {
    const strictFn = <F extends (...args: never[]) => unknown>(fn: F): F =>
      new Proxy(fn, {
        get(_target, prop) {
          if (prop === "call" || prop === "apply" || prop === "bind") {
            throw new Error(
              `The RPC receiver does not implement the method "${String(prop)}".`,
            );
          }
          return undefined;
        },
      });

    let paid = false;
    const billingProxy = {
      setTier: async () => ({
        ok: false as const,
        error: "unavailable" as const,
      }),
      createPaidSignupCheckout: strictFn(
        async (
          input: BillingCreatePaidSignupCheckoutInput,
        ): Promise<BillingCreatePaidSignupCheckoutResult> => ({
          ok: true,
          billingRef: `bref_proxy_${input.intentId}`,
          checkoutUrl: `https://checkout.stripe.com/c/pay/cs_proxy_${input.intentId}`,
          expiresAt: Date.now() + 31 * 60_000,
        }),
      ),
      getPaidSignupStatus: strictFn(
        async (): Promise<BillingPaidSignupStatusResult> => ({
          ok: true,
          status: paid ? "paid" : "checkout_open",
          terminal: false,
          tier: "solo",
          interval: "month",
          seatCount: 1,
          installId: null,
          cardFingerprintHash: paid ? "fp_hash_1" : null,
          paidAt: paid ? Date.now() : null,
        }),
      ),
      bindPaidSignupInstall: strictFn(
        async (): Promise<BillingBindPaidSignupInstallResult> => ({
          ok: true,
          tier: "solo",
          status: "active",
        }),
      ),
    } satisfies NonNullable<Env["BILLING"]>;

    expect(() => billingProxy.createPaidSignupCheckout.call).toThrow(
      'The RPC receiver does not implement the method "call".',
    );
    expect(() => billingProxy.bindPaidSignupInstall.bind).toThrow(
      'The RPC receiver does not implement the method "bind".',
    );

    const e = makePaidEnv({ BILLING: billingProxy });
    const auth = await mintSignupAuth(e.env, { sub: "u-proxy" });
    const created = await postCheckout(
      e.env,
      {
        slug: "proxy-rpc-ws",
        tier: "solo",
        interval: "month",
        seatCount: 1,
        turnstile: "tok",
      },
      auth,
    );
    expect(created.status).toBe(201);
    const { intentId } = (await created.json()) as { intentId: string };

    paid = true;
    const statusRes = await getIntent(e.env, intentId, auth);
    expect(statusRes.status).toBe(200);
    expect((await statusRes.json()) as unknown).toMatchObject({
      intentId,
      status: "provisioning",
      slug: "proxy-rpc-ws",
    });
    expect(e.provisionInstall.created).toHaveLength(1);
  });
});

describe("GET /api/v1/signup/paid-intent/:intentId & crash-safe fulfillment", () => {
  it("enforces auth (401) and strict owner scoping (404 for another user)", async () => {
    const e = makePaidEnv();
    const ownerAuth = await mintSignupAuth(e.env, {
      sub: "u-owner",
      email: "owner@acme.test",
    });
    const otherAuth = await mintSignupAuth(e.env, {
      sub: "u-other",
      email: "other@acme.test",
    });

    const created = await postCheckout(
      e.env,
      {
        slug: "scoped-ws",
        tier: "solo",
        interval: "month",
        seatCount: 1,
        turnstile: "tok",
      },
      ownerAuth,
    );
    expect(created.status).toBe(201);
    const { intentId } = (await created.json()) as { intentId: string };

    expect((await getIntent(e.env, intentId)).status).toBe(401);
    expect((await getIntent(e.env, intentId, otherAuth)).status).toBe(404);
    expect((await getIntent(e.env, intentId, ownerAuth)).status).toBe(200);
  });

  it("handles payment_pending (non-terminal) and terminal expired/cancelled/failed releasing slug hold", async () => {
    let billingStatus: BillingPaidSignupStatusResult = {
      ok: true,
      status: "payment_pending",
      terminal: false,
      tier: "solo",
      interval: "month",
      seatCount: 1,
      installId: null,
      cardFingerprintHash: null,
      paidAt: null,
    };
    const e = makePaidEnv({
      BILLING: makeBilling({
        getPaidSignupStatus: async () => billingStatus,
      }),
    });
    const auth = await mintSignupAuth(e.env, { sub: "u-states" });

    const c1 = await postCheckout(
      e.env,
      {
        slug: "pending-pay-ws",
        tier: "solo",
        interval: "month",
        seatCount: 1,
        turnstile: "tok",
      },
      auth,
    );
    const { intentId: id1 } = (await c1.json()) as { intentId: string };

    const pendingRes = await getIntent(e.env, id1, auth);
    expect(pendingRes.status).toBe(200);
    expect(pendingRes.headers.get("cache-control")).toBe("no-store");
    expect((await pendingRes.json()) as unknown).toEqual({
      intentId: id1,
      status: "payment_pending",
      slug: "pending-pay-ws",
      tier: "solo",
      interval: "month",
      seatCount: 1,
    });
    expect(await hasActivePaidSlugHold(e.env, "pending-pay-ws")).toBe(true);

    // Now Billing confirms terminal expired -> DB updated and slug hold released
    billingStatus = {
      ok: true,
      status: "expired",
      terminal: true,
      tier: "solo",
      interval: "month",
      seatCount: 1,
      installId: null,
      cardFingerprintHash: null,
      paidAt: null,
    };
    const expRes = await getIntent(e.env, id1, auth);
    expect(expRes.status).toBe(200);
    expect((await expRes.json()) as unknown).toEqual({
      intentId: id1,
      status: "expired",
      slug: "pending-pay-ws",
      tier: "solo",
      interval: "month",
      seatCount: 1,
    });
    expect(await hasActivePaidSlugHold(e.env, "pending-pay-ws")).toBe(false);
    expect((await getPaidIntentForOwner(e.env, id1, "u-states"))?.status).toBe(
      "expired",
    );
  });

  it("fulfills paid intent atomically (even when flag is OFF/throwing), skips signup_accounts, respects shared topology, and transitions to ready", async () => {
    const bindCalls: Array<{
      intentId: string;
      installId: string;
      assignment: BillingBindPaidSignupInstallAssignment;
    }> = [];
    const e = makePaidEnv({
      SHARED_NEW_SIGNUPS: "1",
      BILLING: makeBilling({
        getPaidSignupStatus: async () => ({
          ok: true,
          status: "paid",
          terminal: false,
          tier: "team",
          interval: "year",
          seatCount: 4,
          installId: null,
          cardFingerprintHash: "fp_hash_team_1",
          paidAt: Date.now(),
        }),
        bindPaidSignupInstall: async (intentId, installId, assignment) => {
          bindCalls.push({ intentId, installId, assignment });
          return { ok: true, tier: "team", status: "active" };
        },
      }),
    });
    const auth = await mintSignupAuth(e.env, {
      sub: "u-team-buyer",
      email: "boss@acme.test",
      hd: "acme.test",
    });

    const created = await postCheckout(
      e.env,
      {
        slug: "acme-paid-team",
        tier: "team",
        interval: "year",
        seatCount: 4,
        turnstile: "tok",
      },
      auth,
    );
    expect(created.status).toBe(201);
    const { intentId } = (await created.json()) as { intentId: string };

    // Simulate flag outage / toggle OFF right after user paid on Stripe!
    e.env.PLATFORM_FLAGS = flagThrows();
    e.env.SIGNUP_WORKSPACE_CHOOSER = undefined;

    const fulfilledRes = await getIntent(e.env, intentId, auth);
    expect(fulfilledRes.status).toBe(200);
    const bodyText = await fulfilledRes.text();
    expect(bodyText).not.toContain("bref_");
    expect(bodyText).not.toContain("fp_hash_team_1");
    const fulfilledBody = JSON.parse(bodyText) as {
      intentId: string;
      status: string;
      slug: string;
      installId: string;
      tier: string;
      interval: string;
      seatCount: number;
    };
    expect(fulfilledBody).toMatchObject({
      intentId,
      status: "provisioning",
      slug: "acme-paid-team",
      tier: "team",
      interval: "year",
      seatCount: 4,
    });
    expect(fulfilledBody.installId).toMatch(/^i[a-z0-9]{11}$/);

    // Verify Billing bind was called with exact durable assignment
    expect(bindCalls).toEqual([
      {
        intentId,
        installId: fulfilledBody.installId,
        assignment: {
          slug: "acme-paid-team",
          ownerSub: "u-team-buyer",
          billingRef: `bref_${intentId}`,
        },
      },
    ]);

    // Verify jobs, signups, signup_secret, install_lifecycle materialized and signup_accounts UNTOUCHED
    const intentRow = await getPaidIntentForOwner(
      e.env,
      intentId,
      "u-team-buyer",
    );
    expect(intentRow).toMatchObject({
      status: "provisioning",
      installId: fulfilledBody.installId,
      cardFingerprintHash: "fp_hash_team_1",
    });
    expect(intentRow?.jobId).toBeTruthy();

    const jobRow = await db
      .prepare("SELECT * FROM jobs WHERE id = ?1")
      .bind(intentRow?.jobId)
      .first<Record<string, unknown>>();
    expect(jobRow).toMatchObject({
      id: intentRow?.jobId,
      kind: "create",
      workflow: "provision_install",
      install_id: fulfilledBody.installId,
      signup_id: intentRow?.jobId,
      actor_kind: "user",
      actor_key: "user:u-team-buyer",
      actor_label: "user",
      status: "queued",
    });

    const signupRow = await db
      .prepare("SELECT * FROM signups WHERE signup_id = ?1")
      .bind(intentRow?.jobId)
      .first<Record<string, unknown>>();
    expect(signupRow).toMatchObject({
      signup_id: intentRow?.jobId,
      install_id: fulfilledBody.installId,
      source: "self-serve",
      owner_sub: "u-team-buyer",
      slug: "acme-paid-team",
      status: "queued",
      topology: "shared",
      send_welcome: 1,
    });
    expect(signupRow?.admitted_at).not.toBeNull();
    expect(JSON.parse(String(signupRow?.vars))).toMatchObject({
      AUTH_PROVIDERS: "google,email",
      AUTH_DOMAINS: "acme.test",
      TIER: "team",
    });

    const lifecycleRow = await db
      .prepare("SELECT * FROM install_lifecycle WHERE install_id = ?1")
      .bind(fulfilledBody.installId)
      .first<Record<string, unknown>>();
    expect(lifecycleRow).toMatchObject({
      install_id: fulfilledBody.installId,
      source: "self-serve",
      owner_sub: "u-team-buyer",
      tier: "team",
    });

    const secretRow = await db
      .prepare("SELECT signup_id FROM signup_secret WHERE signup_id = ?1")
      .bind(intentRow?.jobId)
      .first<{ signup_id: string }>();
    expect(secretRow?.signup_id).toBe(intentRow?.jobId);

    // signup_accounts MUST remain completely untouched!
    const accounts = await db
      .prepare("SELECT COUNT(*) AS n FROM signup_accounts")
      .first<{ n: number }>();
    expect(accounts?.n).toBe(0);

    // Single workflow created
    expect(e.provisionInstall.created).toEqual([
      { id: intentRow?.jobId, params: { jobId: intentRow?.jobId } },
    ]);

    // When signups.status transitions to 'ready', GET paid-intent promotes intent -> 'ready' with host
    await db
      .prepare("UPDATE signups SET status = 'ready' WHERE signup_id = ?1")
      .bind(intentRow?.jobId)
      .run();

    const readyRes = await getIntent(e.env, intentId, auth);
    expect(readyRes.status).toBe(200);
    expect((await readyRes.json()) as unknown).toEqual({
      intentId,
      status: "ready",
      slug: "acme-paid-team",
      installId: fulfilledBody.installId,
      host: `acme-paid-team.${APP}`,
      tier: "team",
      interval: "year",
      seatCount: 4,
    });
    expect(
      (await getPaidIntentForOwner(e.env, intentId, "u-team-buyer"))?.status,
    ).toBe("ready");
  });

  it("cancels intent with zero installs/jobs when bindPaidSignupInstall reports subscription_inactive", async () => {
    const e = makePaidEnv({
      BILLING: makeBilling({
        getPaidSignupStatus: async () => ({
          ok: true,
          status: "paid",
          terminal: false,
          tier: "solo",
          interval: "month",
          seatCount: 1,
          installId: null,
          cardFingerprintHash: null,
          paidAt: Date.now(),
        }),
        bindPaidSignupInstall: async () => ({
          ok: false,
          error: "subscription_inactive",
        }),
      }),
    });
    const auth = await mintSignupAuth(e.env, { sub: "u-inactive" });
    const created = await postCheckout(
      e.env,
      {
        slug: "inactive-sub-ws",
        tier: "solo",
        interval: "month",
        seatCount: 1,
        turnstile: "tok",
      },
      auth,
    );
    const { intentId } = (await created.json()) as { intentId: string };

    const res = await getIntent(e.env, intentId, auth);
    expect(res.status).toBe(200);
    expect((await res.json()) as unknown).toEqual({
      intentId,
      status: "cancelled",
      slug: "inactive-sub-ws",
      tier: "solo",
      interval: "month",
      seatCount: 1,
    });
    expect(
      (await getPaidIntentForOwner(e.env, intentId, "u-inactive"))?.status,
    ).toBe("cancelled");

    const jobsCount = await db
      .prepare("SELECT COUNT(*) AS n FROM jobs")
      .first<{ n: number }>();
    const signupsCount = await db
      .prepare("SELECT COUNT(*) AS n FROM signups")
      .first<{ n: number }>();
    const lifecycleCount = await db
      .prepare("SELECT COUNT(*) AS n FROM install_lifecycle")
      .first<{ n: number }>();
    expect(jobsCount?.n).toBe(0);
    expect(signupsCount?.n).toBe(0);
    expect(lifecycleCount?.n).toBe(0);
    expect(e.provisionInstall.created).toHaveLength(0);
  });

  it("is 100% idempotent under concurrent and repeated polls (same installId/jobId, single job & workflow)", async () => {
    const seenBindInstallIds = new Set<string>();
    const e = makePaidEnv({
      BILLING: makeBilling({
        getPaidSignupStatus: async () => ({
          ok: true,
          status: "paid",
          terminal: false,
          tier: "solo",
          interval: "month",
          seatCount: 1,
          installId: null,
          cardFingerprintHash: "fp_idem",
          paidAt: Date.now(),
        }),
        bindPaidSignupInstall: async (_intentId, installId) => {
          seenBindInstallIds.add(installId);
          return { ok: true, tier: "solo", status: "active" };
        },
      }),
    });
    const auth = await mintSignupAuth(e.env, { sub: "u-concurrent" });
    const created = await postCheckout(
      e.env,
      {
        slug: "concurrent-ws",
        tier: "solo",
        interval: "month",
        seatCount: 1,
        turnstile: "tok",
      },
      auth,
    );
    const { intentId } = (await created.json()) as { intentId: string };

    // Fire 4 concurrent polls + 2 sequential repeat polls
    const concurrent = await Promise.all([
      getIntent(e.env, intentId, auth),
      getIntent(e.env, intentId, auth),
      getIntent(e.env, intentId, auth),
      getIntent(e.env, intentId, auth),
    ]);
    const repeat1 = await getIntent(e.env, intentId, auth);
    const repeat2 = await getIntent(e.env, intentId, auth);

    const bodies = await Promise.all(
      [...concurrent, repeat1, repeat2].map(async (r) => {
        expect(r.status).toBe(200);
        return (await r.json()) as { status: string; installId: string };
      }),
    );

    const installIds = new Set(bodies.map((b) => b.installId));
    expect(installIds.size).toBe(1);
    expect(seenBindInstallIds.size).toBe(1);
    for (const b of bodies) {
      expect(b.status).toBe("provisioning");
    }

    const jobsCount = await db
      .prepare("SELECT COUNT(*) AS n FROM jobs")
      .first<{ n: number }>();
    const signupsCount = await db
      .prepare("SELECT COUNT(*) AS n FROM signups")
      .first<{ n: number }>();
    expect(jobsCount?.n).toBe(1);
    expect(signupsCount?.n).toBe(1);
    expect(e.provisionInstall.created).toHaveLength(1);
  });

  it("keeps paid record intact on provisioning failure (never auto-releases paid slug)", async () => {
    const e = makePaidEnv({
      BILLING: makeBilling({
        getPaidSignupStatus: async () => ({
          ok: true,
          status: "paid",
          terminal: false,
          tier: "solo",
          interval: "month",
          seatCount: 1,
          installId: null,
          cardFingerprintHash: null,
          paidAt: Date.now(),
        }),
      }),
    });
    const auth = await mintSignupAuth(e.env, { sub: "u-fail-prov" });
    const created = await postCheckout(
      e.env,
      {
        slug: "paid-fail-ws",
        tier: "solo",
        interval: "month",
        seatCount: 1,
        turnstile: "tok",
      },
      auth,
    );
    const { intentId } = (await created.json()) as { intentId: string };

    const provRes = await getIntent(e.env, intentId, auth);
    expect(provRes.status).toBe(200);
    const { installId } = (await provRes.json()) as { installId: string };

    const row = await getPaidIntentForOwner(e.env, intentId, "u-fail-prov");
    await db
      .prepare("UPDATE signups SET status = 'failed' WHERE signup_id = ?1")
      .bind(row?.jobId)
      .run();

    const failRes = await getIntent(e.env, intentId, auth);
    expect(failRes.status).toBe(200);
    expect((await failRes.json()) as unknown).toEqual({
      intentId,
      status: "failed",
      slug: "paid-fail-ws",
      installId,
      tier: "solo",
      interval: "month",
      seatCount: 1,
    });
    // Paid slug MUST remain exclusively held for operator recovery!
    expect(await hasActivePaidSlugHold(e.env, "paid-fail-ws")).toBe(true);
  });

  it("recovers cleanly if bindPaidSignupInstall transiently fails and retries on next poll", async () => {
    let bindAttempts = 0;
    const e = makePaidEnv({
      BILLING: makeBilling({
        getPaidSignupStatus: async () => ({
          ok: true,
          status: "paid",
          terminal: false,
          tier: "solo",
          interval: "month",
          seatCount: 1,
          installId: null,
          cardFingerprintHash: "fp_retry",
          paidAt: Date.now(),
        }),
        bindPaidSignupInstall: async () => {
          bindAttempts++;
          if (bindAttempts === 1) return { ok: false, error: "unavailable" };
          return { ok: true, tier: "solo", status: "active" };
        },
      }),
    });
    const auth = await mintSignupAuth(e.env, { sub: "u-retry-bind" });
    const created = await postCheckout(
      e.env,
      {
        slug: "retry-bind-ws",
        tier: "solo",
        interval: "month",
        seatCount: 1,
        turnstile: "tok",
      },
      auth,
    );
    const { intentId } = (await created.json()) as { intentId: string };

    const first = await getIntent(e.env, intentId, auth);
    expect(first.status).toBe(200);
    const firstBody = (await first.json()) as {
      status: string;
      installId: string;
    };
    expect(firstBody.status).toBe("paid");
    expect(firstBody.installId).toMatch(/^i[a-z0-9]{11}$/);

    const second = await getIntent(e.env, intentId, auth);
    expect(second.status).toBe(200);
    const secondBody = (await second.json()) as {
      status: string;
      installId: string;
    };
    expect(secondBody.status).toBe("provisioning");
    expect(secondBody.installId).toBe(firstBody.installId);
    expect(e.provisionInstall.created).toHaveLength(1);
  });
});

describe("scheduled background reconciliation (reconcilePaidSignups)", () => {
  it("fulfills paid checkout_open and paid intents automatically when user never returned, and promotes ready signups without logging PII", async () => {
    const now = 1_800_000_000_000;
    let openPaidId = "";
    const e = makePaidEnv({
      BILLING: makeBilling({
        getPaidSignupStatus: async (intentId) => {
          if (intentId === openPaidId) {
            return {
              ok: true,
              status: "paid",
              terminal: false,
              tier: "solo",
              interval: "month",
              seatCount: 1,
              installId: null,
              cardFingerprintHash: "fp_cron_1",
              paidAt: now,
            };
          }
          return {
            ok: true,
            status: "checkout_open",
            terminal: false,
            tier: "solo",
            interval: "month",
            seatCount: 1,
            installId: null,
            cardFingerprintHash: null,
            paidAt: null,
          };
        },
        bindPaidSignupInstall: async () => ({
          ok: true,
          tier: "solo",
          status: "active",
        }),
      }),
    });

    // 1. User paid on Stripe and closed their browser tab (status still checkout_open)
    const openPaid = await reservePaidSlugHold(
      e.env,
      {
        ownerSub: "u-cron-closed-tab",
        checkoutEmail: "closed-tab-secret@acme.test",
        ownerHd: "acme.test",
        slug: "closed-tab-ws",
        tier: "solo",
        billingInterval: "month",
        seatCount: 1,
      },
      now,
    );
    expect(openPaid.ok).toBe(true);
    if (!openPaid.ok) return;
    openPaidId = openPaid.intent.intentId;
    await attachCheckoutRef(
      e.env,
      openPaidId,
      "u-cron-closed-tab",
      "bref_closed_tab",
      now + 31 * 60_000,
      now + 100,
    );

    // 2. Intent stuck in 'paid' awaiting retry
    const stuckPaid = await reservePaidSlugHold(
      e.env,
      {
        ownerSub: "u-cron-stuck-paid",
        checkoutEmail: "stuck-paid-secret@acme.test",
        slug: "stuck-paid-ws",
        tier: "team",
        billingInterval: "year",
        seatCount: 3,
      },
      now,
    );
    expect(stuckPaid.ok).toBe(true);
    if (!stuckPaid.ok) return;
    await attachCheckoutRef(
      e.env,
      stuckPaid.intent.intentId,
      "u-cron-stuck-paid",
      "bref_stuck_paid",
      now + 31 * 60_000,
      now + 100,
    );
    await db
      .prepare(
        "UPDATE paid_signup_intents SET status = 'paid' WHERE intent_id = ?1",
      )
      .bind(stuckPaid.intent.intentId)
      .run();

    // 3. Intent already in 'provisioning' whose signup just finished ('ready')
    const alreadyProv = await reservePaidSlugHold(
      e.env,
      {
        ownerSub: "u-cron-ready",
        checkoutEmail: "ready-secret@acme.test",
        slug: "cron-ready-ws",
        tier: "solo",
        billingInterval: "month",
        seatCount: 1,
      },
      now,
    );
    expect(alreadyProv.ok).toBe(true);
    if (!alreadyProv.ok) return;
    await attachCheckoutRef(
      e.env,
      alreadyProv.intent.intentId,
      "u-cron-ready",
      "bref_cron_ready",
      now + 31 * 60_000,
      now + 100,
    );
    const alreadyProvIntent = await getPaidIntentForOwner(
      e.env,
      alreadyProv.intent.intentId,
      "u-cron-ready",
    );
    expect(alreadyProvIntent).not.toBeNull();
    if (!alreadyProvIntent) return;
    const fullProv = await fulfillPaidSignupIntent(
      e.env,
      alreadyProvIntent,
      null,
      now + 200,
    );
    expect(fullProv.status).toBe("provisioning");
    const provRow = await getPaidIntentForOwner(
      e.env,
      alreadyProv.intent.intentId,
      "u-cron-ready",
    );
    await db
      .prepare("UPDATE signups SET status = 'ready' WHERE signup_id = ?1")
      .bind(provRow?.jobId)
      .run();

    // Run Worker scheduled handler
    const logs: unknown[][] = [];
    const logSpy = vi.spyOn(console, "log").mockImplementation((...args) => {
      logs.push(args);
    });
    const pending: Promise<unknown>[] = [];
    try {
      worker.scheduled?.(
        {
          scheduledTime: now + 60_000,
          cron: "41 * * * *",
          noRetry: () => {},
        },
        e.env,
        {
          waitUntil: (p: Promise<unknown>) => {
            pending.push(p);
          },
          passThroughOnException: () => {},
          props: {},
        } as unknown as ExecutionContext,
      );
      await Promise.allSettled(pending);
    } finally {
      logSpy.mockRestore();
    }

    expect(
      (await getPaidIntentForOwner(e.env, openPaidId, "u-cron-closed-tab"))
        ?.status,
    ).toBe("provisioning");
    expect(
      (
        await getPaidIntentForOwner(
          e.env,
          stuckPaid.intent.intentId,
          "u-cron-stuck-paid",
        )
      )?.status,
    ).toBe("provisioning");
    expect(
      (
        await getPaidIntentForOwner(
          e.env,
          alreadyProv.intent.intentId,
          "u-cron-ready",
        )
      )?.status,
    ).toBe("ready");

    // 3 workflows total: alreadyProv (before cron) + openPaid + stuckPaid
    expect(e.provisionInstall.created).toHaveLength(3);

    // Direct call on clean state is a no-op
    expect(await reconcilePaidSignups(e.env, now + 120_000)).toEqual({
      fulfilled: 0,
      ready: 0,
    });

    // Zero PII in logs
    expect(logs).toContainEqual([
      "paid_intents_reconciled",
      { fulfilled: 2, ready: 1 },
    ]);
    const serialized = JSON.stringify(logs);
    expect(serialized).not.toContain("closed-tab-secret@acme.test");
    expect(serialized).not.toContain("stuck-paid-secret@acme.test");
    expect(serialized).not.toContain("ready-secret@acme.test");
    expect(serialized).not.toContain("bref_");
  });
});
