// Canonical Offer v2 pricing catalog, expected Stripe price specs, stateless
// HMAC-SHA256 bound Checkout quotes, and pure subscription pricing snapshot
// extraction (open-artifacts-cloud#1089, open-artifacts#5702).
//
// Keep this module free of relative imports so both Workers/Vitest bundles and
// standalone Node (`--experimental-strip-types`) ops scripts can share one
// canonical source of truth without drift.

/** Current Offer v2 catalog revision bound into Checkout quotes and snapshots. */
export const OFFER_CATALOG_REVISION = "offer-v2-2026-12" as const;

/** Legacy Offer v1 revision recorded for grandfathered $1/mo and $10/yr Solo rows. */
export const LEGACY_OFFER_REVISION = "offer-v1-legacy" as const;

/**
 * Default grandfathered transition window (Leo's decision `fixed_transition_period`,
 * 2026-12-23): 12 months (365 days) from subscription start/observation.
 */
export const LEGACY_TRANSITION_MS = 365 * 86_400_000;

/** Bound Checkout quote validity window (45 minutes >= 30 min after `asOf`). */
export const CHECKOUT_QUOTE_TTL_MS = 45 * 60_000;

/** Upper bound on accepted bound-quote token length. */
export const MAX_CHECKOUT_QUOTE_LENGTH = 1024;

// Canonical whole-USD list prices (single source of truth for copy & catalog).
export const SOLO_MONTHLY_USD = 5 as const;
export const SOLO_YEARLY_USD = 50 as const;
export const SOLO_MONTHLY_LEGACY_USD = 1 as const;
export const SOLO_YEARLY_LEGACY_USD = 10 as const;
export const TEAM_MONTHLY_USD = 10 as const;
export const TEAM_YEARLY_USD = 100 as const;
export const BUSINESS_MONTHLY_USD = 25 as const;
export const BUSINESS_YEARLY_USD = 250 as const;

// Canonical minor-unit (cents) list prices.
export const SOLO_MONTHLY_CENTS = 500 as const;
export const SOLO_YEARLY_CENTS = 5_000 as const;
export const SOLO_MONTHLY_LEGACY_CENTS = 100 as const;
export const SOLO_YEARLY_LEGACY_CENTS = 1_000 as const;
export const TEAM_MONTHLY_CENTS = 1_000 as const;
export const TEAM_YEARLY_CENTS = 10_000 as const;
export const BUSINESS_MONTHLY_CENTS = 2_500 as const;
export const BUSINESS_YEARLY_CENTS = 25_000 as const;

export type BillingInterval = "month" | "year";
export type PricingBasis = "flat" | "per_member" | "per_creator" | "contract";
export type QuotePlan = "solo" | "team";
export type QuoteBasis = "flat" | "per_member" | "per_creator";

export interface ExpectedPriceSpec {
  readonly unitAmountCents: number;
  readonly currency: "usd";
  readonly type: "recurring" | "one_time";
  readonly interval?: BillingInterval;
  readonly intervalCount?: 1;
  readonly legacy?: boolean;
  readonly tier?: "solo" | "team" | "business";
  readonly packUsd?: 5 | 10 | 20 | 24;
}

/**
 * Canonical expected Stripe Price attributes for every `STRIPE_PRICE_*` env
 * var. Verified live before prod deploys (`scripts/ops/stripe-price-livemode.ts`).
 */
