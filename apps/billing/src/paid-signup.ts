// Paid multi-workspace signup checkout, webhook fulfillment, reconciliation,
// and atomic install binding (open-artifacts-cloud#1175 Slice 2).
//
// Each paid workspace receives its own dedicated Stripe Customer and
// Subscription (no free trial). Raw Stripe IDs (`cus_`, `sub_`, `cs_`) and raw
// card fingerprints never leave billing or appear in RPC answers or logs.

import {
  type BillingInterval,
  catalogPlanPriceCents,
  createPaidSignupCheckoutSession,
  createPaidSignupCustomer,
  extractSubscriptionPriceSnapshot,
  MAX_WEBHOOK_BODY,
  OFFER_CATALOG_REVISION,
  type PricingBasis,
  parseEvent,
  pricesOf,
  retrieveCheckoutSession,
  retrieveSubscription,
  type StripeConfig,
  setCustomerInstallMetadata,
  setSubscriptionInstallMetadata,
  statusFromSubscription,
  verifyStripeSignature,
} from "@oa/billing-core";
import { isValidSlug, type Env as OaEnv } from "@oa/provision/names";

export interface PaidSignupEnv {
  BILLING_DB: D1Database;
  OA_ENV: OaEnv;
  STRIPE_SECRET_KEY?: string;
  STRIPE_WEBHOOK_SECRET?: string;
  STRIPE_PRICE_TEAM: string;
  STRIPE_PRICE_BUSINESS: string;
  STRIPE_PRICE_SOLO_MONTHLY: string;
  STRIPE_PRICE_SOLO_YEARLY: string;
  STRIPE_PRICE_SOLO_MONTHLY_LEGACY?: string;
  STRIPE_PRICE_SOLO_YEARLY_LEGACY?: string;
  STRIPE_PRICE_TEAM_YEARLY: string;
  STRIPE_PRICE_BUSINESS_YEARLY: string;
  STRIPE_PRICE_AI_TOPUP_5?: string;
  STRIPE_PRICE_AI_TOPUP_20?: string;
  STRIPE_PRICE_AI_TOPUP_10?: string;
  STRIPE_PRICE_AI_TOPUP_24?: string;
  PER_MEMBER_FROM?: string;
}

export type PaidSignupTier = "solo" | "team";
export type PaidSignupStatus =
  | "checkout_open"
  | "paid"
  | "bound"
  | "expired"
  | "cancelled";

export interface CreatePaidSignupCheckoutInput {
  intentId: string;
  ownerSub: string;
  ownerEmail: string;
  slug: string;
  tier: PaidSignupTier;
  interval: BillingInterval;
  seatCount: number;
  successUrl: string;
  cancelUrl: string;
}

export type CreatePaidSignupCheckoutError =
  | "bad_request"
  | "conflict"
  | "unavailable";

export type CreatePaidSignupCheckoutResult =
  | { ok: true; checkoutUrl: string; expiresAt: number }
  | { ok: false; error: CreatePaidSignupCheckoutError };

export type PaidSignupStatusResult =
  | {
      ok: true;
      status: PaidSignupStatus;
      tier: PaidSignupTier;
      interval: BillingInterval;
      seatCount: number;
      installId: string | null;
      cardFingerprintHash: string | null;
      paidAt: number | null;
    }
  | { ok: false; error: "bad_request" | "not_found" | "unavailable" };

export type BindPaidSignupInstallError =
  | "bad_request"
  | "not_found"
  | "not_paid"
  | "already_bound"
  | "unavailable";

export type BindPaidSignupInstallResult =
  | { ok: true; tier: PaidSignupTier; status: "active" }
  | { ok: false; error: BindPaidSignupInstallError };

const PAID_SIGNUP_INTENT_ID = /^[a-zA-Z0-9_-]{8,80}$/;
const INSTALL_ID = /^i[a-z0-9]{11}$/;
const PRICE_ID = /^price_[A-Za-z0-9]{1,255}$/;
const CUSTOMER_ID = /^cus_[A-Za-z0-9]{1,255}$/;
const SUB_ID = /^sub_[A-Za-z0-9]{1,255}$/;
const CHECKOUT_SESSION_ID = /^cs_[A-Za-z0-9_]{1,255}$/;
const CHECKOUT_URL = /^https:\/\/checkout\.stripe\.com\//;
const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,189}$/;
const CARD_FP_DOMAIN = "oa-billing-card-fp-v1:";
const PAID_SIGNUP_TTL_SEC = 30 * 60;
const UNKNOWN_RETRY_S = 3600;
const MAX_URL_LENGTH = 2048;

const encoder = new TextEncoder();

