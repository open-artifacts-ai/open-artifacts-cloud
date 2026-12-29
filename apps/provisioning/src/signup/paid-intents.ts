import { signupSlugRule } from "@oa/provisioning-contract";
import type { Env } from "../env.js";
import { FIXTURE_SLUG_PREFIX } from "../facts.js";
import {
  SLUG_REUSE_COOLDOWN_MS,
  SLUG_UNMAP_SETTLE_MS,
  slugState,
} from "../routes/reads.js";
import { guard } from "../services/jobs.js";
import { ulid } from "../ulid.js";

// Production paid multi-workspace signup intents & lifetime trial eligibility
// (open-artifacts-cloud#1175, spec d8Qtr32gPstewH5R v3).

/**
 * How long an unpaid Stripe Checkout slug reservation holds a slug.
 * Stripe Checkout enforces a 30-minute minimum expires_at (Billing uses 31m),
 * so the platform hold defaults to 35m and never expires while payment is open.
 */
export const PAID_SIGNUP_HOLD_MS = 35 * 60_000;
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
  checkoutEmail: string;
  ownerHd: string | null;
  slug: string;
  tier: PaidSignupTier;
  billingInterval: PaidSignupBillingInterval;
  seatCount: number;
  billingRef: string | null;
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
  checkoutEmail: string;
  ownerHd?: string | null;
  slug: string;
  tier: PaidSignupTier | string;
  billingInterval: PaidSignupBillingInterval | string;
  seatCount: number;
  intentId?: string;
}

export type ReservePaidSlugHoldResult =
  | { ok: true; intent: PaidSignupIntent }
  | { ok: false; reason: "slug_taken" | "slug_cooling" | "invalid_input" };

export type AttachCheckoutRefResult =
  | { ok: true; intent: PaidSignupIntent }
  | { ok: false; reason: "invalid_input" | "not_found" | "ref_conflict" };

export type TerminalUnpaidIntentStatus = "cancelled" | "expired" | "failed";

export type ReleasePaidSlugHoldResult =
  | { ok: true; status: TerminalUnpaidIntentStatus }
  | {
      ok: false;
      reason: "invalid_input" | "not_found" | "checkout_still_active";
    };

const isTerminalUnpaidStatus = (
  status: unknown,
): status is TerminalUnpaidIntentStatus =>
  status === "cancelled" || status === "expired" || status === "failed";

/**
 * Asks Billing (with `{ reconcile: true }`) whether a linked `checkout_open`
 * intent has reached a terminal unpaid outcome (`expired`, `cancelled`, or
 * `failed`). Requires positive `res.ok === true` and `res.terminal === true`;
 * any non-terminal status (`checkout_open`, `payment_pending`, `paid`,
 * `bound`), missing/non-true `terminal`, `{ ok: false }`, unbound RPC, or
 * thrown error fails closed and returns `null` so the slug hold stays
 * exclusive.
 */
async function confirmBillingTerminalUnpaidStatus(
  env: Pick<Env, "BILLING">,
  intentId: string,
): Promise<TerminalUnpaidIntentStatus | null> {
  if (!env.BILLING || typeof env.BILLING.getPaidSignupStatus !== "function") {
    return null;
  }
  try {
    const res = await env.BILLING.getPaidSignupStatus(intentId, {
      reconcile: true,
    });
    if (
      res?.ok === true &&
      res.terminal === true &&
      isTerminalUnpaidStatus(res.status)
    ) {
      return res.status;
    }
  } catch {
    // Fail closed: keep checkout_open exclusive when Billing is unavailable.
  }
  return null;
}

type PaidIntentRow = {
  intent_id: string;
  owner_sub: string;
  checkout_email: string;
  owner_hd: string | null;
  slug: string;
  tier: PaidSignupTier;
  billing_interval: PaidSignupBillingInterval;
  seat_count: number;
  billing_ref: string | null;
  status: PaidSignupIntentStatus;
  expires_at: number;
  install_id: string | null;
  job_id: string | null;
  card_fingerprint_hash: string | null;
  created_at: number;
  updated_at: number;
};