export const EXPECTED_PRICE_SPECS = {
  STRIPE_PRICE_SOLO_MONTHLY: {
    unitAmountCents: SOLO_MONTHLY_CENTS,
    currency: "usd",
    type: "recurring",
    interval: "month",
    intervalCount: 1,
    tier: "solo",
  },
  STRIPE_PRICE_SOLO_YEARLY: {
    unitAmountCents: SOLO_YEARLY_CENTS,
    currency: "usd",
    type: "recurring",
    interval: "year",
    intervalCount: 1,
    tier: "solo",
  },
  STRIPE_PRICE_SOLO_MONTHLY_LEGACY: {
    unitAmountCents: SOLO_MONTHLY_LEGACY_CENTS,
    currency: "usd",
    type: "recurring",
    interval: "month",
    intervalCount: 1,
    legacy: true,
    tier: "solo",
  },
  STRIPE_PRICE_SOLO_YEARLY_LEGACY: {
    unitAmountCents: SOLO_YEARLY_LEGACY_CENTS,
    currency: "usd",
    type: "recurring",
    interval: "year",
    intervalCount: 1,
    legacy: true,
    tier: "solo",
  },
  STRIPE_PRICE_TEAM: {
    unitAmountCents: TEAM_MONTHLY_CENTS,
    currency: "usd",
    type: "recurring",
    interval: "month",
    intervalCount: 1,
    tier: "team",
  },
  STRIPE_PRICE_TEAM_YEARLY: {
    unitAmountCents: TEAM_YEARLY_CENTS,
    currency: "usd",
    type: "recurring",
    interval: "year",
    intervalCount: 1,
    tier: "team",
  },
  STRIPE_PRICE_BUSINESS: {
    unitAmountCents: BUSINESS_MONTHLY_CENTS,
    currency: "usd",
    type: "recurring",
    interval: "month",
    intervalCount: 1,
    tier: "business",
  },
  STRIPE_PRICE_BUSINESS_YEARLY: {
    unitAmountCents: BUSINESS_YEARLY_CENTS,
    currency: "usd",
    type: "recurring",
    interval: "year",
    intervalCount: 1,
    tier: "business",
  },
  STRIPE_PRICE_AI_TOPUP_5: {
    unitAmountCents: 500,
    currency: "usd",
    type: "one_time",
    legacy: true,
    packUsd: 5,
  },
  STRIPE_PRICE_AI_TOPUP_20: {
    unitAmountCents: 2_000,
    currency: "usd",
    type: "one_time",
    legacy: true,
    packUsd: 20,
  },
  STRIPE_PRICE_AI_TOPUP_10: {
    unitAmountCents: 1_000,
    currency: "usd",
    type: "one_time",
    packUsd: 10,
  },
  STRIPE_PRICE_AI_TOPUP_24: {
    unitAmountCents: 2_400,
    currency: "usd",
    type: "one_time",
    packUsd: 24,
  },
} as const satisfies Record<string, ExpectedPriceSpec>;

export type ExpectedPriceVar = keyof typeof EXPECTED_PRICE_SPECS;

/** Current Offer v2 list price in cents for a plan and billing interval. */
export function catalogPlanPriceCents(
  plan: "solo" | "team" | "business",
  interval: BillingInterval,
): number {
  if (plan === "solo")
    return interval === "month" ? SOLO_MONTHLY_CENTS : SOLO_YEARLY_CENTS;
  if (plan === "team")
    return interval === "month" ? TEAM_MONTHLY_CENTS : TEAM_YEARLY_CENTS;
  return interval === "month" ? BUSINESS_MONTHLY_CENTS : BUSINESS_YEARLY_CENTS;
}

// ------------------------------------------------- bound Checkout quotes

const QUOTE_DOMAIN = "oa-billing-quote-v1:";
const SUB_HASH_DOMAIN = "oa-billing-sub-v1:";
const encoder = new TextEncoder();
const decoder = new TextDecoder();

export type CheckoutQuoteAction =
  | "convert"
  | "switch_interval"
  | "upgrade"
  | "restart"
  | "new";

export interface CheckoutQuoteActionState {
  soloLive: boolean;
  inSoloTrial: boolean;
  lapsed: boolean;
}

/**
 * Computes a domain-separated 16-hex-char SHA-256 digest of a Stripe
 * subscription ID for binding quotes without ever embedding raw `sub_*` IDs.
 */
export async function sourceSubHash(
  subId: string | null | undefined,
): Promise<string | null> {
  if (typeof subId !== "string" || subId.length === 0) return null;
  const digest = new Uint8Array(
    await crypto.subtle.digest(
      "SHA-256",
      encoder.encode(`${SUB_HASH_DOMAIN}${subId}`),
    ),
  );
  let hex = "";
  for (let i = 0; i < 8; i++)
    hex += (digest[i] ?? 0).toString(16).padStart(2, "0");
  return hex;
}