interface PaidSignupRow {
  intent_id: string;
  owner_sub: string;
  checkout_email: string;
  slug: string;
  tier: PaidSignupTier;
  billing_interval: BillingInterval;
  seat_count: number;
  stripe_customer_id: string;
  stripe_checkout_session_id: string;
  stripe_subscription_id: string | null;
  status: PaidSignupStatus;
  install_id: string | null;
  card_fingerprint_hash: string | null;
  price_id: string | null;
  unit_amount_cents: number | null;
  currency: string | null;
  current_period_end: number | null;
  expires_at: number;
  paid_at: number | null;
  bound_at: number | null;
  created_at: number;
  updated_at: number;
}

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const normalizeEmail = (v: unknown): string | null => {
  if (typeof v !== "string") return null;
  const e = v.trim().toLowerCase();
  return e.length <= 254 && EMAIL.test(e) ? e : null;
};

const stripeConfig = (env: PaidSignupEnv): StripeConfig => ({
  secretKey: env.STRIPE_SECRET_KEY ?? "",
  ...(env.OA_ENV === "prod" ? { live: true } : {}),
});

const perMemberEnabled = (env: PaidSignupEnv): boolean => {
  const n = Number(env.PER_MEMBER_FROM);
  return Boolean(env.PER_MEMBER_FROM) && Number.isFinite(n) && n > 0;
};

const pricingBasisFor = (
  env: PaidSignupEnv,
  tier: PaidSignupTier,
): PricingBasis =>
  tier === "solo"
    ? "flat"
    : perMemberEnabled(env)
      ? "per_member"
      : "per_creator";

const configuredPriceFor = (
  env: PaidSignupEnv,
  tier: PaidSignupTier,
  interval: BillingInterval,
): string | null => {
  const raw =
    tier === "solo"
      ? interval === "month"
        ? env.STRIPE_PRICE_SOLO_MONTHLY
        : env.STRIPE_PRICE_SOLO_YEARLY
      : interval === "month"
        ? env.STRIPE_PRICE_TEAM
        : env.STRIPE_PRICE_TEAM_YEARLY;
  return typeof raw === "string" && PRICE_ID.test(raw) ? raw : null;
};

const hasControlChar = (s: string): boolean => {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c <= 0x1f || c === 0x7f) return true;
  }
  return false;
};

/** Exact signup host allowlist for Checkout return/cancel redirects (zero open-redirect risk). */
export function isSignupRedirectUrl(raw: unknown, oaEnv: OaEnv): raw is string {
  if (
    typeof raw !== "string" ||
    raw.length === 0 ||
    raw.length > MAX_URL_LENGTH ||
    raw.includes("\\") ||
    hasControlChar(raw)
  )
    return false;
  if (oaEnv !== "prod" && oaEnv !== "staging") return false;
  const expectedHost =
    oaEnv === "prod"
      ? "signup.open-artifacts.app"
      : "signup.open-artifacts-staging.app";
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }
  return (
    u.protocol === "https:" &&
    u.username === "" &&
    u.password === "" &&
    u.port === "" &&
    u.hostname === expectedHost
  );
}

/**
 * Domain-separated HMAC-SHA-256 hash of Stripe's `card.fingerprint` keyed with
 * `STRIPE_WEBHOOK_SECRET` (fallback `STRIPE_SECRET_KEY`). Raw card fingerprints
 * are never stored, logged, or returned.
 */