const INTENT_COLUMNS = `intent_id, owner_sub, checkout_email, owner_hd, slug, tier,
  billing_interval, seat_count, billing_ref, status, expires_at,
  install_id, job_id, card_fingerprint_hash, created_at, updated_at`;

const rowToIntent = (r: PaidIntentRow): PaidSignupIntent => ({
  intentId: r.intent_id,
  ownerSub: r.owner_sub,
  checkoutEmail: r.checkout_email,
  ownerHd: r.owner_hd,
  slug: r.slug,
  tier: r.tier,
  billingInterval: r.billing_interval,
  seatCount: r.seat_count,
  billingRef: r.billing_ref,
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

const isConstraintError = (err: unknown): boolean => {
  const msg = err instanceof Error ? err.message : String(err);
  return /constraint/i.test(msg);
};

/**
 * Shared predicate for `one_trial_lifetime`: true iff `?1` (`owner_sub`) has
 * any `signup_accounts` row that is NOT a never-created failed attempt
 * (`freed_at IS NOT NULL`, `signups.status = 'failed'`, `signups.install_id IS
 * NULL`, and no `installs` row for `jobs.install_id` where `jobs.id =
 * signups.job_id`).
 */
export const CONSUMED_TRIAL_EXISTS_SQL = `EXISTS (
  SELECT 1 FROM signup_accounts a
  LEFT JOIN signups s ON s.signup_id = a.signup_id
  WHERE a.owner_sub = ?1
    AND (
      a.freed_at IS NULL
      OR NOT (
        s.signup_id IS NOT NULL
        AND s.status = 'failed'
        AND s.install_id IS NULL
        AND NOT EXISTS (
          SELECT 1 FROM jobs j
          JOIN installs i ON i.id = j.install_id
          WHERE j.id = s.job_id
        )
      )
    )
)`;

/**
 * Shared predicate for an active paid-signup slug hold on `?1` (`slug`) at `?2`
 * (`now`): any linked checkout (`checkout_open`) or paid/provisioning intent
 * stays exclusive regardless of `expires_at` until Billing confirms a terminal
 * outcome; only unattached `pending_checkout` holds expire by wall clock.
 */
export const ACTIVE_PAID_HOLD_EXISTS_SQL = `EXISTS (
  SELECT 1 FROM paid_signup_intents
  WHERE slug = ?1
    AND (
      status IN ('checkout_open', 'paid', 'provisioning')
      OR (status = 'pending_checkout' AND expires_at > ?2)
    )
)`;

const ACTIVE_PAID_HOLD_EXCLUDING_INTENT_EXISTS_SQL = `EXISTS (
  SELECT 1 FROM paid_signup_intents
  WHERE slug = ?1
    AND intent_id <> ?3
    AND (
      status IN ('checkout_open', 'paid', 'provisioning')
      OR (status = 'pending_checkout' AND expires_at > ?2)
    )
)`;

/**
 * One free 30-day Solo trial per account lifetime (`one_trial_lifetime`).
 * Deleting or purging a prior trial workspace does NOT reset free-trial
 * eligibility, while a failed first-signup attempt that was freed before any
 * install row was created stays eligible to retry.
 */
export async function everClaimedTrial(
  env: Pick<Env, "PLATFORM_DB">,
  sub: string,
): Promise<boolean> {
  if (!sub) return false;
  const row = await env.PLATFORM_DB.prepare(
    `SELECT 1 AS x WHERE ${CONSUMED_TRIAL_EXISTS_SQL}`,
  )
    .bind(sub)
    .first<{ x: number }>();
  return row !== null;
}

/**
 * Atomic D1 batch guard asserting `ownerSub` has NOT consumed their lifetime
 * free trial (mirrors `everClaimedTrial` at write time).
 */
export function guardNoConsumedTrial(
  env: Env,
  ownerSub: string,
): D1PreparedStatement {
  return guard(
    env,
    `SELECT 1 WHERE NOT ${CONSUMED_TRIAL_EXISTS_SQL}`,
    ownerSub,
  );
}

/**
 * Atomic D1 batch guard asserting `slug` has NO active paid-signup hold at
 * `now` (mirrors `hasActivePaidSlugHold` at write time). When `excludeIntentId`
 * is provided, that intent's own hold is excluded (e.g. Admin R12 recovery of
 * a failed paid signup).
 */
export function guardNoActivePaidSlugHold(
  env: Env,
  slug: string,
  now: number,
  excludeIntentId?: string,
): D1PreparedStatement {
  if (excludeIntentId) {
    return guard(
      env,
      `SELECT 1 WHERE NOT ${ACTIVE_PAID_HOLD_EXCLUDING_INTENT_EXISTS_SQL}`,
      slug,
      now,
      excludeIntentId,
    );
  }
  return guard(
    env,
    `SELECT 1 WHERE NOT ${ACTIVE_PAID_HOLD_EXISTS_SQL}`,
    slug,
    now,
  );
}

/**
 * Sweeps stale unpaid holds:
 * 1. Unattached `pending_checkout` rows with `expires_at <= now` expire by
 *    wall clock.
 * 2. Linked `checkout_open` rows with `expires_at <= now` (bounded batch of 50,
 *    ordered by `updated_at ASC, expires_at ASC, intent_id ASC`) are reconciled
 *    against `env.BILLING.getPaidSignupStatus(id, { reconcile: true })` and
 *    transitioned ONLY when Billing positively confirms `ok: true`,
 *    `terminal: true`, and a terminal unpaid outcome (`expired`, `cancelled`,
 *    or `failed`). Non-terminal or unconfirmed rows keep `checkout_open` and
 *    `expires_at` intact while advancing `updated_at = MAX(now, updated_at + 1)`
 *    so subsequent sweeps rotate past >50 pending rows without starvation.
 */
export async function expireStalePaidIntents(
  env: Pick<Env, "PLATFORM_DB" | "BILLING">,
  now: number = Date.now(),
): Promise<number> {
  const unattached = await env.PLATFORM_DB.prepare(
    `UPDATE paid_signup_intents
     SET status = 'expired', updated_at = ?1
     WHERE status = 'pending_checkout'
       AND expires_at <= ?1`,
  )
    .bind(now)
    .run();
  let released = unattached.meta.changes ?? 0;

  if (env.BILLING && typeof env.BILLING.getPaidSignupStatus === "function") {
    const staleOpen = (
      await env.PLATFORM_DB.prepare(
        `SELECT intent_id, updated_at
         FROM paid_signup_intents
         WHERE status = 'checkout_open'
           AND expires_at <= ?1
         ORDER BY updated_at ASC, expires_at ASC, intent_id ASC
         LIMIT 50`,
      )
        .bind(now)
        .all<{
          intent_id: string;
          updated_at: number;
        }>()
    ).results;

    for (const row of staleOpen) {
      const terminal = await confirmBillingTerminalUnpaidStatus(
        env,
        row.intent_id,
      );
      if (!terminal) {
        const nextUpdatedAt = Math.max(now, row.updated_at + 1);
        await env.PLATFORM_DB.prepare(
          `UPDATE paid_signup_intents
           SET updated_at = ?1
           WHERE intent_id = ?2
             AND status = 'checkout_open'`,
        )
          .bind(nextUpdatedAt, row.intent_id)
          .run();
        continue;
      }
      const upd = await env.PLATFORM_DB.prepare(
        `UPDATE paid_signup_intents
         SET status = ?2, updated_at = ?3
         WHERE intent_id = ?1
           AND status = 'checkout_open'`,
      )
        .bind(row.intent_id, terminal, now)
        .run();
      released += upd.meta.changes ?? 0;
    }
  }

  return released;
}

/**
 * Whether `slug` currently has an active paid-signup hold (either already paid
 * / provisioning, or an unexpired checkout reservation). When `excludeIntentId`
 * is provided, that intent's own hold is excluded.
 */
export async function hasActivePaidSlugHold(
  env: Pick<Env, "PLATFORM_DB">,
  slug: string,
  now: number = Date.now(),
  excludeIntentId?: string,
): Promise<boolean> {
  if (!slug) return false;
  const row = excludeIntentId
    ? await env.PLATFORM_DB.prepare(
        `SELECT 1 AS x WHERE ${ACTIVE_PAID_HOLD_EXCLUDING_INTENT_EXISTS_SQL}`,
      )
        .bind(slug, now, excludeIntentId)
        .first<{ x: number }>()
    : await env.PLATFORM_DB.prepare(
        `SELECT 1 AS x WHERE ${ACTIVE_PAID_HOLD_EXISTS_SQL}`,
      )
        .bind(slug, now)
        .first<{ x: number }>();
  return row !== null;
}

/**
 * Finds the active `'provisioning'` paid signup intent backing a signup
 * (matched by stable `signup_id` stored in `paid_signup_intents.job_id`).
 */
export async function findPaidProvisioningIntentForSignup(
  env: Pick<Env, "PLATFORM_DB">,
  input: { signupId: string; installId: string; slug: string },
): Promise<PaidSignupIntent | null> {
  if (!input.signupId || !input.installId || !input.slug) return null;
  const row = await env.PLATFORM_DB.prepare(
    `SELECT ${INTENT_COLUMNS}
     FROM paid_signup_intents
     WHERE job_id = ?1
       AND install_id = ?2
       AND slug = ?3
       AND status = 'provisioning'
       AND billing_ref IS NOT NULL
     LIMIT 1`,
  )
    .bind(input.signupId, input.installId, input.slug)
    .first<PaidIntentRow>();
  return row ? rowToIntent(row) : null;
}

/**
 * Looks up an active `'pending_checkout'` (unexpired) or `'checkout_open'`
 * intent owned by `ownerSub` matching the exact checkout parameters so a
 * same-owner retry after a lost `createPaidSignupCheckout` RPC reply can
 * safely resume the existing `intentId` via Billing's idempotent RPC.
 */
export async function findResumablePaidIntent(
  env: Pick<Env, "PLATFORM_DB">,
  input: {
    ownerSub: string;
    checkoutEmail: string;
    slug: string;
    tier: PaidSignupTier;
    billingInterval: PaidSignupBillingInterval;
    seatCount: number;
  },
  now: number = Date.now(),
): Promise<PaidSignupIntent | null> {
  if (!input.ownerSub || !input.checkoutEmail || !input.slug) return null;
  const row = await env.PLATFORM_DB.prepare(
    `SELECT ${INTENT_COLUMNS}
     FROM paid_signup_intents
     WHERE slug = ?1
       AND owner_sub = ?2
       AND checkout_email = ?3
       AND tier = ?4
       AND billing_interval = ?5
       AND seat_count = ?6
       AND (
         status = 'checkout_open'
         OR (status = 'pending_checkout' AND expires_at > ?7)
       )
     LIMIT 1`,
  )
    .bind(
      input.slug,
      input.ownerSub,
      input.checkoutEmail,
      input.tier,
      input.billingInterval,
      input.seatCount,
      now,
    )
    .first<PaidIntentRow>();
  return row ? rowToIntent(row) : null;
}

/**
 * Reserves a short-lived slug hold (`PAID_SIGNUP_HOLD_MS`) for a paid signup
 * checkout intent. Validates plan inputs, fast-checks `slugState`, and executes
 * stale-hold expiry, `INSERT INTO paid_signup_intents`, and atomic write-time
 * guards against live installs, live/non-failed signups, unmap settle windows,
 * and other-owner cooldown tombstones inside a single D1 batch.
 */
export async function reservePaidSlugHold(
  env: Env,
  input: ReservePaidSlugHoldInput,
  now: number = Date.now(),
): Promise<ReservePaidSlugHoldResult> {
  const ownerSub =
    typeof input.ownerSub === "string" ? input.ownerSub.trim() : "";
  const checkoutEmail =
    typeof input.checkoutEmail === "string" ? input.checkoutEmail.trim() : "";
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
    !checkoutEmail ||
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

  const state = await slugState(env, slug, ownerSub, null, now);
  if (state === "cooling") {
    return { ok: false, reason: "slug_cooling" };
  }
  if (state === "taken") {
    return { ok: false, reason: "slug_taken" };
  }

  const intentId =
    typeof input.intentId === "string" && input.intentId.trim()
      ? input.intentId.trim()
      : ulid(now);
  const expiresAt = now + PAID_SIGNUP_HOLD_MS;

  try {
    await env.PLATFORM_DB.batch([
      // Release any expired unattached hold on this slug so the partial unique
      // index admits the new reservation without waiting for the hourly cron.
      // Never expire a linked `checkout_open` hold by wall clock.
      env.PLATFORM_DB.prepare(
        `UPDATE paid_signup_intents
         SET status = 'expired', updated_at = ?2
         WHERE slug = ?1
           AND status = 'pending_checkout'
           AND expires_at <= ?2`,
      ).bind(slug, now),
      env.PLATFORM_DB.prepare(
        `INSERT INTO paid_signup_intents (
          intent_id, owner_sub, checkout_email, owner_hd, slug, tier,
          billing_interval, seat_count, billing_ref, status,
          expires_at, install_id, job_id, card_fingerprint_hash,
          created_at, updated_at
        ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, NULL, 'pending_checkout', ?9, NULL, NULL, NULL, ?10, ?10)`,
      ).bind(
        intentId,
        ownerSub,
        checkoutEmail,
        ownerHd,
        slug,
        tier,
        billingInterval,
        seatCount,
        expiresAt,
        now,
      ),
      // Atomic write-time fence against live installs on slug (or tombstone).
      guard(
        env,
        `SELECT 1 WHERE NOT EXISTS (
          SELECT 1 FROM installs i
          WHERE (i.slug = ?1 OR substr(i.slug, 1, length(?1) + 1) = ?1 || '~')
            AND i.state <> 'deleted'
        )`,
        slug,
      ),
      // Atomic write-time fence against live/pending/queued/creating/ready R4/R12
      // signups not backed by a deleted install.
      guard(
        env,
        `SELECT 1 WHERE NOT EXISTS (
          SELECT 1 FROM signups s
          LEFT JOIN installs i ON i.id = s.install_id
          WHERE (s.slug = ?1 OR substr(s.slug, 1, length(?1) + 1) = ?1 || '~')
            AND s.status <> 'failed'
            AND (i.state IS NULL OR i.state <> 'deleted')
        )`,
        slug,
      ),
      // Atomic write-time fence mirroring slugState()'s newest-purge settle &
      // other-owner cooldown rules on deleted installs / tombstones.
      guard(
        env,
        `SELECT 1 WHERE NOT EXISTS (
          SELECT 1 FROM (
            SELECT COALESCE(i.updated_at, ?2) AS at,
                   'install:' || i.id AS k,
                   COALESCE(
                     (SELECT l.owner_sub FROM install_lifecycle l WHERE l.install_id = i.id),
                     (SELECT s.owner_sub FROM signups s WHERE s.install_id = i.id)
                   ) AS owner
            FROM installs i
            WHERE (i.slug = ?1 OR substr(i.slug, 1, length(?1) + 1) = ?1 || '~')
              AND i.state = 'deleted'
            UNION ALL
            SELECT COALESCE(i.updated_at, ?2) AS at,
                   'signup:' || s.signup_id AS k,
                   s.owner_sub AS owner
            FROM signups s
            JOIN installs i ON i.id = s.install_id
            WHERE (s.slug = ?1 OR substr(s.slug, 1, length(?1) + 1) = ?1 || '~')
              AND s.status <> 'failed'
              AND i.state = 'deleted'
            ORDER BY at DESC, k DESC
            LIMIT 1
          ) latest
          WHERE (?2 - latest.at) < ?3
             OR ((?2 - latest.at) < ?4 AND (latest.owner IS NULL OR latest.owner <> ?5))
        )`,
        slug,
        now,
        SLUG_UNMAP_SETTLE_MS,
        SLUG_REUSE_COOLDOWN_MS,
        ownerSub,
      ),
    ]);
  } catch (err) {
    if (isConstraintError(err)) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes("intent_id")) {
        return { ok: false, reason: "invalid_input" };
      }
      if (!isUniqueConstraintError(err)) {
        const afterState = await slugState(env, slug, ownerSub, null, now);
        if (afterState === "cooling") {
          return { ok: false, reason: "slug_cooling" };
        }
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
      checkoutEmail,
      ownerHd,
      slug,
      tier,
      billingInterval,
      seatCount,
      billingRef: null,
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
 * `checkout_open`, binds the opaque `billing_ref` returned by Billing, and
 * ensures `expires_at` covers at least `billingExpiresAt` (`MAX(expires_at,
 * billingExpiresAt)`).
 */
export async function attachCheckoutRef(
  env: Pick<Env, "PLATFORM_DB">,
  intentId: string,
  ownerSub: string,
  billingRef: string,
  billingExpiresAt: number,
  now: number = Date.now(),
): Promise<AttachCheckoutRefResult> {
  if (
    !intentId ||
    !ownerSub ||
    !billingRef?.trim() ||
    !Number.isFinite(billingExpiresAt) ||
    !Number.isFinite(now) ||
    billingExpiresAt <= now
  ) {
    return { ok: false, reason: "invalid_input" };
  }
  try {
    const res = await env.PLATFORM_DB.prepare(
      `UPDATE paid_signup_intents
       SET status = 'checkout_open',
           billing_ref = ?3,
           expires_at = MAX(expires_at, ?4),
           updated_at = ?5
       WHERE intent_id = ?1
         AND owner_sub = ?2
         AND status = 'pending_checkout'
         AND expires_at > ?5`,
    )
      .bind(intentId, ownerSub, billingRef.trim(), billingExpiresAt, now)
      .run();
    if ((res.meta.changes ?? 0) === 0) {
      return { ok: false, reason: "not_found" };
    }
  } catch (err) {
    if (isUniqueConstraintError(err)) {
      return { ok: false, reason: "ref_conflict" };
    }
    throw err;
  }
  const intent = await getPaidIntentForOwner(env, intentId, ownerSub);
  if (!intent) return { ok: false, reason: "not_found" };
  return { ok: true, intent };
}

/**
 * Releases an unpaid slug hold owned by `ownerSub`.
 * - Unattached `pending_checkout` holds release directly to `nextStatus`.
 * - Linked `checkout_open` holds require positive terminal unpaid confirmation
 *   from `env.BILLING.getPaidSignupStatus(intentId, { reconcile: true })`;
 *   otherwise fails closed with `{ ok: false, reason: "checkout_still_active" }`.
 * - Never overwrites a `paid`, `provisioning`, or `ready` intent.
 */
export async function releasePaidSlugHold(
  env: Pick<Env, "PLATFORM_DB" | "BILLING">,
  intentId: string,
  ownerSub: string,
  nextStatus: TerminalUnpaidIntentStatus,
  now: number = Date.now(),
): Promise<ReleasePaidSlugHoldResult> {
  if (
    !intentId ||
    !ownerSub ||
    !isTerminalUnpaidStatus(nextStatus) ||
    !Number.isFinite(now)
  ) {
    return { ok: false, reason: "invalid_input" };
  }

  // Unattached holds can be released directly (e.g., checkout creation failed
  // before a Billing ref was ever linked).
  const direct = await env.PLATFORM_DB.prepare(
    `UPDATE paid_signup_intents
     SET status = ?3, updated_at = ?4
     WHERE intent_id = ?1
       AND owner_sub = ?2
       AND status = 'pending_checkout'`,
  )
    .bind(intentId, ownerSub, nextStatus, now)
    .run();
  if ((direct.meta.changes ?? 0) > 0) {
    return { ok: true, status: nextStatus };
  }

  const intent = await getPaidIntentForOwner(env, intentId, ownerSub);
  if (intent?.status !== "checkout_open") {
    return { ok: false, reason: "not_found" };
  }

  const terminal = await confirmBillingTerminalUnpaidStatus(env, intentId);
  if (!terminal) {
    return { ok: false, reason: "checkout_still_active" };
  }

  const res = await env.PLATFORM_DB.prepare(
    `UPDATE paid_signup_intents
     SET status = ?3, updated_at = ?4
     WHERE intent_id = ?1
       AND owner_sub = ?2
       AND status = 'checkout_open'`,
  )
    .bind(intentId, ownerSub, terminal, now)
    .run();
  if ((res.meta.changes ?? 0) === 0) {
    return { ok: false, reason: "not_found" };
  }
  return { ok: true, status: terminal };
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