/**
 * Classifies the checkout action for an install's current billing state and
 * target plan. Shared between `/tier` offer issuance and `POST /checkout`
 * quote verification so a trial-conversion quote can never silently become a
 * paid interval switch or upgrade after state changes.
 */
export function checkoutQuoteAction(
  state: CheckoutQuoteActionState,
  plan: QuotePlan,
): CheckoutQuoteAction {
  if (plan === "solo") {
    if (state.inSoloTrial) return "convert";
    if (state.soloLive) return "switch_interval";
    return state.lapsed ? "restart" : "new";
  }
  if (state.soloLive) return "upgrade";
  return state.lapsed ? "restart" : "new";
}

function toBase64Url(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64Url(str: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]+$/.test(str)) return null;
  const pad = str.length % 4 === 0 ? "" : "=".repeat(4 - (str.length % 4));
  const b64 = str.replace(/-/g, "+").replace(/_/g, "/") + pad;
  try {
    const raw = atob(b64);
    const out = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  let diff = 0;
  for (let i = 0; i < a.byteLength; i++) diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  return diff === 0;
}

async function deriveQuoteKey(secret: string): Promise<CryptoKey> {
  const derived = await crypto.subtle.digest(
    "SHA-256",
    encoder.encode(`${QUOTE_DOMAIN}${secret}`),
  );
  return crypto.subtle.importKey(
    "raw",
    derived,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
}

async function signPayload(
  payload: Record<string, unknown>,
  secret: string,
): Promise<string | null> {
  if (!secret) return null;
  const body = toBase64Url(encoder.encode(JSON.stringify(payload)));
  const key = await deriveQuoteKey(secret);
  const sig = new Uint8Array(
    await crypto.subtle.sign("HMAC", key, encoder.encode(body)),
  );
  return `${body}.${toBase64Url(sig)}`;
}

async function verifyToken(
  token: string,
  secret: string,
): Promise<Record<string, unknown> | null> {
  if (
    !secret ||
    typeof token !== "string" ||
    token.length === 0 ||
    token.length > MAX_CHECKOUT_QUOTE_LENGTH
  )
    return null;
  const dot = token.indexOf(".");
  if (dot <= 0 || dot !== token.lastIndexOf(".")) return null;
  const body = token.slice(0, dot);
  const sigB64 = token.slice(dot + 1);
  const gotSig = fromBase64Url(sigB64);
  if (gotSig?.byteLength !== 32) return null;
  const key = await deriveQuoteKey(secret);
  const expectedSig = new Uint8Array(
    await crypto.subtle.sign("HMAC", key, encoder.encode(body)),
  );
  if (!constantTimeEqual(gotSig, expectedSig)) return null;
  const bodyBytes = fromBase64Url(body);
  if (!bodyBytes) return null;
  try {
    const parsed: unknown = JSON.parse(decoder.decode(bodyBytes));
    return typeof parsed === "object" &&
      parsed !== null &&
      !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export interface CheckoutQuoteInput {
  installId: string;
  plan: QuotePlan;
  interval: BillingInterval;
  amountCents: number;
  currency: "usd";
  basis: QuoteBasis;
  /** Quoted transition kind (bound to current row state). */
  act: CheckoutQuoteAction;
  /** 16-hex-char SHA-256 digest of source `stripe_subscription_id`, or null. */
  srcSub: string | null;
  /** Current row's billing interval, or null. */
  srcInt: BillingInterval | null;
  /** Whether the source row currently holds grandfathered legacy pricing (0 | 1). */
  srcLeg: 0 | 1;
  /** Whether the source row is currently payment-committed (0 | 1). */
  srcCom: 0 | 1;
  /** Epoch ms when the first charge occurs (deferred trial end), or null for immediate charge. */
  firstChargeAt: number | null;
  /** Epoch ms when the quote expires. */
  expiresAt: number;
}

export interface CheckoutQuoteExpected {
  installId: string;
  plan: QuotePlan;
  interval: BillingInterval;
  amountCents: number;
  currency?: "usd";
  basis: QuoteBasis;
  act: CheckoutQuoteAction;
  srcSub: string | null;
  srcInt: BillingInterval | null;
  srcLeg: 0 | 1;
  srcCom: 0 | 1;
  /** Epoch seconds to pass as Stripe `trial_end`, or null if charging immediately. */
  trialEndSec: number | null;
}

/** Issues a compact, expiring HMAC-SHA256 bound subscription Checkout quote. */
export function issueCheckoutQuote(
  input: CheckoutQuoteInput,
  secret: string,
): Promise<string | null> {
  return signPayload(
    {
      v: 1,
      k: "sub",
      i: input.installId,
      rev: OFFER_CATALOG_REVISION,
      p: input.plan,
      iv: input.interval,
      a: input.amountCents,
      c: input.currency,
      b: input.basis,
      act: input.act,
      srcSub: input.srcSub,
      srcInt: input.srcInt,
      srcLeg: input.srcLeg,
      srcCom: input.srcCom,
      fc: input.firstChargeAt,
      exp: input.expiresAt,
    },
    secret,
  );
}

/** Verifies a bound subscription Checkout quote (signature, expiry, terms, source state, and charge timing). */
export async function verifyCheckoutQuote(
  token: string,
  expected: CheckoutQuoteExpected,
  secret: string,
  now: number,
): Promise<boolean> {
  const p = await verifyToken(token, secret);
  if (!p) return false;
  if (p.v !== 1 || p.k !== "sub") return false;
  if (typeof p.exp !== "number" || !Number.isSafeInteger(p.exp) || p.exp <= now)
    return false;
  if (p.i !== expected.installId) return false;
  if (p.rev !== OFFER_CATALOG_REVISION) return false;
  if (p.p !== expected.plan) return false;
  if (p.iv !== expected.interval) return false;
  if (p.a !== expected.amountCents) return false;
  if (p.c !== (expected.currency ?? "usd")) return false;
  if (p.b !== expected.basis) return false;
  if (p.act !== expected.act) return false;
  if (p.srcSub !== expected.srcSub) return false;
  if (p.srcInt !== expected.srcInt) return false;
  if (p.srcLeg !== expected.srcLeg) return false;
  if (p.srcCom !== expected.srcCom) return false;
  if (p.fc === null) {
    if (expected.trialEndSec !== null) return false;
  } else if (
    typeof p.fc === "number" &&
    Number.isSafeInteger(p.fc) &&
    p.fc > 0
  ) {
    if (
      expected.trialEndSec === null ||
      Math.floor(p.fc / 1000) !== expected.trialEndSec
    )
      return false;
  } else {
    return false;
  }
  return true;
}

export interface AiTopupQuoteInput {
  installId: string;
  packUsd: 10 | 24;
  amountCents: number;
  currency: "usd";
  packCredits: number;
  creditMicroUsd: number;
  expiresAt: number;
}

export interface AiTopupQuoteExpected {
  installId: string;
  packUsd: 10 | 24;
  amountCents: number;
  currency?: "usd";
  packCredits: number;
  creditMicroUsd: number;
}

/** Issues a compact, expiring HMAC-SHA256 bound AI credit top-up Checkout quote. */
export function issueAiTopupQuote(
  input: AiTopupQuoteInput,
  secret: string,
): Promise<string | null> {
  return signPayload(
    {
      v: 1,
      k: "ai",
      i: input.installId,
      rev: OFFER_CATALOG_REVISION,
      u: input.packUsd,
      a: input.amountCents,
      c: input.currency,
      cr: input.packCredits,
      m: input.creditMicroUsd,
      exp: input.expiresAt,
    },
    secret,
  );
}

/** Verifies a bound AI credit top-up Checkout quote (signature, expiry, and pack terms). */
export async function verifyAiTopupQuote(
  token: string,
  expected: AiTopupQuoteExpected,
  secret: string,
  now: number,
): Promise<boolean> {
  const p = await verifyToken(token, secret);
  if (!p) return false;
  if (p.v !== 1 || p.k !== "ai") return false;
  if (typeof p.exp !== "number" || !Number.isSafeInteger(p.exp) || p.exp <= now)
    return false;
  if (p.i !== expected.installId) return false;
  if (p.rev !== OFFER_CATALOG_REVISION) return false;
  if (p.u !== expected.packUsd) return false;
  if (p.a !== expected.amountCents) return false;
  if (p.c !== (expected.currency ?? "usd")) return false;
  if (p.cr !== expected.packCredits) return false;
  if (p.m !== expected.creditMicroUsd) return false;
  return true;
}

// ------------------------------------------------- subscription price snapshot

/** Price ID map accepted by snapshot extraction (matches webhook's PriceIds). */
export interface SnapshotPriceIds {
  team?: string;
  business?: string;
  teamYearly?: string;
  businessYearly?: string;
  soloMonthly?: string;
  soloYearly?: string;
  soloMonthlyLegacy?: string;
  soloYearlyLegacy?: string;
}

export interface SubscriptionPriceSnapshot {
  priceId: string | null;
  unitAmountCents: number | null;
  currency: string | null;
  priceInterval: BillingInterval | null;
  intervalCount: number | null;
  priceQuantity: number | null;
  pricingBasis: PricingBasis;
  sourceSubscriptionId: string | null;
  observedAt: number;
  offerRevision: string | null;
  pricingLegacy: 0 | 1 | null;
  /** True when the price ID is unclassified and existing legacy/transition columns must be preserved. */
  preserveLegacy: boolean;
  transitionEndsAt: number | null;
  subHasPaymentMethod: 0 | 1;
  customerHasPaymentMethod: 0 | 1 | null;
  hasPaymentMethod: 0 | 1;
  currentPeriodEnd: number | null;
}

const SNAP_SUB_ID = /^sub_[A-Za-z0-9]{1,255}$/;
const CURRENCY_RE = /^[a-z]{3}$/i;
const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const toMs = (v: unknown): number | null =>
  typeof v === "number" && Number.isFinite(v) && v > 0 ? v * 1000 : null;
const hasNonEmptyRef = (v: unknown): boolean =>
  typeof v === "string" ? v.length > 0 : v != null;

/**
 * Extracts whether an expanded Stripe Customer object carries a default
 * payment method (`invoice_settings.default_payment_method` or `default_source`).
 * Returns `null` when `customer` is unexpanded (string ID, absent, or stub
 * lacking customer payment-method fields). Pure.
 */
export function customerHasDefaultPaymentMethod(
  customer: unknown,
): 0 | 1 | null {
  if (!isObj(customer)) return null;
  if (
    customer.object !== "customer" &&
    !Object.hasOwn(customer, "invoice_settings") &&
    !Object.hasOwn(customer, "default_source")
  )
    return null;
  const invSettings = isObj(customer.invoice_settings)
    ? customer.invoice_settings
    : null;
  const hasInvPm =
    invSettings !== null && hasNonEmptyRef(invSettings.default_payment_method);
  const hasDefaultSrc = hasNonEmptyRef(customer.default_source);
  return hasInvPm || hasDefaultSrc ? 1 : 0;
}

const anyConfiguredPrice = (p: SnapshotPriceIds): boolean =>
  Boolean(
    p.team ||
      p.business ||
      p.teamYearly ||
      p.businessYearly ||
      p.soloMonthly ||
      p.soloYearly ||
      p.soloMonthlyLegacy ||
      p.soloYearlyLegacy,
  );

/**
 * Extracts a verified subscription pricing snapshot from a Stripe Subscription
 * object. Returns `null` when the payload carries no item pricing attributes.
 * Multi-item, tiered, metered, fractional, or non-integer subscriptions yield a
 * fail-closed `"contract"` snapshot with `unitAmountCents: null` (never invents
 * a flat total). Unclassified single-item prices return `pricingLegacy: null`,
 * `offerRevision: null`, and `preserveLegacy: true` so callers never erase
 * grandfathered status when price maps are incomplete or custom. Pure.
 */
export function extractSubscriptionPriceSnapshot(
  sub: Record<string, unknown>,
  prices: SnapshotPriceIds = {},
  now: number = Date.now(),
  perMember = false,
  customer?: unknown,
): SubscriptionPriceSnapshot | null {
  const items =
    isObj(sub.items) && Array.isArray(sub.items.data) ? sub.items.data : [];
  if (items.length === 0) return null;

  const subId =
    typeof sub.id === "string" && SNAP_SUB_ID.test(sub.id) ? sub.id : null;
  const subHasPaymentMethod: 0 | 1 =
    hasNonEmptyRef(sub.default_payment_method) ||
    hasNonEmptyRef(sub.default_source)
      ? 1
      : 0;
  const customerHasPaymentMethod = customerHasDefaultPaymentMethod(
    customer !== undefined ? customer : sub.customer,
  );
  const hasPaymentMethod: 0 | 1 =
    subHasPaymentMethod === 1 || customerHasPaymentMethod === 1 ? 1 : 0;
  const first = isObj(items[0]) ? items[0] : {};
  const currentPeriodEnd =
    toMs(sub.current_period_end) ??
    toMs(first.current_period_end) ??
    (sub.status === "trialing" ? toMs(sub.trial_end) : null);

  const firstPrice = isObj(first.price) ? first.price : null;
  const firstRec =
    firstPrice && isObj(firstPrice.recurring) ? firstPrice.recurring : null;
  const firstCurrency =
    firstPrice &&
    typeof firstPrice.currency === "string" &&
    CURRENCY_RE.test(firstPrice.currency)
      ? firstPrice.currency.toLowerCase()
      : null;
  const firstInterval: BillingInterval | null =
    firstRec && (firstRec.interval === "month" || firstRec.interval === "year")
      ? firstRec.interval
      : null;
  const firstIntervalCount =
    firstRec &&
    typeof firstRec.interval_count === "number" &&
    Number.isInteger(firstRec.interval_count) &&
    firstRec.interval_count >= 1
      ? firstRec.interval_count
      : firstInterval
        ? 1
        : null;

  const contractSnapshot = (): SubscriptionPriceSnapshot => ({
    priceId: null,
    unitAmountCents: null,
    currency: firstCurrency,
    priceInterval: firstInterval,
    intervalCount: firstIntervalCount,
    priceQuantity: null,
    pricingBasis: "contract",
    sourceSubscriptionId: subId,
    observedAt: now,
    offerRevision: OFFER_CATALOG_REVISION,
    pricingLegacy: 0,
    preserveLegacy: false,
    transitionEndsAt: null,
    subHasPaymentMethod,
    customerHasPaymentMethod,
    hasPaymentMethod,
    currentPeriodEnd,
  });

  if (items.length > 1) return contractSnapshot();
  if (!firstPrice) return null;

  // Minimal stub payloads (e.g. only `{ price: { id } }`) carry no pricing
  // attributes at all; avoid fabricating a snapshot from an incomplete stub.
  if (
    firstPrice.unit_amount === undefined &&
    firstPrice.unit_amount_decimal === undefined &&
    firstPrice.currency === undefined &&
    firstPrice.billing_scheme === undefined &&
    (!firstRec || firstRec.usage_type === undefined)
  )
    return null;

  const priceId =
    typeof firstPrice.id === "string" && firstPrice.id.length > 0
      ? firstPrice.id
      : null;
  const billingSchemeOk =
    firstPrice.billing_scheme === undefined ||
    firstPrice.billing_scheme === null ||
    firstPrice.billing_scheme === "per_unit";
  const usageTypeOk =
    !firstRec ||
    firstRec.usage_type === undefined ||
    firstRec.usage_type === null ||
    firstRec.usage_type === "licensed";
  const intervalCountRaw = firstRec?.interval_count;
  const intervalCountOk =
    firstInterval !== null &&
    (intervalCountRaw === undefined ||
      (typeof intervalCountRaw === "number" &&
        Number.isInteger(intervalCountRaw) &&
        intervalCountRaw >= 1));
  const intervalCount =
    intervalCountRaw === undefined ? 1 : (intervalCountRaw as number);
  const decimalOk =
    firstPrice.unit_amount_decimal === undefined ||
    firstPrice.unit_amount_decimal === null ||
    (typeof firstPrice.unit_amount_decimal === "string" &&
      /^\d+$/.test(firstPrice.unit_amount_decimal));
  const unitAmountOk =
    typeof firstPrice.unit_amount === "number" &&
    Number.isInteger(firstPrice.unit_amount) &&
    firstPrice.unit_amount >= 0 &&
    decimalOk;
  const quantityRaw = first.quantity;
  const quantityOk =
    quantityRaw === undefined ||
    (typeof quantityRaw === "number" &&
      Number.isInteger(quantityRaw) &&
      quantityRaw >= 1);
  const quantity = quantityRaw === undefined ? 1 : (quantityRaw as number);

  if (
    !priceId ||
    !firstCurrency ||
    !intervalCountOk ||
    !billingSchemeOk ||
    !usageTypeOk ||
    !unitAmountOk ||
    !quantityOk
  )
    return contractSnapshot();

  const isSoloLegacy = Boolean(
    (prices.soloMonthlyLegacy && priceId === prices.soloMonthlyLegacy) ||
      (prices.soloYearlyLegacy && priceId === prices.soloYearlyLegacy),
  );
  const isSoloCurrent = Boolean(
    (prices.soloMonthly && priceId === prices.soloMonthly) ||
      (prices.soloYearly && priceId === prices.soloYearly),
  );
  const isTeamOrBiz = Boolean(
    (prices.team && priceId === prices.team) ||
      (prices.teamYearly && priceId === prices.teamYearly) ||
      (prices.business && priceId === prices.business) ||
      (prices.businessYearly && priceId === prices.businessYearly),
  );

  let pricingBasis: PricingBasis;
  if (isSoloLegacy || isSoloCurrent) {
    pricingBasis = "flat";
  } else if (isTeamOrBiz) {
    pricingBasis = perMember ? "per_member" : "per_creator";
  } else if (!anyConfiguredPrice(prices)) {
    const metaTier = isObj(sub.metadata) ? sub.metadata.tier : null;
    pricingBasis =
      metaTier === "solo"
        ? "flat"
        : metaTier === "team" || metaTier === "business"
          ? perMember
            ? "per_member"
            : "per_creator"
          : "contract";
  } else {
    pricingBasis = "contract";
  }

  let pricingLegacy: 0 | 1 | null;
  let offerRevision: string | null;
  let preserveLegacy: boolean;
  let transitionEndsAt: number | null;
  if (isSoloLegacy) {
    pricingLegacy = 1;
    offerRevision = LEGACY_OFFER_REVISION;
    preserveLegacy = false;
    const subCreatedMs = toMs(sub.created);
    transitionEndsAt = (subCreatedMs ?? now) + LEGACY_TRANSITION_MS;
  } else if (isSoloCurrent || isTeamOrBiz) {
    pricingLegacy = 0;
    offerRevision = OFFER_CATALOG_REVISION;
    preserveLegacy = false;
    transitionEndsAt = null;
  } else {
    pricingLegacy = null;
    offerRevision = null;
    preserveLegacy = true;
    transitionEndsAt = null;
  }

  return {
    priceId,
    unitAmountCents: firstPrice.unit_amount as number,
    currency: firstCurrency,
    priceInterval: firstInterval,
    intervalCount,
    priceQuantity: quantity,
    pricingBasis,
    sourceSubscriptionId: subId,
    observedAt: now,
    offerRevision,
    pricingLegacy,
    preserveLegacy,
    transitionEndsAt,
    subHasPaymentMethod,
    customerHasPaymentMethod,
    hasPaymentMethod,
    currentPeriodEnd,
  };
}
