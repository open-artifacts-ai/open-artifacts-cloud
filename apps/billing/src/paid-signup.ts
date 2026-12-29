// Paid multi-workspace signup checkout, webhook fulfillment, reconciliation,
// and atomic install binding (open-artifacts-cloud#1175 Slice 2).
//
// Each paid workspace receives its own dedicated Stripe Customer and
// Subscription (no free trial). Raw Stripe IDs (`cus_`, `sub_`, `cs_`) and raw
// card fingerprints never leave billing or appear in RPC answers or logs.

import {
  type BillingInterval,
  createPaidSignupCheckoutSession,
  createPaidSignupCustomer,
  listCheckoutSessionsForCustomer,
  MAX_WEBHOOK_BODY,
  OFFER_CATALOG_REVISION,
  type PricingBasis,
  parseEvent,
  retrieveCheckoutSession,
  retrieveSubscription,
  SOLO_MONTHLY_CENTS,
  SOLO_YEARLY_CENTS,
  StripeApiError,
  type StripeConfig,
  setCustomerInstallMetadata,
  setSubscriptionInstallMetadata,
  TEAM_MONTHLY_CENTS,
  TEAM_YEARLY_CENTS,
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
  | "pending_checkout"
  | "checkout_open"
  | "payment_pending"
  | "paid"
  | "bound"
  | "expired"
  | "cancelled"
  | "failed";

/**
 * Returns `true` ONLY for terminal non-paid statuses (`'expired'`,
 * `'cancelled'`, `'failed'`). Non-terminal states (`'pending_checkout'`,
 * `'checkout_open'`, `'payment_pending'`, `'paid'`, `'bound'`) return `false`
 * so callers can positively distinguish terminal failure/expiry from
 * unresolved payment before releasing a linked slug hold.
 */
export function isTerminalPaidSignupStatus(status: PaidSignupStatus): boolean {
  return status === "expired" || status === "cancelled" || status === "failed";
}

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
  | "invalid_state"
  | "expired"
  | "already_paid"
  | "payment_pending"
  | "unavailable";

export type CreatePaidSignupCheckoutResult =
  | { ok: true; billingRef: string; checkoutUrl: string; expiresAt: number }
  | { ok: false; error: CreatePaidSignupCheckoutError };

export type PaidSignupStatusResult =
  | {
      ok: true;
      status: PaidSignupStatus;
      terminal: boolean;
      tier: PaidSignupTier;
      interval: BillingInterval;
      seatCount: number;
      installId: string | null;
      cardFingerprintHash: string | null;
      paidAt: number | null;
    }
  | { ok: false; error: "bad_request" | "not_found" | "unavailable" };

export interface BindPaidSignupInstallAssignment {
  slug: string;
  ownerSub: string;
  billingRef: string;
}

export type BindPaidSignupInstallError =
  | "bad_request"
  | "not_found"
  | "assignment_mismatch"
  | "not_paid"
  | "already_bound"
  | "subscription_inactive"
  | "install_has_entitlement"
  | "unavailable";

export type BindPaidSignupInstallResult =
  | { ok: true; tier: PaidSignupTier; status: "active" }
  | { ok: false; error: BindPaidSignupInstallError };

const PAID_SIGNUP_INTENT_ID = /^[a-zA-Z0-9_-]{8,80}$/;
const INSTALL_ID = /^i[a-z0-9]{11}$/;
const PRICE_ID = /^price_[A-Za-z0-9]{1,255}$/;
const CUSTOMER_ID = /^cus_[A-Za-z0-9]{1,255}$/;
const SUB_ID = /^sub_[A-Za-z0-9]{1,255}$/;
const PAYMENT_INTENT_ID = /^pi_[A-Za-z0-9_]{1,255}$/;
const CHECKOUT_SESSION_ID = /^cs_[A-Za-z0-9_]{1,255}$/;
const CHECKOUT_URL = /^https:\/\/checkout\.stripe\.com\//;
const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,189}$/;
const CARD_FP_DOMAIN = "oa-billing-card-fp-v1:";
/** 31 minutes: full 60s margin above Stripe's 30-minute (1,800s) minimum. */
const PAID_SIGNUP_TTL_SEC = 31 * 60;
const STRIPE_MIN_CHECKOUT_TTL_SEC = 30 * 60;
const UNKNOWN_RETRY_S = 3600;
const MAX_URL_LENGTH = 2048;

const encoder = new TextEncoder();