export async function hashCardFingerprint(
  fingerprint: string,
  secret: string,
): Promise<string | null> {
  const fp = fingerprint.trim();
  if (!fp || !secret) return null;
  const derived = await crypto.subtle.digest(
    "SHA-256",
    encoder.encode(`${CARD_FP_DOMAIN}${secret}`),
  );
  const key = await crypto.subtle.importKey(
    "raw",
    derived,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = new Uint8Array(
    await crypto.subtle.sign("HMAC", key, encoder.encode(fp)),
  );
  let hex = "";
  for (const b of mac) hex += b.toString(16).padStart(2, "0");
  return hex;
}

const fpSecret = (env: PaidSignupEnv): string =>
  env.STRIPE_WEBHOOK_SECRET || env.STRIPE_SECRET_KEY || "";

function extractCardFingerprint(
  sub: Record<string, unknown> | null,
): string | null {
  if (!sub) return null;
  const fromPm = (pm: unknown): string | null => {
    if (!isObj(pm) || !isObj(pm.card)) return null;
    const fp = pm.card.fingerprint;
    return typeof fp === "string" && fp.trim().length > 0 ? fp.trim() : null;
  };
  const direct = fromPm(sub.default_payment_method);
  if (direct) return direct;
  if (isObj(sub.customer) && isObj(sub.customer.invoice_settings)) {
    const custFp = fromPm(sub.customer.invoice_settings.default_payment_method);
    if (custFp) return custFp;
  }
  return null;
}

const toMs = (v: unknown): number | null =>
  typeof v === "number" && Number.isFinite(v) && v > 0 ? v * 1000 : null;

function periodEndOfSub(sub: Record<string, unknown> | null): number | null {
  if (!sub) return null;
  const direct = toMs(sub.current_period_end);
  if (direct !== null) return direct;
  const items =
    isObj(sub.items) && Array.isArray(sub.items.data) ? sub.items.data : [];
  const first = isObj(items[0]) ? items[0] : null;
  return first ? toMs(first.current_period_end) : null;
}

const idString = (v: unknown, re: RegExp): string | null => {
  const id = isObj(v) ? v.id : v;
  return typeof id === "string" && re.test(id) ? id : null;
};

const SELECT_PAID_SIGNUP_SQL =
  "SELECT intent_id, owner_sub, checkout_email, slug, tier, billing_interval, seat_count, stripe_customer_id, stripe_checkout_session_id, stripe_subscription_id, status, install_id, card_fingerprint_hash, price_id, unit_amount_cents, currency, current_period_end, expires_at, paid_at, bound_at, created_at, updated_at FROM paid_signups WHERE intent_id = ?1";

const INSERT_PAID_SIGNUP_SQL =
  "INSERT INTO paid_signups (intent_id, owner_sub, checkout_email, slug, tier, billing_interval, seat_count, stripe_customer_id, stripe_checkout_session_id, status, expires_at, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, 'checkout_open', ?10, ?11, ?11) ON CONFLICT (intent_id) DO NOTHING";

const MARK_PAID_SQL =
  "UPDATE paid_signups SET status = 'paid', stripe_subscription_id = ?1, card_fingerprint_hash = coalesce(?2, card_fingerprint_hash), price_id = ?3, unit_amount_cents = ?4, currency = ?5, current_period_end = ?6, paid_at = coalesce(paid_at, ?7), updated_at = ?8 WHERE intent_id = ?9 AND status = 'checkout_open' AND stripe_customer_id = ?10 AND stripe_checkout_session_id = ?11";

const MARK_EXPIRED_SQL =
  "UPDATE paid_signups SET status = 'expired', updated_at = ?1 WHERE intent_id = ?2 AND status = 'checkout_open' AND stripe_customer_id = ?3 AND stripe_checkout_session_id = ?4";

const MARK_EXPIRED_BY_INTENT_SQL =
  "UPDATE paid_signups SET status = 'expired', updated_at = ?1 WHERE intent_id = ?2 AND status = 'checkout_open'";

const BIND_SIGNUP_SQL =
  "UPDATE paid_signups SET status = 'bound', install_id = ?1, bound_at = ?2, updated_at = ?2 WHERE intent_id = ?3 AND status = 'paid' AND NOT EXISTS (SELECT 1 FROM tiers WHERE install_id = ?1 AND (stripe_customer_id IS NOT NULL OR stripe_subscription_id IS NOT NULL))";

const BIND_TIER_SQL = `INSERT INTO tiers (
  install_id, tier, status, stripe_customer_id, stripe_subscription_id,
  solo_checked_out, billing_interval, renews_at,
  price_id, unit_amount_cents, currency, price_interval, interval_count,
  price_quantity, pricing_basis, price_source_subscription_id, price_observed_at,
  offer_revision, pricing_legacy, has_payment_method, sub_has_payment_method,
  current_period_end, version, updated_at
)
SELECT
  ?1, ?2, 'active', ?3, ?4,
  ?5, ?6, ?7,
  ?8, ?9, ?10, ?6, 1,
  ?11, ?12, ?4, ?13,
  ?14, 0, 1, 1,
  ?7, 1, ?13
WHERE changes() = 1
ON CONFLICT (install_id) DO UPDATE SET
  tier = excluded.tier,
  status = 'active',
  stripe_customer_id = excluded.stripe_customer_id,
  stripe_subscription_id = excluded.stripe_subscription_id,
  solo_checked_out = excluded.solo_checked_out,
  billing_interval = excluded.billing_interval,
  renews_at = excluded.renews_at,
  price_id = excluded.price_id,
  unit_amount_cents = excluded.unit_amount_cents,
  currency = excluded.currency,
  price_interval = excluded.price_interval,
  interval_count = 1,
  price_quantity = excluded.price_quantity,
  pricing_basis = excluded.pricing_basis,
  price_source_subscription_id = excluded.price_source_subscription_id,
  price_observed_at = excluded.price_observed_at,
  offer_revision = excluded.offer_revision,
  pricing_legacy = 0,
  has_payment_method = 1,
  sub_has_payment_method = 1,
  current_period_end = excluded.current_period_end,
  version = tiers.version + 1,
  updated_at = excluded.updated_at`;

const INSERT_STRIPE_EVENT_SQL =
  "INSERT INTO stripe_events (event_id, received_at) VALUES (?1, ?2) ON CONFLICT (event_id) DO NOTHING";

const matchesRequest = (
  row: PaidSignupRow,
  ownerSub: string,
  email: string,
  slug: string,
  tier: PaidSignupTier,
  interval: BillingInterval,
  seatCount: number,
): boolean =>
  row.owner_sub === ownerSub &&
  row.checkout_email === email &&
  row.slug === slug &&
  row.tier === tier &&
  row.billing_interval === interval &&
  row.seat_count === seatCount;

/**
 * Creates a dedicated Stripe Customer and no-trial subscription Checkout
 * Session for a paid multi-workspace signup intent. Never throws and never
 * returns raw Stripe IDs.
 */
export async function operatorCreatePaidSignupCheckout(
  env: PaidSignupEnv,
  rawReq: unknown,
  pricesCollide: (env: PaidSignupEnv) => boolean,
): Promise<CreatePaidSignupCheckoutResult> {
  if (!isObj(rawReq)) return { ok: false, error: "bad_request" };
  const {
    intentId,
    ownerSub,
    ownerEmail,
    slug,
    tier,
    interval,
    seatCount,
    successUrl,
    cancelUrl,
  } = rawReq;
  if (typeof intentId !== "string" || !PAID_SIGNUP_INTENT_ID.test(intentId))
    return { ok: false, error: "bad_request" };
  if (
    typeof ownerSub !== "string" ||
    ownerSub.trim().length === 0 ||
    ownerSub.trim().length > 255 ||
    hasControlChar(ownerSub)
  )
    return { ok: false, error: "bad_request" };
  const normalizedSub = ownerSub.trim();
  const email = normalizeEmail(ownerEmail);
  if (email === null) return { ok: false, error: "bad_request" };
  if (typeof slug !== "string" || !isValidSlug(slug))
    return { ok: false, error: "bad_request" };
  if (tier !== "solo" && tier !== "team")
    return { ok: false, error: "bad_request" };
  if (interval !== "month" && interval !== "year")
    return { ok: false, error: "bad_request" };
  if (
    typeof seatCount !== "number" ||
    !Number.isInteger(seatCount) ||
    (tier === "solo" ? seatCount !== 1 : seatCount < 1 || seatCount > 500)
  )
    return { ok: false, error: "bad_request" };
  if (
    !isSignupRedirectUrl(successUrl, env.OA_ENV) ||
    !isSignupRedirectUrl(cancelUrl, env.OA_ENV)
  )
    return { ok: false, error: "bad_request" };

  if (pricesCollide(env)) {
    console.error("billing paid_signup price_collision");
    return { ok: false, error: "unavailable" };
  }
  const priceId = configuredPriceFor(env, tier, interval);
  if (!priceId) {
    console.error("billing paid_signup price_unset");
    return { ok: false, error: "unavailable" };
  }

  const now = Date.now();
  const cfg = stripeConfig(env);
  try {
    const existing = await env.BILLING_DB.prepare(SELECT_PAID_SIGNUP_SQL)
      .bind(intentId)
      .first<PaidSignupRow>();
    if (existing) {
      if (
        existing.status !== "checkout_open" ||
        !matchesRequest(
          existing,
          normalizedSub,
          email,
          slug,
          tier,
          interval,
          seatCount,
        )
      )
        return { ok: false, error: "conflict" };
      const got = await retrieveCheckoutSession(
        { sessionId: existing.stripe_checkout_session_id },
        cfg,
      );
      if (
        got.status === "open" &&
        typeof got.session?.url === "string" &&
        CHECKOUT_URL.test(got.session.url)
      ) {
        return {
          ok: true,
          checkoutUrl: got.session.url,
          expiresAt: existing.expires_at,
        };
      }
      if (got.status === "expired") {
        await env.BILLING_DB.prepare(MARK_EXPIRED_BY_INTENT_SQL)
          .bind(now, intentId)
          .run();
      }
      return { ok: false, error: "conflict" };
    }

    const expiresAtSec = Math.floor(now / 1000) + PAID_SIGNUP_TTL_SEC;
    const expiresAt = expiresAtSec * 1000;
    const customer = await createPaidSignupCustomer(
      {
        intentId,
        slug,
        email,
        idempotencyKey: `paid-signup-cust-${intentId}`,
      },
      cfg,
    );
    const session = await createPaidSignupCheckoutSession(
      {
        customerId: customer.id,
        priceId,
        intentId,
        slug,
        tier,
        interval,
        seatCount,
        expiresAtSec,
        successUrl,
        cancelUrl,
        idempotencyKey: `paid-signup-cs-${intentId}`,
      },
      cfg,
    );
    if (!CHECKOUT_URL.test(session.url)) {
      console.error("billing paid_signup bad_checkout_url");
      return { ok: false, error: "unavailable" };
    }

    const inserted = await env.BILLING_DB.prepare(INSERT_PAID_SIGNUP_SQL)
      .bind(
        intentId,
        normalizedSub,
        email,
        slug,
        tier,
        interval,
        seatCount,
        customer.id,
        session.id,
        expiresAt,
        now,
      )
      .run();
    if (inserted.meta.changes === 0) {
      const winner = await env.BILLING_DB.prepare(SELECT_PAID_SIGNUP_SQL)
        .bind(intentId)
        .first<PaidSignupRow>();
      if (
        winner &&
        winner.status === "checkout_open" &&
        matchesRequest(
          winner,
          normalizedSub,
          email,
          slug,
          tier,
          interval,
          seatCount,
        )
      ) {
        return {
          ok: true,
          checkoutUrl: session.url,
          expiresAt: winner.expires_at,
        };
      }
      return { ok: false, error: "conflict" };
    }
    console.log("billing paid_signup checkout_created");
    return { ok: true, checkoutUrl: session.url, expiresAt };
  } catch {
    console.error("billing paid_signup checkout_error");
    return { ok: false, error: "unavailable" };
  }
}

export type RecordPaidSignupOutcome =
  | "paid"
  | "already_bound"
  | "already_settled"
  | "not_found"
  | "mismatch"
  | "unpaid"
  | "no_subscription"
  | "not_live";

/**
 * Shared completion handler for both Stripe webhooks (`checkout.session.completed` /
 * `async_payment_succeeded`) and direct checkout reconciliation
 * (`getPaidSignupStatus({ reconcile: true })`). Only transitions `'checkout_open'`
 * -> `'paid'`, never regressing `'bound'`, and stores an HMAC-SHA-256 hash of
 * `card.fingerprint` when available.
 */
export async function recordPaidSignupCompleted(
  env: PaidSignupEnv,
  session: Record<string, unknown>,
  now: number,
  paidAtMs = now,
): Promise<RecordPaidSignupOutcome> {
  const meta = isObj(session.metadata) ? session.metadata : null;
  const intentId =
    meta &&
    meta.kind === "paid_signup" &&
    typeof meta.intent_id === "string" &&
    PAID_SIGNUP_INTENT_ID.test(meta.intent_id)
      ? meta.intent_id
      : null;
  if (!intentId) return "mismatch";

  const row = await env.BILLING_DB.prepare(SELECT_PAID_SIGNUP_SQL)
    .bind(intentId)
    .first<PaidSignupRow>();
  if (!row) return "not_found";

  const sessionId = idString(session.id, CHECKOUT_SESSION_ID);
  const customerId = idString(session.customer, CUSTOMER_ID);
  if (
    sessionId !== row.stripe_checkout_session_id ||
    customerId !== row.stripe_customer_id
  )
    return "mismatch";

  if (row.status === "bound") return "already_bound";
  if (row.status !== "checkout_open") return "already_settled";
  if (session.payment_status !== "paid") return "unpaid";

  const subId = idString(session.subscription, SUB_ID);
  if (!subId) return "no_subscription";

  let subObj: Record<string, unknown> | null = isObj(session.subscription)
    ? session.subscription
    : null;
  if (!subObj) {
    const got = await retrieveSubscription(
      { subscriptionId: subId, expand: ["default_payment_method"] },
      stripeConfig(env),
    );
    const liveState = statusFromSubscription(got.status);
    if (liveState !== "active" && liveState !== "past_due") return "not_live";
    subObj = got.subscription ?? null;
  } else if (typeof subObj.status === "string") {
    const liveState = statusFromSubscription(subObj.status);
    if (liveState !== "active" && liveState !== "past_due") return "not_live";
  }

  const snap = subObj
    ? extractSubscriptionPriceSnapshot(
        subObj,
        pricesOf({
          BILLING_DB: env.BILLING_DB,
          STRIPE_WEBHOOK_SECRET: env.STRIPE_WEBHOOK_SECRET ?? "",
          STRIPE_PRICE_TEAM: env.STRIPE_PRICE_TEAM,
          STRIPE_PRICE_BUSINESS: env.STRIPE_PRICE_BUSINESS,
          STRIPE_PRICE_TEAM_YEARLY: env.STRIPE_PRICE_TEAM_YEARLY,
          STRIPE_PRICE_BUSINESS_YEARLY: env.STRIPE_PRICE_BUSINESS_YEARLY,
          STRIPE_PRICE_SOLO_MONTHLY: env.STRIPE_PRICE_SOLO_MONTHLY,
          STRIPE_PRICE_SOLO_YEARLY: env.STRIPE_PRICE_SOLO_YEARLY,
          STRIPE_PRICE_SOLO_MONTHLY_LEGACY:
            env.STRIPE_PRICE_SOLO_MONTHLY_LEGACY,
          STRIPE_PRICE_SOLO_YEARLY_LEGACY: env.STRIPE_PRICE_SOLO_YEARLY_LEGACY,
        }),
        now,
        perMemberEnabled(env),
      )
    : null;

  const priceId =
    snap?.priceId ?? configuredPriceFor(env, row.tier, row.billing_interval);
  const unitAmountCents =
    snap?.unitAmountCents ??
    catalogPlanPriceCents(row.tier, row.billing_interval);
  const currency =
    snap?.currency ??
    (typeof session.currency === "string" &&
    /^[a-z]{3}$/i.test(session.currency)
      ? session.currency.toLowerCase()
      : "usd");
  const currentPeriodEnd = snap?.currentPeriodEnd ?? periodEndOfSub(subObj);

  const rawFingerprint = extractCardFingerprint(subObj);
  const cardFingerprintHash = rawFingerprint
    ? await hashCardFingerprint(rawFingerprint, fpSecret(env))
    : null;

  const updated = await env.BILLING_DB.prepare(MARK_PAID_SQL)
    .bind(
      subId,
      cardFingerprintHash,
      priceId,
      unitAmountCents,
      currency,
      currentPeriodEnd,
      paidAtMs,
      now,
      intentId,
      row.stripe_customer_id,
      row.stripe_checkout_session_id,
    )
    .run();
  return updated.meta.changes > 0 ? "paid" : "already_settled";
}

const statusView = (row: PaidSignupRow): PaidSignupStatusResult => ({
  ok: true,
  status: row.status,
  tier: row.tier,
  interval: row.billing_interval,
  seatCount: row.seat_count,
  installId: row.install_id,
  cardFingerprintHash: row.card_fingerprint_hash,
  paidAt: row.paid_at,
});

/**
 * Reads a paid signup intent's status without ever exposing raw Stripe IDs.
 * When `opts.reconcile === true` and status is `'checkout_open'`, retrieves
 * the Checkout Session directly from Stripe so webhook lag never blocks return.
 */
export async function operatorGetPaidSignupStatus(
  env: PaidSignupEnv,
  intentId: unknown,
  opts?: unknown,
): Promise<PaidSignupStatusResult> {
  if (typeof intentId !== "string" || !PAID_SIGNUP_INTENT_ID.test(intentId))
    return { ok: false, error: "bad_request" };
  const reconcile = isObj(opts) && opts.reconcile === true;
  const now = Date.now();
  try {
    let row = await env.BILLING_DB.prepare(SELECT_PAID_SIGNUP_SQL)
      .bind(intentId)
      .first<PaidSignupRow>();
    if (!row) return { ok: false, error: "not_found" };

    if (row.status === "checkout_open" && reconcile) {
      const got = await retrieveCheckoutSession(
        {
          sessionId: row.stripe_checkout_session_id,
          expand: ["subscription", "subscription.default_payment_method"],
        },
        stripeConfig(env),
      );
      if (
        got.status === "complete" &&
        got.session &&
        got.session.payment_status === "paid" &&
        got.session.subscription
      ) {
        await recordPaidSignupCompleted(env, got.session, now, now);
      } else if (got.status === "expired") {
        await env.BILLING_DB.prepare(MARK_EXPIRED_SQL)
          .bind(
            now,
            intentId,
            row.stripe_customer_id,
            row.stripe_checkout_session_id,
          )
          .run();
      }
      row = await env.BILLING_DB.prepare(SELECT_PAID_SIGNUP_SQL)
        .bind(intentId)
        .first<PaidSignupRow>();
      if (!row) return { ok: false, error: "not_found" };
    }
    return statusView(row);
  } catch {
    console.error("billing paid_signup status_error");
    return { ok: false, error: "unavailable" };
  }
}

/**
 * Atomically binds a `'paid'` signup intent to a newly provisioned install's
 * `tiers` row in a single D1 batch, then best-effort attaches `install_id` to
 * Stripe Customer and Subscription metadata. Idempotent for the same installId.
 */
export async function operatorBindPaidSignupInstall(
  env: PaidSignupEnv,
  intentId: unknown,
  installId: unknown,
): Promise<BindPaidSignupInstallResult> {
  if (
    typeof intentId !== "string" ||
    !PAID_SIGNUP_INTENT_ID.test(intentId) ||
    typeof installId !== "string" ||
    !INSTALL_ID.test(installId)
  )
    return { ok: false, error: "bad_request" };

  const now = Date.now();
  try {
    const row = await env.BILLING_DB.prepare(SELECT_PAID_SIGNUP_SQL)
      .bind(intentId)
      .first<PaidSignupRow>();
    if (!row) return { ok: false, error: "not_found" };
    if (row.status === "bound") {
      return row.install_id === installId
        ? { ok: true, tier: row.tier, status: "active" }
        : { ok: false, error: "already_bound" };
    }
    if (row.status !== "paid" || !row.stripe_subscription_id)
      return { ok: false, error: "not_paid" };

    const priceId =
      row.price_id ?? configuredPriceFor(env, row.tier, row.billing_interval);
    const unitAmountCents =
      row.unit_amount_cents ??
      catalogPlanPriceCents(row.tier, row.billing_interval);
    const currency = row.currency ?? "usd";
    const basis = pricingBasisFor(env, row.tier);
    const soloCheckedOut = row.tier === "solo" ? 1 : 0;

    const [bindRes] = await env.BILLING_DB.batch([
      env.BILLING_DB.prepare(BIND_SIGNUP_SQL).bind(installId, now, intentId),
      env.BILLING_DB.prepare(BIND_TIER_SQL).bind(
        installId,
        row.tier,
        row.stripe_customer_id,
        row.stripe_subscription_id,
        soloCheckedOut,
        row.billing_interval,
        row.current_period_end,
        priceId,
        unitAmountCents,
        currency,
        row.seat_count,
        basis,
        now,
        OFFER_CATALOG_REVISION,
      ),
    ]);

    if ((bindRes?.meta.changes ?? 0) === 0) {
      const current = await env.BILLING_DB.prepare(SELECT_PAID_SIGNUP_SQL)
        .bind(intentId)
        .first<PaidSignupRow>();
      if (current?.status === "bound") {
        return current.install_id === installId
          ? { ok: true, tier: current.tier, status: "active" }
          : { ok: false, error: "already_bound" };
      }
      if (current?.status === "paid")
        return { ok: false, error: "already_bound" };
      return { ok: false, error: "not_paid" };
    }

    // Best-effort metadata attach in Stripe: failures are logged by category
    // only and never undo or fail the already-committed D1 bind.
    const cfg = stripeConfig(env);
    try {
      await setCustomerInstallMetadata(
        {
          customerId: row.stripe_customer_id,
          installId,
          idempotencyKey: `paid-signup-bind-cust-${intentId}`,
        },
        cfg,
      );
    } catch {
      console.error("billing paid_signup bind_customer_meta_failed", installId);
    }
    try {
      await setSubscriptionInstallMetadata(
        {
          subscriptionId: row.stripe_subscription_id,
          installId,
          idempotencyKey: `paid-signup-bind-sub-${intentId}`,
        },
        cfg,
      );
    } catch {
      console.error(
        "billing paid_signup bind_subscription_meta_failed",
        installId,
      );
    }

    console.log("billing paid_signup bound", installId);
    return { ok: true, tier: row.tier, status: "active" };
  } catch {
    console.error("billing paid_signup bind_error", installId);
    return { ok: false, error: "unavailable" };
  }
}

async function readBoundedText(
  req: Pick<Request, "headers" | "body">,
): Promise<string | null> {
  const declared = req.headers.get("content-length");
  if (declared !== null && !(Number(declared) <= MAX_WEBHOOK_BODY)) return null;
  const reader = req.body?.getReader();
  if (!reader) return "";
  const parts: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_WEBHOOK_BODY) {
        await reader.cancel().catch(() => {});
        return null;
      }
      parts.push(value);
    }
    const buf = new Uint8Array(total);
    let at = 0;
    for (const p of parts) {
      buf.set(p, at);
      at += p.byteLength;
    }
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(
      buf,
    );
  } catch {
    await reader.cancel().catch(() => {});
    return null;
  }
}

