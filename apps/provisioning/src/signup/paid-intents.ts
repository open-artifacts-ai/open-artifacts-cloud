import { signupSlugRule } from "@oa/provisioning-contract";
import type { Env } from "../env.js";
import { FIXTURE_SLUG_PREFIX } from "../facts.js";
import { slugState } from "../routes/reads.js";
import { ulid } from "../ulid.js";

// Production paid multi-workspace signup intents & lifetime trial eligibility
// (open-artifacts-cloud#1175, spec d8Qtr32gPstewH5R v3).

/** How long an unpaid Stripe Checkout slug reservation holds a slug. */
export const PAID_SIGNUP_HOLD_MS = 15 * 60_000;
/** Maximum seat count accepted for a self-serve Team checkout intent. */
export const MAX_TEAM_SEATS = 500;

export type PaidSignupTier = "solo" | "team";
export type PaidSignupBillingInterval = "month" | "year";
export type PaidSignupIntentStatus =
  | "pending_checkout"
  | "checkout_open"
  | "paid"
  | "provisioning"
  | "ready"
  | "expired"
  | "cancelled"
  | "failed";

export interface PaidSignupIntent {
  intentId: string;
  ownerSub: string;
  ownerEmail: string;
  ownerHd: string | null;
  slug: string;
  tier: PaidSignupTier;
  billingInterval: PaidSignupBillingInterval;
  seatCount: number;
  stripeCheckoutSessionId: string | null;
  status: PaidSignupIntentStatus;
  expiresAt: number;
  installId: string | null;
  jobId: string | null;
  cardFingerprintHash: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface ReservePaidSlugHoldInput {
  ownerSub: string;
  ownerEmail: string;
  ownerHd?: string | null;
  slug: string;
  tier: PaidSignupTier | string;
  billingInterval: PaidSignupBillingInterval | string;
  seatCount: number;
  intentId?: string;
}

export type ReservePaidSlugHoldResult =
  | { ok: true; intent: PaidSignupIntent }
  | { ok: false; reason: "slug_taken" | "invalid_input" };

export type AttachCheckoutSessionResult =
  | { ok: true; intent: PaidSignupIntent }
  | { ok: false; reason: "invalid_input" | "not_found" | "session_conflict" };

type PaidIntentRow = {
  intent_id: string;
  owner_sub: string;
  owner_email: string;
  owner_hd: string | null;
  slug: string;
  tier: PaidSignupTier;
  billing_interval: PaidSignupBillingInterval;
  seat_count: number;
  stripe_checkout_session_id: string | null;
  status: PaidSignupIntentStatus;
  expires_at: number;
  install_id: string | null;
  job_id: string | null;
  card_fingerprint_hash: string | null;
  created_at: number;
  updated_at: number;
};

const INTENT_COLUMNS = `intent_id, owner_sub, owner_email, owner_hd, slug, tier,
  billing_interval, seat_count, stripe_checkout_session_id, status, expires_at,
  install_id, job_id, card_fingerprint_hash, created_at, updated_at`;

const rowToIntent = (r: PaidIntentRow): PaidSignupIntent => ({
  intentId: r.intent_id,
  ownerSub: r.owner_sub,
  ownerEmail: r.owner_email,
  ownerHd: r.owner_hd,
  slug: r.slug,
  tier: r.tier,
  billingInterval: r.billing_interval,
  seatCount: r.seat_count,
  stripeCheckoutSessionId: r.stripe_checkout_session_id,
  status: r.status,
  expiresAt: r.expires_at,
  installId: r.install_id,
  jobId: r.job_id,
  cardFingerprintHash: r.card_fingerprint_hash,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

const isUniqueConstraintError = (err: unknown): boolean => {
  const msg = err instanceof Error ? err.message : String(err);
  return /UNIQUE constraint failed|SQLITE_CONSTRAINT_UNIQUE/i.test(msg);
};

/**
 * One free 30-day Solo trial per account lifetime (`one_trial_lifetime`).
 * Checks `signup_accounts` regardless of `freed_at`: deleting or purging a
 * prior trial workspace does NOT reset free-trial eligibility.
 */
export async function everClaimedTrial(
  env: Pick<Env, "PLATFORM_DB">,
  sub: string,
): Promise<boolean> {
  if (!sub) return false;
  const row = await env.PLATFORM_DB.prepare(
    "SELECT 1 AS x FROM signup_accounts WHERE owner_sub = ?1 LIMIT 1",
  )
    .bind(sub)
    .first<{ x: number }>();
  return row !== null;
}

/**
 * Transitions stale unpaid holds (`pending_checkout`, `checkout_open`) whose
 * `expires_at <= now` to `expired`, returning the number of rows updated.
 */
export async function expireStalePaidIntents(
  env: Pick<Env, "PLATFORM_DB">,
  now: number = Date.now(),
): Promise<number> {
  const res = await env.PLATFORM_DB.prepare(
    `UPDATE paid_signup_intents
     SET status = 'expired', updated_at = ?1
     WHERE status IN ('pending_checkout', 'checkout_open')
       AND expires_at <= ?1`,
  )
    .bind(now)
    .run();
  return res.meta.changes ?? 0;
}

/**
 * Whether `slug` currently has an active paid-signup hold (either already paid
 * / provisioning, or an unexpired checkout reservation).
 */
export async function hasActivePaidSlugHold(
  env: Pick<Env, "PLATFORM_DB">,
  slug: string,
  now: number = Date.now(),
): Promise<boolean> {
  if (!slug) return false;
  const row = await env.PLATFORM_DB.prepare(
    `SELECT 1 AS x FROM paid_signup_intents
     WHERE slug = ?1
       AND (
         status IN ('paid', 'provisioning')
         OR (status IN ('pending_checkout', 'checkout_open') AND expires_at > ?2)
       )
     LIMIT 1`,
  )
    .bind(slug, now)
    .first<{ x: number }>();
  return row !== null;
}

/**
 * Reserves a short-lived slug hold (`PAID_SIGNUP_HOLD_MS`) for a paid signup
 * checkout intent. Validates plan inputs, clears any expired hold on `slug`,
 * verifies no active/cooling install or signup owns `slug`, and inserts a
 * `pending_checkout` row protected by `idx_paid_signup_intents_active_slug`.
 */
export async function reservePaidSlugHold(
  env: Env,
  input: ReservePaidSlugHoldInput,
  now: number = Date.now(),
): Promise<ReservePaidSlugHoldResult> {
  const ownerSub =
    typeof input.ownerSub === "string" ? input.ownerSub.trim() : "";
  const ownerEmail =
    typeof input.ownerEmail === "string" ? input.ownerEmail.trim() : "";
  const ownerHd =
    typeof input.ownerHd === "string" && input.ownerHd.trim()
      ? input.ownerHd.trim()
      : null;
  const slug = typeof input.slug === "string" ? input.slug : "";
  const tier = input.tier;
  const billingInterval = input.billingInterval;
  const seatCount = input.seatCount;

  if (
    !ownerSub ||
    !ownerEmail ||
    !slug ||
    signupSlugRule(slug) !== "ok" ||
    slug.startsWith(FIXTURE_SLUG_PREFIX) ||
    (tier !== "solo" && tier !== "team") ||
    (billingInterval !== "month" && billingInterval !== "year") ||
    !Number.isInteger(seatCount) ||
    (tier === "solo" && seatCount !== 1) ||
    (tier === "team" && (seatCount < 1 || seatCount > MAX_TEAM_SEATS)) ||
    !Number.isFinite(now)
  ) {
    return { ok: false, reason: "invalid_input" };
  }

  const intentId =
    typeof input.intentId === "string" && input.intentId.trim()
      ? input.intentId.trim()
      : ulid(now);
  const expiresAt = now + PAID_SIGNUP_HOLD_MS;

  // Release any expired hold on this slug so the partial unique index admits
  // the new reservation without waiting for the hourly cron sweep.
  await env.PLATFORM_DB.prepare(
    `UPDATE paid_signup_intents
     SET status = 'expired', updated_at = ?2
     WHERE slug = ?1
       AND status IN ('pending_checkout', 'checkout_open')
       AND expires_at <= ?2`,
  )
    .bind(slug, now)
    .run();

  const state = await slugState(env, slug, ownerSub, null, now);
  if (state !== "free") {
    return { ok: false, reason: "slug_taken" };
  }

  try {
    await env.PLATFORM_DB.prepare(
      `INSERT INTO paid_signup_intents (
        intent_id, owner_sub, owner_email, owner_hd, slug, tier,
        billing_interval, seat_count, stripe_checkout_session_id, status,
        expires_at, install_id, job_id, card_fingerprint_hash,
        created_at, updated_at
      ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, NULL, 'pending_checkout', ?9, NULL, NULL, NULL, ?10, ?10)`,
    )
      .bind(
        intentId,
        ownerSub,
        ownerEmail,
        ownerHd,
        slug,
        tier,
        billingInterval,
        seatCount,
        expiresAt,
        now,
      )
      .run();
  } catch (err) {
    if (isUniqueConstraintError(err)) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes("intent_id")) {
        return { ok: false, reason: "invalid_input" };
      }
      return { ok: false, reason: "slug_taken" };
    }
    throw err;
  }

  return {
    ok: true,
    intent: {
      intentId,
      ownerSub,
      ownerEmail,
      ownerHd,
      slug,
      tier,
      billingInterval,
      seatCount,
      stripeCheckoutSessionId: null,
      status: "pending_checkout",
      expiresAt,
      installId: null,
      jobId: null,
      cardFingerprintHash: null,
      createdAt: now,
      updatedAt: now,
    },
  };
}

/**
 * Transitions an unexpired `pending_checkout` intent owned by `ownerSub` to
 * `checkout_open` and binds `stripe_checkout_session_id`.
 */
export async function attachCheckoutSession(
  env: Pick<Env, "PLATFORM_DB">,
  intentId: string,
  ownerSub: string,
  sessionId: string,
  now: number = Date.now(),
): Promise<AttachCheckoutSessionResult> {
  if (!intentId || !ownerSub || !sessionId?.trim() || !Number.isFinite(now)) {
    return { ok: false, reason: "invalid_input" };
  }
  try {
    const res = await env.PLATFORM_DB.prepare(
      `UPDATE paid_signup_intents
       SET status = 'checkout_open',
           stripe_checkout_session_id = ?3,
           updated_at = ?4
       WHERE intent_id = ?1
         AND owner_sub = ?2
         AND status = 'pending_checkout'
         AND expires_at > ?4`,
    )
      .bind(intentId, ownerSub, sessionId.trim(), now)
      .run();
    if ((res.meta.changes ?? 0) === 0) {
      return { ok: false, reason: "not_found" };
    }
  } catch (err) {
    if (isUniqueConstraintError(err)) {
      return { ok: false, reason: "session_conflict" };
    }
    throw err;
  }
  const intent = await getPaidIntentForOwner(env, intentId, ownerSub);
  if (!intent) return { ok: false, reason: "not_found" };
  return { ok: true, intent };
}

/**
 * Releases an unpaid slug hold (`pending_checkout` or `checkout_open`) owned
 * by `ownerSub` to `'cancelled' | 'expired' | 'failed'`. Never overwrites a
 * paid, provisioning, or ready intent.
 */
export async function releasePaidSlugHold(
  env: Pick<Env, "PLATFORM_DB">,
  intentId: string,
  ownerSub: string,
  nextStatus: "cancelled" | "expired" | "failed",
  now: number = Date.now(),
): Promise<boolean> {
  if (
    !intentId ||
    !ownerSub ||
    (nextStatus !== "cancelled" &&
      nextStatus !== "expired" &&
      nextStatus !== "failed") ||
    !Number.isFinite(now)
  ) {
    return false;
  }
  const res = await env.PLATFORM_DB.prepare(
    `UPDATE paid_signup_intents
     SET status = ?3, updated_at = ?4
     WHERE intent_id = ?1
       AND owner_sub = ?2
       AND status IN ('pending_checkout', 'checkout_open')`,
  )
    .bind(intentId, ownerSub, nextStatus, now)
    .run();
  return (res.meta.changes ?? 0) > 0;
}

/** Reads a single paid signup intent strictly scoped to `ownerSub`. */
export async function getPaidIntentForOwner(
  env: Pick<Env, "PLATFORM_DB">,
  intentId: string,
  ownerSub: string,
): Promise<PaidSignupIntent | null> {
  if (!intentId || !ownerSub) return null;
  const row = await env.PLATFORM_DB.prepare(
    `SELECT ${INTENT_COLUMNS}
     FROM paid_signup_intents
     WHERE intent_id = ?1 AND owner_sub = ?2
     LIMIT 1`,
  )
    .bind(intentId, ownerSub)
    .first<PaidIntentRow>();
  return row ? rowToIntent(row) : null;
}
