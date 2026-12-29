import { beforeEach, describe, expect, it, vi } from "vitest";
import { handle as appHandle } from "../src/app.js";
import type { BillingTiersOfResult, Env } from "../src/env.js";
import { paidMultiWorkspaceEnabled } from "../src/facts.js";
import worker from "../src/index.js";
import {
  attachCheckoutSession,
  everClaimedTrial,
  expireStalePaidIntents,
  getPaidIntentForOwner,
  hasActivePaidSlugHold,
  MAX_TEAM_SEATS,
  PAID_SIGNUP_HOLD_MS,
  releasePaidSlugHold,
  reservePaidSlugHold,
} from "../src/signup/paid-intents.js";
import { signupWorkspacesResponse } from "../src/signup/workspaces.js";
import { call as routeCall } from "./call.js";
import { platformDb } from "./db.js";
import {
  ADMIN_P,
  ctx,
  db,
  fakeEnv,
  insert,
  resetDb,
  SIGNUP,
  seedInstall,
  userP,
} from "./fakes.js";

const NOW = 1_800_000_000_000;

const flagOn = (): NonNullable<Env["PLATFORM_FLAGS"]> => ({
  paidMultiWorkspace: async () => true,
});
const flagOff = (): NonNullable<Env["PLATFORM_FLAGS"]> => ({
  paidMultiWorkspace: async () => false,
});

beforeEach(async () => {
  await platformDb();
  await resetDb();
});

describe("paidMultiWorkspaceEnabled (Quonfig PLATFORM_FLAGS plumbing)", () => {
  it("fails closed when unbound, false, or throwing, and returns true only on exact true", async () => {
    expect(await paidMultiWorkspaceEnabled({})).toBe(false);
    expect(await paidMultiWorkspaceEnabled({ PLATFORM_FLAGS: flagOff() })).toBe(
      false,
    );
    expect(
      await paidMultiWorkspaceEnabled({
        PLATFORM_FLAGS: {
          paidMultiWorkspace: async () => {
            throw new Error("rpc unavailable");
          },
        },
      }),
    ).toBe(false);
    expect(await paidMultiWorkspaceEnabled({ PLATFORM_FLAGS: flagOn() })).toBe(
      true,
    );
  });
});

describe("everClaimedTrial (one_trial_lifetime)", () => {
  it("returns false for empty sub or brand-new user, true for active and freed claims alike", async () => {
    const e = fakeEnv();
    expect(await everClaimedTrial(e.env, "")).toBe(false);
    expect(await everClaimedTrial(e.env, "sub-fresh")).toBe(false);

    await insert("signup_accounts", {
      owner_sub: "sub-active",
      signup_id: "su-active-1",
      created_at: NOW - 10_000,
      freed_at: null,
    });
    expect(await everClaimedTrial(e.env, "sub-active")).toBe(true);

    // Deleting/purging and freeing the 1st trial does NOT reset eligibility.
    await insert("signup_accounts", {
      owner_sub: "sub-freed",
      signup_id: "su-freed-1",
      created_at: NOW - 20_000,
      freed_at: NOW - 5_000,
    });
    expect(await everClaimedTrial(e.env, "sub-freed")).toBe(true);
  });
});