/**
 * Intercepts verified Stripe webhooks for `metadata.kind === "paid_signup"`
 * (`checkout.session.completed`, `checkout.session.async_payment_succeeded`,
 * and `checkout.session.expired`). Returns `null` for all non-paid-signup
 * events, invalid signatures, or already-bound paid signups so normal
 * `handleStripeWebhook` runs untouched.
 */
export async function maybeHandlePaidSignupWebhook(
  req: Request,
  env: PaidSignupEnv,
  now: number,
): Promise<Response | null> {
  const secret = env.STRIPE_WEBHOOK_SECRET ?? "";
  if (!secret.startsWith("whsec_")) return null;
  const declared = Number(req.headers.get("content-length") ?? 0);
  if (declared > MAX_WEBHOOK_BODY) return null;

  const text = await readBoundedText(req.clone());
  if (text === null) return null;
  const sig = await verifyStripeSignature(
    text,
    req.headers.get("stripe-signature"),
    secret,
    now,
  );
  if (!sig.ok) return null;
  const ev = parseEvent(text);
  if (!ev) return null;

  const isCompleted =
    ev.type === "checkout.session.completed" ||
    ev.type === "checkout.session.async_payment_succeeded";
  const isExpired = ev.type === "checkout.session.expired";
  if (!isCompleted && !isExpired) return null;

  const meta = isObj(ev.object.metadata) ? ev.object.metadata : null;
  if (meta?.kind !== "paid_signup") return null;

  // Livemode check: ignore mismatched mode without touching DB or Stripe.
  if (ev.livemode !== (env.OA_ENV === "prod")) {
    await req.body?.cancel();
    console.log("billing webhook livemode_ignored");
    return Response.json({ received: true });
  }

  const intentId =
    typeof meta.intent_id === "string" &&
    PAID_SIGNUP_INTENT_ID.test(meta.intent_id)
      ? meta.intent_id
      : null;

  if (isExpired) {
    await req.body?.cancel();
    try {
      const sessionId = idString(ev.object.id, CHECKOUT_SESSION_ID);
      const customerId = idString(ev.object.customer, CUSTOMER_ID);
      if (intentId && sessionId && customerId) {
        await env.BILLING_DB.batch([
          env.BILLING_DB.prepare(INSERT_STRIPE_EVENT_SQL).bind(ev.id, now),
          env.BILLING_DB.prepare(MARK_EXPIRED_SQL).bind(
            now,
            intentId,
            customerId,
            sessionId,
          ),
        ]);
        console.log("billing paid_signup webhook_expired");
      } else {
        await env.BILLING_DB.prepare(INSERT_STRIPE_EVENT_SQL)
          .bind(ev.id, now)
          .run();
      }
      return Response.json({ received: true });
    } catch {
      console.error("billing paid_signup webhook_db_error");
      return Response.json({ error: "unavailable" }, { status: 503 });
    }
  }

  // Completed / async_payment_succeeded: if the paid signup is already bound
  // to an install, let normal handleStripeWebhook run so `tiers` receives any
  // updated subscription fields (paid_signups stays 'bound').
  if (intentId) {
    try {
      const existing = await env.BILLING_DB.prepare(
        "SELECT status FROM paid_signups WHERE intent_id = ?1",
      )
        .bind(intentId)
        .first<{ status: PaidSignupStatus }>();
      if (existing?.status === "bound") return null;
    } catch {
      await req.body?.cancel();
      console.error("billing paid_signup webhook_db_error");
      return Response.json({ error: "unavailable" }, { status: 503 });
    }
  }

  await req.body?.cancel();
  try {
    const outcome = await recordPaidSignupCompleted(
      env,
      ev.object,
      now,
      ev.created * 1000,
    );
    if (outcome === "already_bound") {
      // Bound concurrently right after our status read; nothing to regress.
      await env.BILLING_DB.prepare(INSERT_STRIPE_EVENT_SQL)
        .bind(ev.id, now)
        .run();
      console.log("billing paid_signup webhook_already_bound");
      return Response.json({ received: true });
    }
    if (outcome === "not_found") {
      if (now / 1000 - ev.created < UNKNOWN_RETRY_S) {
        console.log("billing paid_signup webhook_unknown");
        return Response.json({ error: "unknown_paid_signup" }, { status: 409 });
      }
      await env.BILLING_DB.prepare(INSERT_STRIPE_EVENT_SQL)
        .bind(ev.id, now)
        .run();
      console.log("billing paid_signup webhook_unknown");
      return Response.json({ received: true });
    }
    await env.BILLING_DB.prepare(INSERT_STRIPE_EVENT_SQL)
      .bind(ev.id, now)
      .run();
    console.log("billing paid_signup webhook", outcome);
    return Response.json({ received: true });
  } catch {
    console.error("billing paid_signup webhook_error");
    return Response.json({ error: "unavailable" }, { status: 503 });
  }
}
