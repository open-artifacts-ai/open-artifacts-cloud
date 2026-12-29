import { memberStoreHash } from "@oa/provision/member-hash";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { handle as appHandle } from "../src/app.js";
import type {
  BillingPaidSignupStatusResult,
  BillingTiersOfResult,
  Env,
} from "../src/env.js";
import { errorResponse } from "../src/errors.js";
import { paidMultiWorkspaceEnabled } from "../src/facts.js";
import worker from "../src/index.js";
import {
  SLUG_REUSE_COOLDOWN_MS,
  SLUG_UNMAP_SETTLE_MS,
} from "../src/routes/reads.js";
import {
  attachCheckoutRef,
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
  jobId,
  requestId,
  resetDb,
  SIGNUP,
  seedFailedCreate,
  seedInstall,
  seedJob,
  userP,
} from "./fakes.js";

const NOW = 1_800_000_000_000;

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

const billingWithStatus = (
  getPaidSignupStatus: NonNullable<
    NonNullable<Env["BILLING"]>["getPaidSignupStatus"]
  >,
): NonNullable<Env["BILLING"]> => ({
  setTier: async () => ({ ok: false, error: "unavailable" }),
  getPaidSignupStatus,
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
  it("reserves valid solo and team intents with 35-minute expiry and validates inputs strictly", async () => {
    expect(PAID_SIGNUP_HOLD_MS).toBe(35 * 60_000);
    const e = fakeEnv();

    const solo = await reservePaidSlugHold(
      e.env,
      {
        ownerSub: "u-solo",
        checkoutEmail: "solo@acme.test",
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
        checkoutEmail: "solo@acme.test",
        ownerHd: "acme.test",
        slug: "acme-solo",
        tier: "solo",
        billingInterval: "month",
        seatCount: 1,
        status: "pending_checkout",
        billingRef: null,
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
        checkoutEmail: "team@acme.test",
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
      {
        checkoutEmail: "",
        tier: "solo",
        billingInterval: "month",
        seatCount: 1,
      },
    ];
    for (const bad of badInputs) {
      const r = await reservePaidSlugHold(
        e.env,
        {
          ownerSub: "u-bad",
          checkoutEmail: "bad@acme.test",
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
          checkoutEmail: "u1@acme.test",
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
        checkoutEmail: "u1@acme.test",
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
          checkoutEmail: "u2@acme.test",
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
        checkoutEmail: "u2@acme.test",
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
        checkoutEmail: "u1@acme.test",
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
        checkoutEmail: "u2@acme.test",
        slug: "checkout-two",
        tier: "team",
        billingInterval: "month",
        seatCount: 3,
      },
      NOW,
    );
    expect(r1.ok && r2.ok).toBe(true);
    if (!r1.ok || !r2.ok) return;

    // Wrong owner cannot attach billing ref.
    const stripeExpiry31m = NOW + 31 * 60_000;
    const extendedExpiry40m = NOW + 40 * 60_000;
    expect(
      await attachCheckoutRef(
        e.env,
        r1.intent.intentId,
        "u2",
        "bref_test_1",
        stripeExpiry31m,
        NOW + 100,
      ),
    ).toEqual({ ok: false, reason: "not_found" });

    // Invalid billingExpiresAt (<= now) is refused with invalid_input.
    expect(
      await attachCheckoutRef(
        e.env,
        r1.intent.intentId,
        "u1",
        "bref_test_1",
        NOW + 100,
        NOW + 100,
      ),
    ).toEqual({ ok: false, reason: "invalid_input" });

    // Owner attaches opaque billingRef; expires_at keeps MAX(expires_at, billingExpiresAt)
    // (35m hold does not shrink to 31m Stripe expiry).
    const attached = await attachCheckoutRef(
      e.env,
      r1.intent.intentId,
      "u1",
      "bref_test_1",
      stripeExpiry31m,
      NOW + 100,
    );
    expect(attached.ok).toBe(true);
    if (attached.ok) {
      expect(attached.intent.status).toBe("checkout_open");
      expect(attached.intent.billingRef).toBe("bref_test_1");
      expect(attached.intent.expiresAt).toBe(NOW + PAID_SIGNUP_HOLD_MS);
    }

    // Re-attaching the same intent fails (already checkout_open).
    expect(
      await attachCheckoutRef(
        e.env,
        r1.intent.intentId,
        "u1",
        "bref_test_other",
        stripeExpiry31m,
        NOW + 200,
      ),
    ).toEqual({ ok: false, reason: "not_found" });

    // Re-using the same opaque billingRef on another intent conflicts.
    expect(
      await attachCheckoutRef(
        e.env,
        r2.intent.intentId,
        "u2",
        "bref_test_1",
        extendedExpiry40m,
        NOW + 200,
      ),
    ).toEqual({ ok: false, reason: "ref_conflict" });

    // When billingExpiresAt > existing expires_at, MAX extends expires_at to cover Billing.
    const extended = await attachCheckoutRef(
      e.env,
      r2.intent.intentId,
      "u2",
      "bref_test_2",
      extendedExpiry40m,
      NOW + 200,
    );
    expect(extended.ok).toBe(true);
    if (extended.ok) {
      expect(extended.intent.billingRef).toBe("bref_test_2");
      expect(extended.intent.expiresAt).toBe(extendedExpiry40m);
    }

    // Wrong owner cannot release; unattached pending_checkout can release directly without Billing.
    const rPending = await reservePaidSlugHold(
      e.env,
      {
        ownerSub: "u-pending",
        checkoutEmail: "pending@acme.test",
        slug: "pending-release",
        tier: "solo",
        billingInterval: "month",
        seatCount: 1,
      },
      NOW,
    );
    expect(rPending.ok).toBe(true);
    if (!rPending.ok) return;
    expect(
      await releasePaidSlugHold(
        e.env,
        rPending.intent.intentId,
        "u-other",
        "cancelled",
        NOW + 250,
      ),
    ).toEqual({ ok: false, reason: "not_found" });
    expect(
      await releasePaidSlugHold(
        e.env,
        rPending.intent.intentId,
        "u-pending",
        "cancelled",
        NOW + 250,
      ),
    ).toEqual({ ok: true, status: "cancelled" });
    expect(
      await hasActivePaidSlugHold(e.env, "pending-release", NOW + 250),
    ).toBe(false);

    // Linked checkout_open refuses release when Billing is unbound, non-terminal, or wrong owner.
    expect(
      await releasePaidSlugHold(
        e.env,
        r1.intent.intentId,
        "u2",
        "cancelled",
        NOW + 300,
      ),
    ).toEqual({ ok: false, reason: "not_found" });
    expect(
      await releasePaidSlugHold(
        e.env,
        r1.intent.intentId,
        "u1",
        "cancelled",
        NOW + 300,
      ),
    ).toEqual({ ok: false, reason: "checkout_still_active" });
    expect(await hasActivePaidSlugHold(e.env, "checkout-one", NOW + 300)).toBe(
      true,
    );

    // Once Billing positively confirms terminal cancellation via reconcile, release succeeds.
    const getStatusCancel = vi.fn(
      async (): Promise<BillingPaidSignupStatusResult> => ({
        ok: true,
        status: "cancelled",
        terminal: true,
      }),
    );
    const billingCancelEnv = fakeEnv({
      BILLING: billingWithStatus(getStatusCancel),
    });
    expect(
      await releasePaidSlugHold(
        billingCancelEnv.env,
        r1.intent.intentId,
        "u1",
        "cancelled",
        NOW + 300,
      ),
    ).toEqual({ ok: true, status: "cancelled" });
    expect(getStatusCancel).toHaveBeenCalledWith(r1.intent.intentId, {
      reconcile: true,
    });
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
        billingCancelEnv.env,
        r2.intent.intentId,
        "u2",
        "cancelled",
        NOW + 400,
      ),
    ).toEqual({ ok: false, reason: "not_found" });
    expect(
      await hasActivePaidSlugHold(
        e.env,
        "checkout-two",
        extendedExpiry40m + 60_000,
      ),
    ).toBe(true);
  });

  it("keeps linked checkout_open holds exclusive past expires_at until Billing positively confirms a terminal outcome", async () => {
    const start = Date.now() - (PAID_SIGNUP_HOLD_MS + 60_000); // now is start + 36m
    const at35mPlus1ms = start + PAID_SIGNUP_HOLD_MS + 1;
    const at36m = start + PAID_SIGNUP_HOLD_MS + 60_000;
    const base = fakeEnv({
      OA_ENV: "prod",
      SIGNUPS_ENABLED: "true",
      PLATFORM_FLAGS: flagOn(),
    });

    const reserved = await reservePaidSlugHold(
      base.env,
      {
        ownerSub: "u-linked",
        checkoutEmail: "linked@acme.test",
        slug: "linked-exclusive",
        tier: "team",
        billingInterval: "month",
        seatCount: 4,
      },
      start,
    );
    expect(reserved.ok).toBe(true);
    if (!reserved.ok) return;

    // Attach 31m Stripe Checkout ref; hold expires_at remains start + 35m.
    const attached = await attachCheckoutRef(
      base.env,
      reserved.intent.intentId,
      "u-linked",
      "bref_linked_exclusive",
      start + 31 * 60_000,
      start + 1_000,
    );
    expect(attached.ok).toBe(true);
    if (!attached.ok) return;
    expect(attached.intent.expiresAt).toBe(start + PAID_SIGNUP_HOLD_MS);

    const failedOnSlug = await seedFailedCreate({
      slug: "linked-exclusive",
      ownerSub: "u-r12-linked",
    });

    // At +35m+1ms and +36m: unbound, payment_pending, checkout_open, paid, ok:false, throwing
    // MUST all keep checkout_open exclusive across every surface.
    const nonTerminalBillings: Array<Env["BILLING"]> = [
      undefined,
      billingWithStatus(async () => ({ ok: true, status: "payment_pending" })),
      billingWithStatus(async () => ({ ok: true, status: "checkout_open" })),
      billingWithStatus(async () => ({ ok: true, status: "paid" })),
      billingWithStatus(async () => ({ ok: true, status: "bound" })),
      billingWithStatus(async () => ({
        ok: true,
        status: "expired",
        terminal: false,
      })),
      billingWithStatus(async () => ({ ok: false, error: "unavailable" })),
      billingWithStatus(async () => {
        throw new Error("billing rpc down");
      }),
    ];

    for (const [idx, billing] of nonTerminalBillings.entries()) {
      const envCase = fakeEnv({
        OA_ENV: "prod",
        SIGNUPS_ENABLED: "true",
        PLATFORM_FLAGS: flagOn(),
        BILLING: billing,
      });

      expect(
        await hasActivePaidSlugHold(
          envCase.env,
          "linked-exclusive",
          at35mPlus1ms,
        ),
      ).toBe(true);
      expect(
        await hasActivePaidSlugHold(envCase.env, "linked-exclusive", at36m),
      ).toBe(true);

      expect(await expireStalePaidIntents(envCase.env, at35mPlus1ms)).toBe(0);
      expect(await expireStalePaidIntents(envCase.env, at36m)).toBe(0);

      expect(
        await reservePaidSlugHold(
          envCase.env,
          {
            ownerSub: "u-other",
            checkoutEmail: "other@acme.test",
            slug: "linked-exclusive",
            tier: "solo",
            billingInterval: "month",
            seatCount: 1,
          },
          at36m,
        ),
      ).toEqual({ ok: false, reason: "slug_taken" });

      expect(
        await releasePaidSlugHold(
          envCase.env,
          reserved.intent.intentId,
          "u-linked",
          "cancelled",
          at36m,
        ),
      ).toEqual({ ok: false, reason: "checkout_still_active" });

      const r18 = await routeCall(
        envCase,
        userP("u-other", "other@acme.test"),
        "R18",
        { params: { slug: "linked-exclusive" } },
      );
      expect(r18.body).toEqual({ slug: "linked-exclusive", status: "taken" });

      const r4 = await routeCall(
        envCase,
        selfServeUser(`u-r4-other-${idx}`),
        "R4",
        { body: r4SelfServeBody("linked-exclusive") },
        r4Surface(`192.0.2.${200 + idx}`),
      );
      expect(r4.status).toBe(409);
      expect(r4.code).toBe("slug_taken");

      const r12 = await routeCall(envCase, ADMIN_P, "R12", {
        params: { id: failedOnSlug.id },
        body: { requestId: requestId() },
      });
      expect(r12.status).toBe(409);
      expect(r12.code).toBe("slug_taken");

      expect(
        (
          await getPaidIntentForOwner(
            envCase.env,
            reserved.intent.intentId,
            "u-linked",
          )
        )?.status,
      ).toBe("checkout_open");
    }

    // When Billing positively confirms "expired" via reconcile, expireStalePaidIntents
    // transitions the row to 'expired' and another owner can reserve the slug.
    const getStatusExpired = vi.fn(
      async (): Promise<BillingPaidSignupStatusResult> => ({
        ok: true,
        status: "expired",
        terminal: true,
      }),
    );
    const expiredEnv = fakeEnv({
      BILLING: billingWithStatus(getStatusExpired),
    });
    expect(await expireStalePaidIntents(expiredEnv.env, at36m)).toBe(1);
    expect(getStatusExpired).toHaveBeenCalledWith(reserved.intent.intentId, {
      reconcile: true,
    });
    expect(
      (
        await getPaidIntentForOwner(
          expiredEnv.env,
          reserved.intent.intentId,
          "u-linked",
        )
      )?.status,
    ).toBe("expired");
    expect(
      await hasActivePaidSlugHold(expiredEnv.env, "linked-exclusive", at36m),
    ).toBe(false);

    // Another owner can now reserve the slug and later release on delayed async payment failure ("failed").
    const nextOwner = await reservePaidSlugHold(
      expiredEnv.env,
      {
        ownerSub: "u-next-owner",
        checkoutEmail: "next@acme.test",
        slug: "linked-exclusive",
        tier: "solo",
        billingInterval: "year",
        seatCount: 1,
      },
      at36m,
    );
    expect(nextOwner.ok).toBe(true);
    if (!nextOwner.ok) return;
    const attachedNext = await attachCheckoutRef(
      expiredEnv.env,
      nextOwner.intent.intentId,
      "u-next-owner",
      "bref_async_fail",
      at36m + 31 * 60_000,
      at36m + 1_000,
    );
    expect(attachedNext.ok).toBe(true);

    const getStatusFailed = vi.fn(
      async (): Promise<BillingPaidSignupStatusResult> => ({
        ok: true,
        status: "failed",
        terminal: true,
      }),
    );
    const failedBillingEnv = fakeEnv({
      BILLING: billingWithStatus(getStatusFailed),
    });
    expect(
      await releasePaidSlugHold(
        failedBillingEnv.env,
        nextOwner.intent.intentId,
        "u-next-owner",
        "cancelled",
        at36m + 2_000,
      ),
    ).toEqual({ ok: true, status: "failed" });
    expect(getStatusFailed).toHaveBeenCalledWith(nextOwner.intent.intentId, {
      reconcile: true,
    });
    expect(
      (
        await getPaidIntentForOwner(
          failedBillingEnv.env,
          nextOwner.intent.intentId,
          "u-next-owner",
        )
      )?.status,
    ).toBe("failed");

    // Re-reserving after confirmed "failed" succeeds cleanly.
    const thirdOwner = await reservePaidSlugHold(
      failedBillingEnv.env,
      {
        ownerSub: "u-third",
        checkoutEmail: "third@acme.test",
        slug: "linked-exclusive",
        tier: "solo",
        billingInterval: "month",
        seatCount: 1,
      },
      at36m + 3_000,
    );
    expect(thirdOwner.ok).toBe(true);
  });

  it("expireStalePaidIntents and hourly scheduled handler expire unattached holds by wall clock and reconcile linked holds via Billing without logging PII", async () => {
    let openExpiredId = "";
    let openFailedId = "";
    const getStatus = vi.fn(
      async (intentId: string): Promise<BillingPaidSignupStatusResult> => {
        if (intentId === openExpiredId) {
          return { ok: true, status: "expired", terminal: true };
        }
        if (intentId === openFailedId) {
          return { ok: true, status: "failed", terminal: true };
        }
        return { ok: true, status: "payment_pending" };
      },
    );
    const e = fakeEnv({ BILLING: billingWithStatus(getStatus) });
    const unattachedExpired = await reservePaidSlugHold(
      e.env,
      {
        ownerSub: "u-exp1",
        checkoutEmail: "secret-user-1@acme.test",
        slug: "exp-one",
        tier: "solo",
        billingInterval: "month",
        seatCount: 1,
      },
      NOW,
    );
    const openExpired = await reservePaidSlugHold(
      e.env,
      {
        ownerSub: "u-exp2",
        checkoutEmail: "secret-user-2@acme.test",
        slug: "exp-two",
        tier: "team",
        billingInterval: "month",
        seatCount: 2,
      },
      NOW,
    );
    const openFailed = await reservePaidSlugHold(
      e.env,
      {
        ownerSub: "u-exp3",
        checkoutEmail: "secret-user-3@acme.test",
        slug: "exp-three",
        tier: "solo",
        billingInterval: "month",
        seatCount: 1,
      },
      NOW,
    );
    const openPendingPayment = await reservePaidSlugHold(
      e.env,
      {
        ownerSub: "u-pend",
        checkoutEmail: "secret-pend@acme.test",
        slug: "still-pending-payment",
        tier: "solo",
        billingInterval: "month",
        seatCount: 1,
      },
      NOW,
    );
    const active = await reservePaidSlugHold(
      e.env,
      {
        ownerSub: "u-live",
        checkoutEmail: "secret-live@acme.test",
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
        checkoutEmail: "secret-paid@acme.test",
        slug: "already-paid",
        tier: "solo",
        billingInterval: "month",
        seatCount: 1,
      },
      NOW,
    );
    expect(
      unattachedExpired.ok &&
        openExpired.ok &&
        openFailed.ok &&
        openPendingPayment.ok &&
        active.ok &&
        paid.ok,
    ).toBe(true);
    if (
      !unattachedExpired.ok ||
      !openExpired.ok ||
      !openFailed.ok ||
      !openPendingPayment.ok ||
      !active.ok ||
      !paid.ok
    )
      return;

    openExpiredId = openExpired.intent.intentId;
    openFailedId = openFailed.intent.intentId;

    await attachCheckoutRef(
      e.env,
      openExpired.intent.intentId,
      "u-exp2",
      "bref_exp_2",
      NOW + 31 * 60_000,
      NOW + 1_000,
    );
    await attachCheckoutRef(
      e.env,
      openFailed.intent.intentId,
      "u-exp3",
      "bref_exp_3",
      NOW + 31 * 60_000,
      NOW + 1_000,
    );
    await attachCheckoutRef(
      e.env,
      openPendingPayment.intent.intentId,
      "u-pend",
      "bref_pend_4",
      NOW + 31 * 60_000,
      NOW + 1_000,
    );
    await db
      .prepare(
        "UPDATE paid_signup_intents SET status = 'paid' WHERE intent_id = ?1",
      )
      .bind(paid.intent.intentId)
      .run();

    // Direct call expires 1 unattached + reconciles 2 terminal linked holds (expired + failed),
    // while leaving payment_pending checkout_open, unexpired active, and paid rows intact.
    const sweepTime = NOW + PAID_SIGNUP_HOLD_MS + 1_000;
    expect(await expireStalePaidIntents(e.env, sweepTime)).toBe(3);
    expect(
      (
        await getPaidIntentForOwner(
          e.env,
          unattachedExpired.intent.intentId,
          "u-exp1",
        )
      )?.status,
    ).toBe("expired");
    expect(
      (
        await getPaidIntentForOwner(
          e.env,
          openExpired.intent.intentId,
          "u-exp2",
        )
      )?.status,
    ).toBe("expired");
    expect(
      (await getPaidIntentForOwner(e.env, openFailed.intent.intentId, "u-exp3"))
        ?.status,
    ).toBe("failed");
    expect(
      (
        await getPaidIntentForOwner(
          e.env,
          openPendingPayment.intent.intentId,
          "u-pend",
        )
      )?.status,
    ).toBe("checkout_open");
    expect(
      (await getPaidIntentForOwner(e.env, active.intent.intentId, "u-live"))
        ?.status,
    ).toBe("pending_checkout");
    expect(
      (await getPaidIntentForOwner(e.env, paid.intent.intentId, "u-paid"))
        ?.status,
    ).toBe("paid");

    // Re-seed one more stale unattached intent and invoke the Worker's scheduled handler.
    const cronExpired = await reservePaidSlugHold(
      e.env,
      {
        ownerSub: "u-cron",
        checkoutEmail: "cron-pii@acme.test",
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

  it("invokes env.BILLING.getPaidSignupStatus directly on a Workers RPC Proxy stub without .call/.apply/.bind", async () => {
    const calls: Array<{ intentId: string; opts?: { reconcile?: boolean } }> =
      [];
    const getPaidSignupStatusProxy = new Proxy(
      async (
        intentId: string,
        opts?: { reconcile?: boolean },
      ): Promise<BillingPaidSignupStatusResult> => {
        calls.push({ intentId, opts });
        return { ok: true, status: "expired", terminal: true };
      },
      {
        get(_target, prop) {
          if (prop === "call" || prop === "apply" || prop === "bind") {
            throw new Error(
              `The RPC receiver does not implement the method "${String(prop)}".`,
            );
          }
          return undefined;
        },
      },
    );
    const billingProxy = new Proxy(
      {
        setTier: async () => ({
          ok: false as const,
          error: "unavailable" as const,
        }),
        getPaidSignupStatus: getPaidSignupStatusProxy,
      },
      {
        get(target, prop) {
          if (prop === "getPaidSignupStatus") return target.getPaidSignupStatus;
          if (prop === "setTier") return target.setTier;
          return undefined;
        },
      },
    ) as NonNullable<Env["BILLING"]>;

    // Prove the stub rejects detached .call/.apply/.bind like real Workers RPC.
    expect(() => billingProxy.getPaidSignupStatus?.call).toThrow(
      'The RPC receiver does not implement the method "call".',
    );
    expect(() => billingProxy.getPaidSignupStatus?.apply).toThrow(
      'The RPC receiver does not implement the method "apply".',
    );
    expect(() => billingProxy.getPaidSignupStatus?.bind).toThrow(
      'The RPC receiver does not implement the method "bind".',
    );

    const e = fakeEnv({ BILLING: billingProxy });
    const sweepIntent = await reservePaidSlugHold(
      e.env,
      {
        ownerSub: "u-rpc-sweep",
        checkoutEmail: "rpc-sweep@acme.test",
        slug: "rpc-proxy-sweep",
        tier: "solo",
        billingInterval: "month",
        seatCount: 1,
      },
      NOW,
    );
    const releaseIntent = await reservePaidSlugHold(
      e.env,
      {
        ownerSub: "u-rpc-release",
        checkoutEmail: "rpc-release@acme.test",
        slug: "rpc-proxy-release",
        tier: "team",
        billingInterval: "year",
        seatCount: 3,
      },
      NOW + 10 * 60_000,
    );
    expect(sweepIntent.ok && releaseIntent.ok).toBe(true);
    if (!sweepIntent.ok || !releaseIntent.ok) return;

    await attachCheckoutRef(
      e.env,
      sweepIntent.intent.intentId,
      "u-rpc-sweep",
      "bref_rpc_sweep",
      NOW + 31 * 60_000,
      NOW + 1_000,
    );
    await attachCheckoutRef(
      e.env,
      releaseIntent.intent.intentId,
      "u-rpc-release",
      "bref_rpc_release",
      NOW + 41 * 60_000,
      NOW + 10 * 60_000 + 1_000,
    );

    const sweepTime = NOW + PAID_SIGNUP_HOLD_MS + 1_000;
    expect(await expireStalePaidIntents(e.env, sweepTime)).toBe(1);
    expect(
      (
        await getPaidIntentForOwner(
          e.env,
          sweepIntent.intent.intentId,
          "u-rpc-sweep",
        )
      )?.status,
    ).toBe("expired");
    expect(
      await hasActivePaidSlugHold(e.env, "rpc-proxy-sweep", sweepTime),
    ).toBe(false);

    expect(
      await releasePaidSlugHold(
        e.env,
        releaseIntent.intent.intentId,
        "u-rpc-release",
        "cancelled",
        sweepTime,
      ),
    ).toEqual({ ok: true, status: "expired" });
    expect(
      (
        await getPaidIntentForOwner(
          e.env,
          releaseIntent.intent.intentId,
          "u-rpc-release",
        )
      )?.status,
    ).toBe("expired");
    expect(
      await hasActivePaidSlugHold(e.env, "rpc-proxy-release", sweepTime),
    ).toBe(false);

    expect(calls).toEqual([
      { intentId: sweepIntent.intent.intentId, opts: { reconcile: true } },
      { intentId: releaseIntent.intent.intentId, opts: { reconcile: true } },
    ]);
  });

  it("requires strict res.terminal === true on both expireStalePaidIntents and releasePaidSlugHold", async () => {
    const base = fakeEnv();
    const reserved = await reservePaidSlugHold(
      base.env,
      {
        ownerSub: "u-term-strict",
        checkoutEmail: "term-strict@acme.test",
        slug: "strict-terminal-hold",
        tier: "solo",
        billingInterval: "month",
        seatCount: 1,
      },
      NOW,
    );
    expect(reserved.ok).toBe(true);
    if (!reserved.ok) return;

    const attached = await attachCheckoutRef(
      base.env,
      reserved.intent.intentId,
      "u-term-strict",
      "bref_term_strict",
      NOW + 31 * 60_000,
      NOW + 1_000,
    );
    expect(attached.ok).toBe(true);

    const sweepTime = NOW + PAID_SIGNUP_HOLD_MS + 60_000;
    const nonStrictResponses: Array<{
      label: string;
      response: BillingPaidSignupStatusResult;
    }> = [
      {
        label: "missing terminal (undefined)",
        response: { ok: true, status: "expired" },
      },
      {
        label: "terminal: null",
        response: {
          ok: true,
          status: "expired",
          terminal: null,
        } as unknown as BillingPaidSignupStatusResult,
      },
      {
        label: 'terminal: "false"',
        response: {
          ok: true,
          status: "expired",
          terminal: "false",
        } as unknown as BillingPaidSignupStatusResult,
      },
      {
        label: "terminal: false",
        response: { ok: true, status: "expired", terminal: false },
      },
    ];

    for (const [idx, c] of nonStrictResponses.entries()) {
      const envCase = fakeEnv({
        BILLING: billingWithStatus(async () => c.response),
      });
      const at = sweepTime + idx * 1_000;
      expect(await expireStalePaidIntents(envCase.env, at), c.label).toBe(0);
      expect(
        await releasePaidSlugHold(
          envCase.env,
          reserved.intent.intentId,
          "u-term-strict",
          "cancelled",
          at,
        ),
        c.label,
      ).toEqual({ ok: false, reason: "checkout_still_active" });
      expect(
        (
          await getPaidIntentForOwner(
            envCase.env,
            reserved.intent.intentId,
            "u-term-strict",
          )
        )?.status,
        c.label,
      ).toBe("checkout_open");
      expect(
        await hasActivePaidSlugHold(envCase.env, "strict-terminal-hold", at),
        c.label,
      ).toBe(true);
    }
  });

  it("rotates past 50 non-terminal checkout_open rows without starving the 51st stale row", async () => {
    const base = fakeEnv();
    const pendingIntents: Array<{
      intentId: string;
      ownerSub: string;
      expiresAt: number;
    }> = [];
    let row51Id = "";
    const row51Owner = "u-starve-51";
    const row51Slug = "starve-slug-51";

    for (let i = 1; i <= 51; i++) {
      const createdAt = NOW + i * 1_000;
      const ownerSub = `u-starve-${i}`;
      const slug = `starve-slug-${i}`;
      const res = await reservePaidSlugHold(
        base.env,
        {
          ownerSub,
          checkoutEmail: `starve-${i}@acme.test`,
          slug,
          tier: "solo",
          billingInterval: "month",
          seatCount: 1,
        },
        createdAt,
      );
      expect(res.ok).toBe(true);
      if (!res.ok) return;
      const attached = await attachCheckoutRef(
        base.env,
        res.intent.intentId,
        ownerSub,
        `bref_starve_${i}`,
        createdAt + 31 * 60_000,
        createdAt + 100,
      );
      expect(attached.ok).toBe(true);
      if (!attached.ok) return;
      if (i <= 50) {
        pendingIntents.push({
          intentId: attached.intent.intentId,
          ownerSub,
          expiresAt: attached.intent.expiresAt,
        });
      } else {
        row51Id = attached.intent.intentId;
      }
    }

    const visited: string[] = [];
    const billingEnv = fakeEnv({
      BILLING: billingWithStatus(async (intentId) => {
        visited.push(intentId);
        if (intentId === row51Id) {
          return { ok: true, status: "expired", terminal: true };
        }
        return { ok: true, status: "payment_pending", terminal: false };
      }),
    });

    // Sweep 1 visits rows 1..50 (all payment_pending), bumps their updated_at, releases 0.
    const now1 = NOW + PAID_SIGNUP_HOLD_MS + 100_000;
    expect(await expireStalePaidIntents(billingEnv.env, now1)).toBe(0);
    expect(visited).toHaveLength(50);
    expect(visited).not.toContain(row51Id);
    for (const p of pendingIntents) {
      const row = await getPaidIntentForOwner(
        billingEnv.env,
        p.intentId,
        p.ownerSub,
      );
      expect(row?.status).toBe("checkout_open");
      expect(row?.expiresAt).toBe(p.expiresAt);
      expect(row?.updatedAt).toBe(now1);
    }
    expect(
      (await getPaidIntentForOwner(billingEnv.env, row51Id, row51Owner))
        ?.status,
    ).toBe("checkout_open");

    // Sweep 2 rotates past rows 1..50, visits row 51 first, expires it, and frees its slug.
    const now2 = now1 + 3_600_000;
    expect(await expireStalePaidIntents(billingEnv.env, now2)).toBe(1);
    expect(visited[50]).toBe(row51Id);
    expect(
      (await getPaidIntentForOwner(billingEnv.env, row51Id, row51Owner))
        ?.status,
    ).toBe("expired");
    expect(await hasActivePaidSlugHold(billingEnv.env, row51Slug, now2)).toBe(
      false,
    );
    const reReserved = await reservePaidSlugHold(
      billingEnv.env,
      {
        ownerSub: "u-reclaim-51",
        checkoutEmail: "reclaim-51@acme.test",
        slug: row51Slug,
        tier: "solo",
        billingInterval: "month",
        seatCount: 1,
      },
      now2,
    );
    expect(reReserved.ok).toBe(true);

    // All 50 pending rows remain checkout_open with unchanged expires_at.
    for (const p of pendingIntents) {
      const row = await getPaidIntentForOwner(
        billingEnv.env,
        p.intentId,
        p.ownerSub,
      );
      expect(row?.status).toBe("checkout_open");
      expect(row?.expiresAt).toBe(p.expiresAt);
    }
  });
});

describe("R18 slug check (GET /api/v1/slugs/:slug) paid hold visibility across flag states", () => {
  it("keeps existing paid holds exclusive when flag is OFF, unbound, or throwing while leaving unreserved slugs ok", async () => {
    const now = Date.now();
    const seedEnv = fakeEnv({ PLATFORM_FLAGS: flagOn() });
    const pendingHold = await reservePaidSlugHold(
      seedEnv.env,
      {
        ownerSub: "u-holder",
        checkoutEmail: "holder@acme.test",
        slug: "held-off",
        tier: "solo",
        billingInterval: "month",
        seatCount: 1,
      },
      now,
    );
    expect(pendingHold.ok).toBe(true);

    for (const flags of [flagOff(), undefined, flagThrows()]) {
      const e = fakeEnv({ PLATFORM_FLAGS: flags });
      const resHeld = await routeCall(
        e,
        userP("u-other", "other@acme.test"),
        "R18",
        { params: { slug: "held-off" } },
      );
      expect(resHeld.status).toBe(200);
      expect(resHeld.body).toEqual({ slug: "held-off", status: "taken" });

      // Ordinary flag-off state with zero matching active holds returns ok identically.
      const resFree = await routeCall(
        e,
        userP("u-other", "other@acme.test"),
        "R18",
        { params: { slug: "totally-free-slug" } },
      );
      expect(resFree.status).toBe(200);
      expect(resFree.body).toEqual({ slug: "totally-free-slug", status: "ok" });
    }
  });

  it("returns exact taken status without leaking holder PII when signup.multi_workspace_paid is ON", async () => {
    const e = fakeEnv({ PLATFORM_FLAGS: flagOn() });
    const now = Date.now();
    const held = await reservePaidSlugHold(
      e.env,
      {
        ownerSub: "u-secret-holder",
        checkoutEmail: "secret-holder@acme.test",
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
      checkout_email: "old@acme.test",
      owner_hd: null,
      slug: "expired-hold",
      tier: "solo",
      billing_interval: "month",
      seat_count: 1,
      billing_ref: null,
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
      checkout_email: "paid@acme.test",
      owner_hd: null,
      slug: "paid-hold",
      tier: "solo",
      billing_interval: "month",
      seat_count: 1,
      billing_ref: "bref_paid_1",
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

  it("computes exact ownedCount past 50 without truncating, while bounding workspaces and BILLING.tiersOf to <= 50", async () => {
    for (let i = 0; i < 51; i++) {
      await seedInstall({
        slug: `owned-${String(i).padStart(2, "0")}`,
        ownerSub: "u-fifty-one",
        lifecycle: { tier: "team", serving_mode: "serving" },
      });
    }
    const tiersOf = vi.fn(
      async (ids: string[]): Promise<BillingTiersOfResult> => ({
        ok: true,
        tiers: Object.fromEntries(
          ids.map((id) => [id, { tier: "team", status: "active" }]),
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

    const res = await signupWorkspacesResponse(e.env, userP("u-fifty-one"));
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      workspaces: Array<{ installId: string; owned: boolean }>;
      ownedCount: number;
      canCreate: boolean;
      trialEligible: boolean;
    };
    expect(body.ownedCount).toBe(51);
    expect(body.workspaces).toHaveLength(50);
    expect(tiersOf).toHaveBeenCalledTimes(1);
    expect(tiersOf.mock.calls[0]?.[0].length).toBeLessThanOrEqual(50);
    expect(tiersOf.mock.calls[0]?.[0].length).toBe(50);
  });

  it("counts a paused owned workspace in ownedCount even when 50 active member workspaces fill the top-50 list", async () => {
    const storeKey = "k".repeat(64);
    const innerHash = "a".repeat(64);
    const storeHash = await memberStoreHash(storeKey, innerHash);

    for (let i = 0; i < 50; i++) {
      const ws = await seedInstall({
        slug: `member-${String(i).padStart(2, "0")}`,
        ownerSub: `other-owner-${i}`,
        lifecycle: { tier: "team", serving_mode: "serving" },
      });
      await insert("member_index", {
        store_hash: storeHash,
        install_id: ws.id,
        role: "member",
        status: "active",
        updated_at: NOW,
      });
    }
    await seedInstall({
      slug: "my-paused-ws",
      ownerSub: "u-paused-owner",
      lifecycle: { tier: "trial", serving_mode: "paused" },
    });

    const tiersOf = vi.fn(
      async (ids: string[]): Promise<BillingTiersOfResult> => ({
        ok: true,
        tiers: Object.fromEntries(
          ids.map((id) => [id, { tier: "team", status: "active" }]),
        ),
      }),
    );
    const e = fakeEnv({
      OA_ENV: "prod",
      SIGNUPS_ENABLED: "true",
      SIGNUP_WORKSPACE_CHOOSER: "1",
      MEMBER_INDEX: "1",
      MEMBER_STORE_KEY: storeKey,
      BROKER_REGISTRY: {} as KVNamespace,
      SHARING_EVIDENCE: {
        hashes: async () => [innerHash],
      } as unknown as Env["SHARING_EVIDENCE"],
      PLATFORM_FLAGS: flagOn(),
      BILLING: {
        tiersOf,
        setTier: async () => ({ ok: false, error: "unavailable" }),
      },
    });
    const googleUser = {
      ...userP("u-paused-owner", "owner@gmail.com"),
      authProvider: "google" as const,
      emailVerified: true,
    };

    const res = await signupWorkspacesResponse(e.env, googleUser);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      workspaces: Array<{ slug: string; owned: boolean; status: string }>;
      ownedCount: number;
    };
    expect(body.workspaces).toHaveLength(50);
    expect(
      body.workspaces.every((w) => !w.owned && w.status === "active"),
    ).toBe(true);
    expect(body.ownedCount).toBe(1);
    expect(tiersOf).toHaveBeenCalledTimes(1);
    expect(tiersOf.mock.calls[0]?.[0]).toHaveLength(50);
  });
});

/** Wraps D1Database.batch to inject a competing commit right before batch execution. */
function interceptNextBatch(
  baseDb: D1Database,
  beforeBatch: () => Promise<void>,
): D1Database {
  let fired = false;
  return new Proxy(baseDb, {
    get(target, prop, receiver) {
      if (prop === "batch") {
        return async (stmts: D1PreparedStatement[]) => {
          if (!fired) {
            fired = true;
            await beforeBatch();
          }
          return target.batch(stmts);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

const selfServeUser = (sub: string, email = `${sub}@gmail.com`) => ({
  ...userP(sub, email),
  authProvider: "google" as const,
  emailVerified: true,
});

const r4Surface = (ip: string) => ({
  kind: "http" as const,
  client: { ip, host: "api.hosted.test" },
});

const r4SelfServeBody = (slug: string) => ({
  requestId: requestId(),
  slug,
  turnstile: "tok-valid",
});

const r4AdminBody = (slug: string) => ({
  requestId: requestId(),
  slug,
  ownerEmail: "admin-owner@acme.test",
  tier: "team" as const,
  auth: { providers: ["google", "email"] as const, domains: ["acme.test"] },
});

describe("atomic write-time fencing between paid_signup_intents, R4, and R12", () => {
  it("paid hold blocks R4 and R12 with 409 slug_taken and leaves zero partial writes", async () => {
    const e = fakeEnv({
      OA_ENV: "prod",
      SIGNUPS_ENABLED: "true",
      PLATFORM_FLAGS: flagOn(),
    });
    const now = Date.now();
    const held = await reservePaidSlugHold(
      e.env,
      {
        ownerSub: "u-payer",
        checkoutEmail: "payer@acme.test",
        slug: "held-fenced",
        tier: "solo",
        billingInterval: "month",
        seatCount: 1,
      },
      now,
    );
    expect(held.ok).toBe(true);

    // Self-serve R4 from another owner is rejected 409 slug_taken.
    const r4User = await routeCall(e, selfServeUser("u-other"), "R4", {
      body: r4SelfServeBody("held-fenced"),
    });
    expect(r4User.status).toBe(409);
    expect(r4User.code).toBe("slug_taken");

    // Admin R4 is also rejected 409 slug_taken.
    const r4Admin = await routeCall(e, ADMIN_P, "R4", {
      body: r4AdminBody("held-fenced"),
    });
    expect(r4Admin.status).toBe(409);
    expect(r4Admin.code).toBe("slug_taken");

    // Zero rows written by the rejected R4 calls.
    expect(
      (
        await db
          .prepare("SELECT COUNT(*) AS n FROM signups WHERE slug = ?1")
          .bind("held-fenced")
          .first<{ n: number }>()
      )?.n,
    ).toBe(0);
    expect(
      (
        await db
          .prepare("SELECT COUNT(*) AS n FROM jobs")
          .first<{ n: number }>()
      )?.n,
    ).toBe(0);
    expect(
      (
        await db
          .prepare("SELECT COUNT(*) AS n FROM install_lifecycle")
          .first<{ n: number }>()
      )?.n,
    ).toBe(0);
    expect(
      (
        await db
          .prepare("SELECT COUNT(*) AS n FROM signup_accounts")
          .first<{ n: number }>()
      )?.n,
    ).toBe(0);
    expect(
      (
        await db
          .prepare("SELECT COUNT(*) AS n FROM signup_secret")
          .first<{ n: number }>()
      )?.n,
    ).toBe(0);

    // Pre-seeded failed signup on the same slug cannot R12 retry while held.
    const failed = await seedFailedCreate({
      slug: "held-fenced",
      ownerSub: "u-failed",
    });
    const r12 = await routeCall(e, ADMIN_P, "R12", {
      params: { id: failed.id },
      body: { requestId: requestId() },
    });
    expect(r12.status).toBe(409);
    expect(r12.code).toBe("slug_taken");
    expect(
      (
        await db
          .prepare("SELECT status FROM signups WHERE signup_id = ?1")
          .bind(failed.jobId)
          .first<{ status: string }>()
      )?.status,
    ).toBe("failed");

    // Original paid hold stays intact.
    if (held.ok) {
      expect(
        (await getPaidIntentForOwner(e.env, held.intent.intentId, "u-payer"))
          ?.status,
      ).toBe("pending_checkout");
    }
  });

  it("fences write-time race: paid hold inserted between R4 pre-check and R4 batch rolls back R4 completely", async () => {
    const base = fakeEnv({
      OA_ENV: "prod",
      SIGNUPS_ENABLED: "true",
      PLATFORM_FLAGS: flagOn(),
    });
    let holdIntentId = "";
    const racingEnv = fakeEnv({
      OA_ENV: "prod",
      SIGNUPS_ENABLED: "true",
      PLATFORM_FLAGS: flagOn(),
      PLATFORM_DB: interceptNextBatch(db, async () => {
        const res = await reservePaidSlugHold(
          base.env,
          {
            ownerSub: "u-payer-race",
            checkoutEmail: "payer@acme.test",
            slug: "race-r4-vs-hold",
            tier: "solo",
            billingInterval: "month",
            seatCount: 1,
          },
          Date.now(),
        );
        expect(res.ok).toBe(true);
        if (res.ok) holdIntentId = res.intent.intentId;
      }),
    });

    const r4 = await routeCall(racingEnv, selfServeUser("u-r4-racer"), "R4", {
      body: r4SelfServeBody("race-r4-vs-hold"),
    });
    expect(r4.status).toBe(409);
    expect(r4.code).toBe("slug_taken");

    // Entire R4 batch rolled back: zero rows in signups, jobs, lifecycle, accounts, secret.
    for (const table of [
      "signups",
      "jobs",
      "install_lifecycle",
      "signup_accounts",
      "signup_secret",
    ]) {
      expect(
        (
          await db
            .prepare(`SELECT COUNT(*) AS n FROM ${table}`)
            .first<{ n: number }>()
        )?.n,
        table,
      ).toBe(0);
    }
    expect(
      (await getPaidIntentForOwner(base.env, holdIntentId, "u-payer-race"))
        ?.status,
    ).toBe("pending_checkout");
  });

  it("fences write-time race: paid hold inserted between R12 pre-check and R12 batch rolls back R12 completely", async () => {
    const failed = await seedFailedCreate({
      slug: "race-r12-vs-hold",
      ownerSub: "u-r12-owner",
    });
    const base = fakeEnv({
      OA_ENV: "prod",
      SIGNUPS_ENABLED: "true",
      PLATFORM_FLAGS: flagOn(),
    });
    const racingEnv = fakeEnv({
      OA_ENV: "prod",
      SIGNUPS_ENABLED: "true",
      PLATFORM_FLAGS: flagOn(),
      PLATFORM_DB: interceptNextBatch(db, async () => {
        const res = await reservePaidSlugHold(
          base.env,
          {
            ownerSub: "u-payer-r12",
            checkoutEmail: "payer@acme.test",
            slug: "race-r12-vs-hold",
            tier: "team",
            billingInterval: "year",
            seatCount: 3,
          },
          Date.now(),
        );
        expect(res.ok).toBe(true);
      }),
    });

    const r12 = await routeCall(racingEnv, ADMIN_P, "R12", {
      params: { id: failed.id },
      body: { requestId: requestId() },
    });
    expect(r12.status).toBe(409);
    expect(r12.code).toBe("slug_taken");

    // Failed signup stays failed, and no retry job was committed.
    expect(
      await db
        .prepare("SELECT status, job_id FROM signups WHERE signup_id = ?1")
        .bind(failed.jobId)
        .first<{ status: string; job_id: string }>(),
    ).toEqual({ status: "failed", job_id: failed.jobId });
    expect(
      (
        await db
          .prepare("SELECT COUNT(*) AS n FROM jobs WHERE kind = 'retry'")
          .first<{ n: number }>()
      )?.n,
    ).toBe(0);
    expect(await hasActivePaidSlugHold(base.env, "race-r12-vs-hold")).toBe(
      true,
    );
  });

  it("fences reverse write-time race: R4 or R12 committed between slugState and reservePaidSlugHold batch aborts the paid hold", async () => {
    const base = fakeEnv({
      OA_ENV: "prod",
      SIGNUPS_ENABLED: "true",
      PLATFORM_FLAGS: flagOn(),
    });

    // Reverse race 1: R4 commits after reservePaidSlugHold's slugState() read.
    const racingHoldVsR4 = fakeEnv({
      OA_ENV: "prod",
      SIGNUPS_ENABLED: "true",
      PLATFORM_FLAGS: flagOn(),
      PLATFORM_DB: interceptNextBatch(db, async () => {
        const r4 = await routeCall(base, selfServeUser("u-r4-first"), "R4", {
          body: r4SelfServeBody("race-hold-vs-r4"),
        });
        expect(r4.status).toBe(202);
      }),
    });
    const res1 = await reservePaidSlugHold(
      racingHoldVsR4.env,
      {
        ownerSub: "u-hold-second",
        checkoutEmail: "hold@acme.test",
        slug: "race-hold-vs-r4",
        tier: "solo",
        billingInterval: "month",
        seatCount: 1,
      },
      Date.now(),
    );
    expect(res1).toEqual({ ok: false, reason: "slug_taken" });
    expect(
      (
        await db
          .prepare(
            "SELECT COUNT(*) AS n FROM paid_signup_intents WHERE slug = ?1",
          )
          .bind("race-hold-vs-r4")
          .first<{ n: number }>()
      )?.n,
    ).toBe(0);

    // Reverse race 2: R12 commits after reservePaidSlugHold's slugState() read.
    const failed = await seedFailedCreate({
      slug: "race-hold-vs-r12",
      ownerSub: "u-r12-first",
    });
    const racingHoldVsR12 = fakeEnv({
      OA_ENV: "prod",
      SIGNUPS_ENABLED: "true",
      PLATFORM_FLAGS: flagOn(),
      PLATFORM_DB: interceptNextBatch(db, async () => {
        const r12 = await routeCall(base, ADMIN_P, "R12", {
          params: { id: failed.id },
          body: { requestId: requestId() },
        });
        expect(r12.status).toBe(202);
      }),
    });
    const res2 = await reservePaidSlugHold(
      racingHoldVsR12.env,
      {
        ownerSub: "u-hold-r12-second",
        checkoutEmail: "hold2@acme.test",
        slug: "race-hold-vs-r12",
        tier: "team",
        billingInterval: "month",
        seatCount: 2,
      },
      Date.now(),
    );
    expect(res2).toEqual({ ok: false, reason: "slug_taken" });
    expect(
      (
        await db
          .prepare(
            "SELECT COUNT(*) AS n FROM paid_signup_intents WHERE slug = ?1",
          )
          .bind("race-hold-vs-r12")
          .first<{ n: number }>()
      )?.n,
    ).toBe(0);
  });

  it("allows expired unpaid holds to be reclaimed by R4, R12, or new paid holds, while paid/provisioning holds stay blocked past expires_at", async () => {
    const e = fakeEnv({
      OA_ENV: "prod",
      SIGNUPS_ENABLED: "true",
      PLATFORM_FLAGS: flagOn(),
    });
    const now = Date.now();

    // Expired unpaid hold -> R4 succeeds.
    await insert("paid_signup_intents", {
      intent_id: "01JEXPR4000000000000000001",
      owner_sub: "u-old",
      checkout_email: "old@acme.test",
      owner_hd: null,
      slug: "exp-r4-ok",
      tier: "solo",
      billing_interval: "month",
      seat_count: 1,
      billing_ref: null,
      status: "pending_checkout",
      expires_at: now - 1_000,
      install_id: null,
      job_id: null,
      card_fingerprint_hash: null,
      created_at: now - PAID_SIGNUP_HOLD_MS - 1_000,
      updated_at: now - PAID_SIGNUP_HOLD_MS - 1_000,
    });
    const r4Exp = await routeCall(e, selfServeUser("u-exp-r4"), "R4", {
      body: r4SelfServeBody("exp-r4-ok"),
    });
    expect(r4Exp.status).toBe(202);

    // Expired unattached pending_checkout hold -> R12 succeeds.
    const failed = await seedFailedCreate({
      slug: "exp-r12-ok",
      ownerSub: "u-exp-r12",
    });
    await insert("paid_signup_intents", {
      intent_id: "01JEXPR1200000000000000001",
      owner_sub: "u-old-2",
      checkout_email: "old2@acme.test",
      owner_hd: null,
      slug: "exp-r12-ok",
      tier: "solo",
      billing_interval: "month",
      seat_count: 1,
      billing_ref: null,
      status: "pending_checkout",
      expires_at: now - 1_000,
      install_id: null,
      job_id: null,
      card_fingerprint_hash: null,
      created_at: now - PAID_SIGNUP_HOLD_MS - 1_000,
      updated_at: now - PAID_SIGNUP_HOLD_MS - 1_000,
    });
    const r12Exp = await routeCall(e, ADMIN_P, "R12", {
      params: { id: failed.id },
      body: { requestId: requestId() },
    });
    expect(r12Exp.status).toBe(202);

    // Linked checkout_open, paid, and provisioning holds ALL block R4, R12, and new paid holds even when expires_at <= now.
    for (const [idx, status] of (
      ["checkout_open", "paid", "provisioning"] as const
    ).entries()) {
      const slug = `sticky-${status.replace("_", "-")}`;
      await insert("paid_signup_intents", {
        intent_id: `01JSTICKY${status.replace("_", "").toUpperCase().padEnd(17, "0")}`,
        owner_sub: "u-sticky",
        checkout_email: "sticky@acme.test",
        owner_hd: null,
        slug,
        tier: "solo",
        billing_interval: "month",
        seat_count: 1,
        billing_ref: `bref_${status}`,
        status,
        expires_at: now - 60_000,
        install_id: null,
        job_id: null,
        card_fingerprint_hash: null,
        created_at: now - 120_000,
        updated_at: now - 60_000,
      });

      const r4Blocked = await routeCall(
        e,
        selfServeUser(`u-r4-${status}`),
        "R4",
        {
          body: r4SelfServeBody(slug),
        },
        r4Surface(`192.0.2.${150 + idx}`),
      );
      expect(r4Blocked.status).toBe(409);
      expect(r4Blocked.code).toBe("slug_taken");

      const failedSticky = await seedFailedCreate({
        slug,
        ownerSub: `u-r12-${status}`,
      });
      const r12Blocked = await routeCall(e, ADMIN_P, "R12", {
        params: { id: failedSticky.id },
        body: { requestId: requestId() },
      });
      expect(r12Blocked.status).toBe(409);
      expect(r12Blocked.code).toBe("slug_taken");

      const holdBlocked = await reservePaidSlugHold(
        e.env,
        {
          ownerSub: `u-hold-${status}`,
          checkoutEmail: "other@acme.test",
          slug,
          tier: "solo",
          billingInterval: "month",
          seatCount: 1,
        },
        now,
      );
      expect(holdBlocked).toEqual({ ok: false, reason: "slug_taken" });
    }
  });

  it("preserves owner/settle/cooldown rules in reservePaidSlugHold (including at write time) and keeps flag-OFF R4/R12 untouched", async () => {
    const e = fakeEnv({
      OA_ENV: "prod",
      SIGNUPS_ENABLED: "true",
      PLATFORM_FLAGS: flagOn(),
    });
    const deletedAt = NOW - 10 * 60_000; // past 2m settle, inside 30d cooldown
    const del = await seedInstall({
      slug: "cool-slug",
      state: "deleted",
      ownerSub: "u-orig-owner",
    });
    await db
      .prepare("UPDATE installs SET updated_at = ?1 WHERE id = ?2")
      .bind(deletedAt, del.id)
      .run();

    // Another user inside 30d cooldown gets slug_cooling.
    expect(
      await reservePaidSlugHold(
        e.env,
        {
          ownerSub: "u-stranger",
          checkoutEmail: "stranger@acme.test",
          slug: "cool-slug",
          tier: "solo",
          billingInterval: "month",
          seatCount: 1,
        },
        NOW,
      ),
    ).toEqual({ ok: false, reason: "slug_cooling" });

    // Same owner inside 2m unmap settle gets slug_taken.
    expect(
      await reservePaidSlugHold(
        e.env,
        {
          ownerSub: "u-orig-owner",
          checkoutEmail: "orig@acme.test",
          slug: "cool-slug",
          tier: "solo",
          billingInterval: "month",
          seatCount: 1,
        },
        deletedAt + SLUG_UNMAP_SETTLE_MS - 1_000,
      ),
    ).toEqual({ ok: false, reason: "slug_taken" });

    // Same owner past 2m settle succeeds!
    const reclaimedByOwner = await reservePaidSlugHold(
      e.env,
      {
        ownerSub: "u-orig-owner",
        checkoutEmail: "orig@acme.test",
        slug: "cool-slug",
        tier: "solo",
        billingInterval: "month",
        seatCount: 1,
      },
      NOW,
    );
    expect(reclaimedByOwner.ok).toBe(true);
    if (reclaimedByOwner.ok) {
      await releasePaidSlugHold(
        e.env,
        reclaimedByOwner.intent.intentId,
        "u-orig-owner",
        "cancelled",
        NOW + 1_000,
      );
    }

    // Another user after 30d cooldown succeeds!
    const reclaimedAfterCooldown = await reservePaidSlugHold(
      e.env,
      {
        ownerSub: "u-stranger",
        checkoutEmail: "stranger@acme.test",
        slug: "cool-slug",
        tier: "solo",
        billingInterval: "month",
        seatCount: 1,
      },
      deletedAt + SLUG_REUSE_COOLDOWN_MS,
    );
    expect(reclaimedAfterCooldown.ok).toBe(true);

    // Write-time race: deleted install enters cooldown between slugState and batch -> slug_cooling, 0 rows inserted.
    const racingCooldownEnv = fakeEnv({
      OA_ENV: "prod",
      SIGNUPS_ENABLED: "true",
      PLATFORM_FLAGS: flagOn(),
      PLATFORM_DB: interceptNextBatch(db, async () => {
        const raced = await seedInstall({
          slug: "race-cool",
          state: "deleted",
          ownerSub: "u-other-purge",
        });
        await db
          .prepare("UPDATE installs SET updated_at = ?1 WHERE id = ?2")
          .bind(NOW - 10 * 60_000, raced.id)
          .run();
      }),
    });
    expect(
      await reservePaidSlugHold(
        racingCooldownEnv.env,
        {
          ownerSub: "u-stranger-race",
          checkoutEmail: "stranger@acme.test",
          slug: "race-cool",
          tier: "solo",
          billingInterval: "month",
          seatCount: 1,
        },
        NOW,
      ),
    ).toEqual({ ok: false, reason: "slug_cooling" });
    expect(
      (
        await db
          .prepare(
            "SELECT COUNT(*) AS n FROM paid_signup_intents WHERE slug = ?1",
          )
          .bind("race-cool")
          .first<{ n: number }>()
      )?.n,
    ).toBe(0);

    // Flag OFF and flag outage: already-acquired holds stay exclusive across R18, R4, and R12
    // (including at commit time), while unreserved slugs still succeed normally!
    const offEnv = fakeEnv({
      OA_ENV: "prod",
      SIGNUPS_ENABLED: "true",
      PLATFORM_FLAGS: flagOff(),
    });
    const unreservedR4Off = await routeCall(
      offEnv,
      selfServeUser("u-off-free-r4"),
      "R4",
      { body: r4SelfServeBody("off-unreserved-r4") },
      r4Surface("192.0.2.211"),
    );
    expect(unreservedR4Off.status).toBe(202);

    const failedFreeOff = await seedFailedCreate({
      slug: "off-unreserved-r12",
      ownerSub: "u-off-free-r12",
    });
    const unreservedR12Off = await routeCall(offEnv, ADMIN_P, "R12", {
      params: { id: failedFreeOff.id },
      body: { requestId: requestId() },
    });
    expect(unreservedR12Off.status).toBe(202);
  });

  it("keeps paid and checkout_open holds exclusive through flag toggles (false) and flag outages (throws), including at commit time", async () => {
    const now = Date.now();
    const cases: Array<{
      name: string;
      flags: Env["PLATFORM_FLAGS"];
      ipBase: number;
    }> = [
      { name: "flag_false", flags: flagOff(), ipBase: 220 },
      { name: "flag_throws", flags: flagThrows(), ipBase: 230 },
    ];

    for (const { name, flags, ipBase } of cases) {
      const envCase = fakeEnv({
        OA_ENV: "prod",
        SIGNUPS_ENABLED: "true",
        PLATFORM_FLAGS: flags,
      });

      // Seed both a paid hold and a linked checkout_open hold (past expires_at).
      for (const [idx, status] of (
        ["paid", "checkout_open"] as const
      ).entries()) {
        const slug = `${name.replace("_", "-")}-${status.replace("_", "-")}`;
        await insert("paid_signup_intents", {
          intent_id: `01J${name.slice(5, 8).toUpperCase()}${status.slice(0, 4).toUpperCase()}00000000000000${idx}`,
          owner_sub: `u-hold-${name}-${status}`,
          checkout_email: "payer@acme.test",
          owner_hd: null,
          slug,
          tier: "team",
          billing_interval: "year",
          seat_count: 3,
          billing_ref: `bref_${name}_${status}`,
          status,
          expires_at: now - 60_000,
          install_id: null,
          job_id: null,
          card_fingerprint_hash: null,
          created_at: now - PAID_SIGNUP_HOLD_MS - 60_000,
          updated_at: now - 60_000,
        });

        // R18 returns taken even during flag outage / flag off.
        const r18 = await routeCall(
          envCase,
          userP("u-checker", "checker@acme.test"),
          "R18",
          { params: { slug } },
        );
        expect(r18.status).toBe(200);
        expect(r18.body).toEqual({ slug, status: "taken" });

        // R4 pre-check returns 409 slug_taken.
        const r4 = await routeCall(
          envCase,
          selfServeUser(`u-r4-${name}-${status}`),
          "R4",
          { body: r4SelfServeBody(slug) },
          r4Surface(`192.0.2.${ipBase + idx}`),
        );
        expect(r4.status).toBe(409);
        expect(r4.code).toBe("slug_taken");

        // R12 pre-check returns 409 slug_taken.
        const failed = await seedFailedCreate({
          slug,
          ownerSub: `u-r12-${name}-${status}`,
        });
        const r12 = await routeCall(envCase, ADMIN_P, "R12", {
          params: { id: failed.id },
          body: { requestId: requestId() },
        });
        expect(r12.status).toBe(409);
        expect(r12.code).toBe("slug_taken");
      }

      // Atomic commit-time batch guard on R4 still blocks under flag off / flag outage!
      const raceR4Slug = `${name.replace("_", "-")}-race-r4`;
      const racingR4Env = fakeEnv({
        OA_ENV: "prod",
        SIGNUPS_ENABLED: "true",
        PLATFORM_FLAGS: flags,
        PLATFORM_DB: interceptNextBatch(db, async () => {
          await insert("paid_signup_intents", {
            intent_id: `01JR4RACE${name.slice(5, 9).toUpperCase().padEnd(13, "0")}`,
            owner_sub: `u-race-payer-${name}`,
            checkout_email: "race@acme.test",
            owner_hd: null,
            slug: raceR4Slug,
            tier: "solo",
            billing_interval: "month",
            seat_count: 1,
            billing_ref: `bref_race_r4_${name}`,
            status: "paid",
            expires_at: now - 1_000,
            install_id: null,
            job_id: null,
            card_fingerprint_hash: null,
            created_at: now - 2_000,
            updated_at: now - 1_000,
          });
        }),
      });
      const r4Race = await routeCall(
        racingR4Env,
        selfServeUser(`u-r4-race-${name}`),
        "R4",
        { body: r4SelfServeBody(raceR4Slug) },
        r4Surface(`192.0.2.${ipBase + 5}`),
      );
      expect(r4Race.status).toBe(409);
      expect(r4Race.code).toBe("slug_taken");
      expect(
        (
          await db
            .prepare("SELECT COUNT(*) AS n FROM signups WHERE slug = ?1")
            .bind(raceR4Slug)
            .first<{ n: number }>()
        )?.n,
      ).toBe(0);

      // Atomic commit-time batch guard on R12 still blocks under flag off / flag outage!
      const raceR12Slug = `${name.replace("_", "-")}-race-r12`;
      const failedRace = await seedFailedCreate({
        slug: raceR12Slug,
        ownerSub: `u-r12-race-${name}`,
      });
      const racingR12Env = fakeEnv({
        OA_ENV: "prod",
        SIGNUPS_ENABLED: "true",
        PLATFORM_FLAGS: flags,
        PLATFORM_DB: interceptNextBatch(db, async () => {
          await insert("paid_signup_intents", {
            intent_id: `01JR12RAC${name.slice(5, 9).toUpperCase().padEnd(13, "0")}`,
            owner_sub: `u-race-r12-payer-${name}`,
            checkout_email: "race12@acme.test",
            owner_hd: null,
            slug: raceR12Slug,
            tier: "solo",
            billing_interval: "month",
            seat_count: 1,
            billing_ref: `bref_race_r12_${name}`,
            status: "checkout_open",
            expires_at: now - 1_000,
            install_id: null,
            job_id: null,
            card_fingerprint_hash: null,
            created_at: now - 2_000,
            updated_at: now - 1_000,
          });
        }),
      });
      const r12Race = await routeCall(racingR12Env, ADMIN_P, "R12", {
        params: { id: failedRace.id },
        body: { requestId: requestId() },
      });
      expect(r12Race.status).toBe(409);
      expect(r12Race.code).toBe("slug_taken");
      expect(
        (
          await db
            .prepare("SELECT status FROM signups WHERE signup_id = ?1")
            .bind(failedRace.jobId)
            .first<{ status: string }>()
        )?.status,
      ).toBe("failed");

      // Unreserved slug STILL succeeds 202 normally under flag off / flag outage!
      const freeSlug = `${name.replace("_", "-")}-free-ok`;
      const freeR4 = await routeCall(
        envCase,
        selfServeUser(`u-free-${name}`),
        "R4",
        { body: r4SelfServeBody(freeSlug) },
        r4Surface(`192.0.2.${ipBase + 8}`),
      );
      expect(freeR4.status).toBe(202);
    }
  });
});

describe("failed first signup vs consumed trial (everClaimedTrial + R4 402 payment_required)", () => {
  it("distinguishes a failed never-created signup from active and purged trials in everClaimedTrial and /workspaces", async () => {
    const e = fakeEnv({
      OA_ENV: "prod",
      SIGNUPS_ENABLED: "true",
      SIGNUP_WORKSPACE_CHOOSER: "1",
      PLATFORM_FLAGS: flagOn(),
    });

    // 1. Brand-new user (0 rows) -> false (trialEligible: true).
    expect(await everClaimedTrial(e.env, "u-case-1")).toBe(false);

    // 2. Failed create before install row was created, with freed claim -> false (retry preserved!).
    const failed = await seedFailedCreate({
      slug: "failed-first",
      ownerSub: "u-case-2",
    });
    await insert("signup_accounts", {
      owner_sub: "u-case-2",
      signup_id: failed.jobId,
      created_at: NOW - 10_000,
      freed_at: NOW - 5_000,
    });
    expect(await everClaimedTrial(e.env, "u-case-2")).toBe(false);
    const failedWsBody = (await (
      await signupWorkspacesResponse(e.env, selfServeUser("u-case-2"))
    ).json()) as { trialEligible: boolean; canCreate: boolean };
    expect(failedWsBody.trialEligible).toBe(true);
    expect(failedWsBody.canCreate).toBe(true);

    // 3. Active / in-flight trial (freed_at IS NULL) -> true (trialEligible: false).
    await insert("signup_accounts", {
      owner_sub: "u-case-3",
      signup_id: jobId(),
      created_at: NOW - 10_000,
      freed_at: null,
    });
    expect(await everClaimedTrial(e.env, "u-case-3")).toBe(true);

    // 4a. Purged real trial (freed_at IS NOT NULL + signups.status = 'ready') -> true.
    const purgedReady = await seedInstall({
      slug: "purged-ready",
      state: "deleted",
      ownerSub: "u-case-4a",
      source: "self-serve",
    });
    const sid4a = jobId();
    await insert("signups", {
      signup_id: sid4a,
      source: "self-serve",
      owner_sub: "u-case-4a",
      slug: "purged-ready",
      install_id: purgedReady.id,
      job_id: sid4a,
      vars: JSON.stringify({
        AUTH_PROVIDERS: "google,email",
        AUTH_DOMAINS: "",
      }),
      status: "ready",
      created_at: NOW - 20_000,
      updated_at: NOW - 10_000,
    });
    await insert("signup_accounts", {
      owner_sub: "u-case-4a",
      signup_id: sid4a,
      created_at: NOW - 20_000,
      freed_at: NOW - 5_000,
    });
    expect(await everClaimedTrial(e.env, "u-case-4a")).toBe(true);

    // 4b. Failed signup AFTER an install row was created (install state = 'deleted', signups.install_id IS NULL) -> true.
    const purgedPostReserve = await seedInstall({
      slug: "purged-post-reserve",
      state: "deleted",
      ownerSub: "u-case-4b",
      source: "self-serve",
    });
    const sid4b = jobId();
    await insert("signups", {
      signup_id: sid4b,
      source: "self-serve",
      owner_sub: "u-case-4b",
      slug: "purged-post-reserve",
      install_id: null,
      job_id: sid4b,
      vars: JSON.stringify({
        AUTH_PROVIDERS: "google,email",
        AUTH_DOMAINS: "",
      }),
      status: "failed",
      created_at: NOW - 20_000,
      updated_at: NOW - 10_000,
    });
    await seedJob(purgedPostReserve.id, {
      id: sid4b,
      signup_id: sid4b,
      status: "failed",
      error_code: "cf_error",
    });
    await insert("signup_accounts", {
      owner_sub: "u-case-4b",
      signup_id: sid4b,
      created_at: NOW - 20_000,
      freed_at: NOW - 5_000,
    });
    expect(await everClaimedTrial(e.env, "u-case-4b")).toBe(true);

    // 4c. Standalone freed signup_accounts row with no matching failed signup -> true.
    await insert("signup_accounts", {
      owner_sub: "u-case-4c",
      signup_id: jobId(),
      created_at: NOW - 20_000,
      freed_at: NOW - 5_000,
    });
    expect(await everClaimedTrial(e.env, "u-case-4c")).toBe(true);
  });

  it("enforces one_trial_lifetime on R4 with 402 payment_required while preserving failed retries, flag-OFF, staging QA (#1176), and redline P29", async () => {
    // Verify HTTP 402 errorResponse envelope shape.
    const errRes = errorResponse("payment_required", "free_trial_used");
    expect(errRes.status).toBe(402);
    expect(await errRes.json()).toEqual({
      error: { code: "payment_required", message: "free_trial_used" },
    });

    const onEnv = fakeEnv({
      OA_ENV: "prod",
      SIGNUPS_ENABLED: "true",
      PLATFORM_FLAGS: flagOn(),
    });

    // 1. User with failed first create (freed claim, no install) STILL gets 202 on R4 retry!
    const failed = await seedFailedCreate({
      slug: "failed-first-r4",
      ownerSub: "u-retry-ok",
    });
    await insert("signup_accounts", {
      owner_sub: "u-retry-ok",
      signup_id: failed.jobId,
      created_at: NOW - 10_000,
      freed_at: NOW - 5_000,
    });
    const retryRes = await routeCall(
      onEnv,
      selfServeUser("u-retry-ok"),
      "R4",
      {
        body: r4SelfServeBody("retry-new-slug"),
      },
      r4Surface("192.0.2.101"),
    );
    expect(retryRes.status).toBe(202);

    // 2. User with a purged trial (freed_at IS NOT NULL, ready signup) gets 402 payment_required when flag is ON.
    const purged = await seedInstall({
      slug: "purged-trial-r4",
      state: "deleted",
      ownerSub: "u-purged-r4",
      source: "self-serve",
    });
    const purgedSid = jobId();
    await insert("signups", {
      signup_id: purgedSid,
      source: "self-serve",
      owner_sub: "u-purged-r4",
      slug: "purged-trial-r4",
      install_id: purged.id,
      job_id: purgedSid,
      vars: JSON.stringify({
        AUTH_PROVIDERS: "google,email",
        AUTH_DOMAINS: "",
      }),
      status: "ready",
      created_at: NOW - 20_000,
      updated_at: NOW - 10_000,
    });
    await insert("signup_accounts", {
      owner_sub: "u-purged-r4",
      signup_id: purgedSid,
      created_at: NOW - 20_000,
      freed_at: NOW - 5_000,
    });
    const purgedOnRes = await routeCall(
      onEnv,
      selfServeUser("u-purged-r4"),
      "R4",
      { body: r4SelfServeBody("second-free-try") },
      r4Surface("192.0.2.102"),
    );
    expect(purgedOnRes.status).toBe(402);
    expect(purgedOnRes.code).toBe("payment_required");

    // 3. Same purged user STILL works as before (202) when flag is OFF!
    const offEnv = fakeEnv({
      OA_ENV: "prod",
      SIGNUPS_ENABLED: "true",
      PLATFORM_FLAGS: flagOff(),
    });
    const purgedOffRes = await routeCall(
      offEnv,
      selfServeUser("u-purged-r4"),
      "R4",
      { body: r4SelfServeBody("second-free-off") },
      r4Surface("192.0.2.103"),
    );
    expect(purgedOffRes.status).toBe(202);

    // 4. Write-time race on R4 one_trial_lifetime: consumed trial committed between pre-check and batch -> 402 payment_required, 0 rows written!
    const racingTrialEnv = fakeEnv({
      OA_ENV: "prod",
      SIGNUPS_ENABLED: "true",
      PLATFORM_FLAGS: flagOn(),
      PLATFORM_DB: interceptNextBatch(db, async () => {
        await insert("signup_accounts", {
          owner_sub: "u-trial-racer",
          signup_id: jobId(),
          created_at: NOW - 1_000,
          freed_at: NOW - 500,
        });
      }),
    });
    const raceTrialRes = await routeCall(
      racingTrialEnv,
      selfServeUser("u-trial-racer"),
      "R4",
      { body: r4SelfServeBody("raced-trial-slug") },
      r4Surface("192.0.2.104"),
    );
    expect(raceTrialRes.status).toBe(402);
    expect(raceTrialRes.code).toBe("payment_required");
    expect(
      (
        await db
          .prepare("SELECT COUNT(*) AS n FROM signups WHERE slug = ?1")
          .bind("raced-trial-slug")
          .first<{ n: number }>()
      )?.n,
    ).toBe(0);

    // 5. Staging QA (#1176: OA_ENV === 'staging' + STAGING_MULTI_WORKSPACE === '1', non-test user) STILL succeeds with flag ON!
    const stagingQaEnv = fakeEnv({
      OA_ENV: "staging",
      SIGNUPS_ENABLED: "true",
      STAGING_MULTI_WORKSPACE: "1",
      PLATFORM_FLAGS: flagOn(),
    });
    await insert("signup_accounts", {
      owner_sub: "u-staging-qa",
      signup_id: jobId(),
      created_at: NOW - 10_000,
      freed_at: null,
    });
    const stagingQaRes = await routeCall(
      stagingQaEnv,
      selfServeUser("u-staging-qa"),
      "R4",
      { body: r4SelfServeBody("staging-qa-second") },
      r4Surface("192.0.2.105"),
    );
    expect(stagingQaRes.status).toBe(202);

    // 6. Redline P29 (isTestUser on staging) keeps exact 409 signup_limit behavior even when flag is ON!
    await insert("signup_accounts", {
      owner_sub: "rl-test-p29-r4",
      signup_id: jobId(),
      created_at: NOW - 10_000,
      freed_at: null,
    });
    const p29Res = await routeCall(
      stagingQaEnv,
      selfServeUser("rl-test-p29-r4", "p29-r4@gmail.com"),
      "R4",
      { body: r4SelfServeBody("rl-p29-second") },
      r4Surface("192.0.2.106"),
    );
    expect(p29Res.status).toBe(409);
    expect(p29Res.code).toBe("signup_limit");
  });
});