describe("paid signup slug-hold lifecycle (paid_signup_intents)", () => {
  it("reserves valid solo and team intents with 15-minute expiry and validates inputs strictly", async () => {
    const e = fakeEnv();

    const solo = await reservePaidSlugHold(
      e.env,
      {
        ownerSub: "u-solo",
        ownerEmail: "solo@acme.test",
        ownerHd: "acme.test",
        slug: "acme-solo",
        tier: "solo",
        billingInterval: "month",
        seatCount: 1,
      },
      NOW,
    );
    expect(solo.ok).toBe(true);
    if (solo.ok) {
      expect(solo.intent).toMatchObject({
        ownerSub: "u-solo",
        ownerEmail: "solo@acme.test",
        ownerHd: "acme.test",
        slug: "acme-solo",
        tier: "solo",
        billingInterval: "month",
        seatCount: 1,
        status: "pending_checkout",
        stripeCheckoutSessionId: null,
        expiresAt: NOW + PAID_SIGNUP_HOLD_MS,
        createdAt: NOW,
        updatedAt: NOW,
      });
      expect(
        await getPaidIntentForOwner(e.env, solo.intent.intentId, "u-solo"),
      ).toEqual(solo.intent);
      expect(
        await getPaidIntentForOwner(e.env, solo.intent.intentId, "other-user"),
      ).toBeNull();
    }

    const team = await reservePaidSlugHold(
      e.env,
      {
        ownerSub: "u-team",
        ownerEmail: "team@acme.test",
        slug: "acme-team",
        tier: "team",
        billingInterval: "year",
        seatCount: MAX_TEAM_SEATS,
      },
      NOW,
    );
    expect(team.ok).toBe(true);
    if (team.ok) {
      expect(team.intent.tier).toBe("team");
      expect(team.intent.billingInterval).toBe("year");
      expect(team.intent.seatCount).toBe(MAX_TEAM_SEATS);
    }

    // Invalid inputs all fail with invalid_input.
    const badInputs = [
      { tier: "solo", billingInterval: "month", seatCount: 2 },
      { tier: "solo", billingInterval: "month", seatCount: 0 },
      { tier: "team", billingInterval: "month", seatCount: 0 },
      { tier: "team", billingInterval: "month", seatCount: MAX_TEAM_SEATS + 1 },
      { tier: "team", billingInterval: "month", seatCount: 2.5 },
      { tier: "business", billingInterval: "month", seatCount: 1 },
      { tier: "solo", billingInterval: "week", seatCount: 1 },
      { slug: "BadSlug", tier: "solo", billingInterval: "month", seatCount: 1 },
      { slug: "admin", tier: "solo", billingInterval: "month", seatCount: 1 },
      { slug: "rl-test", tier: "solo", billingInterval: "month", seatCount: 1 },
      { ownerSub: "", tier: "solo", billingInterval: "month", seatCount: 1 },
      { ownerEmail: "", tier: "solo", billingInterval: "month", seatCount: 1 },
    ];
    for (const bad of badInputs) {
      const r = await reservePaidSlugHold(
        e.env,
        {
          ownerSub: "u-bad",
          ownerEmail: "bad@acme.test",
          slug: "valid-slug",
          ...bad,
        },
        NOW,
      );
      expect(r, JSON.stringify(bad)).toEqual({
        ok: false,
        reason: "invalid_input",
      });
    }
  });

  it("blocks duplicate active holds and existing installs, but expires stale holds inline", async () => {
    const e = fakeEnv();
    await seedInstall({ slug: "already-live" });
    expect(
      await reservePaidSlugHold(
        e.env,
        {
          ownerSub: "u1",
          ownerEmail: "u1@acme.test",
          slug: "already-live",
          tier: "solo",
          billingInterval: "month",
          seatCount: 1,
        },
        NOW,
      ),
    ).toEqual({ ok: false, reason: "slug_taken" });

    const first = await reservePaidSlugHold(
      e.env,
      {
        ownerSub: "u1",
        ownerEmail: "u1@acme.test",
        slug: "hot-slug",
        tier: "solo",
        billingInterval: "month",
        seatCount: 1,
      },
      NOW,
    );
    expect(first.ok).toBe(true);
    expect(await hasActivePaidSlugHold(e.env, "hot-slug", NOW + 1_000)).toBe(
      true,
    );

    // Concurrent/second reservation while unexpired fails with slug_taken.
    expect(
      await reservePaidSlugHold(
        e.env,
        {
          ownerSub: "u2",
          ownerEmail: "u2@acme.test",
          slug: "hot-slug",
          tier: "team",
          billingInterval: "year",
          seatCount: 5,
        },
        NOW + 1_000,
      ),
    ).toEqual({ ok: false, reason: "slug_taken" });

    // Once expires_at <= now, hasActivePaidSlugHold is false and a new
    // reservation succeeds by expiring the stale hold inline.
    const afterExpiry = NOW + PAID_SIGNUP_HOLD_MS;
    expect(await hasActivePaidSlugHold(e.env, "hot-slug", afterExpiry)).toBe(
      false,
    );
    const second = await reservePaidSlugHold(
      e.env,
      {
        ownerSub: "u2",
        ownerEmail: "u2@acme.test",
        slug: "hot-slug",
        tier: "team",
        billingInterval: "year",
        seatCount: 5,
      },
      afterExpiry,
    );
    expect(second.ok).toBe(true);
    if (first.ok) {
      expect(
        (await getPaidIntentForOwner(e.env, first.intent.intentId, "u1"))
          ?.status,
      ).toBe("expired");
    }
  });

  it("attaches checkout session once, enforces uniqueness, and releases only unpaid holds", async () => {
    const e = fakeEnv();
    const r1 = await reservePaidSlugHold(
      e.env,
      {
        ownerSub: "u1",
        ownerEmail: "u1@acme.test",
        slug: "checkout-one",
        tier: "solo",
        billingInterval: "month",
        seatCount: 1,
      },
      NOW,
    );
    const r2 = await reservePaidSlugHold(
      e.env,
      {
        ownerSub: "u2",
        ownerEmail: "u2@acme.test",
        slug: "checkout-two",
        tier: "team",
        billingInterval: "month",
        seatCount: 3,
      },
      NOW,
    );
    expect(r1.ok && r2.ok).toBe(true);
    if (!r1.ok || !r2.ok) return;

    // Wrong owner cannot attach session.
    expect(
      await attachCheckoutSession(
        e.env,
        r1.intent.intentId,
        "u2",
        "cs_test_1",
        NOW + 100,
      ),
    ).toEqual({ ok: false, reason: "not_found" });

    // Owner attaches checkout session cleanly.
    const attached = await attachCheckoutSession(
      e.env,
      r1.intent.intentId,
      "u1",
      "cs_test_1",
      NOW + 100,
    );
    expect(attached.ok).toBe(true);
    if (attached.ok) {
      expect(attached.intent.status).toBe("checkout_open");
      expect(attached.intent.stripeCheckoutSessionId).toBe("cs_test_1");
    }

    // Re-attaching the same intent fails (already checkout_open).
    expect(
      await attachCheckoutSession(
        e.env,
        r1.intent.intentId,
        "u1",
        "cs_test_other",
        NOW + 200,
      ),
    ).toEqual({ ok: false, reason: "not_found" });

    // Re-using the same Stripe checkout session ID on another intent conflicts.
    expect(
      await attachCheckoutSession(
        e.env,
        r2.intent.intentId,
        "u2",
        "cs_test_1",
        NOW + 200,
      ),
    ).toEqual({ ok: false, reason: "session_conflict" });

    // Wrong owner cannot release; owner can release and free the slug.
    expect(
      await releasePaidSlugHold(
        e.env,
        r1.intent.intentId,
        "u2",
        "cancelled",
        NOW + 300,
      ),
    ).toBe(false);
    expect(
      await releasePaidSlugHold(
        e.env,
        r1.intent.intentId,
        "u1",
        "cancelled",
        NOW + 300,
      ),
    ).toBe(true);
    expect(await hasActivePaidSlugHold(e.env, "checkout-one", NOW + 300)).toBe(
      false,
    );

    // Paid / provisioning intents CANNOT be released and stay held past expires_at.
    await db
      .prepare(
        "UPDATE paid_signup_intents SET status = 'paid' WHERE intent_id = ?1",
      )
      .bind(r2.intent.intentId)
      .run();
    expect(
      await releasePaidSlugHold(
        e.env,
        r2.intent.intentId,
        "u2",
        "cancelled",
        NOW + 400,
      ),
    ).toBe(false);
    expect(
      await hasActivePaidSlugHold(
        e.env,
        "checkout-two",
        NOW + PAID_SIGNUP_HOLD_MS + 60_000,
      ),
    ).toBe(true);
  });

  it("expireStalePaidIntents and hourly scheduled handler sweep only expired unpaid holds without logging PII", async () => {
    const e = fakeEnv();
    const expired1 = await reservePaidSlugHold(
      e.env,
      {
        ownerSub: "u-exp1",
        ownerEmail: "secret-user-1@acme.test",
        slug: "exp-one",
        tier: "solo",
        billingInterval: "month",
        seatCount: 1,
      },
      NOW,
    );
    const expired2 = await reservePaidSlugHold(
      e.env,
      {
        ownerSub: "u-exp2",
        ownerEmail: "secret-user-2@acme.test",
        slug: "exp-two",
        tier: "team",
        billingInterval: "month",
        seatCount: 2,
      },
      NOW,
    );
    const active = await reservePaidSlugHold(
      e.env,
      {
        ownerSub: "u-live",
        ownerEmail: "secret-live@acme.test",
        slug: "still-live",
        tier: "solo",
        billingInterval: "year",
        seatCount: 1,
      },
      NOW + 10 * 60_000,
    );
    const paid = await reservePaidSlugHold(
      e.env,
      {
        ownerSub: "u-paid",
        ownerEmail: "secret-paid@acme.test",
        slug: "already-paid",
        tier: "solo",
        billingInterval: "month",
        seatCount: 1,
      },
      NOW,
    );
    expect(expired1.ok && expired2.ok && active.ok && paid.ok).toBe(true);
    if (!expired1.ok || !expired2.ok || !active.ok || !paid.ok) return;

    await attachCheckoutSession(
      e.env,
      expired2.intent.intentId,
      "u-exp2",
      "cs_exp_2",
      NOW + 1_000,
    );
    await db
      .prepare(
        "UPDATE paid_signup_intents SET status = 'paid' WHERE intent_id = ?1",
      )
      .bind(paid.intent.intentId)
      .run();

    // Direct call expires 2 rows (pending_checkout + checkout_open), leaves live + paid.
    const sweepTime = NOW + PAID_SIGNUP_HOLD_MS + 1_000;
    expect(await expireStalePaidIntents(e.env, sweepTime)).toBe(2);
    expect(
      (await getPaidIntentForOwner(e.env, expired1.intent.intentId, "u-exp1"))
        ?.status,
    ).toBe("expired");
    expect(
      (await getPaidIntentForOwner(e.env, expired2.intent.intentId, "u-exp2"))
        ?.status,
    ).toBe("expired");
    expect(
      (await getPaidIntentForOwner(e.env, active.intent.intentId, "u-live"))
        ?.status,
    ).toBe("pending_checkout");
    expect(
      (await getPaidIntentForOwner(e.env, paid.intent.intentId, "u-paid"))
        ?.status,
    ).toBe("paid");

    // Re-seed one more stale intent and invoke the Worker's scheduled handler.
    const cronExpired = await reservePaidSlugHold(
      e.env,
      {
        ownerSub: "u-cron",
        ownerEmail: "cron-pii@acme.test",
        slug: "cron-exp",
        tier: "solo",
        billingInterval: "month",
        seatCount: 1,
      },
      NOW,
    );
    expect(cronExpired.ok).toBe(true);
    const logs: unknown[][] = [];
    const logSpy = vi.spyOn(console, "log").mockImplementation((...args) => {
      logs.push(args);
    });
    const pending: Promise<unknown>[] = [];
    try {
      worker.scheduled?.(
        {
          scheduledTime: NOW + PAID_SIGNUP_HOLD_MS + 5_000,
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
    if (cronExpired.ok) {
      expect(
        (
          await getPaidIntentForOwner(
            e.env,
            cronExpired.intent.intentId,
            "u-cron",
          )
        )?.status,
      ).toBe("expired");
    }
    expect(logs).toContainEqual(["paid_intents_expired", { expired: 1 }]);
    expect(JSON.stringify(logs)).not.toContain("cron-pii@acme.test");
    expect(JSON.stringify(logs)).not.toContain("u-cron");
    expect(JSON.stringify(logs)).not.toContain("cron-exp");
  });
});

describe("R18 slug check (GET /api/v1/slugs/:slug) flag-gated paid hold visibility", () => {
  it("ignores paid_signup_intents when signup.multi_workspace_paid is OFF", async () => {
    const e = fakeEnv({ PLATFORM_FLAGS: flagOff() });
    const now = Date.now();
    await reservePaidSlugHold(
      e.env,
      {
        ownerSub: "u-holder",
        ownerEmail: "holder@acme.test",
        slug: "held-off",
        tier: "solo",
        billingInterval: "month",
        seatCount: 1,
      },
      now,
    );

    const res = await routeCall(e, userP("u-other", "other@acme.test"), "R18", {
      params: { slug: "held-off" },
    });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ slug: "held-off", status: "ok" });

    // Also unbound PLATFORM_FLAGS fails closed.
    const unbound = fakeEnv();
    const res2 = await routeCall(
      unbound,
      userP("u-other", "other@acme.test"),
      "R18",
      { params: { slug: "held-off" } },
    );
    expect(res2.body).toEqual({ slug: "held-off", status: "ok" });
  });

  it("returns exact taken status without leaking holder PII when signup.multi_workspace_paid is ON", async () => {
    const e = fakeEnv({ PLATFORM_FLAGS: flagOn() });
    const now = Date.now();
    const held = await reservePaidSlugHold(
      e.env,
      {
        ownerSub: "u-secret-holder",
        ownerEmail: "secret-holder@acme.test",
        slug: "held-on",
        tier: "team",
        billingInterval: "year",
        seatCount: 5,
      },
      now,
    );
    expect(held.ok).toBe(true);

    const r = await routeCall(e, userP("u-other", "other@acme.test"), "R18", {
      params: { slug: "held-on" },
    });
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ slug: "held-on", status: "taken" });
    expect(JSON.stringify(r.body)).not.toContain("secret-holder");
    expect(JSON.stringify(r.body)).not.toContain("intent");

    // Admin check also sees taken when flag is ON.
    const adminRes = await routeCall(e, ADMIN_P, "R18", {
      params: { slug: "held-on" },
    });
    expect(adminRes.body).toEqual({ slug: "held-on", status: "taken" });

    // Once released, slug returns ok immediately.
    if (held.ok) {
      await releasePaidSlugHold(
        e.env,
        held.intent.intentId,
        "u-secret-holder",
        "cancelled",
        now + 1_000,
      );
    }
    const afterRelease = await routeCall(
      e,
      userP("u-other", "other@acme.test"),
      "R18",
      { params: { slug: "held-on" } },
    );
    expect(afterRelease.body).toEqual({ slug: "held-on", status: "ok" });

    // An already-expired hold does NOT block R18 even before cron runs.
    await insert("paid_signup_intents", {
      intent_id: "01JEXPIRED0000000000000001",
      owner_sub: "u-old",
      owner_email: "old@acme.test",
      owner_hd: null,
      slug: "expired-hold",
      tier: "solo",
      billing_interval: "month",
      seat_count: 1,
      stripe_checkout_session_id: null,
      status: "pending_checkout",
      expires_at: now - 1_000,
      install_id: null,
      job_id: null,
      card_fingerprint_hash: null,
      created_at: now - PAID_SIGNUP_HOLD_MS - 1_000,
      updated_at: now - PAID_SIGNUP_HOLD_MS - 1_000,
    });
    const expRes = await routeCall(
      e,
      userP("u-other", "other@acme.test"),
      "R18",
      { params: { slug: "expired-hold" } },
    );
    expect(expRes.body).toEqual({ slug: "expired-hold", status: "ok" });

    // A paid hold stays taken even past expires_at.
    await insert("paid_signup_intents", {
      intent_id: "01JPAID0000000000000000001",
      owner_sub: "u-paid",
      owner_email: "paid@acme.test",
      owner_hd: null,
      slug: "paid-hold",
      tier: "solo",
      billing_interval: "month",
      seat_count: 1,
      stripe_checkout_session_id: "cs_paid_1",
      status: "paid",
      expires_at: now - 60_000,
      install_id: null,
      job_id: null,
      card_fingerprint_hash: null,
      created_at: now - 120_000,
      updated_at: now - 60_000,
    });
    const paidRes = await routeCall(
      e,
      userP("u-other", "other@acme.test"),
      "R18",
      { params: { slug: "paid-hold" } },
    );
    expect(paidRes.body).toEqual({ slug: "paid-hold", status: "taken" });
  });
});