interface PaidSignupRow {
  intent_id: string;
  billing_ref: string;
  owner_sub: string;
  checkout_email: string;
  slug: string;
  tier: PaidSignupTier;
  billing_interval: BillingInterval;
  seat_count: number;
  stripe_customer_id: string | null;
  stripe_checkout_session_id: string | null;
  checkout_url: string | null;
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

const expectedUnitAmountCents = (
  tier: PaidSignupTier,
  interval: BillingInterval,
): number => {
  if (tier === "solo") {
    return interval === "month" ? SOLO_MONTHLY_CENTS : SOLO_YEARLY_CENTS;
  }
  return interval === "month" ? TEAM_MONTHLY_CENTS : TEAM_YEARLY_CENTS;
};

function generateBillingRef(): string {
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  let hex = "";
  for (const b of bytes) hex += b.toString(16).padStart(2, "0");
  return `psref_${hex}`;
}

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

export type VerifyPaidSignupSubscriptionFailureReason =
  | "missing_sub"
  | "customer_mismatch"
  | "canceled"
  | "status_inactive"
  | "has_trial"
  | "bad_items"
  | "price_unconfigured"
  | "price_mismatch"
  | "quantity_mismatch"
  | "interval_mismatch"
  | "currency_mismatch"
  | "amount_mismatch";

export type VerifyPaidSignupSubscriptionResult =
  | {
      ok: true;
      subscriptionId: string;
      priceId: string;
      unitAmountCents: number;
      currency: "usd";
      interval: BillingInterval;
      quantity: number;
      currentPeriodEnd: number | null;
      rawCardFingerprint: string | null;
    }
  | { ok: false; reason: VerifyPaidSignupSubscriptionFailureReason };

/**
 * Shared, fail-closed validator comparing a live Stripe Subscription strictly
 * against the ordered `paid_signups` row. Never falls back to catalog values.
 */
export function verifyPaidSignupSubscription(
  env: PaidSignupEnv,
  row: Pick<
    PaidSignupRow,
    "stripe_customer_id" | "tier" | "billing_interval" | "seat_count"
  >,
  sub: unknown,
  expectedSubId?: string,
): VerifyPaidSignupSubscriptionResult {
  if (!isObj(sub)) return { ok: false, reason: "missing_sub" };
  const subId = idString(sub.id, SUB_ID);
  if (!subId || (expectedSubId !== undefined && subId !== expectedSubId))
    return { ok: false, reason: "missing_sub" };

  const subCustomer = idString(sub.customer, CUSTOMER_ID);
  if (!row.stripe_customer_id || subCustomer !== row.stripe_customer_id)
    return { ok: false, reason: "customer_mismatch" };

  if (sub.status === "canceled") return { ok: false, reason: "canceled" };
  if (sub.status !== "active") return { ok: false, reason: "status_inactive" };

  if (!Object.hasOwn(sub, "trial_end") || sub.trial_end !== null)
    return { ok: false, reason: "has_trial" };

  const items =
    isObj(sub.items) &&
    sub.items.has_more === false &&
    Array.isArray(sub.items.data)
      ? sub.items.data
      : null;
  if (items?.length !== 1) return { ok: false, reason: "bad_items" };

  const item = isObj(items[0]) ? items[0] : null;
  const price = item && isObj(item.price) ? item.price : null;
  if (!item || !price) return { ok: false, reason: "bad_items" };

  const expectedPrice = configuredPriceFor(env, row.tier, row.billing_interval);
  if (!expectedPrice) return { ok: false, reason: "price_unconfigured" };
  if (price.id !== expectedPrice)
    return { ok: false, reason: "price_mismatch" };

  if (
    typeof item.quantity !== "number" ||
    !Number.isInteger(item.quantity) ||
    item.quantity !== row.seat_count
  )
    return { ok: false, reason: "quantity_mismatch" };

  const recurring = isObj(price.recurring) ? price.recurring : null;
  if (
    !recurring ||
    recurring.interval !== row.billing_interval ||
    recurring.interval_count !== 1
  )
    return { ok: false, reason: "interval_mismatch" };

  if (
    typeof price.currency !== "string" ||
    price.currency.toLowerCase() !== "usd"
  )
    return { ok: false, reason: "currency_mismatch" };

  if (price.billing_scheme !== undefined && price.billing_scheme !== "per_unit")
    return { ok: false, reason: "amount_mismatch" };

  const expectedAmount = expectedUnitAmountCents(
    row.tier,
    row.billing_interval,
  );
  if (
    typeof price.unit_amount !== "number" ||
    !Number.isInteger(price.unit_amount) ||
    price.unit_amount !== expectedAmount
  )
    return { ok: false, reason: "amount_mismatch" };

  return {
    ok: true,
    subscriptionId: subId,
    priceId: expectedPrice,
    unitAmountCents: expectedAmount,
    currency: "usd",
    interval: row.billing_interval,
    quantity: row.seat_count,
    currentPeriodEnd: periodEndOfSub(sub),
    rawCardFingerprint: extractCardFingerprint(sub),
  };
}

async function fetchAndVerifyPaidSignupSubscription(
  env: PaidSignupEnv,
  row: PaidSignupRow,
  subscriptionId: string,
  includePaymentMethod: boolean,
): Promise<VerifyPaidSignupSubscriptionResult> {
  const expand = includePaymentMethod
    ? ["default_payment_method", "items.data.price"]
    : ["items.data.price"];
  const got = await retrieveSubscription(
    { subscriptionId, expand },
    stripeConfig(env),
  );
  if (got.status === "missing" || !got.subscription)
    return { ok: false, reason: "missing_sub" };
  return verifyPaidSignupSubscription(
    env,
    row,
    got.subscription,
    subscriptionId,
  );
}

const SELECT_PAID_SIGNUP_SQL =
  "SELECT intent_id, billing_ref, owner_sub, checkout_email, slug, tier, billing_interval, seat_count, stripe_customer_id, stripe_checkout_session_id, checkout_url, stripe_subscription_id, status, install_id, card_fingerprint_hash, price_id, unit_amount_cents, currency, current_period_end, expires_at, paid_at, bound_at, created_at, updated_at FROM paid_signups WHERE intent_id = ?1";

const INSERT_PENDING_SIGNUP_SQL =
  "INSERT INTO paid_signups (intent_id, billing_ref, owner_sub, checkout_email, slug, tier, billing_interval, seat_count, status, expires_at, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 'pending_checkout', ?9, ?10, ?10) ON CONFLICT (intent_id) DO NOTHING";

const SET_CUSTOMER_ID_SQL =
  "UPDATE paid_signups SET stripe_customer_id = ?1, updated_at = ?2 WHERE intent_id = ?3 AND stripe_customer_id IS NULL";

const SET_CHECKOUT_OPEN_SQL =
  "UPDATE paid_signups SET stripe_checkout_session_id = ?1, checkout_url = ?2, status = 'checkout_open', updated_at = ?3 WHERE intent_id = ?4 AND status = 'pending_checkout'";

const MARK_PENDING_EXPIRED_SQL =
  "UPDATE paid_signups SET stripe_checkout_session_id = coalesce(?1, stripe_checkout_session_id), checkout_url = coalesce(?2, checkout_url), status = 'expired', updated_at = ?3 WHERE intent_id = ?4 AND status = 'pending_checkout' AND stripe_customer_id = ?5";

const MARK_PAYMENT_PENDING_SQL =
  "UPDATE paid_signups SET status = 'payment_pending', updated_at = ?1 WHERE intent_id = ?2 AND status IN ('pending_checkout', 'checkout_open') AND stripe_customer_id = ?3 AND stripe_checkout_session_id = ?4";

const MARK_PAID_SQL =
  "UPDATE paid_signups SET status = 'paid', stripe_subscription_id = ?1, card_fingerprint_hash = coalesce(?2, card_fingerprint_hash), price_id = ?3, unit_amount_cents = ?4, currency = ?5, current_period_end = ?6, paid_at = coalesce(paid_at, ?7), updated_at = ?8 WHERE intent_id = ?9 AND status IN ('checkout_open', 'payment_pending') AND stripe_customer_id = ?10 AND stripe_checkout_session_id = ?11";

const MARK_EXPIRED_SQL =
  "UPDATE paid_signups SET status = 'expired', updated_at = ?1 WHERE intent_id = ?2 AND status IN ('checkout_open', 'payment_pending') AND stripe_customer_id = ?3 AND stripe_checkout_session_id = ?4";

const MARK_FAILED_SQL =
  "UPDATE paid_signups SET status = 'failed', updated_at = ?1 WHERE intent_id = ?2 AND status IN ('checkout_open', 'payment_pending') AND stripe_customer_id = ?3 AND stripe_checkout_session_id = ?4";

const MARK_CANCELLED_SQL =
  "UPDATE paid_signups SET status = 'cancelled', updated_at = ?1 WHERE intent_id = ?2 AND status = 'paid' AND stripe_customer_id = ?3 AND stripe_subscription_id = ?4";

const BIND_SIGNUP_SQL =
  "UPDATE paid_signups SET status = 'bound', install_id = ?1, bound_at = ?2, updated_at = ?2 WHERE intent_id = ?3 AND status = 'paid' AND install_id IS NULL AND slug = ?4 AND owner_sub = ?5 AND billing_ref = ?6";

/**
 * Atomic D1 batch guard: aborts and rolls back the entire bind batch if the
 * preceding `paid_signups` UPDATE did not transition the exact row to `'bound'`.
 */
const BIND_GUARD_SQL =
  "INSERT INTO paid_signups (intent_id, billing_ref, owner_sub, checkout_email, slug, tier, billing_interval, seat_count, status, expires_at, created_at, updated_at) SELECT NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL WHERE changes() != 1 OR NOT EXISTS (SELECT 1 FROM paid_signups WHERE intent_id = ?1 AND status = 'bound' AND install_id = ?2)";

/**
 * Plain INSERT (never INSERT OR REPLACE / ON CONFLICT DO UPDATE) so ANY
 * preexisting entitlement on `install_id` fails with UNIQUE constraint and
 * rolls back the entire D1 bind batch atomically.
 */
const BIND_TIER_SQL = `INSERT INTO tiers (
  install_id, tier, status, stripe_customer_id, stripe_subscription_id,
  solo_checked_out, billing_interval, renews_at,
  price_id, unit_amount_cents, currency, price_interval, interval_count,
  price_quantity, pricing_basis, price_source_subscription_id, price_observed_at,
  offer_revision, pricing_legacy, has_payment_method, sub_has_payment_method,
  current_period_end, version, updated_at
) VALUES (
  ?1, ?2, 'active', ?3, ?4,
  ?5, ?6, ?7,
  ?8, ?9, ?10, ?6, 1,
  ?11, ?12, ?4, ?13,
  ?14, 0, 1, 1,
  ?7, 1, ?13
)`;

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
 * Centralized positive identity check matching a Stripe Checkout Session
 * strictly against a `paid_signups` row. Never trusts a session missing `id` or
 * `customer`, or belonging to another customer, even if `metadata.intent_id`
 * matches.
 */
function sessionMatchesRow(
  row: Pick<
    PaidSignupRow,
    "intent_id" | "stripe_customer_id" | "stripe_checkout_session_id"
  >,
  session: unknown,
  opts: { requireStoredSessionId: boolean },
): session is Record<string, unknown> {
  if (!isObj(session)) return false;
  if (
    typeof session.id !== "string" ||
    session.id.length === 0 ||
    !CHECKOUT_SESSION_ID.test(session.id)
  ) {
    return false;
  }
  if (
    !row.stripe_customer_id ||
    typeof session.customer !== "string" ||
    session.customer !== row.stripe_customer_id
  ) {
    return false;
  }
  if (opts.requireStoredSessionId || row.stripe_checkout_session_id !== null) {
    return (
      row.stripe_checkout_session_id !== null &&
      session.id === row.stripe_checkout_session_id
    );
  }
  const meta = isObj(session.metadata) ? session.metadata : null;
  return meta?.kind === "paid_signup" && meta.intent_id === row.intent_id;
}

/**
 * Positive identity and terminal-failure check for a Stripe Subscription
 * referenced by an unpaid completed Checkout Session. Incomplete objects
 * (missing `id` or `customer`) or mismatched `id`/`customer` return `false`.
 */
function subscriptionMatchesTerminalFailure(
  row: Pick<PaidSignupRow, "stripe_customer_id">,
  expectedSubId: string | null,
  sub: unknown,
): boolean {
  if (!expectedSubId || !SUB_ID.test(expectedSubId)) return false;
  if (!row.stripe_customer_id || !isObj(sub)) return false;
  if (typeof sub.id !== "string" || sub.id !== expectedSubId) return false;
  if (
    typeof sub.customer !== "string" ||
    sub.customer !== row.stripe_customer_id
  ) {
    return false;
  }
  return sub.status === "canceled" || sub.status === "incomplete_expired";
}

/**
 * Positive identity and terminal-failure check for a Stripe PaymentIntent
 * referenced by an unpaid completed Checkout Session. Incomplete objects
 * (missing `id` or `customer`) or mismatched `id`/`customer` return `false`.
 */
function paymentIntentMatchesTerminalFailure(
  row: Pick<PaidSignupRow, "stripe_customer_id">,
  expectedPiId: string | null,
  pi: unknown,
): boolean {
  if (!expectedPiId || !PAYMENT_INTENT_ID.test(expectedPiId)) return false;
  if (!row.stripe_customer_id || !isObj(pi)) return false;
  if (typeof pi.id !== "string" || pi.id !== expectedPiId) return false;
  if (typeof pi.customer !== "string" || pi.customer !== row.stripe_customer_id)
    return false;
  return pi.status === "canceled";
}

async function isUnpaidCheckoutFailed(
  env: PaidSignupEnv,
  row: Pick<PaidSignupRow, "stripe_customer_id">,
  session: Record<string, unknown>,
): Promise<boolean> {
  const rawSub = session.subscription;
  if (isObj(rawSub)) {
    const expectedSubId =
      typeof rawSub.id === "string" && SUB_ID.test(rawSub.id)
        ? rawSub.id
        : null;
    if (subscriptionMatchesTerminalFailure(row, expectedSubId, rawSub))
      return true;
  } else if (typeof rawSub === "string" && SUB_ID.test(rawSub)) {
    const got = await retrieveSubscription(
      { subscriptionId: rawSub },
      stripeConfig(env),
    );
    if (subscriptionMatchesTerminalFailure(row, rawSub, got.subscription))
      return true;
  }
  const rawPi = session.payment_intent;
  if (isObj(rawPi)) {
    const expectedPiId =
      typeof rawPi.id === "string" && PAYMENT_INTENT_ID.test(rawPi.id)
        ? rawPi.id
        : null;
    if (paymentIntentMatchesTerminalFailure(row, expectedPiId, rawPi))
      return true;
  }
  return false;
}

async function recordUnpaidCompletedCheckout(
  env: PaidSignupEnv,
  row: Pick<
    PaidSignupRow,
    "intent_id" | "stripe_customer_id" | "stripe_checkout_session_id"
  >,
  session: Record<string, unknown>,
  now: number,
): Promise<"failed" | "payment_pending" | "mismatch"> {
  if (!sessionMatchesRow(row, session, { requireStoredSessionId: true }))
    return "mismatch";
  const failed = await isUnpaidCheckoutFailed(env, row, session);
  if (failed) {
    await env.BILLING_DB.prepare(MARK_FAILED_SQL)
      .bind(
        now,
        row.intent_id,
        row.stripe_customer_id,
        row.stripe_checkout_session_id,
      )
      .run();
    return "failed";
  }
  await env.BILLING_DB.prepare(MARK_PAYMENT_PENDING_SQL)
    .bind(
      now,
      row.intent_id,
      row.stripe_customer_id,
      row.stripe_checkout_session_id,
    )
    .run();
  return "payment_pending";
}

async function handleOpenCheckoutReplay(
  env: PaidSignupEnv,
  row: PaidSignupRow,
  cfg: StripeConfig,
): Promise<CreatePaidSignupCheckoutResult> {
  if (
    !row.stripe_checkout_session_id ||
    !row.stripe_customer_id ||
    !row.checkout_url ||
    !CHECKOUT_URL.test(row.checkout_url)
  ) {
    return { ok: false, error: "unavailable" };
  }
  const now = Date.now();
  const got = await retrieveCheckoutSession(
    {
      sessionId: row.stripe_checkout_session_id,
      expand: ["subscription"],
    },
    cfg,
  );
  // Never transition to a terminal state on 404 ("missing"), incomplete
  // response, or mismatched session/customer identity: keep DB non-terminal
  // ('checkout_open') and refuse URL reissue.
  if (
    got.status === "missing" ||
    !got.session ||
    !sessionMatchesRow(row, got.session, { requireStoredSessionId: true })
  ) {
    return { ok: false, error: "unavailable" };
  }
  if (got.session.status === "open") {
    if (now >= row.expires_at) {
      // Never mark DB 'expired' while Stripe still reports the session 'open':
      // keep DB 'checkout_open' (terminal: false) and refuse URL reissue so a
      // valid signed async_payment_succeeded or later reconciliation can settle.
      return { ok: false, error: "unavailable" };
    }
    return {
      ok: true,
      billingRef: row.billing_ref,
      checkoutUrl: row.checkout_url,
      expiresAt: row.expires_at,
    };
  }
  if (got.session.status === "expired") {
    await env.BILLING_DB.prepare(MARK_EXPIRED_SQL)
      .bind(
        now,
        row.intent_id,
        row.stripe_customer_id,
        row.stripe_checkout_session_id,
      )
      .run();
    return { ok: false, error: "expired" };
  }
  if (got.session.status === "complete") {
    if (got.session.payment_status === "paid") {
      const outcome = await recordPaidSignupCompleted(
        env,
        got.session,
        now,
        now,
      );
      return {
        ok: false,
        error:
          outcome === "paid" || outcome === "already_bound"
            ? "already_paid"
            : "invalid_state",
      };
    }
    if (got.session.payment_status === "unpaid") {
      const unpaidState = await recordUnpaidCompletedCheckout(
        env,
        row,
        got.session,
        now,
      );
      return {
        ok: false,
        error:
          unpaidState === "payment_pending"
            ? "payment_pending"
            : "invalid_state",
      };
    }
  }
  return { ok: false, error: "invalid_state" };
}

type PendingSessionRecovery =
  | { kind: "handled"; result: CreatePaidSignupCheckoutResult }
  | { kind: "empty" }
  | { kind: "uncertain" };

async function tryRecoverPendingSession(
  env: PaidSignupEnv,
  row: PaidSignupRow,
  customerId: string,
  cfg: StripeConfig,
): Promise<PendingSessionRecovery> {
  const rowWithCustomer: PaidSignupRow = {
    ...row,
    stripe_customer_id: customerId,
  };
  const list = await listCheckoutSessionsForCustomer(
    { customerId, limit: 10 },
    cfg,
  );
  const found = list.data.find((s) =>
    sessionMatchesRow(rowWithCustomer, s, { requireStoredSessionId: false }),
  );
  if (!found) {
    // Only a genuinely empty, complete raw list (rawCount === 0 &&
    // has_more === false) proves no Checkout Session exists for this dedicated
    // per-intent customer. Any non-empty raw list without a valid matching
    // session (e.g., null entry, object missing `id`, foreign customer's
    // session, or malformed item) or incomplete list is uncertain and must fail
    // closed.
    if (list.rawCount === 0 && list.has_more === false) {
      return { kind: "empty" };
    }
    return { kind: "uncertain" };
  }

  const now = Date.now();
  const foundId = idString(found.id, CHECKOUT_SESSION_ID);
  if (!foundId) {
    return { kind: "handled", result: { ok: false, error: "unavailable" } };
  }
  const foundUrl =
    typeof found.url === "string" && CHECKOUT_URL.test(found.url)
      ? found.url
      : null;

  if (found.status === "open") {
    // Always link a still-open matching session as 'checkout_open'
    // (terminal: false) — NEVER mark a still-open session 'expired' even if
    // now >= row.expires_at.
    if (now >= row.expires_at) {
      await env.BILLING_DB.prepare(SET_CHECKOUT_OPEN_SQL)
        .bind(foundId, foundUrl, now, row.intent_id)
        .run();
      return { kind: "handled", result: { ok: false, error: "unavailable" } };
    }
    if (!foundUrl) {
      return { kind: "handled", result: { ok: false, error: "unavailable" } };
    }
    await env.BILLING_DB.prepare(SET_CHECKOUT_OPEN_SQL)
      .bind(foundId, foundUrl, now, row.intent_id)
      .run();
    return {
      kind: "handled",
      result: {
        ok: true,
        billingRef: row.billing_ref,
        checkoutUrl: foundUrl,
        expiresAt: row.expires_at,
      },
    };
  }

  if (found.status === "expired") {
    await env.BILLING_DB.prepare(MARK_PENDING_EXPIRED_SQL)
      .bind(foundId, foundUrl, now, row.intent_id, customerId)
      .run();
    return { kind: "handled", result: { ok: false, error: "expired" } };
  }

  if (found.status === "complete") {
    await env.BILLING_DB.prepare(SET_CHECKOUT_OPEN_SQL)
      .bind(foundId, foundUrl, now, row.intent_id)
      .run();
    const linkedRow: PaidSignupRow = {
      ...rowWithCustomer,
      stripe_checkout_session_id: foundId,
    };
    if (found.payment_status === "paid") {
      const outcome = await recordPaidSignupCompleted(env, found, now, now);
      return {
        kind: "handled",
        result: {
          ok: false,
          error:
            outcome === "paid" || outcome === "already_bound"
              ? "already_paid"
              : "invalid_state",
        },
      };
    }
    if (found.payment_status === "unpaid") {
      const unpaidState = await recordUnpaidCompletedCheckout(
        env,
        linkedRow,
        found,
        now,
      );
      return {
        kind: "handled",
        result: {
          ok: false,
          error:
            unpaidState === "payment_pending"
              ? "payment_pending"
              : "invalid_state",
        },
      };
    }
  }
  return { kind: "handled", result: { ok: false, error: "invalid_state" } };
}

/**
 * Creates a dedicated Stripe Customer and no-trial subscription Checkout
 * Session for a paid multi-workspace signup intent. Persists the immutable
 * order row before calling Stripe, uses a 31m TTL (60s margin above Stripe's
 * 30m minimum), recovers lost session replies, and returns only an opaque
 * `billingRef` (never raw Stripe IDs).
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
  const initialExpiresAtSec = Math.floor(now / 1000) + PAID_SIGNUP_TTL_SEC;
  const initialExpiresAt = initialExpiresAtSec * 1000;
  const initialBillingRef = generateBillingRef();
  const cfg = stripeConfig(env);

  try {
    // 1. Pre-persist the immutable order row BEFORE calling Stripe.
    await env.BILLING_DB.prepare(INSERT_PENDING_SIGNUP_SQL)
      .bind(
        intentId,
        initialBillingRef,
        normalizedSub,
        email,
        slug,
        tier,
        interval,
        seatCount,
        initialExpiresAt,
        now,
      )
      .run();

    // 2. Immediately read back the authoritative row (first attempt or retry).
    let row = await env.BILLING_DB.prepare(SELECT_PAID_SIGNUP_SQL)
      .bind(intentId)
      .first<PaidSignupRow>();
    if (!row) return { ok: false, error: "unavailable" };

    // 3. Enforce exact immutability of all order fields.
    if (
      !matchesRequest(
        row,
        normalizedSub,
        email,
        slug,
        tier,
        interval,
        seatCount,
      )
    )
      return { ok: false, error: "conflict" };

    // 4. Refuse terminal / settled / pending-payment statuses cleanly.
    if (row.status === "payment_pending")
      return { ok: false, error: "payment_pending" };
    if (
      row.status === "cancelled" ||
      row.status === "expired" ||
      row.status === "failed" ||
      row.status === "paid" ||
      row.status === "bound"
    )
      return { ok: false, error: "invalid_state" };

    // 5. Replay against an already-open session.
    if (row.status === "checkout_open")
      return await handleOpenCheckoutReplay(env, row, cfg);

    // 6. Pending checkout: Step A (Customer).
    const hadCustomerBefore = row.stripe_customer_id !== null;
    let customerId = row.stripe_customer_id;
    if (!customerId) {
      const customer = await createPaidSignupCustomer(
        {
          intentId,
          slug,
          email,
          idempotencyKey: `paid-signup-cust-${intentId}`,
        },
        cfg,
      );
      const custRes = await env.BILLING_DB.prepare(SET_CUSTOMER_ID_SQL)
        .bind(customer.id, Date.now(), intentId)
        .run();
      if ((custRes.meta.changes ?? 0) === 0) {
        const refreshed = await env.BILLING_DB.prepare(SELECT_PAID_SIGNUP_SQL)
          .bind(intentId)
          .first<PaidSignupRow>();
        if (!refreshed) return { ok: false, error: "unavailable" };
        row = refreshed;
        if (row.status === "checkout_open")
          return await handleOpenCheckoutReplay(env, row, cfg);
        if (row.status === "payment_pending")
          return { ok: false, error: "payment_pending" };
        if (row.status !== "pending_checkout")
          return { ok: false, error: "invalid_state" };
        customerId = row.stripe_customer_id ?? customer.id;
      } else {
        customerId = customer.id;
        row = { ...row, stripe_customer_id: customerId };
      }
    }

    // 7. Pending checkout: Step B (Checkout Session with persisted expires_at
    //    and lost-reply recovery via list-by-customer).
    const persistedExpiresAtSec = Math.floor(row.expires_at / 1000);
    const remainingSec = persistedExpiresAtSec - Math.floor(Date.now() / 1000);
    let checkedList = false;
    let listConfirmedEmpty = false;
    const runRecovery =
      async (): Promise<CreatePaidSignupCheckoutResult | null> => {
        checkedList = true;
        const recovery = await tryRecoverPendingSession(
          env,
          row,
          customerId,
          cfg,
        );
        if (recovery.kind === "handled") return recovery.result;
        if (recovery.kind === "uncertain") {
          return { ok: false, error: "unavailable" };
        }
        listConfirmedEmpty = true;
        return null;
      };
    if (hadCustomerBefore || remainingSec < STRIPE_MIN_CHECKOUT_TTL_SEC) {
      const recovered = await runRecovery();
      if (recovered) return recovered;
    }

    if (
      persistedExpiresAtSec - Math.floor(Date.now() / 1000) <
      STRIPE_MIN_CHECKOUT_TTL_SEC
    ) {
      if (!checkedList) {
        const recovered = await runRecovery();
        if (recovered) return recovered;
      }
      if (!listConfirmedEmpty) {
        return { ok: false, error: "unavailable" };
      }
      await env.BILLING_DB.prepare(MARK_PENDING_EXPIRED_SQL)
        .bind(null, null, Date.now(), intentId, customerId)
        .run();
      return { ok: false, error: "expired" };
    }

    let session: { id: string; url: string };
    try {
      session = await createPaidSignupCheckoutSession(
        {
          customerId,
          priceId,
          intentId,
          slug,
          tier,
          interval,
          seatCount,
          expiresAtSec: persistedExpiresAtSec,
          successUrl,
          cancelUrl,
          idempotencyKey: `paid-signup-cs-${intentId}`,
        },
        cfg,
      );
    } catch (err) {
      if (
        err instanceof StripeApiError &&
        (err.status === 400 || err.status === 409)
      ) {
        const recovery = await tryRecoverPendingSession(
          env,
          row,
          customerId,
          cfg,
        );
        if (recovery.kind === "handled") return recovery.result;
      }
      throw err;
    }

    if (!CHECKOUT_URL.test(session.url)) {
      console.error("billing paid_signup bad_checkout_url");
      return { ok: false, error: "unavailable" };
    }

    const opened = await env.BILLING_DB.prepare(SET_CHECKOUT_OPEN_SQL)
      .bind(session.id, session.url, Date.now(), intentId)
      .run();
    if ((opened.meta.changes ?? 0) === 0) {
      const winner = await env.BILLING_DB.prepare(SELECT_PAID_SIGNUP_SQL)
        .bind(intentId)
        .first<PaidSignupRow>();
      if (
        winner?.status === "checkout_open" &&
        winner.checkout_url &&
        CHECKOUT_URL.test(winner.checkout_url)
      ) {
        return {
          ok: true,
          billingRef: winner.billing_ref,
          checkoutUrl: winner.checkout_url,
          expiresAt: winner.expires_at,
        };
      }
      if (winner?.status === "payment_pending")
        return { ok: false, error: "payment_pending" };
      if (winner?.status === "paid" || winner?.status === "bound")
        return { ok: false, error: "already_paid" };
      if (winner?.status === "expired") return { ok: false, error: "expired" };
      return { ok: false, error: "invalid_state" };
    }

    console.log("billing paid_signup checkout_created");
    return {
      ok: true,
      billingRef: row.billing_ref,
      checkoutUrl: session.url,
      expiresAt: row.expires_at,
    };
  } catch {
    console.error("billing paid_signup checkout_error");
    return { ok: false, error: "unavailable" };
  }
}

export type RecordPaidSignupOutcome =
  | "paid"
  | "payment_pending"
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
 * (`getPaidSignupStatus({ reconcile: true })`). Transitions unpaid completed
 * checkouts to `'payment_pending'`, and fetches + strictly verifies the live
 * Stripe Subscription against the ordered row before transitioning
 * `'checkout_open' | 'payment_pending'` -> `'paid'`.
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

  if (!sessionMatchesRow(row, session, { requireStoredSessionId: true }))
    return "mismatch";

  if (row.status === "bound") return "already_bound";
  if (row.status !== "checkout_open" && row.status !== "payment_pending")
    return "already_settled";
  if (session.payment_status === "unpaid") {
    if (session.status === undefined || session.status === "complete") {
      await env.BILLING_DB.prepare(MARK_PAYMENT_PENDING_SQL)
        .bind(
          now,
          intentId,
          row.stripe_customer_id,
          row.stripe_checkout_session_id,
        )
        .run();
      return "payment_pending";
    }
    return "unpaid";
  }
  if (session.payment_status !== "paid") return "unpaid";

  const subId = idString(session.subscription, SUB_ID);
  if (!subId) return "no_subscription";

  // Always fetch and strictly verify the live Stripe Subscription against the
  // ordered row (never fall back to catalog defaults).
  const verified = await fetchAndVerifyPaidSignupSubscription(
    env,
    row,
    subId,
    true,
  );
  if (!verified.ok) {
    console.error("billing paid_signup_mismatch");
    return verified.reason === "status_inactive" ||
      verified.reason === "canceled" ||
      verified.reason === "missing_sub"
      ? "not_live"
      : "mismatch";
  }

  const cardFingerprintHash = verified.rawCardFingerprint
    ? await hashCardFingerprint(verified.rawCardFingerprint, fpSecret(env))
    : null;

  const updated = await env.BILLING_DB.prepare(MARK_PAID_SQL)
    .bind(
      verified.subscriptionId,
      cardFingerprintHash,
      verified.priceId,
      verified.unitAmountCents,
      verified.currency,
      verified.currentPeriodEnd,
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
  terminal: isTerminalPaidSignupStatus(row.status),
  tier: row.tier,
  interval: row.billing_interval,
  seatCount: row.seat_count,
  installId: row.install_id,
  cardFingerprintHash: row.card_fingerprint_hash,
  paidAt: row.paid_at,
});

/**
 * Reads a paid signup intent's status without ever exposing raw Stripe IDs.
 * When `opts.reconcile === true` and status is `'checkout_open'` or
 * `'payment_pending'`, retrieves the Checkout Session (expanding
 * `subscription`) and live Subscription directly from Stripe so webhook lag
 * never blocks return while distinguishing pending async payment, terminal
 * failure/expiry, and strictly verified paid subscriptions.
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

    if (
      (row.status === "checkout_open" || row.status === "payment_pending") &&
      row.stripe_checkout_session_id &&
      row.stripe_customer_id &&
      reconcile
    ) {
      const got = await retrieveCheckoutSession(
        {
          sessionId: row.stripe_checkout_session_id,
          expand: ["subscription"],
        },
        stripeConfig(env),
      );
      if (
        got.status !== "missing" &&
        got.session &&
        sessionMatchesRow(row, got.session, { requireStoredSessionId: true })
      ) {
        if (got.session.status === "complete") {
          if (
            got.session.payment_status === "paid" &&
            got.session.subscription
          ) {
            await recordPaidSignupCompleted(env, got.session, now, now);
          } else if (got.session.payment_status === "unpaid") {
            await recordUnpaidCompletedCheckout(env, row, got.session, now);
          }
        } else if (got.session.status === "expired") {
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
    }
    return statusView(row);
  } catch {
    console.error("billing paid_signup status_error");
    return { ok: false, error: "unavailable" };
  }
}

/**
 * Atomically binds a `'paid'` signup intent to a newly provisioned install's
 * `tiers` row in a single D1 batch after verifying explicit assignment proof
 * (`slug`, `ownerSub`, `billingRef`), revalidating the live Stripe
 * Subscription, and fencing `installId` against ANY preexisting entitlement.
 * Best-effort attaches `install_id` to Stripe Customer and Subscription
 * metadata afterward. Idempotent for the same `(intentId, installId, assignment)`.
 */
export async function operatorBindPaidSignupInstall(
  env: PaidSignupEnv,
  intentId: unknown,
  installId: unknown,
  assignment: unknown,
): Promise<BindPaidSignupInstallResult> {
  if (
    typeof intentId !== "string" ||
    !PAID_SIGNUP_INTENT_ID.test(intentId) ||
    typeof installId !== "string" ||
    !INSTALL_ID.test(installId) ||
    !isObj(assignment)
  )
    return { ok: false, error: "bad_request" };

  const { slug, ownerSub, billingRef } = assignment;
  if (
    typeof slug !== "string" ||
    !isValidSlug(slug) ||
    typeof ownerSub !== "string" ||
    ownerSub.trim().length === 0 ||
    ownerSub.trim().length > 255 ||
    hasControlChar(ownerSub) ||
    typeof billingRef !== "string" ||
    billingRef.trim().length === 0 ||
    billingRef.trim().length > 128 ||
    hasControlChar(billingRef)
  )
    return { ok: false, error: "bad_request" };

  const normalizedSub = ownerSub.trim();
  const normalizedBillingRef = billingRef.trim();
  const now = Date.now();
  try {
    const row = await env.BILLING_DB.prepare(SELECT_PAID_SIGNUP_SQL)
      .bind(intentId)
      .first<PaidSignupRow>();
    if (!row) return { ok: false, error: "not_found" };

    // Require exact assignment proof match before any state transition or replay.
    if (
      row.slug !== slug ||
      row.owner_sub !== normalizedSub ||
      row.billing_ref !== normalizedBillingRef
    )
      return { ok: false, error: "assignment_mismatch" };

    if (row.status === "bound") {
      return row.install_id === installId
        ? { ok: true, tier: row.tier, status: "active" }
        : { ok: false, error: "already_bound" };
    }
    if (
      row.status !== "paid" ||
      !row.stripe_subscription_id ||
      !row.stripe_customer_id
    )
      return { ok: false, error: "not_paid" };

    // Pre-bind live Stripe subscription revalidation (fail closed if canceled,
    // non-active, trialing, or mismatched).
    const verified = await fetchAndVerifyPaidSignupSubscription(
      env,
      row,
      row.stripe_subscription_id,
      false,
    );
    if (!verified.ok) {
      if (verified.reason === "canceled") {
        await env.BILLING_DB.prepare(MARK_CANCELLED_SQL)
          .bind(
            now,
            intentId,
            row.stripe_customer_id,
            row.stripe_subscription_id,
          )
          .run();
      } else {
        console.error("billing paid_signup_mismatch");
      }
      return { ok: false, error: "subscription_inactive" };
    }

    const basis = pricingBasisFor(env, row.tier);
    const soloCheckedOut = row.tier === "solo" ? 1 : 0;

    try {
      await env.BILLING_DB.batch([
        env.BILLING_DB.prepare(BIND_SIGNUP_SQL).bind(
          installId,
          now,
          intentId,
          slug,
          normalizedSub,
          normalizedBillingRef,
        ),
        env.BILLING_DB.prepare(BIND_GUARD_SQL).bind(intentId, installId),
        env.BILLING_DB.prepare(BIND_TIER_SQL).bind(
          installId,
          row.tier,
          row.stripe_customer_id,
          verified.subscriptionId,
          soloCheckedOut,
          verified.interval,
          verified.currentPeriodEnd,
          verified.priceId,
          verified.unitAmountCents,
          verified.currency,
          verified.quantity,
          basis,
          now,
          OFFER_CATALOG_REVISION,
        ),
      ]);
    } catch {
      // Batch rolled back atomically: classify the exact refusal from live DB state.
      const current = await env.BILLING_DB.prepare(SELECT_PAID_SIGNUP_SQL)
        .bind(intentId)
        .first<PaidSignupRow>();
      if (current?.status === "bound") {
        return current.install_id === installId
          ? { ok: true, tier: current.tier, status: "active" }
          : { ok: false, error: "already_bound" };
      }
      if (current?.status !== "paid") return { ok: false, error: "not_paid" };

      const existingTier = await env.BILLING_DB.prepare(
        "SELECT 1 FROM tiers WHERE install_id = ?1",
      )
        .bind(installId)
        .first();
      if (existingTier) return { ok: false, error: "install_has_entitlement" };

      const existingCust = await env.BILLING_DB.prepare(
        "SELECT 1 FROM tiers WHERE stripe_customer_id = ?1",
      )
        .bind(row.stripe_customer_id)
        .first();
      if (existingCust) return { ok: false, error: "already_bound" };

      console.error("billing paid_signup bind_error", installId);
      return { ok: false, error: "unavailable" };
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
          subscriptionId: verified.subscriptionId,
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
 * `checkout.session.async_payment_failed`, and `checkout.session.expired`).
 * Returns `null` for all non-paid-signup events, invalid signatures, or
 * already-bound paid signups so normal `handleStripeWebhook` runs untouched.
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
  const isAsyncPaymentFailed =
    ev.type === "checkout.session.async_payment_failed";
  const isExpired = ev.type === "checkout.session.expired";
  if (!isCompleted && !isAsyncPaymentFailed && !isExpired) return null;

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

  if (isAsyncPaymentFailed) {
    await req.body?.cancel();
    try {
      const row = intentId
        ? await env.BILLING_DB.prepare(SELECT_PAID_SIGNUP_SQL)
            .bind(intentId)
            .first<PaidSignupRow>()
        : null;
      if (
        row &&
        sessionMatchesRow(row, ev.object, { requireStoredSessionId: true })
      ) {
        await env.BILLING_DB.batch([
          env.BILLING_DB.prepare(INSERT_STRIPE_EVENT_SQL).bind(ev.id, now),
          env.BILLING_DB.prepare(MARK_FAILED_SQL).bind(
            now,
            row.intent_id,
            row.stripe_customer_id,
            row.stripe_checkout_session_id,
          ),
        ]);
        console.log("billing paid_signup webhook_async_payment_failed");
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

  if (isExpired) {
    await req.body?.cancel();
    try {
      const row = intentId
        ? await env.BILLING_DB.prepare(SELECT_PAID_SIGNUP_SQL)
            .bind(intentId)
            .first<PaidSignupRow>()
        : null;
      if (
        row &&
        sessionMatchesRow(row, ev.object, { requireStoredSessionId: true })
      ) {
        await env.BILLING_DB.batch([
          env.BILLING_DB.prepare(INSERT_STRIPE_EVENT_SQL).bind(ev.id, now),
          env.BILLING_DB.prepare(MARK_EXPIRED_SQL).bind(
            now,
            row.intent_id,
            row.stripe_customer_id,
            row.stripe_checkout_session_id,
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