describe("GET /api/v1/signup/workspaces flag-gated response", () => {
  it("keeps 404 gate when SIGNUP_WORKSPACE_CHOOSER is off even if signup.multi_workspace_paid is ON", async () => {
    const e = fakeEnv({
      SIGNUPS_ENABLED: "true",
      SIGNUP_WORKSPACE_CHOOSER: "0",
      PLATFORM_FLAGS: flagOn(),
    });
    const r = await appHandle(
      new Request(`${SIGNUP}/api/v1/signup/workspaces`, {
        headers: { "cf-connecting-ip": "192.0.2.42" },
      }),
      e.env,
      ctx(),
    );
    expect(r.status).toBe(404);
  });

  it("preserves exact { workspaces, canCreate } shape and skips BILLING when flag is OFF", async () => {
    const tiersOf = vi.fn(
      async (): Promise<BillingTiersOfResult> => ({
        ok: true,
        tiers: {},
      }),
    );
    const e = fakeEnv({
      OA_ENV: "prod",
      SIGNUPS_ENABLED: "true",
      SIGNUP_WORKSPACE_CHOOSER: "1",
      PLATFORM_FLAGS: flagOff(),
      BILLING: {
        tiersOf,
        setTier: async () => ({ ok: false, error: "unavailable" }),
      },
    });
    const ws = await seedInstall({ slug: "off-ws", ownerSub: "u-off" });
    await insert("signup_accounts", {
      owner_sub: "u-off",
      signup_id: "su-off-1",
      created_at: NOW - 1_000,
    });

    const res = await signupWorkspacesResponse(e.env, userP("u-off"));
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual(["canCreate", "workspaces"]);
    expect(body.canCreate).toBe(false);
    expect(body.workspaces).toEqual([
      {
        installId: ws.id,
        name: "Off Ws",
        slug: "off-ws",
        host: "off-ws.hosted.test",
        status: "active",
        owned: true,
      },
    ]);
    expect(tiersOf).not.toHaveBeenCalled();
  });

  it("returns trialEligible, ownedCount, unlimited canCreate, and billing tier when flag is ON", async () => {
    const ws1 = await seedInstall({
      slug: "alpha-one",
      ownerSub: "u-multi",
      lifecycle: { tier: "trial" },
    });
    const ws2 = await seedInstall({
      slug: "beta-two",
      ownerSub: "u-multi",
      lifecycle: { tier: "team" },
    });
    const tiersOf = vi.fn(
      async (ids: string[]): Promise<BillingTiersOfResult> => ({
        ok: true,
        tiers: Object.fromEntries(
          ids.map((id) => [
            id,
            id === ws1.id
              ? { tier: "solo", status: "active" }
              : { tier: "team", status: "active" },
          ]),
        ),
      }),
    );

    const e = fakeEnv({
      OA_ENV: "prod",
      SIGNUPS_ENABLED: "true",
      SIGNUP_WORKSPACE_CHOOSER: "1",
      PLATFORM_FLAGS: flagOn(),
      BILLING: {
        tiersOf,
        setTier: async () => ({ ok: false, error: "unavailable" }),
      },
    });

    // Brand-new admitted user: trialEligible = true, canCreate = true, ownedCount = 0.
    const freshBody = (await (
      await signupWorkspacesResponse(e.env, userP("u-fresh"))
    ).json()) as {
      workspaces: unknown[];
      canCreate: boolean;
      trialEligible: boolean;
      ownedCount: number;
    };
    expect(freshBody).toEqual({
      workspaces: [],
      canCreate: true,
      trialEligible: true,
      ownedCount: 0,
    });

    // Existing owner with active claim + 2 owned workspaces (even in prod!):
    // canCreate = true (unlimited paid workspaces), trialEligible = false, ownedCount = 2, tiers enriched once.
    await insert("signup_accounts", {
      owner_sub: "u-multi",
      signup_id: "su-multi-1",
      created_at: NOW - 10_000,
    });
    const multiBody = (await (
      await signupWorkspacesResponse(e.env, userP("u-multi"))
    ).json()) as {
      workspaces: Array<{
        installId: string;
        slug: string;
        tier?: string | null;
      }>;
      canCreate: boolean;
      trialEligible: boolean;
      ownedCount: number;
    };
    expect(multiBody.canCreate).toBe(true);
    expect(multiBody.trialEligible).toBe(false);
    expect(multiBody.ownedCount).toBe(2);
    expect(multiBody.workspaces.map((w) => [w.slug, w.tier])).toEqual([
      ["alpha-one", "solo"],
      ["beta-two", "team"],
    ]);
    expect(tiersOf).toHaveBeenCalledTimes(1);
    expect(tiersOf).toHaveBeenCalledWith([ws1.id, ws2.id]);

    // User whose 1st trial was deleted/freed: trialEligible stays FALSE (one_trial_lifetime!),
    // canCreate is still TRUE (can create paid workspace), ownedCount = 0.
    await insert("signup_accounts", {
      owner_sub: "u-purged",
      signup_id: "su-purged-1",
      created_at: NOW - 20_000,
      freed_at: NOW - 5_000,
    });
    const purgedBody = (await (
      await signupWorkspacesResponse(e.env, userP("u-purged"))
    ).json()) as {
      canCreate: boolean;
      trialEligible: boolean;
      ownedCount: number;
    };
    expect(purgedBody).toMatchObject({
      canCreate: true,
      trialEligible: false,
      ownedCount: 0,
    });
  });

  it("falls back cleanly to tier: null when BILLING is unbound, returns ok: false, or throws", async () => {
    const ws = await seedInstall({ slug: "graceful-ws", ownerSub: "u-grace" });

    const billingCases: Array<Env["BILLING"]> = [
      undefined,
      {
        tiersOf: async (): Promise<BillingTiersOfResult> => ({
          ok: false,
          error: "unavailable",
        }),
        setTier: async () => ({ ok: false, error: "unavailable" }),
      },
      {
        tiersOf: async (): Promise<BillingTiersOfResult> => {
          throw new Error("billing down");
        },
        setTier: async () => ({ ok: false, error: "unavailable" }),
      },
    ];
    for (const billing of billingCases) {
      const e = fakeEnv({
        OA_ENV: "prod",
        SIGNUPS_ENABLED: "true",
        SIGNUP_WORKSPACE_CHOOSER: "1",
        PLATFORM_FLAGS: flagOn(),
        BILLING: billing,
      });
      const res = await signupWorkspacesResponse(e.env, userP("u-grace"));
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        workspaces: Array<{ installId: string; tier: string | null }>;
        canCreate: boolean;
        trialEligible: boolean;
        ownedCount: number;
      };
      expect(body.canCreate).toBe(true);
      expect(body.trialEligible).toBe(true);
      expect(body.ownedCount).toBe(1);
      expect(body.workspaces).toHaveLength(1);
      expect(body.workspaces[0]?.installId).toBe(ws.id);
      expect(body.workspaces[0]?.tier).toBeNull();
    }
  });

  it("preserves redline P29 for rl-test-* users and admission gates even when flag is ON", async () => {
    const e = fakeEnv({
      OA_ENV: "staging",
      SIGNUPS_ENABLED: "true",
      SIGNUP_WORKSPACE_CHOOSER: "1",
      PLATFORM_FLAGS: flagOn(),
    });
    await insert("signup_accounts", {
      owner_sub: "rl-test-p29",
      signup_id: "su-p29-1",
      created_at: NOW - 5_000,
    });
    const testUserBody = (await (
      await signupWorkspacesResponse(
        e.env,
        userP("rl-test-p29", "p29@test.open-artifacts-staging.app"),
      )
    ).json()) as {
      canCreate: boolean;
      trialEligible: boolean;
      ownedCount: number;
    };
    expect(testUserBody.canCreate).toBe(false);
    expect(testUserBody.trialEligible).toBe(false);
    expect(testUserBody.ownedCount).toBe(0);

    // Unadmitted user in invite mode still gets canCreate: false.
    const inviteEnv = fakeEnv({
      OA_ENV: "prod",
      SIGNUPS_ENABLED: "invite",
      SIGNUP_WORKSPACE_CHOOSER: "1",
      PLATFORM_FLAGS: flagOn(),
    });
    const uninvitedBody = (await (
      await signupWorkspacesResponse(
        inviteEnv.env,
        userP("u-uninvited", "stranger@acme.test"),
      )
    ).json()) as {
      canCreate: boolean;
      trialEligible: boolean;
      ownedCount: number;
    };
    expect(uninvitedBody.canCreate).toBe(false);
    expect(uninvitedBody.trialEligible).toBe(true);
    expect(uninvitedBody.ownedCount).toBe(0);
  });
});
