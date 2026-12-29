// oa-<p>-billing: the tier store (self-serve step 1). See wrangler.jsonc.
//
// Gate routes (GET /tier, POST /trial/start, POST /usage, GET /health) are
// reachable only over a service binding: every internet request carries
// cf-connecting-ip and a binding request does not, so one that has it gets
// the plain 404. The install id comes only from x-oa-gate-install, which
// BillingGate sets to its own install; never from a query or a body.
//
// POST /checkout and POST /portal (self-serve step 3) answer a Stripe
// Checkout or Customer Portal URL, through @oa/billing-core (the one Stripe
// client). Their success, cancel and return URLs are built here from the
// app host the gate sends (x-oa-gate-app-host, from the gate's props), never
// from the request; a body with any field beyond the route's own is refused.
// The install's Stripe customer is created here only, and mapped in tiers
// before any session is made.
//
// Every POST also carries the install's Ed25519 assertion (defense in
// depth), the auth broker's redeem scheme: x-oa-kid names one of the gate
// install's registry keys, x-oa-sig signs requestTranscript(path, kid, body)
// over the exact body text, and the body's `ts` is within ASSERTION_SKEW_MS.
// Anything else is 401 bad_signature and writes nothing.
//
// The provisioner starts an install's 30-day no-card Solo trial through a named
// RPC entrypoint, BillingProvisionerRpc.soloStart (service binding with
// entrypoint "BillingProvisionerRpc"), never an HTTP route: the provisioner
// holds no install key to sign one with. The install must be in BROKER_REGISTRY
// (its entry is written by the provisioner; KV is eventually consistent, so an
// unknown install is a retryable answer). #1568. #845: the provisioner may
// pass the install as it verified it in the platform D1 (SoloStartInstall);
// a valid one stands in for the registry read, so a fresh install is never
// unknown for KV's propagation and the 60 s negative cache.
//
// POST /stripe/webhook is the one public route (internet traffic, with
// cf-connecting-ip). @oa/billing-core's handleStripeWebhook reads the raw
// body once and checks its Stripe-Signature itself, so billing never reads
// the body first. A missing STRIPE_WEBHOOK_SECRET (a Worker secret) is 500
// config, body unread. Any other method or path stays the plain 404.
//
// A daily cron prunes stripe_events older than 30 days (#1479) and re-tries
// closed months the instance's usage tick sent once and never again
// (#2210, #2246).
//
// Logs carry fixed categories and install ids only: never bodies, headers or
// URLs.

import { WorkerEntrypoint } from "cloudflare:workers";
import {
  AI_TOPUP_PACK_SPECS,
  type AiTopupAnyPackUsd,
  aiTopupPackSpec,
  type BillingInterval,
  CHECKOUT_QUOTE_TTL_MS,
  type CheckoutTier,
  catalogPlanPriceCents,
  checkoutQuoteAction,
  clearCustomerCredit,
  createAiTopupCheckoutSession,
  createCheckoutSession,
  createCustomer,
  createOverageInvoice,
  createOverageItem,
  createPortalSession,
  createSoloTrialSubscription,
  createTestClock,
  creditReferralBalance,
  deletePendingOverageItems,
  ensureMonthlyPendingInvoices,
  expireCheckoutSession,
  finalizeInvoice,
  findOverageInvoice,
  findOverageItem,
  handleStripeWebhook,
  issueAiTopupQuote,
  issueCheckoutQuote,
  MAX_CHECKOUT_QUOTE_LENGTH,
  OFFER_CATALOG_REVISION,
  type PricingBasis,
  pruneStripeEvents,
  type QuoteBasis,
  retrieveCustomerEmail,
  retrieveCustomerPaymentMethod,
  retrieveInvoiceStatus,
  SET_TIER_TIERS,
  type SetTierError,
  type SetTierResult,
  type SetTierTier,
  SOLO_MONTHLY_CENTS,
  SOLO_START_RETRYABLE,
  SOLO_TRIAL_DAYS,
  SOLO_YEARLY_CENTS,
  type SoloStartError,
  type SoloStartInstall,
  type SoloStartResult,
  type SoloStartView,
  StripeApiError,
  type StripeConfig,
  StripeConfigError,
  SUBSCRIPTION_LIVE_SQL,
  seatJumpLimit,
  setCustomerEmail,
  setSeatQuantity,
  setSubscriptionQuantity,
  sourceSubHash,
  TEAM_MONTHLY_CENTS,
  TEAM_YEARLY_CENTS,
  TIERS_OF_MAX,
  type TierOfView,
  type TiersOfResult,
  verifyAiTopupQuote,
  verifyCheckoutQuote,
} from "@oa/billing-core";
import {
  ASSERTION_SKEW_MS,
  lookupInstall,
  verifyAssertion,
} from "@oa/broker-core";
import {
  GATE_APP_HOST_HEADER,
  GATE_INSTALL_HEADER,
} from "@oa/broker-core/gate-header";
import {
  isAppHost,
  isCustomAppHost,
  type Env as OaEnv,
  TRIAL_MS,
} from "@oa/provision/names";
import {
  type BindPaidSignupInstallAssignment,
  type BindPaidSignupInstallError,
  type BindPaidSignupInstallResult,
  type CreatePaidSignupCheckoutError,
  type CreatePaidSignupCheckoutInput,
  type CreatePaidSignupCheckoutResult,
  isTerminalPaidSignupStatus,
  maybeHandlePaidSignupWebhook,
  operatorBindPaidSignupInstall,
  operatorCreatePaidSignupCheckout,
  operatorGetPaidSignupStatus,
  type PaidSignupStatus,
  type PaidSignupStatusResult,
  type PaidSignupTier,
} from "./paid-signup.js";
import { isClockInstall } from "./test-clock.js";

export type {
  BindPaidSignupInstallAssignment,
  BindPaidSignupInstallError,
  BindPaidSignupInstallResult,
  CreatePaidSignupCheckoutError,
  CreatePaidSignupCheckoutInput,
  CreatePaidSignupCheckoutResult,
  PaidSignupStatus,
  PaidSignupStatusResult,
  PaidSignupTier,
};
export { isTerminalPaidSignupStatus };

/** Dashboard page Checkout and the portal return to. */
const PLAN_PATH = "/settings/plan";

export interface Env {
  BILLING_DB: D1Database;
  /** The install registry (read-only): the namespace the auth broker reads. */
  BROKER_REGISTRY: KVNamespace;
  /** staging or prod: picks the app domain the gate's app host must be on. */
  OA_ENV: OaEnv;
  /** Stripe secret key (a Worker secret): a test key on staging, a restricted rk_live_ key on prod; billing-core refuses the other mode's key and sk_live_. */
  STRIPE_SECRET_KEY?: string;
  /** Stripe webhook signing secret (a Worker secret: never a var, never logged). */
  STRIPE_WEBHOOK_SECRET?: string;
  /** The env's Stripe price ids, one per paid plan (placeholders, filled at deploy). */
  STRIPE_PRICE_TEAM: string;
  STRIPE_PRICE_BUSINESS: string;
  /** Solo's two prices (#1568 / Offer v2 #1014): $5/month and $50/year, one per interval. */
  STRIPE_PRICE_SOLO_MONTHLY: string;
  STRIPE_PRICE_SOLO_YEARLY: string;
  /** Optional grandfathered legacy $1/mo and $10/yr Solo price IDs for existing subscribers during Offer v2 rollout. */
  STRIPE_PRICE_SOLO_MONTHLY_LEGACY?: string;
  STRIPE_PRICE_SOLO_YEARLY_LEGACY?: string;
  /** Per-creator yearly prices ($100 Team, $250 Business); empty string means unset (the Worker always receives the var). */
  STRIPE_PRICE_TEAM_YEARLY: string;
  STRIPE_PRICE_BUSINESS_YEARLY: string;
  /** Legacy hosted AI prepaid credit top-up packs ($5 / $20, #5212); kept optional for collision checks during Offer v2 rollout. */
  STRIPE_PRICE_AI_TOPUP_5?: string;
  STRIPE_PRICE_AI_TOPUP_20?: string;
  /** Offer v2 hosted AI prepaid rollover credit packs ($10 / 1,500 cr and $24 / 4,000 cr, #1014); optional until created in Stripe. */
  STRIPE_PRICE_AI_TOPUP_10?: string;
  STRIPE_PRICE_AI_TOPUP_24?: string;
  /**
   * The Stripe Customer Portal configuration (bpc_...) with seats and plan
   * changes off. Optional: unset or empty uses Stripe's default configuration.
   */
  STRIPE_PORTAL_CONFIG?: string;
  /**
   * Staging only: comma list of exact install ids whose customer is made on a
   * Stripe test clock (test-clock.ts). Absent in prod; ignored unless staging
   * with a test key.
   */
  STAGING_TEST_CLOCK_INSTALLS?: string;
  /**
   * Per-member billing start (#2580), epoch ms. Only subscriptions created at
   * or after it bill per member; older ones keep /usage counting. Empty or
   * unset: off, and /seats is stored only.
   */
  PER_MEMBER_FROM?: string;
}

/** The Stripe config for this env: prod is live mode (rk_live_ only), the rest test mode. */
const stripeConfig = (env: Env): StripeConfig => ({
  secretKey: env.STRIPE_SECRET_KEY ?? "",
  ...(env.OA_ENV === "prod" ? { live: true } : {}),
});

export { TRIAL_MS };
/** The most creators one usage report may list. */
export const MAX_CREATORS = 10_000;
/**
 * The largest body billing reads: room for MAX_CREATORS ids at their longest.
 * Gate traffic is already capped lower (GATE_MAX_BODY).
 */
export const MAX_BODY = 2 * 1024 * 1024;

const INSTALL_ID = /^i[a-z0-9]{11}$/;
const MONTH = /^\d{4}-(?:0[1-9]|1[0-2])$/;
/** An opaque creator id: the install chooses it; billing only counts it. */
const CREATOR = /^[A-Za-z0-9_-]{1,128}$/;

const notFound = () => new Response("Not found", { status: 404 });
const bad = (error: string, status = 400) =>
  Response.json({ error }, { status });

interface TierRow {
  tier: string | null;
  status: string | null;
  trial_ends_at: number | null;
  grace_until: number | null;
  solo_trial_ends_at: number | null;
  solo_status: string | null;
  /** 1 when tiers.stripe_customer_id is set, else 0 (see COLS). */
  has_customer: number;
  /** 1 when tiers.stripe_subscription_id is set, else 0 (never exposed). */
  has_subscription: number;
  /** Internal subscription id used ONLY for hashed quote binding (NEVER serialized). */
  stripe_subscription_id: string | null;
  /** tiers.solo_checked_out: 1 once a Checkout put a card on file, else null. */
  solo_checked_out: number | null;
  /** tiers.has_payment_method: 1 when card committed via Checkout or Portal. */
  has_payment_method: number | null;
  /** tiers.cancels_at: when a scheduled cancel takes effect (ms), else null. */
  cancels_at: number | null;
  /** tiers.renews_at (ms) and billing_interval ('month' | 'year'). */
  renews_at: number | null;
  billing_interval: string | null;
  /** Verified subscription pricing snapshot columns (0014_subscription_pricing.sql). */
  unit_amount_cents: number | null;
  currency: string | null;
  price_interval: string | null;
  interval_count: number | null;
  price_quantity: number | null;
  pricing_basis: string | null;
  price_observed_at: number | null;
  pricing_legacy: number | null;
  transition_ends_at: number | null;
  current_period_end: number | null;
  next_price_amount_cents: number | null;
  next_price_currency: string | null;
  next_price_interval: string | null;
  next_price_interval_count: number | null;
  next_price_effective_at: number | null;
  version: number;
}

/** True exactly when both per-creator yearly prices (Team and Business) are configured. */
const yearlyOn = (env: Env) => {
  const ok = (s?: string) => typeof s === "string" && PRICE_ID.test(s);
  return (
    ok(env.STRIPE_PRICE_TEAM_YEARLY) && ok(env.STRIPE_PRICE_BUSINESS_YEARLY)
  );
};

/**
 * Every yearly overage invoice whose payment failed and is still unpaid
 * (not paid, voided or marked uncollectible since): the total due in cents
 * (each invoice's own amount_due, tax and discounts included) and the months.
 */
export type OverageDue = { amountCents: number; months: string[] };

const OVERAGE_DUE_SQL =
  "SELECT month, coalesce(amount_due, quantity * unit_amount) AS amount FROM overage WHERE install_id = ?1 AND failed_at IS NOT NULL AND failed_at > coalesce(paid_at, 0) AND failed_at > coalesce(voided_at, 0) ORDER BY month";
async function overageDueOf(
  db: D1Database,
  install: string,
): Promise<OverageDue | null> {
  const rows = (
    await db
      .prepare(OVERAGE_DUE_SQL)
      .bind(install)
      .all<{ month: string; amount: number }>()
  ).results;
  if (rows.length === 0) return null;
  return {
    amountCents: rows.reduce((n, r) => n + r.amount, 0),
    months: rows.map((r) => r.month),
  };
}

/** Signing secret for bound Checkout quotes (domain-separated inside billing-core). */
const quoteSecret = (env: Env): string =>
  env.STRIPE_WEBHOOK_SECRET || env.STRIPE_SECRET_KEY || "";

export interface SubscriptionPriceView {
  amountCents: number | null;
  currency: string;
  interval: BillingInterval;
  intervalCount: number;
  basis: PricingBasis;
  quantity: number;
  legacy: boolean;
  transitionEndsAt: number | null;
  currentPeriodEnd: number | null;
  nextPrice: {
    amountCents: number;
    currency: string;
    interval: BillingInterval;
    intervalCount: number;
    effectiveAt: number;
  } | null;
  observedAt: number;
}

export interface OfferQuoteView {
  amountCents: number;
  currency: "usd";
  interval: BillingInterval;
  intervalCount: 1;
  basis: QuoteBasis;
  firstChargeAt: number | null;
  quote?: string;
}

export interface AiPackOfferView {
  packUsd: 10 | 24;
  amountCents: number;
  currency: "usd";
  credits: number;
  creditMicroUsd: number;
  quote?: string;
}

export interface OffersCatalogView {
  revision: typeof OFFER_CATALOG_REVISION;
  expiresAt: number;
  solo?: {
    month?: OfferQuoteView;
    year?: OfferQuoteView;
  };
  team?: {
    month: OfferQuoteView;
    year?: OfferQuoteView;
  };
  aiTopups?: {
    pack10?: AiPackOfferView;
    pack24?: AiPackOfferView;
  };
}

function subscriptionPriceOf(
  r: TierRow | null,
  now: number,
): SubscriptionPriceView | null {
  if (!r) return null;
  // Uncommitted no-card Solo trials must never surface an underlying trial
  // price as a committed rate (Leo's decision current_offer_explicit_confirm).
  // Paid legacy Solos past their trial keep surfacing their verified rate even
  // if their customer-level payment method is later removed.
  const uncommittedNoCardSoloTrial =
    (r.tier === "solo" || (r.tier === "trial" && r.solo_status === "active")) &&
    r.solo_trial_ends_at !== null &&
    r.solo_trial_ends_at > now &&
    r.solo_checked_out !== 1 &&
    r.has_payment_method !== 1;
  if (uncommittedNoCardSoloTrial) return null;
  const subLive =
    r.tier === "trial"
      ? r.solo_status === "active" || r.solo_status === "past_due"
      : r.status === "active" || r.status === "past_due";
  if (!subLive) return null;
  const paidTier =
    r.tier === "solo" ||
    r.tier === "team" ||
    r.tier === "business" ||
    (r.tier === "trial" &&
      (r.solo_status === "active" || r.solo_status === "past_due"));
  if (!paidTier) return null;
  const basis = r.pricing_basis;
  if (
    r.price_observed_at === null ||
    (basis !== "flat" &&
      basis !== "per_member" &&
      basis !== "per_creator" &&
      basis !== "contract")
  )
    return null;
  if (
    basis !== "contract" &&
    (r.unit_amount_cents === null ||
      !r.currency ||
      (r.price_interval !== "month" && r.price_interval !== "year"))
  )
    return null;
  const nextPrice =
    r.next_price_amount_cents !== null &&
    typeof r.next_price_currency === "string" &&
    (r.next_price_interval === "month" || r.next_price_interval === "year") &&
    r.next_price_interval_count !== null &&
    r.next_price_effective_at !== null
      ? {
          amountCents: r.next_price_amount_cents,
          currency: r.next_price_currency,
          interval: r.next_price_interval as BillingInterval,
          intervalCount: r.next_price_interval_count,
          effectiveAt: r.next_price_effective_at,
        }
      : null;
  return {
    amountCents: r.unit_amount_cents,
    currency: r.currency ?? "usd",
    interval: r.price_interval === "year" ? "year" : "month",
    intervalCount: r.interval_count ?? 1,
    basis,
    quantity: r.price_quantity ?? 1,
    legacy: r.pricing_legacy === 1,
    transitionEndsAt: r.pricing_legacy === 1 ? r.transition_ends_at : null,
    currentPeriodEnd: r.current_period_end,
    nextPrice,
    observedAt: r.price_observed_at,
  };
}

interface QuoteSourceRow {
  tier: string | null;
  status: string | null;
  stripe_subscription_id: string | null;
  solo_trial_ends_at: number | null;
  solo_status: string | null;
  solo_checked_out: number | null;
  has_payment_method: number | null;
  billing_interval: string | null;
  pricing_legacy: number | null;
}

/**
 * Computes the canonical quote-binding source context (action inputs, hashed
 * subscription identity, source interval, legacy flag, and commitment state)
 * shared between offer issuance (`buildOffers`) and `POST /checkout`.
 */
async function checkoutSourceContext(r: QuoteSourceRow | null, now: number) {
  const hasSub = Boolean(r?.stripe_subscription_id);
  const committed =
    r !== null &&
    r.status !== "lapsed" &&
    (r.solo_checked_out === 1 || r.has_payment_method === 1);
  const heldSolo = r !== null && (r.tier === "solo" || r.tier === "trial");
  const soloState = r?.tier === "trial" ? r.solo_status : r?.status;
  const soloLive =
    hasSub && heldSolo && (soloState === "active" || soloState === "past_due");
  const inSoloTrial =
    soloLive &&
    soloState === "active" &&
    !committed &&
    r?.solo_trial_ends_at != null &&
    r.solo_trial_ends_at > now;
  const lapsed =
    r !== null &&
    (r.status === "lapsed" ||
      (r.tier === "trial" && r.solo_status === "lapsed"));
  const srcInt: BillingInterval | null =
    r?.billing_interval === "month" || r?.billing_interval === "year"
      ? r.billing_interval
      : null;
  const srcLeg: 0 | 1 = r?.pricing_legacy === 1 ? 1 : 0;
  const srcCom: 0 | 1 = committed ? 1 : 0;
  const srcSub = await sourceSubHash(r?.stripe_subscription_id);
  return {
    hasSub,
    committed,
    heldSolo,
    soloState,
    soloLive,
    inSoloTrial,
    lapsed,
    srcSub,
    srcInt,
    srcLeg,
    srcCom,
  };
}

/**
 * Builds the offer catalog for GET /tier and POST /trial/start, emitting ONLY
 * offer slots that POST /checkout (and POST /ai/topup-checkout) will actually
 * accept for this install right now, each with an expiring bound quote when a
 * signing secret is configured.
 */
async function buildOffers(
  env: Env,
  install: string,
  r: TierRow | null,
  now: number,
): Promise<OffersCatalogView> {
  const expiresAt = now + CHECKOUT_QUOTE_TTL_MS;
  const secret = quoteSecret(env);

  const src = await checkoutSourceContext(r, now);
  const { hasSub, soloLive, inSoloTrial, lapsed } = src;
  const liveTeamOrBiz =
    hasSub &&
    (r?.tier === "team" || r?.tier === "business") &&
    (r.status === "active" || r.status === "past_due");
  const suspended = hasSub && r?.status === "suspended";
  const lapsedTeamOrBiz =
    !liveTeamOrBiz &&
    !suspended &&
    (r?.tier === "team" || r?.tier === "business");
  const soloInterval = src.srcInt;

  const allowSoloMonth =
    !suspended &&
    !liveTeamOrBiz &&
    !lapsedTeamOrBiz &&
    (!soloLive || inSoloTrial || soloInterval === "year");
  const allowSoloYear =
    !suspended &&
    !liveTeamOrBiz &&
    !lapsedTeamOrBiz &&
    (!soloLive || inSoloTrial || soloInterval === "month");
  const allowTeam = !suspended && !liveTeamOrBiz;

  const soloFirstChargeAt =
    inSoloTrial &&
    r?.solo_trial_ends_at != null &&
    r.solo_trial_ends_at - now >= MIN_TRIAL_END_MS
      ? r.solo_trial_ends_at
      : null;

  const makeOffer = async (
    plan: "solo" | "team",
    interval: BillingInterval,
    amountCents: number,
    basis: QuoteBasis,
    firstChargeAt: number | null,
  ): Promise<OfferQuoteView> => {
    const act = checkoutQuoteAction({ soloLive, inSoloTrial, lapsed }, plan);
    const quote = await issueCheckoutQuote(
      {
        installId: install,
        plan,
        interval,
        amountCents,
        currency: "usd",
        basis,
        act,
        srcSub: src.srcSub,
        srcInt: src.srcInt,
        srcLeg: src.srcLeg,
        srcCom: src.srcCom,
        firstChargeAt,
        expiresAt,
      },
      secret,
    );
    return {
      amountCents,
      currency: "usd",
      interval,
      intervalCount: 1,
      basis,
      firstChargeAt,
      ...(quote ? { quote } : {}),
    };
  };

  let solo: OffersCatalogView["solo"];
  if (allowSoloMonth || allowSoloYear) {
    solo = {};
    if (allowSoloMonth)
      solo.month = await makeOffer(
        "solo",
        "month",
        SOLO_MONTHLY_CENTS,
        "flat",
        soloFirstChargeAt,
      );
    if (allowSoloYear)
      solo.year = await makeOffer(
        "solo",
        "year",
        SOLO_YEARLY_CENTS,
        "flat",
        soloFirstChargeAt,
      );
  }

  let team: OffersCatalogView["team"];
  if (allowTeam) {
    const teamBasis: QuoteBasis =
      perMemberFrom(env) !== undefined ? "per_member" : "per_creator";
    const month = await makeOffer(
      "team",
      "month",
      TEAM_MONTHLY_CENTS,
      teamBasis,
      null,
    );
    const hasYearlyTeam =
      typeof env.STRIPE_PRICE_TEAM_YEARLY === "string" &&
      PRICE_ID.test(env.STRIPE_PRICE_TEAM_YEARLY);
    team = {
      month,
      ...(hasYearlyTeam
        ? {
            year: await makeOffer(
              "team",
              "year",
              TEAM_YEARLY_CENTS,
              teamBasis,
              null,
            ),
          }
        : {}),
    };
  }

  const makeAiPack = async (packUsd: 10 | 24): Promise<AiPackOfferView> => {
    const spec = AI_TOPUP_PACK_SPECS[packUsd];
    const quote = await issueAiTopupQuote(
      {
        installId: install,
        packUsd,
        amountCents: spec.amountCents,
        currency: "usd",
        packCredits: spec.packCredits,
        creditMicroUsd: spec.creditMicroUsd,
        expiresAt,
      },
      secret,
    );
    return {
      packUsd,
      amountCents: spec.amountCents,
      currency: "usd",
      credits: spec.packCredits,
      creditMicroUsd: spec.creditMicroUsd,
      ...(quote ? { quote } : {}),
    };
  };

  const hasPack10 =
    typeof env.STRIPE_PRICE_AI_TOPUP_10 === "string" &&
    PRICE_ID.test(env.STRIPE_PRICE_AI_TOPUP_10);
  const hasPack24 =
    typeof env.STRIPE_PRICE_AI_TOPUP_24 === "string" &&
    PRICE_ID.test(env.STRIPE_PRICE_AI_TOPUP_24);
  let aiTopups: OffersCatalogView["aiTopups"];
  if (hasPack10 || hasPack24) {
    aiTopups = {};
    if (hasPack10) aiTopups.pack10 = await makeAiPack(10);
    if (hasPack24) aiTopups.pack24 = await makeAiPack(24);
  }

  return {
    revision: OFFER_CATALOG_REVISION,
    expiresAt,
    ...(solo ? { solo } : {}),
    ...(team ? { team } : {}),
    ...(aiTopups ? { aiTopups } : {}),
  };
}

/** What an install sees: no Stripe ids, ever. */
function view(
  r: TierRow | null,
  now: number,
  yearlyTeamBusiness: boolean,
  overageDue: OverageDue | null = null,
) {
  if (!r)
    return {
      tier: "solo",
      status: "active",
      trialEndsAt: null,
      graceUntil: null,
      soloTrialEndsAt: null,
      hasCustomer: false,
      soloCheckedOut: false,
      hasPaymentMethod: false,
      cancelsAt: null,
      renewsAt: null,
      interval: null,
      yearlyTeamBusiness,
      overageDue: null,
      subscriptionPrice: null,
      version: 0,
      asOf: now,
    };
  const hasPaymentMethod =
    r.status !== "lapsed" &&
    (r.has_payment_method === 1 || r.solo_checked_out === 1);
  return {
    tier: r.tier,
    status: r.status,
    trialEndsAt: r.trial_ends_at,
    graceUntil: r.grace_until,
    // The Solo subscription's own trial end. trialEndsAt stays the 30-day
    // Business trial's: the server's trial eligibility is trialEndsAt === null.
    // Only while it is still ahead: once past it is null (the column keeps it).
    soloTrialEndsAt:
      r.solo_trial_ends_at !== null && r.solo_trial_ends_at > now
        ? r.solo_trial_ends_at
        : null,
    // Whether a Stripe customer exists (the portal needs one). The id
    // itself never leaves billing.
    hasCustomer: r.has_customer === 1,
    // A Checkout put a card on file (solo_checked_out): a Solo in its free
    // days that has already paid is charged at the trial's end.
    soloCheckedOut: r.solo_checked_out === 1,
    // True once a card is committed via Checkout OR Stripe Customer Portal.
    hasPaymentMethod,
    // When a scheduled cancel (Stripe cancel_at_period_end) takes effect, in ms.
    cancelsAt: r.cancels_at,
    // When the next charge is due (ms; null while a cancel is scheduled) and
    // the interval it bills on, from the subscription itself (#2135).
    renewsAt: r.renews_at,
    interval:
      r.billing_interval === "month" || r.billing_interval === "year"
        ? r.billing_interval
        : null,
    yearlyTeamBusiness,
    // A yearly overage invoice whose payment failed and is unpaid (#2246).
    // A notice only: it never moves tier, status or grace.
    overageDue,
    // Verified committed subscription price snapshot (null for uncommitted trials
    // or rows without a verified snapshot).
    subscriptionPrice: subscriptionPriceOf(r, now),
    version: r.version,
    asOf: now,
  };
}

async function tierView(
  env: Env,
  install: string,
  r: TierRow | null,
  now: number,
  overageDue: OverageDue | null = null,
) {
  return {
    ...view(r, now, yearlyOn(env), overageDue),
    offers: await buildOffers(env, install, r, now),
  };
}

const COLS =
  "tier, status, trial_ends_at, grace_until, solo_trial_ends_at, solo_status, (stripe_customer_id IS NOT NULL) AS has_customer, (stripe_subscription_id IS NOT NULL) AS has_subscription, stripe_subscription_id, solo_checked_out, has_payment_method, cancels_at, renews_at, billing_interval, unit_amount_cents, currency, price_interval, interval_count, price_quantity, pricing_basis, price_observed_at, pricing_legacy, transition_ends_at, current_period_end, next_price_amount_cents, next_price_currency, next_price_interval, next_price_interval_count, next_price_effective_at, version";
// The read records last_read_at on the install's own row and writes nothing
// when there is no row (create writes rows, not this route).
const READ_SQL = `UPDATE tiers SET last_read_at = ?2 WHERE install_id = ?1 RETURNING ${COLS}`;
const SELECT_SQL = `SELECT ${COLS} FROM tiers WHERE install_id = ?1`;
// Only solo/active (or free, the pre-Solo value) with no trial before: the
// 30-day Business trial never starts twice. No row is the solo/active default,
// so a trial can start from it too (an install made before create writes
// rows); an existing row moves only from solo/free and active, and only once
// (trial_ends_at stays set after). The Solo subscription under it is kept as
// solo_status active only when it is known live: a stored id plus
// solo_trial_ends_at (set by the Solo trial start, a Solo trialing or active event, or a
// paid Solo checkout); an id with none is a pending first payment. Solo's own
// 30-day no-card trial is a Stripe
// subscription and never sets trial_ends_at, so it doesn't use this up.
const TRIAL_SQL = `INSERT INTO tiers (install_id, tier, status, trial_ends_at, version, updated_at) VALUES (?1, 'trial', 'active', ?2, 1, ?3) ON CONFLICT (install_id) DO UPDATE SET tier = 'trial', trial_ends_at = ?2, solo_status = CASE WHEN tiers.stripe_subscription_id IS NOT NULL AND (tiers.solo_trial_ends_at IS NOT NULL OR tiers.solo_checked_out = 1 OR tiers.has_payment_method = 1) THEN 'active' END, solo_grace_until = NULL, version = tiers.version + 1, updated_at = ?3 WHERE tiers.tier IN ('solo', 'free') AND tiers.status = 'active' AND tiers.trial_ends_at IS NULL RETURNING ${COLS}`;
// The 30-day Business trial ended (trial_ends_at, set once, stays set so it
// never restarts): the row is Solo again, active while the Solo subscription
// it kept (solo_status, recorded by the webhook while the trial ran) is
// alive, lapsed if not or if there never was one. A change made only by time
// passing, so it bumps version here: the install stores an answer only when
// its version is higher. One UPDATE, idempotent (it needs tier trial), run at
// the start of every read and answer. A suspended row stays suspended.
// The pieces tiersOf projects without writing (one source, so the two cannot
// drift): when the trial has ended (?n is now), and the status the Solo row
// takes then.
const trialEnded = (now: string) =>
  `tier = 'trial' AND trial_ends_at IS NOT NULL AND trial_ends_at <= ${now}`;
const ENDED_STATUS_SQL =
  "CASE WHEN status = 'suspended' THEN status WHEN solo_status IN ('active', 'past_due') THEN solo_status ELSE 'lapsed' END";
const MATERIALIZE_SQL = `UPDATE tiers SET tier = 'solo', status = ${ENDED_STATUS_SQL}, grace_until = CASE WHEN status = 'suspended' THEN grace_until WHEN solo_status = 'past_due' THEN solo_grace_until END, version = version + 1, updated_at = ?2 WHERE install_id = ?1 AND ${trialEnded("?2")}`;
const materialize = (db: D1Database, install: string, now: number) =>
  db.prepare(MATERIALIZE_SQL).bind(install, now).run();
const OPEN_SQL =
  "SELECT open_checkout_id, open_checkout_key FROM tiers WHERE install_id = ?1";
const STORE_OPEN_SQL =
  "UPDATE tiers SET open_checkout_id = ?1, open_checkout_key = ?2 WHERE install_id = ?3 AND open_checkout_id IS ?4 AND open_checkout_key IS ?5 RETURNING 1 AS ok";
const SOLO_HELD_SQL =
  "SELECT tier, status, stripe_subscription_id, solo_trial_ends_at FROM tiers WHERE install_id = ?1";
const SOLO_TRIAL_MS = SOLO_TRIAL_DAYS * 86_400_000;
const SOLO_START_SQL = `UPDATE tiers SET tier = 'solo', stripe_subscription_id = ?2, solo_trial_ends_at = ?3, version = version + 1, updated_at = ?4 WHERE install_id = ?1 AND tier IN ('solo', 'free') AND solo_trial_ends_at IS NULL AND (stripe_subscription_id IS NULL OR stripe_subscription_id = ?2) RETURNING ${COLS}`;
const USAGE_SQL =
  "INSERT INTO usage (install_id, month, creators_json, count, received_at) VALUES (?1, ?2, ?3, ?4, ?5) ON CONFLICT (install_id, month) DO UPDATE SET creators_json = excluded.creators_json, count = excluded.count, received_at = excluded.received_at";

/** The body's exact text (JSON content type, UTF-8, at most MAX_BODY), or null. */
async function bodyText(req: Request): Promise<string | null> {
  const type = req.headers.get("content-type") ?? "";
  if (!/^application\/json(\s*;|$)/i.test(type)) return null;
  const declared = req.headers.get("content-length");
  if (declared !== null && !(Number(declared) <= MAX_BODY)) return null;
  try {
    const buf = await req.arrayBuffer();
    if (buf.byteLength > MAX_BODY) return null;
    return new TextDecoder("utf-8", { fatal: true }).decode(buf);
  } catch {
    return null;
  }
}

/** 401 bad_signature, logged by fixed outcome and install id. */
function badSignature(outcome: string, install: string) {
  console.log("billing signature", outcome, install);
  return bad("bad_signature", 401);
}

/**
 * A signed POST's body as a JSON object, or the refusal. The kid must be one
 * of the GATE install's registry keys (never the body's install), the
 * signature must cover this route's path and the exact body text, and the
 * body's `ts` must be within ASSERTION_SKEW_MS of now. Runs before any write.
 *
 * There is no nonce (jti): the same signed body can be replayed within the
 * skew window. That is accepted only because every POST is idempotent (a
 * trial starts once; /usage overwrites the month with the same data;
 * /checkout and /portal key each Stripe call by the body's ts, so a replay
 * gets the same session and the customer is made once). Any future POST that
 * is not idempotent must add a nonce and a seen-store first.
 */
async function signedBody(
  req: Request,
  env: Env,
  install: string,
  path: string,
  now: number,
): Promise<Record<string, unknown> | Response> {
  const kid = req.headers.get("x-oa-kid") ?? "";
  const sig = req.headers.get("x-oa-sig") ?? "";
  const text = await bodyText(req);
  if (text === null) return bad("bad_body");
  if (!kid || !sig) return badSignature("missing", install);
  const entry = await lookupInstall(env.BROKER_REGISTRY, install, now);
  if (!entry) return badSignature("unknown_install", install);
  if (!(await verifyAssertion(entry, path, kid, text, sig)))
    return badSignature("bad", install);
  const body = jsonObject(text);
  if (!body) return bad("bad_body");
  if (
    typeof body.ts !== "number" ||
    !(Math.abs(now - body.ts) <= ASSERTION_SKEW_MS)
  )
    return badSignature("stale", install);
  return body;
}

/** The text as a JSON object, or null for anything else. */
function jsonObject(text: string): Record<string, unknown> | null {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return null;
  }
  return typeof body === "object" && body !== null && !Array.isArray(body)
    ? (body as Record<string, unknown>)
    : null;
}

/** A body naming an install names the gate's own (defense in depth). */
const mismatched = (body: Record<string, unknown>, install: string) =>
  Object.hasOwn(body, "install") && body.install !== install;

/** Each signed POST's allowed body keys; any other field is 400 bad_body. */
const BODY_KEYS: Readonly<Record<string, readonly string[]>> = {
  "/checkout": [
    "install",
    "ts",
    "plan",
    "interval",
    "creators",
    "members",
    "seats",
    "quote",
  ],
  "/portal": ["install", "ts"],
  "/trial/start": ["install", "ts"],
  "/usage": ["install", "ts", "month", "creators", "count"],
  "/seats": ["install", "ts", "members", "jumpAck"],
  "/contact": ["install", "ts", "requestId", "fromEmail", "toEmail"],
  "/ai/topup-checkout": [
    "install",
    "ts",
    "packUsd",
    "amountCents",
    "creditMicroUsd",
    "userId",
    "scopeId",
    "quote",
  ],
  "/ai/auto-reload": [
    "install",
    "ts",
    "enabled",
    "thresholdMicroUsd",
    "packUsd",
    "monthlyCapMicroUsd",
    "scopeId",
    "userId",
  ],
};
/** Only a Stripe-hosted page is ever passed back. */
const CHECKOUT_URL = /^https:\/\/checkout\.stripe\.com\//;
const PORTAL_URL = /^https:\/\/billing\.stripe\.com\//;
/** Stripe: a Checkout trial_end must be 48 hours out; plus a safety hour. */
const MIN_TRIAL_END_MS = 49 * 3_600_000;
/** billing-core's price id shape; checked before any customer is made. */
const PRICE_ID = /^price_[A-Za-z0-9]{1,255}$/;

// The solo/active row, created first when missing (as /trial/start does).
// Version 0 is what GET /tier shows for no row, so the view is unchanged.
const ENSURE_ROW_SQL =
  "INSERT INTO tiers (install_id, tier, status, version, updated_at) VALUES (?1, 'solo', 'active', 0, ?2) ON CONFLICT (install_id) DO NOTHING";
const PORTAL_SQL =
  "SELECT stripe_customer_id, tier, status, stripe_subscription_id, solo_trial_ends_at, solo_status, solo_checked_out, has_payment_method FROM tiers WHERE install_id = ?1";
const SUBSCRIPTION_SQL =
  "SELECT stripe_subscription_id, status, tier, solo_trial_ends_at, solo_status, solo_checked_out, has_payment_method, billing_interval, pricing_legacy FROM tiers WHERE install_id = ?1";
// Only where none is mapped yet: a concurrent winner's id is kept.
const CLOCK_SQL =
  "SELECT stripe_customer_id, stripe_test_clock_id FROM tiers WHERE install_id = ?1";
// Only where none is stored: one clock per install, a concurrent winner's kept.
const SET_CLOCK_SQL =
  "UPDATE tiers SET stripe_test_clock_id = ? WHERE install_id = ? AND stripe_test_clock_id IS NULL";
const MAP_CUSTOMER_SQL =
  "UPDATE tiers SET stripe_customer_id = ? WHERE install_id = ? AND stripe_customer_id IS NULL";

/** A Stripe failure, as the route's answer (logged by category only). */
class StripeFailure {
  constructor(
    public res: Response,
    /** The same failure as a fixed code (the provisioner RPC's answers). */
    public code: "config" | "retry" | "bad_upstream" | "upstream",
    /** Stripe's HTTP status, when it answered one (not a network error). */
    public status?: number,
  ) {}
}

/**
 * Runs one billing-core call: StripeConfigError is 500 config and
 * StripeApiError (bad_answer: bad_upstream) or a network error is 502
 * upstream, each logged as a fixed category with the install id.
 */
async function stripe<T>(install: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof StripeConfigError) {
      console.error("billing stripe config", install);
      throw new StripeFailure(bad("config", 500), "config");
    }
    // An idempotent request still in progress (a concurrent call with the
    // same key): the caller may retry it.
    if (e instanceof StripeApiError && e.status === 409) {
      console.error("billing stripe retry", install);
      throw new StripeFailure(bad("retry", 503), "retry");
    }
    if (e instanceof StripeApiError && e.type === "bad_answer") {
      console.error("billing stripe bad_upstream", install);
      throw new StripeFailure(bad("bad_upstream", 502), "bad_upstream");
    }
    console.error("billing stripe upstream", install);
    throw new StripeFailure(
      bad("upstream", 502),
      "upstream",
      e instanceof StripeApiError ? e.status : undefined,
    );
  }
}

/** The body's own fields only, and an integer ts (it keys the session). */
function strictBody(body: Record<string, unknown>, path: string): boolean {
  const keys = BODY_KEYS[path] ?? [];
  return (
    Object.keys(body).every((k) => keys.includes(k)) &&
    Number.isSafeInteger(body.ts)
  );
}

/**
 * The install's Stripe customer id. The mapping is read first; with none,
 * the row is made if missing, billing-core creates the customer (one per
 * install: Idempotency-Key cust-<install>), the id is written only where
 * none is mapped, and the row is read again so a concurrent winner's id is
 * the one used.
 */
async function customerFor(
  db: D1Database,
  install: string,
  cfg: StripeConfig,
  now: number,
  /** Staging test clocks (test-clock.ts): this install's customer is on one. */
  clocked = false,
  email?: string,
): Promise<string> {
  const read = async () =>
    (await db.prepare(CLOCK_SQL).bind(install).first<{
      stripe_customer_id: string | null;
      stripe_test_clock_id: string | null;
    }>()) ?? { stripe_customer_id: null, stripe_test_clock_id: null };
  const mapped = await read();
  if (mapped.stripe_customer_id) {
    // A listed install never reuses a customer that is not on a clock: the
    // trial could not be advanced, and a silent fallback would hide it.
    if (clocked && !mapped.stripe_test_clock_id) {
      console.error("billing test_clock refused_existing_customer", install);
      throw new StripeFailure(bad("config", 500), "config");
    }
    return mapped.stripe_customer_id;
  }
  await db.prepare(ENSURE_ROW_SQL).bind(install, now).run();
  let testClockId: string | undefined;
  if (clocked) {
    // The clock first, kept on the row before the customer is made: a retry
    // after a failed customer call finds it, so there is one clock per install.
    testClockId = (await read()).stripe_test_clock_id ?? undefined;
    if (!testClockId) {
      const clock = await stripe(install, () =>
        createTestClock(
          {
            installId: install,
            frozenTime: Math.floor(now / 1000),
          },
          cfg,
        ),
      );
      await db.prepare(SET_CLOCK_SQL).bind(clock.id, install).run();
      testClockId = (await read()).stripe_test_clock_id ?? undefined;
      if (!testClockId) throw new Error("test clock missing after write");
      // A concurrent start won the row: this clock is an orphan, for the sweep.
      if (testClockId !== clock.id)
        console.error("billing test_clock lost", install, clock.id);
      console.log("billing test_clock mapped", install);
    }
  }
  const contactEmail =
    address(email) ??
    (
      await db
        .prepare("SELECT email FROM contacts WHERE install_id = ?1")
        .bind(install)
        .first<{ email: string }>()
    )?.email ??
    undefined;
  const { id } = await stripe(install, () =>
    createCustomer(
      {
        installId: install,
        // A clock's customer is keyed by its clock: after a cleanup the next
        // one is new, never a replay of the deleted customer.
        idempotencyKey: testClockId
          ? `cust-${install}-${testClockId}`
          : `cust-${install}`,
        ...(contactEmail ? { email: contactEmail } : {}),
        ...(testClockId ? { testClockId } : {}),
      },
      cfg,
    ),
  );
  // One in-request retry of the write; a second failure is the route's 503.
  const map = () => db.prepare(MAP_CUSTOMER_SQL).bind(id, install).run();
  const wrote = await map().catch(() => {
    console.error("billing customer map_retry", install);
    return map();
  });
  console.log(
    "billing customer",
    wrote.meta.changes === 1 ? "mapped" : "kept",
    install,
  );
  const winner = (await read()).stripe_customer_id;
  if (!winner) throw new Error("customer mapping missing after write");
  return winner;
}

async function checkout(
  env: Env,
  install: string,
  appHost: string,
  body: Record<string, unknown>,
) {
  const { plan, interval, creators, members, seats, quote } = body;
  if (
    quote !== undefined &&
    (typeof quote !== "string" ||
      quote.length === 0 ||
      quote.length > MAX_CHECKOUT_QUOTE_LENGTH)
  )
    return bad("bad_body");
  if (plan !== "solo" && plan !== "team" && plan !== "business")
    return bad("bad_plan");
  // #2404: Business has no self-serve checkout; nothing is created for it.
  // Existing Business subscriptions keep the portal and webhooks.
  if (plan === "business") return bad("business_contact_only", 409);
  // Team and Business bill per creator (#2123): the instance's own count for
  // this month (0..MAX_CREATORS), billed as at least 1. Solo takes none.
  if (
    creators !== undefined &&
    (plan === "solo" ||
      !Number.isInteger(creators) ||
      (creators as number) < 0 ||
      (creators as number) > MAX_CREATORS)
  )
    return bad("bad_creators");
  // Per member (#2580): the instance's member count (0..MAX_CREATORS), billed
  // as at least 1. An instance sends both members and creators.
  if (
    members !== undefined &&
    (plan === "solo" ||
      !Number.isInteger(members) ||
      (members as number) < 0 ||
      (members as number) > MAX_CREATORS)
  )
    return bad("bad_members");
  // Solo names its billing interval; Team and Business take month (the
  // default) or year (#2136, prepaid seats).
  if (
    plan === "solo"
      ? interval !== "month" && interval !== "year"
      : interval !== undefined && interval !== "month" && interval !== "year"
  )
    return bad("bad_plan");
  // Yearly Team and Business sell prepaid seats (1..MAX_CREATORS), required
  // with year and refused otherwise; a creator count is the monthly plan's.
  const yearly = plan !== "solo" && interval === "year";
  // (Both counts together are fine: the yearly seats are the member count.)
  const perMember = perMemberFrom(env) !== undefined;
  if (yearly && creators !== undefined && !(perMember && members !== undefined))
    return bad("bad_creators");
  // With members, the seats default to max(1, members) (#2580).
  if (
    yearly
      ? seats === undefined
        ? // Seats are required, as before, unless per-member applies.
          !perMember || typeof members !== "number"
        : !Number.isInteger(seats) ||
          (seats as number) < 1 ||
          (seats as number) > MAX_CREATORS
      : seats !== undefined
  )
    return bad("bad_seats");
  const quantity = yearly
    ? // The given seats, exactly as before; with per-member on, members
      // count too: the larger of the two.
      perMember && typeof members === "number"
      ? Math.max(typeof seats === "number" ? seats : 0, members, 1)
      : (seats as number)
    : // A new subscription is per member once PER_MEMBER_FROM is set. With it
      // off, the creator count bills as before; a body with members only (an
      // instance that sends no creators) falls back to max(1, members),
      // which is that instance's own count.
      typeof members === "number" && (perMember || typeof creators !== "number")
      ? Math.max(1, members)
      : typeof creators === "number"
        ? Math.max(1, creators)
        : undefined;
  const tier: CheckoutTier = plan;
  const priceId =
    plan === "solo"
      ? interval === "month"
        ? env.STRIPE_PRICE_SOLO_MONTHLY
        : env.STRIPE_PRICE_SOLO_YEARLY
      : plan === "team"
        ? yearly
          ? env.STRIPE_PRICE_TEAM_YEARLY
          : env.STRIPE_PRICE_TEAM
        : yearly
          ? env.STRIPE_PRICE_BUSINESS_YEARLY
          : env.STRIPE_PRICE_BUSINESS;
  // A yearly price that is not configured (empty means unset) is a clear
  // 503, never an empty price.
  if (yearly && !priceId) {
    console.error("billing stripe yearly price unset", install);
    return bad("config", 503);
  }
  // An unfilled or malformed price never gets as far as a customer.
  if (typeof priceId !== "string" || !PRICE_ID.test(priceId)) {
    console.error("billing stripe config", install);
    return bad("config", 500);
  }
  // A live subscription is changed in the Portal, never by a second
  // Checkout (a second subscription would be billed alongside the first),
  // except a quote-verified Solo interval switch (month <-> year; Leo's
  // decision current_destination_price) or a Solo -> Team upgrade where the
  // webhook cancels the replaced subscription atomically.
  const now = Date.now();
  const held = await env.BILLING_DB.prepare(SUBSCRIPTION_SQL)
    .bind(install)
    .first<QuoteSourceRow>();
  const resolvedInterval: BillingInterval =
    plan === "solo" ? (interval as BillingInterval) : yearly ? "year" : "month";
  const src = await checkoutSourceContext(held, now);
  const { soloLive, inSoloTrial, lapsed } = src;
  const heldInterval = src.srcInt;
  const canSwitchSoloInterval =
    plan === "solo" &&
    soloLive &&
    !inSoloTrial &&
    typeof quote === "string" &&
    heldInterval !== null &&
    resolvedInterval !== heldInterval;
  if (
    held?.stripe_subscription_id &&
    (held.status === "suspended" ||
      ((held.tier === "team" || held.tier === "business") &&
        (held.status === "active" || held.status === "past_due")) ||
      (plan === "solo" && soloLive && !inSoloTrial && !canSwitchSoloInterval))
  ) {
    console.log("billing checkout subscription_exists", install);
    return bad("subscription_exists", 409);
  }
  // Solo's prices are for a Solo (or pre-Solo free, or trial) instance: the
  // server checks this first; billing keeps it too, so a Team or Business
  // row never gets a Solo session.
  if (
    plan === "solo" &&
    held?.tier &&
    held.tier !== "solo" &&
    held.tier !== "free" &&
    held.tier !== "trial"
  ) {
    console.log("billing checkout plan_conflict", install);
    return bad("plan_conflict", 409);
  }
  // Paying during the no-card Solo trial keeps the free days: the new
  // subscription's trial ends where the old one's does, so no money moves
  // until then and the card is collected. Stripe needs trial_end at least 48
  // hours ahead (checked here with a safety hour for the time it takes to
  // arrive); with less left the Checkout charges now.
  const trialEnd =
    plan === "solo" &&
    inSoloTrial &&
    held?.solo_trial_ends_at != null &&
    held.solo_trial_ends_at - now >= MIN_TRIAL_END_MS
      ? Math.floor(held.solo_trial_ends_at / 1000)
      : undefined;
  const expectedAmountCents = catalogPlanPriceCents(plan, resolvedInterval);
  const expectedBasis: QuoteBasis =
    plan === "solo" ? "flat" : perMember ? "per_member" : "per_creator";
  const expectedAct = checkoutQuoteAction(
    { soloLive, inSoloTrial, lapsed },
    plan,
  );
  // When a bound quote is supplied, ALWAYS verify it (signature, expiry,
  // catalog price, basis, quoted action, source commitment state, and charge
  // timing) before any Stripe call.
  if (quote !== undefined) {
    const ok = await verifyCheckoutQuote(
      quote as string,
      {
        installId: install,
        plan,
        interval: resolvedInterval,
        amountCents: expectedAmountCents,
        currency: "usd",
        basis: expectedBasis,
        act: expectedAct,
        srcSub: src.srcSub,
        srcInt: src.srcInt,
        srcLeg: src.srcLeg,
        srcCom: src.srcCom,
        trialEndSec: trialEnd ?? null,
      },
      quoteSecret(env),
      now,
    );
    if (!ok) {
      console.log("billing checkout quote_mismatch", install);
      return bad("quote_mismatch", 409);
    }
  }
  const cfg = stripeConfig(env);
  const customerId = await customerFor(
    env.BILLING_DB,
    install,
    cfg,
    now,
    isClockInstall(
      env,
      env.STAGING_TEST_CLOCK_INSTALLS,
      install,
      (await lookupInstall(env.BROKER_REGISTRY, install, now))?.origin,
    ),
  );
  const base = `https://${appHost}${PLAN_PATH}`;
  // Plan (and Solo's interval) in the key: the same ts with another plan is a
  // new session, never Stripe's 400 for a reused key with other params.
  const idempotencyKey =
    plan === "solo"
      ? `checkout-${install}-solo-${interval}${trialEnd === undefined ? "" : "-trial"}-${body.ts}`
      : `checkout-${install}-${tier}${yearly ? `-year-s${quantity}` : quantity === undefined ? "" : `-q${quantity}`}-${body.ts}`;
  // Only the newest Checkout can be paid: the install's open session (kept
  // below) is expired first. A retry with the same key is the same session
  // (Stripe replays it), so it is not expired. Order matters for a crash: the
  // expire comes first, so a crash after it leaves nothing open (the next
  // try finds it expired and makes one); a crash after the create but before
  // the id is stored leaves one unknown open session, which the webhook
  // still handles (the later paid session wins, the earlier is cancelled).
  const open = await env.BILLING_DB.prepare(OPEN_SQL).bind(install).first<{
    open_checkout_id: string | null;
    open_checkout_key: string | null;
  }>();
  if (open?.open_checkout_id && open.open_checkout_key !== idempotencyKey) {
    const sessionId = open.open_checkout_id;
    await stripe(install, () => expireCheckoutSession({ sessionId }, cfg));
  }
  const s = await stripe(install, () =>
    createCheckoutSession(
      {
        customerId,
        priceId,
        tier,
        ...(quantity === undefined ? {} : { quantity }),
        ...(trialEnd === undefined ? {} : { trialEnd }),
        expectedAmountCents,
        expectedCurrency: "usd",
        successUrl: `${base}?checkout=done`,
        cancelUrl: `${base}?checkout=cancel`,
        idempotencyKey,
      },
      cfg,
    ),
  );
  // Store it, only if no other call stored its own meanwhile; the loser
  // expires its session and answers 409 checkout_in_progress (a new request
  // then expires the winner's: the later call wins).
  const stored = await env.BILLING_DB.prepare(STORE_OPEN_SQL)
    .bind(
      s.id,
      idempotencyKey,
      install,
      open?.open_checkout_id ?? null,
      open?.open_checkout_key ?? null,
    )
    .first();
  if (!stored) {
    const now2 = await env.BILLING_DB.prepare(OPEN_SQL)
      .bind(install)
      .first<{ open_checkout_id: string | null }>();
    if (now2?.open_checkout_id !== s.id) {
      await stripe(install, () =>
        expireCheckoutSession({ sessionId: s.id }, cfg),
      ).catch(() => undefined);
      console.log("billing checkout lost_race", install);
      // 409, not 503: the server retries a 503 automatically with the same
      // request (the same key), which would return this dead session's URL.
      return bad("checkout_in_progress", 409);
    }
  }
  return answer(install, "checkout", s.url, CHECKOUT_URL);
}

async function portal(
  env: Env,
  install: string,
  appHost: string,
  body: Record<string, unknown>,
  now: number,
) {
  const row = await env.BILLING_DB.prepare(PORTAL_SQL).bind(install).first<{
    stripe_customer_id: string | null;
    tier: string | null;
    status: string | null;
    stripe_subscription_id: string | null;
    solo_trial_ends_at: number | null;
    solo_status: string | null;
    solo_checked_out: number | null;
    has_payment_method: number | null;
  }>();
  const customerId = row?.stripe_customer_id;
  if (!customerId) {
    console.log("billing portal no_customer", install);
    return bad("no_customer", 409);
  }
  const inUncommittedSoloTrial =
    Boolean(row.stripe_subscription_id) &&
    (row.tier === "solo" || row.tier === "trial") &&
    (row.tier === "trial" ? row.solo_status : row.status) === "active" &&
    row.solo_checked_out !== 1 &&
    row.has_payment_method !== 1 &&
    row.solo_trial_ends_at != null &&
    row.solo_trial_ends_at > now;
  if (inUncommittedSoloTrial) {
    console.log("billing portal trial_uncommitted", install);
    return bad("no_customer", 409);
  }
  const cfg = stripeConfig(env);
  const s = await stripe(install, () =>
    createPortalSession(
      {
        customerId,
        returnUrl: `https://${appHost}${PLAN_PATH}`,
        idempotencyKey: `portal-${install}-${body.ts}`,
        ...(env.STRIPE_PORTAL_CONFIG
          ? { configuration: env.STRIPE_PORTAL_CONFIG }
          : {}),
      },
      cfg,
    ),
  );
  return answer(install, "portal", s.url, PORTAL_URL);
}

const AI_SCOPE_ID = /^[A-Za-z0-9_.:-]{1,64}$/;
const AI_USER_ID = /^[A-Za-z0-9_.:-]{1,128}$/;
const AI_TOPUPS_SQL =
  "SELECT grant_id, pack_usd, credit_micro_usd, kind, stripe_session_id, stripe_event_id, user_id, created_at FROM ai_topups WHERE install_id = ?1 ORDER BY created_at DESC, grant_id DESC LIMIT 500";
const AI_AUTO_RELOAD_READ_SQL =
  "SELECT enabled FROM ai_auto_reload WHERE install_id = ?1";
const AI_AUTO_RELOAD_UPSERT_SQL =
  "INSERT INTO ai_auto_reload (install_id, enabled, threshold_micro_usd, pack_usd, monthly_cap_micro_usd, scope_id, user_id, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8) ON CONFLICT (install_id) DO UPDATE SET enabled = excluded.enabled, threshold_micro_usd = excluded.threshold_micro_usd, pack_usd = excluded.pack_usd, monthly_cap_micro_usd = excluded.monthly_cap_micro_usd, scope_id = excluded.scope_id, user_id = excluded.user_id, updated_at = excluded.updated_at";

async function aiTopups(env: Env, install: string) {
  const { results } = await env.BILLING_DB.prepare(AI_TOPUPS_SQL)
    .bind(install)
    .all<{
      grant_id: string;
      pack_usd: AiTopupAnyPackUsd;
      credit_micro_usd: number;
      kind: "prepaid_topup" | "auto_reload";
      stripe_session_id: string;
      stripe_event_id: string;
      user_id: string | null;
      created_at: number;
    }>();
  return Response.json({
    grants: results.map((r) => ({
      grantId: r.grant_id,
      packUsd: r.pack_usd,
      creditMicroUsd: r.credit_micro_usd,
      kind: r.kind,
      sessionId: r.stripe_session_id,
      eventId: r.stripe_event_id,
      ...(r.user_id !== null ? { userId: r.user_id } : {}),
      createdAt: r.created_at,
    })),
  });
}

async function aiTopupCheckout(
  env: Env,
  install: string,
  appHost: string,
  body: Record<string, unknown>,
  now: number,
) {
  const { packUsd, amountCents, creditMicroUsd, userId, scopeId, quote } = body;
  if (
    quote !== undefined &&
    (typeof quote !== "string" ||
      quote.length === 0 ||
      quote.length > MAX_CHECKOUT_QUOTE_LENGTH)
  )
    return bad("bad_body");
  const spec = typeof packUsd === "number" ? aiTopupPackSpec(packUsd) : null;
  if (!spec) return bad("bad_pack");
  if (amountCents !== spec.amountCents) return bad("bad_body");
  if (creditMicroUsd !== spec.creditMicroUsd) return bad("bad_body");
  if (typeof userId !== "string" || !AI_USER_ID.test(userId))
    return bad("bad_body");
  if (typeof scopeId !== "string" || !AI_SCOPE_ID.test(scopeId))
    return bad("bad_body");
  const priceId =
    spec.packUsd === 10
      ? env.STRIPE_PRICE_AI_TOPUP_10
      : env.STRIPE_PRICE_AI_TOPUP_24;
  if (!priceId) {
    console.error("billing stripe ai topup price unset", install);
    return bad("config", 503);
  }
  if (!PRICE_ID.test(priceId)) {
    console.error("billing stripe config", install);
    return bad("config", 500);
  }
  if (quote !== undefined) {
    const ok = await verifyAiTopupQuote(
      quote,
      {
        installId: install,
        packUsd: spec.packUsd,
        amountCents: spec.amountCents,
        currency: "usd",
        packCredits: spec.packCredits,
        creditMicroUsd: spec.creditMicroUsd,
      },
      quoteSecret(env),
      now,
    );
    if (!ok) {
      console.log("billing ai_topup quote_mismatch", install);
      return bad("quote_mismatch", 409);
    }
  }
  const cfg = stripeConfig(env);
  const customerId = await customerFor(
    env.BILLING_DB,
    install,
    cfg,
    now,
    isClockInstall(
      env,
      env.STAGING_TEST_CLOCK_INSTALLS,
      install,
      (await lookupInstall(env.BROKER_REGISTRY, install, now))?.origin,
    ),
  );
  const reload = await env.BILLING_DB.prepare(AI_AUTO_RELOAD_READ_SQL)
    .bind(install)
    .first<{ enabled: number }>();
  const base = `https://${appHost}${PLAN_PATH}`;
  const s = await stripe(install, () =>
    createAiTopupCheckoutSession(
      {
        customerId,
        installId: install,
        priceId,
        packUsd: spec.packUsd,
        creditMicroUsd: spec.creditMicroUsd,
        scopeId,
        userId,
        expectedAmountCents: spec.amountCents,
        expectedCurrency: "usd",
        ...(reload?.enabled === 1 ? { setupFutureUsage: "off_session" } : {}),
        successUrl: `${base}?ai_topup=done`,
        cancelUrl: `${base}?ai_topup=cancel`,
        idempotencyKey: `ai-topup-${install}-${spec.packUsd}-${body.ts}`,
      },
      cfg,
    ),
  );
  if (!CHECKOUT_URL.test(s.url)) {
    console.error("billing ai topup bad_url", install);
    return bad("bad_upstream", 502);
  }
  return Response.json({ url: s.url, sessionId: s.id });
}

async function aiAutoReload(
  env: Env,
  install: string,
  body: Record<string, unknown>,
  now: number,
) {
  const {
    enabled,
    thresholdMicroUsd,
    packUsd,
    monthlyCapMicroUsd,
    scopeId,
    userId,
  } = body;
  if (typeof enabled !== "boolean") return bad("bad_body");
  const spec = typeof packUsd === "number" ? aiTopupPackSpec(packUsd) : null;
  if (!spec) return bad("bad_pack");
  if (
    typeof thresholdMicroUsd !== "number" ||
    !Number.isInteger(thresholdMicroUsd) ||
    thresholdMicroUsd < 100_000 ||
    thresholdMicroUsd > 50_000_000
  )
    return bad("bad_body");
  if (
    typeof monthlyCapMicroUsd !== "number" ||
    !Number.isInteger(monthlyCapMicroUsd) ||
    monthlyCapMicroUsd < 5_000_000 ||
    monthlyCapMicroUsd > 500_000_000
  )
    return bad("bad_body");
  if (enabled && monthlyCapMicroUsd < spec.amountCents * 10_000)
    return bad("bad_body");
  if (typeof scopeId !== "string" || !AI_SCOPE_ID.test(scopeId))
    return bad("bad_body");
  if (
    userId !== undefined &&
    (typeof userId !== "string" || !AI_USER_ID.test(userId))
  )
    return bad("bad_body");
  await env.BILLING_DB.prepare(AI_AUTO_RELOAD_UPSERT_SQL)
    .bind(
      install,
      enabled ? 1 : 0,
      thresholdMicroUsd,
      spec.packUsd,
      monthlyCapMicroUsd,
      scopeId,
      userId ?? null,
      now,
    )
    .run();
  return Response.json({ ok: true, enabled });
}

/** `{url}` only, and only a Stripe-hosted page (else 502 bad_upstream). */
function answer(install: string, route: string, url: string, host: RegExp) {
  if (!host.test(url)) {
    console.error("billing stripe bad_upstream", install);
    return bad("bad_upstream", 502);
  }
  console.log("billing", route, "session", install);
  return Response.json({ url });
}

async function tier(env: Env, install: string, now: number) {
  const db = env.BILLING_DB;
  await materialize(db, install, now);
  const r = await db.prepare(READ_SQL).bind(install, now).first<TierRow>();
  console.log("billing tier", r ? "row" : "default", install);
  return Response.json(
    await tierView(
      env,
      install,
      r,
      now,
      r ? await overageDueOf(db, install) : null,
    ),
  );
}

// Solo trials ending in (from, to], oldest install id first, after a cursor.
// Only a live no-card Solo trial: a Solo row (or a Solo kept live under the
// 30-day Business trial, tier trial with solo_status active), active, that
// never checked out and has no card added via Stripe Customer Portal. Another
// tier, a lapsed or suspended status, a Solo that paid (solo_trial_ends_at is
// then past) and one with a card on file never match.
const SOLO_ENDING_SQL =
  "SELECT install_id, solo_trial_ends_at FROM tiers WHERE ((tier = 'solo' AND status = 'active') OR (tier = 'trial' AND status = 'active' AND solo_status = 'active')) AND solo_checked_out IS NULL AND coalesce(has_payment_method, 0) = 0 AND solo_trial_ends_at > ?1 AND solo_trial_ends_at <= ?2 AND install_id > ?3 ORDER BY install_id LIMIT ?4";
const SOLO_ENDING_MAX = 200;

/** GET /solo/trial-ending?from=<ms>&to=<ms>[&after=<install>][&limit=<n>]. */
async function soloTrialEnding(db: D1Database, q: URLSearchParams) {
  const num = (k: string) => {
    const v = q.get(k);
    return v !== null && /^\d{1,15}$/.test(v) ? Number(v) : null;
  };
  const from = num("from");
  const to = num("to");
  const after = q.get("after") ?? "";
  const limit = Math.min(num("limit") ?? 100, SOLO_ENDING_MAX);
  if (
    from === null ||
    to === null ||
    to < from ||
    limit < 1 ||
    (after !== "" && !INSTALL_ID.test(after))
  )
    return bad("bad_query");
  const { results } = await db
    .prepare(SOLO_ENDING_SQL)
    .bind(from, to, after, limit)
    .all<{ install_id: string; solo_trial_ends_at: number }>();
  console.log("billing solo trial-ending", results.length);
  return Response.json({
    installs: results.map((r) => ({
      installId: r.install_id,
      trialEndsAt: r.solo_trial_ends_at,
    })),
    next:
      results.length === limit ? (results.at(-1)?.install_id ?? null) : null,
  });
}

async function trialStart(
  env: Env,
  install: string,
  body: Record<string, unknown>,
  now: number,
) {
  if (mismatched(body, install)) return bad("install_mismatch", 403);
  const db = env.BILLING_DB;
  await materialize(db, install, now);
  const started = await db
    .prepare(TRIAL_SQL)
    .bind(install, now + TRIAL_MS, now)
    .first<TierRow>();
  if (started) {
    console.log("billing trial started", install);
    return Response.json(
      await tierView(
        env,
        install,
        started,
        now,
        await overageDueOf(db, install),
      ),
    );
  }
  // Any other state: unchanged, and still a 200.
  const r = await db.prepare(SELECT_SQL).bind(install).first<TierRow>();
  console.log("billing trial unchanged", install);
  return Response.json(
    await tierView(
      env,
      install,
      r,
      now,
      r ? await overageDueOf(db, install) : null,
    ),
  );
}

/**
 * The Solo plan's 30-day no-card trial, made through the Stripe API (no
 * Checkout visit), for the provisioner's RPC (BillingProvisionerRpc.soloStart,
 * #1568). Idempotent per install: the subscription is keyed
 * solo-trial-<install>, and nothing is created when the row already holds a
 * subscription or ever had a Solo trial (an "ok" answer all the same). A row
 * on team, business or trial is plan_conflict; a lapsed, past_due or
 * suspended one is not_active, with no customer and no Stripe call. Answers a
 * result; a StripeFailure or a D1 error is the caller's to classify.
 */
async function soloStartCore(
  env: Env,
  install: string,
  now: number,
  /** The install's origin when the caller verified it (#845); else read from the registry. */
  origin?: string,
  email?: string,
): Promise<SoloStartResult> {
  const priceId = env.STRIPE_PRICE_SOLO_MONTHLY;
  if (typeof priceId !== "string" || !PRICE_ID.test(priceId)) {
    console.error("billing stripe config", install);
    return soloFail("config");
  }
  const db = env.BILLING_DB;
  await materialize(db, install, now);
  const held = await db.prepare(SOLO_HELD_SQL).bind(install).first<{
    tier: string | null;
    status: string | null;
    stripe_subscription_id: string | null;
    solo_trial_ends_at: number | null;
  }>();
  if (held?.tier && held.tier !== "solo" && held.tier !== "free") {
    console.log("billing solo plan_conflict", install);
    return soloFail("plan_conflict");
  }
  // A lapsed, past_due or suspended row gets no trial and no Stripe call (a
  // missing row is an active Solo by default).
  if (held && held.status !== "active") {
    console.log("billing solo not_active", install);
    return soloFail("not_active");
  }
  const unchanged = async (): Promise<SoloStartResult> => {
    const r = await db.prepare(SELECT_SQL).bind(install).first<TierRow>();
    console.log("billing solo unchanged", install);
    return soloOk(view(r, now, yearlyOn(env)));
  };
  // One trial per install, and nothing beside a subscription already there.
  if (held?.stripe_subscription_id || held?.solo_trial_ends_at != null)
    return unchanged();
  const cfg = stripeConfig(env);
  const customerId = await customerFor(
    db,
    install,
    cfg,
    now,
    isClockInstall(
      env,
      env.STAGING_TEST_CLOCK_INSTALLS,
      install,
      origin ??
        (await lookupInstall(env.BROKER_REGISTRY, install, Date.now()))?.origin,
    ),
    email,
  );
  const sub = await stripe(install, () =>
    createSoloTrialSubscription(
      { customerId, priceId, idempotencyKey: `solo-trial-${install}` },
      cfg,
    ),
  );
  // Only where no subscription is stored yet (or it is this one: a webhook
  // that got here first), and only once: concurrent starts bump the version
  // once.
  const started = await db
    .prepare(SOLO_START_SQL)
    .bind(install, sub.id, now + SOLO_TRIAL_MS, now)
    .first<TierRow>();
  if (started) {
    console.log("billing solo started", install);
    return soloOk(view(started, now, yearlyOn(env)));
  }
  return unchanged();
}

const soloFail = (error: SoloStartError): SoloStartResult => ({
  ok: false,
  error,
  retryable: SOLO_START_RETRYABLE[error],
});
const soloOk = (v: ReturnType<typeof view>): SoloStartResult => ({
  ok: true,
  tier: v.tier as SoloStartView["tier"],
  status: v.status as SoloStartView["status"],
  trialEndsAt: v.trialEndsAt,
  graceUntil: v.graceUntil,
  soloTrialEndsAt: v.soloTrialEndsAt,
  version: v.version,
  asOf: v.asOf,
});

/**
 * #845: the origin of the caller's verified install, when it is this
 * install's and exactly https://<an app host of this env>; else null (the
 * registry decides, as before).
 */
export function verifiedOrigin(
  env: Pick<Env, "OA_ENV">,
  install: string,
  verified: unknown,
): string | null {
  if (verified === undefined || verified === null) return null;
  const v = verified as Partial<Record<keyof SoloStartInstall, unknown>>;
  const m =
    typeof v === "object" &&
    v.installId === install &&
    typeof v.origin === "string"
      ? /^https:\/\/([a-z0-9.-]+)$/.exec(v.origin)
      : null;
  if (
    !m ||
    (!isAppHost(m[1], env.OA_ENV) && !isCustomAppHost(m[1], env.OA_ENV))
  ) {
    console.warn("billing solo verified_ignored", install);
    return null;
  }
  return v.origin as string;
}

/**
 * The provisioner's call, as a module function (the class below must hold
 * nothing else: Workers RPC exposes every public method). Validates the id,
 * requires the install in BROKER_REGISTRY (or a valid verified install, #845),
 * runs the core, and turns every outcome into a result: it never throws.
 */
async function provisionerSoloStart(
  env: Env,
  install: unknown,
  verified?: unknown,
): Promise<SoloStartResult> {
  if (typeof install !== "string" || !INSTALL_ID.test(install))
    return soloFail("bad_install");
  const now = Date.now();
  try {
    // #845: the provisioner's verified install needs no registry read (and
    // leaves lookupInstall's cache alone).
    const origin = verifiedOrigin(env, install, verified);
    const email =
      address((verified as Partial<SoloStartInstall> | undefined)?.email) ??
      undefined;
    if (origin !== null)
      return await soloStartCore(env, install, now, origin, email);
    // The provisioner writes the entry before it calls; KV takes time to show
    // it, so "not there" is retryable.
    if (!(await lookupInstall(env.BROKER_REGISTRY, install, now))) {
      console.log("billing solo unknown_install", install);
      return soloFail("unknown_install");
    }
    return await soloStartCore(env, install, now, undefined, email);
  } catch (e) {
    if (e instanceof StripeFailure) {
      // A 4xx Stripe refused outright (other than 409, in progress, and 408,
      // 424 and 429, which may pass) will not change by retrying: a revoked or restricted
      // key, a bad price, a missing customer. The HTTP routes keep answering
      // 502 upstream; only this RPC tells the caller apart. A fixed category
      // and the status number, never Stripe's text.
      if (
        e.code === "upstream" &&
        e.status !== undefined &&
        e.status >= 400 &&
        e.status < 500 &&
        e.status !== 429 &&
        e.status !== 408 &&
        e.status !== 424
      ) {
        console.error("billing solo stripe_refused", install, e.status);
        return soloFail("stripe_refused");
      }
      return soloFail(e.code);
    }
    // Never the error text: it can carry a D1 message.
    console.error("billing solo_start db_error", install);
    return soloFail("unavailable");
  }
}

/**
 * The provisioner's RPC entrypoint (a service binding with
 * `entrypoint: "BillingProvisionerRpc"`). Workers RPC exposes every public
 * method of a WorkerEntrypoint and TS `private` is not enforced at runtime, so
 * this class has exactly one method, delegating to a module function; no
 * helpers on the class (a test pins the prototype).
 */
export class BillingProvisionerRpc extends WorkerEntrypoint<Env> {
  soloStart(
    install: string,
    verified?: SoloStartInstall,
  ): Promise<SoloStartResult> {
    return provisionerSoloStart(this.env, install, verified);
  }
}

// An operator comp (#66): the row's tier and status are set, whatever they
// were, unless a live Stripe subscription owns them (one statement, so a
// webhook cannot slip between check and write). Trial dates stay (the
// 30-day Business trial is still used up); the Solo-under-trial and grace
// state go, as the tier no longer depends on them. A missing row is made.
const SET_TIER_PREV_SQL =
  "SELECT tier, status, version FROM tiers WHERE install_id = ?1";
const SET_TIER_SQL = `INSERT INTO tiers (install_id, tier, status, version, updated_at) VALUES (?1, ?2, 'active', 1, ?3) ON CONFLICT (install_id) DO UPDATE SET tier = ?2, status = 'active', stripe_subscription_id = NULL, grace_until = NULL, solo_status = NULL, solo_grace_until = NULL, version = tiers.version + 1, updated_at = ?3 WHERE NOT ${SUBSCRIPTION_LIVE_SQL} RETURNING tier, status, version, updated_at`;

const setTierFail = (error: SetTierError): SetTierResult => ({
  ok: false,
  error,
});

/**
 * The operator's call (BillingOperatorRpc.setTier), as a module function like
 * provisionerSoloStart: validates, requires the install in BROKER_REGISTRY,
 * writes, and answers a result; it never throws.
 */
async function operatorSetTier(
  env: Env,
  install: unknown,
  tier: unknown,
): Promise<SetTierResult> {
  if (typeof install !== "string" || !INSTALL_ID.test(install))
    return setTierFail("bad_install");
  if (!SET_TIER_TIERS.includes(tier as SetTierTier))
    return setTierFail("bad_tier");
  const now = Date.now();
  try {
    if (!(await lookupInstall(env.BROKER_REGISTRY, install, now)))
      return setTierFail("unknown_install");
    const db = env.BILLING_DB;
    const prev = await db.prepare(SET_TIER_PREV_SQL).bind(install).first<{
      tier: string | null;
      status: string | null;
      version: number;
    }>();
    const row = await db
      .prepare(SET_TIER_SQL)
      .bind(install, tier, now)
      .first<{ version: number; updated_at: number }>();
    if (!row) {
      console.log("billing set_tier subscription_active", install);
      return setTierFail("subscription_active");
    }
    console.log("billing set_tier", install, tier);
    return {
      ok: true,
      tier: tier as SetTierTier,
      status: "active",
      version: row.version,
      updatedAt: row.updated_at,
      previous: prev
        ? { tier: prev.tier, status: prev.status, version: prev.version }
        : null,
    };
  } catch {
    console.error("billing set_tier db_error", install);
    return setTierFail("unavailable");
  }
}

// The read side of the operator RPC (#2058): the tier GET /tier shows, for
// many installs, in one SELECT, and no write at all (no materialize, no
// version bump, no last_read_at, no Stripe). An ended Business trial is
// projected as MATERIALIZE_SQL would leave it (same fragments). No row: solo,
// active, marked noRow.
// now is inlined (an integer from Date.now()): D1 allows 100 bound values and
// TIERS_OF_MAX ids use them all.
const TIERS_OF_SQL = (n: number, now: number) =>
  `SELECT install_id, CASE WHEN ${trialEnded(String(Math.trunc(now)))} THEN 'solo' ELSE tier END AS tier, CASE WHEN ${trialEnded(String(Math.trunc(now)))} THEN ${ENDED_STATUS_SQL} ELSE status END AS status FROM tiers WHERE install_id IN (${Array.from({ length: n }, () => "?").join(",")})`;
type TiersOfRow = {
  install_id: string;
  tier: string | null;
  status: string | null;
};
async function operatorTiersOf(
  env: Env,
  installs: unknown,
): Promise<TiersOfResult> {
  if (
    !Array.isArray(installs) ||
    installs.length < 1 ||
    installs.length > TIERS_OF_MAX ||
    !installs.every((i) => typeof i === "string" && INSTALL_ID.test(i))
  )
    return { ok: false, error: "bad_installs" };
  const ids = [...new Set(installs as string[])];
  const now = Date.now();
  try {
    const rows = (
      await env.BILLING_DB.prepare(TIERS_OF_SQL(ids.length, now))
        .bind(...ids)
        .all<TiersOfRow>()
    ).results;
    const tiers: Record<string, TierOfView> = {};
    for (const id of ids)
      tiers[id] = { tier: "solo", status: "active", noRow: true };
    for (const r of rows)
      tiers[r.install_id] = { tier: r.tier, status: r.status };
    return { ok: true, tiers };
  } catch {
    console.error("billing tiers_of db_error");
    return { ok: false, error: "unavailable" };
  }
}

/**
 * The Provisioning API's operator RPC (a service binding with
 * `entrypoint: "BillingOperatorRpc"`): its own entrypoint, so the one Worker
 * that may comp a tier cannot start a Solo trial and the provisioner cannot
 * comp. Every public method is pinned by a prototype test.
 */
export class BillingOperatorRpc extends WorkerEntrypoint<Env> {
  setTier(install: string, tier: SetTierTier): Promise<SetTierResult> {
    return operatorSetTier(this.env, install, tier);
  }

  tiersOf(installs: string[]): Promise<TiersOfResult> {
    return operatorTiersOf(this.env, installs);
  }

  creditReferral(
    install: string,
    cents: number,
    key: string,
  ): Promise<CreditReferralResult> {
    return operatorCreditReferral(this.env, install, cents, key);
  }

  createPaidSignupCheckout(
    req: CreatePaidSignupCheckoutInput,
  ): Promise<CreatePaidSignupCheckoutResult> {
    return operatorCreatePaidSignupCheckout(this.env, req, pricesCollide);
  }

  getPaidSignupStatus(
    intentId: string,
    opts?: { reconcile?: boolean },
  ): Promise<PaidSignupStatusResult> {
    return operatorGetPaidSignupStatus(this.env, intentId, opts);
  }

  bindPaidSignupInstall(
    intentId: string,
    installId: string,
    assignment: BindPaidSignupInstallAssignment,
  ): Promise<BindPaidSignupInstallResult> {
    return operatorBindPaidSignupInstall(
      this.env,
      intentId,
      installId,
      assignment,
    );
  }
}

export type CreditReferralResult =
  | { ok: true; transactionId: string }
  | { ok: false; error: "bad_request" | "not_subscribed" | "unavailable" };

/** One Solo month or one Team creator's month (#862); nothing else. */
const REFERRAL_CENTS: readonly number[] = [
  SOLO_MONTHLY_CENTS,
  TEAM_MONTHLY_CENTS,
];
const REFERRAL_KEY = /^(earned|welcome)-\d{1,15}$/;

async function operatorCreditReferral(
  env: Env,
  install: string,
  cents: number,
  key: string,
): Promise<CreditReferralResult> {
  if (
    !INSTALL_ID.test(install) ||
    !REFERRAL_CENTS.includes(cents) ||
    !REFERRAL_KEY.test(key)
  )
    return { ok: false, error: "bad_request" };
  try {
    const row = await env.BILLING_DB.prepare(USAGE_TIER_SQL)
      .bind(install)
      .first<{
        tier: string | null;
        status: string | null;
        stripe_subscription_id: string | null;
        stripe_customer_id: string | null;
      }>();
    if (
      !row?.stripe_customer_id ||
      !row.stripe_subscription_id ||
      row.status !== "active" ||
      !["solo", "team", "business"].includes(row.tier ?? "")
    )
      return { ok: false, error: "not_subscribed" };
    const { id } = await creditReferralBalance(
      {
        customerId: row.stripe_customer_id,
        amountCents: cents,
        ledgerKey: key,
      },
      stripeConfig(env),
    );
    return { ok: true, transactionId: id };
  } catch {
    console.error("billing referral_credit failed", install);
    return { ok: false, error: "unavailable" };
  }
}

const USAGE_STATE_SQL =
  "SELECT u.applied_quantity, u.apply_outcome, (SELECT max(l.month) FROM usage l WHERE l.install_id = ?1 AND l.month > ?2 AND l.applied_quantity IS NOT NULL) AS later FROM usage u WHERE u.install_id = ?1 AND u.month = ?2";
const USAGE_TIER_SQL =
  "SELECT tier, status, stripe_subscription_id, stripe_customer_id FROM tiers WHERE install_id = ?1";
const USAGE_APPLIED_SQL =
  "UPDATE usage SET applied_quantity = ?3, applied_at = ?4, apply_outcome = ?5 WHERE install_id = ?1 AND month = ?2";
const USAGE_OUTCOME_SQL =
  "UPDATE usage SET apply_outcome = ?3 WHERE install_id = ?1 AND month = ?2";
/** A UTC calendar month, YYYY-MM. */
const monthOf = (ms: number) => new Date(ms).toISOString().slice(0, 7);

/**
 * The answer to a failed Stripe call on /usage. 401 and 403 (a revoked or
 * rotated key) are billing's own config, like config: retried, never a 200
 * that lets the server move past the month. Other 4xx are permanent: the
 * 200 stands and the failure is logged.
 */
function usageRefusal(e: StripeFailure): Response | null {
  const permanent =
    e.code === "bad_upstream" ||
    (e.code === "upstream" &&
      e.status !== undefined &&
      e.status >= 400 &&
      e.status < 500 &&
      e.status !== 401 &&
      e.status !== 403 &&
      e.status !== 429);
  return permanent ? null : e.res;
}

/**
 * The monthly per-creator price in cents (usd): $10 Team, $25 Business. A
 * yearly subscription's extra creators bill at the same price as the monthly
 * plans (the Stripe prices behind STRIPE_PRICE_TEAM and _BUSINESS), so change
 * this with them; a test pins it.
 */
export const MONTHLY_CENTS = { team: 1000, business: 2500 } as const;
const OVERAGE_SQL =
  "SELECT seats, quantity, unit_amount, item_id, invoice_id, outcome, generation FROM overage WHERE install_id = ?1 AND month = ?2";
const OVERAGE_INSERT_SQL =
  "INSERT OR IGNORE INTO overage (install_id, month, seats, creators, quantity, unit_amount, outcome, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'pending', ?7, ?7)";
const OVERAGE_STEP_SQL =
  "UPDATE overage SET item_id = coalesce(?3, item_id), invoice_id = coalesce(?4, invoice_id), outcome = ?5, updated_at = ?6 WHERE install_id = ?1 AND month = ?2";

const OVERAGE_RESET_SQL =
  "UPDATE overage SET item_id = NULL, invoice_id = NULL, outcome = 'pending', generation = generation + 1, failed_at = NULL, paid_at = NULL, voided_at = NULL, amount_due = NULL, payment_attempts = 0, updated_at = ?3 WHERE install_id = ?1 AND month = ?2";

/** "2026-10" -> "October 2026". */
const monthLabel = (month: string) =>
  new Date(`${month}-01T00:00:00Z`).toLocaleString("en-US", {
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  });

type OverageRow = {
  seats: number;
  quantity: number;
  unit_amount: number;
  item_id: string | null;
  invoice_id: string | null;
  outcome: string;
  generation: number;
};

/**
 * Yearly prepaid seats (#2235): a closed month with more creators than
 * seats bills the extra creators at the monthly price on a one-off invoice:
 * a draft invoice that takes no pending items, then its one item attached to
 * it, then finalize. Nothing is swept in from, or into, another invoice.
 * Seats are the subscription's quantity when the report arrives: a seat
 * change between the month's close and the report uses the new count.
 * Once per (install, month): the overage row is written before the first
 * Stripe call and records each step (the invoice id before the item is
 * made). A retry finds what a lost answer already made (the draft by its
 * metadata, the item on the invoice) instead of relying on Stripe's 24-hour
 * idempotency keys, so it never adds a second invoice or item. An invoiced
 * month is never billed again whatever a later report counts. Failures are
 * classified as applyQuantity's. The invoice carries metadata.kind
 * "overage" and no subscription, so the webhook never lets it touch the plan.
 */
async function billOverage(
  env: Env,
  install: string,
  month: string,
  count: number,
  seats: number,
  tier: "team" | "business",
  customerId: string,
  sub: {
    defaultPaymentMethod: string | null;
    billingCycleAnchor: number | null;
    startDate: number | null;
  },
  now: number,
): Promise<Response | null> {
  const db = env.BILLING_DB;
  const done = async (o: string) => {
    await db.prepare(USAGE_OUTCOME_SQL).bind(install, month, o).run();
    console.log("billing usage overage", o, install);
    return null;
  };
  const read = () =>
    db.prepare(OVERAGE_SQL).bind(install, month).first<OverageRow>();
  let row = await read();
  if (!row) {
    // Only months that start on or after the yearly term are billed: the
    // seats cover the term, and earlier months were on the monthly plan.
    // The term starts at the billing cycle anchor, which Stripe resets when
    // a monthly subscription switches to yearly (else the start date). With
    // neither, nothing is billed (no_term_start) rather than guessed.
    const termStart = sub.billingCycleAnchor ?? sub.startDate;
    if (termStart === null) {
      console.error("billing usage overage no term start", install);
      return done("no_term_start");
    }
    if (Date.parse(`${month}-01T00:00:00Z`) / 1000 < termStart)
      return done("before_term");
    const extra = count - seats;
    if (extra <= 0) return done("overage_none");
    await db
      .prepare(OVERAGE_INSERT_SQL)
      .bind(install, month, seats, count, extra, MONTHLY_CENTS[tier], now)
      .run();
    row = await read();
  }
  if (!row) return done("overage_failed");
  if (row.outcome === "invoiced") return done("overage_invoiced");
  const cfg = stripeConfig(env);
  const step = (item: string | null, invoice: string | null, o: string) =>
    db
      .prepare(OVERAGE_STEP_SQL)
      .bind(install, month, item, invoice, o, now)
      .run();
  const { quantity, unit_amount: unit } = row;
  try {
    let invoiceId = row.invoice_id;
    let itemId = row.item_id;
    // Every key carries the generation, so a restart never replays the key
    // of an invoice or item Stripe has lost.
    let gen = row.generation;
    const restart = async () => {
      // Deleting a draft may leave its item pending (not assumed either
      // way): delete this month's pending overage items first, so none can
      // be swept into another invoice. If that fails the row is unchanged.
      await stripe(install, () =>
        deletePendingOverageItems({ customerId, install, month }, cfg),
      );
      await db.prepare(OVERAGE_RESET_SQL).bind(install, month, now).run();
      gen += 1;
      invoiceId = null;
      itemId = null;
    };
    if (invoiceId) {
      // Resumed: only a draft can take the item and be finalized (an attempt
      // whose answer was lost may have finalized it already).
      const id = invoiceId;
      const status = await stripe(install, () =>
        retrieveInvoiceStatus({ invoiceId: id }, cfg),
      );
      if (status === "missing") {
        console.error("billing usage overage invoice missing", install);
        await restart();
      } else if (status !== "draft") {
        // Finalized: billed only if our item is on it. With no item recorded,
        // look; none means it went out without the overage, so start over.
        const onIt =
          itemId ??
          (await stripe(install, () =>
            findOverageItem({ invoiceId: id, month }, cfg),
          ));
        if (onIt) {
          await step(onIt, null, "invoiced");
          return done("overage_invoiced");
        }
        console.error("billing usage overage invoice without item", install);
        await restart();
      }
    }
    if (!invoiceId) {
      const found = await stripe(install, () =>
        findOverageInvoice({ customerId, install, month }, cfg),
      );
      // A one-off invoice does not inherit the subscription's card: Checkout
      // saves it on the subscription, so use that, else the customer's own
      // default. With neither, create and finalize nothing; a repeat report
      // of the month tries again.
      let paymentMethodId: string | null = null;
      if (!found) {
        const pm = sub.defaultPaymentMethod;
        paymentMethodId =
          pm ??
          (await stripe(install, () =>
            retrieveCustomerPaymentMethod({ customerId }, cfg),
          ));
        if (!paymentMethodId) {
          console.error("billing usage overage no payment method", install);
          return done("no_payment_method");
        }
      }
      const pmId = paymentMethodId;
      invoiceId =
        found ??
        (await stripe(install, () =>
          createOverageInvoice(
            {
              customerId,
              paymentMethodId: pmId ?? "",
              install,
              month,
              idempotencyKey: `ovg-inv-${install}-${month}-g${gen}`,
            },
            cfg,
          ),
        ));
      // Recorded before the item is made, so a retry always knows the invoice.
      await step(null, invoiceId, "invoice_created");
    }
    const invoice = invoiceId;
    if (!itemId) {
      itemId =
        (await stripe(install, () =>
          findOverageItem({ invoiceId: invoice, month }, cfg),
        )) ??
        (await stripe(install, () =>
          createOverageItem(
            {
              customerId,
              invoiceId: invoice,
              install,
              month,
              quantity,
              unitAmount: unit,
              description: `Extra creators, ${monthLabel(month)}: ${quantity} × $${unit / 100}`,
              idempotencyKey: `ovg-item-${install}-${month}-g${gen}`,
            },
            cfg,
          ),
        ));
      await step(itemId, null, "item_created");
    }
    await stripe(install, () =>
      finalizeInvoice(
        {
          invoiceId: invoice,
          idempotencyKey: `ovg-fin-${install}-${month}-g${gen}`,
        },
        cfg,
      ),
    );
    await step(null, null, "invoiced");
  } catch (e) {
    if (!(e instanceof StripeFailure)) throw e;
    await db
      .prepare(USAGE_OUTCOME_SQL)
      .bind(install, month, "overage_failed")
      .run();
    console.error("billing usage overage failed", install);
    return usageRefusal(e);
  }
  return done("overage_invoiced");
}

/**
 * Per-creator monthly billing (#2123): a closed month's report sets the
 * install's monthly Team or Business subscription quantity to its creator
 * count (at least 1), with no proration, so the next invoice bills that
 * many. Runs after the report is stored, so a failure here never loses it.
 * Idempotent per (install, month): a month already applied at this quantity
 * changes nothing. The Stripe write is keyed per report
 * (qty-<install>-<month>-<n>-<received_at>) and sets an absolute quantity.
 * Skipped, with the reason in usage.apply_outcome: the current (or a future)
 * month, a month older than one already applied, no row or subscription, and
 * Solo, trial, lapsed or suspended rows. billing-core leaves a subscription
 * whose price is not the tier's monthly price alone (not_monthly): a yearly
 * prepaid-seat price recurs yearly and is recognised there (billOverage bills its
 * overage). Answers null when the route's 200 stands, or the refusal: a
 * Stripe failure the install should retry (network, 5xx, 401, 403, 409,
 * 429, config)
 * is that failure's 5xx, and the instance's usage tick re-sends the month
 * (every 2 minutes) until it is accepted. A Stripe 4xx that a retry can't
 * fix is recorded (failed) and logged, and the 200 stands so later months
 * still report; the next report, or a repeat of this one, tries again.
 */
async function applyQuantity(
  env: Env,
  install: string,
  month: string,
  count: number,
  now: number,
  force = false,
  yearlyEra = false,
): Promise<Response | null> {
  if (month >= monthOf(now)) return null;
  const db = env.BILLING_DB;
  const quantity = Math.max(1, count);
  const outcome = async (o: string) => {
    await db.prepare(USAGE_OUTCOME_SQL).bind(install, month, o).run();
    console.log("billing usage quantity", o, install);
    return null;
  };
  // Per member (#2580): once an install reports /seats, its quantity follows
  // that and no overage is billed; /usage is still stored.
  if (
    await db
      .prepare(
        "SELECT 1 AS x FROM seats WHERE install_id = ?1 AND per_member = 1",
      )
      .bind(install)
      .first()
  )
    return outcome("per_member");
  const state = await db.prepare(USAGE_STATE_SQL).bind(install, month).first<{
    applied_quantity: number | null;
    apply_outcome: string | null;
    later: string | null;
  }>();
  if (
    !force &&
    state?.applied_quantity === quantity &&
    (state.apply_outcome === "updated" || state.apply_outcome === "unchanged")
  ) {
    console.log("billing usage quantity repeat", install);
    return null;
  }
  const billed = await db
    .prepare(
      "SELECT 1 AS x FROM overage WHERE install_id = ?1 AND month = ?2 AND outcome = 'invoiced'",
    )
    .bind(install, month)
    .first();
  if (billed) {
    // Billed: the month leaves the cron's retry set.
    await db
      .prepare(USAGE_OUTCOME_SQL)
      .bind(install, month, "overage_invoiced")
      .run();
    console.log("billing usage overage repeat", install);
    return null;
  }
  if (state?.later) return outcome("stale");
  const row = await db.prepare(USAGE_TIER_SQL).bind(install).first<{
    tier: string | null;
    status: string | null;
    stripe_subscription_id: string | null;
    stripe_customer_id: string | null;
  }>();
  if (!row?.stripe_subscription_id) return outcome("no_subscription");
  if (row.tier !== "team" && row.tier !== "business")
    return outcome(row.tier === "trial" ? "trial" : "solo");
  if (row.status !== "active" && row.status !== "past_due")
    return outcome(row.status === "suspended" ? "suspended" : "lapsed");
  const priceId =
    row.tier === "team" ? env.STRIPE_PRICE_TEAM : env.STRIPE_PRICE_BUSINESS;
  const cfg = stripeConfig(env);
  const subscriptionId = row.stripe_subscription_id;
  let r: Awaited<ReturnType<typeof setSubscriptionQuantity>>;
  try {
    r = await stripe(install, () =>
      setSubscriptionQuantity(
        {
          subscriptionId,
          quantity,
          monthlyPriceIds: typeof priceId === "string" ? [priceId] : [],
          // One key per report (its received_at): Stripe replays a key's
          // first answer for 24 hours without applying it again, so a
          // month-and-quantity key would leave 3 -> 5 -> 3 at 5. The write
          // sets an absolute quantity, so a new key per attempt is safe.
          idempotencyKey: `qty-${install}-${month}-${quantity}-${now}`,
          ...(yearlyEra ? { forbidMonthly: true } : {}),
        },
        cfg,
      ),
    );
  } catch (e) {
    if (!(e instanceof StripeFailure)) throw e;
    await db.prepare(USAGE_OUTCOME_SQL).bind(install, month, "failed").run();
    console.error("billing usage quantity failed", install);
    return usageRefusal(e);
  }
  if (r.outcome === "not_monthly" && r.item && row.stripe_customer_id) {
    // A yearly prepaid-seat subscription (#2235): its one item is this
    // tier's yearly price, quantity = seats. Anything else is left alone.
    const yearly =
      row.tier === "team"
        ? env.STRIPE_PRICE_TEAM_YEARLY
        : env.STRIPE_PRICE_BUSINESS_YEARLY;
    if (
      yearly &&
      r.item.priceId === yearly &&
      r.item.interval === "year" &&
      r.item.quantity !== null &&
      r.item.quantity >= 1
    )
      return billOverage(
        env,
        install,
        month,
        count,
        r.item.quantity,
        row.tier,
        row.stripe_customer_id,
        r.subscription ?? {
          defaultPaymentMethod: null,
          billingCycleAnchor: null,
          startDate: null,
        },
        now,
      );
  }
  if (r.outcome === "plan_changed")
    console.log("billing usage plan_changed", install);
  if (r.outcome !== "updated" && r.outcome !== "unchanged")
    return outcome(r.outcome);
  await db
    .prepare(USAGE_APPLIED_SQL)
    .bind(install, month, quantity, now, r.outcome)
    .run();
  console.log("billing usage quantity", r.outcome, install, quantity);
  if ((r.outcome === "updated" || r.outcome === "unchanged") && !force) {
    // A concurrent write for an older month (the cron's retry) may have landed
    // after ours and before this was recorded: if this month is still the
    // latest applied, make sure Stripe holds its quantity (one more read, and
    // one more write only when it differs; never a loop).
    try {
      const latest = await db
        .prepare(LATEST_APPLIED_SQL)
        .bind(install)
        .first<{ month: string }>();
      if (latest?.month === month) {
        const v = await stripe(install, () =>
          setSubscriptionQuantity(
            {
              subscriptionId,
              quantity,
              monthlyPriceIds: typeof priceId === "string" ? [priceId] : [],
              idempotencyKey: `qty-${install}-${month}-${quantity}-${now}-v`,
            },
            cfg,
          ),
        );
        if (v.outcome === "updated")
          console.log("billing usage quantity corrected", install);
      }
    } catch {
      console.error("billing usage quantity verify failed", install);
    }
  }
  return null;
}

async function usage(
  env: Env,
  install: string,
  body: Record<string, unknown>,
  now: number,
) {
  const db = env.BILLING_DB;
  if (mismatched(body, install)) return bad("install_mismatch", 403);
  const { month, creators, count } = body;
  if (typeof month !== "string" || !MONTH.test(month)) return bad("bad_month");
  if (
    !Array.isArray(creators) ||
    creators.length > MAX_CREATORS ||
    !creators.every((c) => typeof c === "string" && CREATOR.test(c)) ||
    new Set(creators).size !== creators.length
  )
    return bad("bad_creators");
  if (count !== creators.length) return bad("bad_count");
  await db
    .prepare(USAGE_SQL)
    .bind(install, month, JSON.stringify(creators), count, now)
    .run();
  console.log("billing usage", install);
  const refused = await applyQuantity(env, install, month, count, now);
  if (refused) return refused;
  return Response.json({ ok: true, month, count });
}

// ------------------------------------------------- per-member seats (#2580)

const SEATS_SQL =
  "INSERT INTO seats (install_id, members, ts, updated_at) VALUES (?1, ?2, ?3, ?4) ON CONFLICT (install_id) DO UPDATE SET members = excluded.members, ts = excluded.ts, updated_at = excluded.updated_at WHERE excluded.ts >= seats.ts RETURNING 1 AS ok";
const SEATS_READ_SQL = "SELECT members, ts FROM seats WHERE install_id = ?1";
const SEATS_APPLIED_SQL =
  "UPDATE seats SET applied_quantity = coalesce(?3, applied_quantity), applied_at = ?4, apply_outcome = ?5, per_member = coalesce(?6, per_member), correction_pending = CASE WHEN ?5 IN ('updated', 'unchanged') THEN 0 ELSE correction_pending END WHERE install_id = ?1 AND ts = ?2";
// A jump billed by an apply (#2588, #2940): its own statement, keyed on the
// install only (a newer report moving `ts` during the Stripe call must not
// lose it). A jump that is not yet acknowledged keeps its earliest `from`;
// after an acknowledgement the row is clear, so the next one starts fresh.
const SEATS_JUMP_SET_SQL =
  "UPDATE seats SET jump_from = coalesce(jump_from, ?2), jump_to = ?3, jump_at = ?4 WHERE install_id = ?1";
const SEATS_JUMP_READ_SQL =
  "SELECT jump_from, jump_to, jump_at, applied_quantity, correction_pending FROM seats WHERE install_id = ?1";
// The instance echoed the `at` of the last jump it handled: cleared only on a match.
const SEATS_JUMP_ACK_SQL =
  "UPDATE seats SET jump_from = NULL, jump_to = NULL, jump_at = NULL WHERE install_id = ?1 AND jump_at = ?2";
const SEATS_JUMP_EXPIRE_SQL =
  "UPDATE seats SET jump_from = NULL, jump_to = NULL, jump_at = NULL WHERE install_id = ?1 AND jump_at = ?2";
const SEATS_CORRECTION_SQL =
  "UPDATE seats SET correction_pending = 1 WHERE install_id = ?1";
/** A jump the instance never acknowledged is dropped after this long (logged). */
const JUMP_UNACKED_MS = 7 * 86_400_000;
const SEATS_TIER_SQL =
  "SELECT tier, status, stripe_subscription_id FROM tiers WHERE install_id = ?1";

/**
 * PER_MEMBER_FROM (ms): subscriptions created at or after it bill per
 * member. Empty or unset: per-member is off and /seats is stored only.
 */
const perMemberFrom = (env: Env): number | undefined => {
  const n = Number(env.PER_MEMBER_FROM);
  return env.PER_MEMBER_FROM && Number.isFinite(n) && n > 0 ? n : undefined;
};

/**
 * Writes the stored member count to the install's Team or Business
 * subscription (monthly or yearly) and answers the outcome string:
 * not_started (PER_MEMBER_FROM unset), legacy (the subscription predates
 * it), or what Stripe did. Every increase is applied at once, a big jump
 * included (#2588): it is kept on the row and carried by every /seats answer
 * until the instance acknowledges it (`jumpAck`), and logged
 * (billing_seats_jump), so the owner and we are told. A Stripe failure the install should retry (network, 5xx, 401,
 * 403, 409, 429, config) is the refusal; any other failure is recorded as
 * failed. No subscription (trial, solo, free): stored only.
 */
async function applySeats(
  env: Env,
  install: string,
  members: number,
  ts: number,
  now: number,
  /** false: a checkout correction (the checkout priced a count that moved); never a jump (#2940). */
  recordJump = true,
): Promise<{ outcome: string; refused?: Response }> {
  const db = env.BILLING_DB;
  const quantity = Math.max(1, members);
  const done = async (
    o: string,
    applied: number | null = null,
    perMember: number | null = null,
  ) => {
    await db
      .prepare(SEATS_APPLIED_SQL)
      .bind(install, ts, applied, now, o, perMember)
      .run();
    console.log("billing seats", o, install);
    return { outcome: o };
  };
  const from = perMemberFrom(env);
  if (from === undefined) return done("not_started");
  const row = await db.prepare(SEATS_TIER_SQL).bind(install).first<{
    tier: string | null;
    status: string | null;
    stripe_subscription_id: string | null;
  }>();
  if (!row?.stripe_subscription_id) return done("no_subscription");
  if (row.tier !== "team" && row.tier !== "business")
    return done(row.tier === "trial" ? "trial" : "solo");
  if (row.status !== "active" && row.status !== "past_due")
    return done(row.status === "suspended" ? "suspended" : "lapsed");
  const monthly =
    row.tier === "team" ? env.STRIPE_PRICE_TEAM : env.STRIPE_PRICE_BUSINESS;
  const yearly =
    row.tier === "team"
      ? env.STRIPE_PRICE_TEAM_YEARLY
      : env.STRIPE_PRICE_BUSINESS_YEARLY;
  // What the row last recorded as applied: if a Stripe write went through and
  // the row write after it failed, the resend sees `unchanged` and this is how
  // the jump is found again (#2940).
  const before = await db.prepare(SEATS_JUMP_READ_SQL).bind(install).first<{
    applied_quantity: number | null;
    correction_pending: number | null;
  }>();
  const recorded = before?.applied_quantity;
  // A checkout's correction, until an apply lands, is not a jump: what Stripe
  // held before it is the checkout's count, not a "from".
  const canJump = recordJump && before?.correction_pending !== 1;
  try {
    const r = await stripe(install, () =>
      setSeatQuantity(
        {
          subscriptionId: row.stripe_subscription_id as string,
          quantity,
          monthlyPriceIds: monthly ? [monthly] : [],
          yearlyPriceIds: yearly ? [yearly] : [],
          idempotencyKey: `seats-${install}-${ts}-${quantity}`,
          perMemberFrom: from,
        },
        stripeConfig(env),
      ),
    );
    if (r.outcome === "legacy") return done("legacy", null, 0);
    if (r.outcome === "updated" || r.outcome === "unchanged") {
      // #2588, #2940: a big jump billed at once is kept on the row (the same
      // statement as the outcome) until /seats answers have carried it, so a
      // lost response, a refusal or a cron apply cannot drop the owner's
      // notice. A checkout correction is never a jump.
      let jump = canJump ? (r.jump ?? null) : null;
      if (
        !jump &&
        canJump &&
        r.outcome === "unchanged" &&
        typeof recorded === "number" &&
        recorded !== quantity &&
        quantity > seatJumpLimit(recorded)
      )
        jump = { from: recorded, to: quantity };
      // Written first and on the install alone: a newer report moving `ts`
      // during the Stripe call must not lose it, and a failing outcome write
      // after it is found again by the resend (`recorded` above).
      if (jump) {
        await db
          .prepare(SEATS_JUMP_SET_SQL)
          .bind(install, jump.from, jump.to, now)
          .run();
        // A fixed line for operators, the install id only (never the counts).
        console.log("billing_seats_jump", install);
      }
      return done(r.outcome, quantity, 1);
    }
    return done(
      r.outcome,
      null,
      r.outcome === "not_live" || r.outcome === "unknown_price" ? null : 1,
    );
  } catch (e) {
    if (!(e instanceof StripeFailure)) throw e;
    await db
      .prepare(SEATS_APPLIED_SQL)
      .bind(install, ts, null, now, "failed", null)
      .run();
    console.error("billing seats failed", install);
    return { outcome: "failed", refused: usageRefusal(e) ?? undefined };
  }
}

/** Outcomes after which the instance should resend soon (#2580). */
const SEATS_RETRY = new Set(["failed"]);

// ------------------------------------------- billing contact (cloud #721)

/** The instance's request id (@oa/shared newId: base58, 16), with room. */
const REQUEST_ID = /^[A-Za-z0-9_-]{8,64}$/;
/** An address as the instance stores it; compared and kept lowercased. */
const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,189}$/;
const CONTACTS_MAX = 500;
/** Each Stripe call a contact writer makes is cut off here. */
const STRIPE_TIMEOUT_MS = 20_000;
/**
 * A confirmed write is read back again this long after (settle), once. The
 * bound: a stale write of a writer that stopped without reading back is
 * repaired if Stripe applies it within this window of the confirmation; one
 * applied later is not (each call is aborted at STRIPE_TIMEOUT_MS).
 */
const STRIPE_VERIFY_MS = 10 * 60_000;
/** Installs POST /contacts/settle takes per call, least recently tried first. */
const SETTLE_MAX = 50;
const now0 = () => Date.now();

// Compare-and-set and the request record in one statement: a handover is
// recorded only while the install's stored contact is fromEmail. The stored
// contact starts as the platform's installs.owner_email (POST /contacts/seed
// by the scheduler), never the caller's word; with no row nothing is
// recorded. A repeat id conflicts and records nothing.
const CONTACT_REQUEST_SQL = `INSERT INTO contact_requests (install_id, request_id, from_email, to_email, at)
  SELECT ?1, ?2, ?3, ?4, ?5
  WHERE (SELECT email FROM contacts WHERE install_id = ?1) = ?3
  ON CONFLICT (install_id, request_id) DO NOTHING`;
// Only right after the line above recorded this request: the contact moves to
// the next seq (D1 runs one write at a time, so seqs commit in order).
const CONTACT_SET_SQL = `UPDATE contacts SET email = ?4, from_email = ?3,
    request_id = ?2, changed_at = ?5,
    seq = (SELECT coalesce(max(seq), 0) + 1 FROM contacts)
  WHERE install_id = ?1 AND changes() = 1`;
const CONTACT_READ_SQL = `SELECT from_email, to_email FROM contact_requests
  WHERE install_id = ?1 AND request_id = ?2`;
const CONTACT_KNOWN_SQL = "SELECT 1 FROM contacts WHERE install_id = ?1";
const CONTACT_LATEST_SQL = `SELECT c.email, c.request_id, c.seq, c.stripe_seq,
    c.stripe_gen, c.stripe_customer, t.stripe_customer_id AS customer
  FROM contacts c LEFT JOIN tiers t ON t.install_id = c.install_id
  WHERE c.install_id = ?1`;
// A writer starts: the install is dirty until a read-back confirms it, and
// the bumped generation voids any confirmation still in flight.
const STRIPE_START_SQL = `UPDATE contacts SET stripe_gen = stripe_gen + 1,
    stripe_seq = -1, stripe_tried_at = ?2
  WHERE install_id = ?1 RETURNING stripe_gen`;
// Confirmed only if Stripe was read holding the latest contact, that contact
// is still the latest, no writer started (or marked dirty) since, and the
// customer written is still the one mapped (none: still none).
const STRIPE_CONFIRM_SQL = `UPDATE contacts SET stripe_seq = ?3, stripe_verify_at = ?4,
    stripe_customer = ?5
  WHERE install_id = ?1 AND stripe_gen = ?2 AND seq = ?3
    AND (SELECT stripe_customer_id FROM tiers WHERE install_id = ?1) IS ?5`;
// A read-back that did not match: dirty, and any confirmation made in the
// meantime is void (the generation moves).
const STRIPE_DIRTY_SQL = `UPDATE contacts SET stripe_gen = stripe_gen + 1, stripe_seq = -1
  WHERE install_id = ?1`;
const STRIPE_VERIFIED_SQL = `UPDATE contacts SET stripe_verify_at = NULL, stripe_tried_at = ?4
  WHERE install_id = ?1 AND stripe_gen = ?2 AND seq = ?3 AND stripe_seq = ?3
    AND stripe_customer IS ?5
    AND (SELECT stripe_customer_id FROM tiers WHERE install_id = ?1) IS ?5`;
const STRIPE_TRIED_SQL =
  "UPDATE contacts SET stripe_tried_at = ?2 WHERE install_id = ?1";
// Due: dirty, a read-back due, a customer mapped without a confirmation yet
// (including seq 0 so no-card trial customers with no email get backfilled),
// or (after a handover) a customer mapped that the confirmation was not for.
const STRIPE_DUE_SQL = `SELECT c.install_id FROM contacts c
  LEFT JOIN tiers t ON t.install_id = c.install_id
  WHERE c.stripe_seq < c.seq OR c.stripe_verify_at <= ?1
    OR (t.stripe_customer_id IS NOT NULL AND c.stripe_customer IS NOT t.stripe_customer_id)
    OR (c.seq > 0 AND c.stripe_customer IS NOT t.stripe_customer_id)
  ORDER BY c.stripe_tried_at, c.install_id LIMIT ?2`;
const CONTACTS_SQL =
  "SELECT install_id, email, from_email, seq FROM contacts WHERE seq > ?1 ORDER BY seq LIMIT ?2";
const CONTACT_SEED_SQL = `INSERT INTO contacts (install_id, email, from_email, request_id, changed_at, seq)
  VALUES (?1, ?2, '', '', ?3, 0) ON CONFLICT (install_id) DO NOTHING`;

const address = (v: unknown): string | null => {
  if (typeof v !== "string") return null;
  const e = v.trim().toLowerCase();
  return e.length <= 254 && EMAIL.test(e) ? e : null;
};

/**
 * POST /contact { requestId, fromEmail, toEmail } -> { requestId, email }:
 * the instance hands its billing contact to another owner (cloud #721). The
 * instance is the only one that knows its owners: it asserts toEmail is an
 * active owner (it reserves both owners before it calls, open-artifacts
 * #3758) and signs the request. Billing compares fromEmail with the stored
 * contact, seeded from installs.owner_email (409 stale_contact; not seeded
 * yet: 409 contact_unknown, nothing written), keeps each requestId's first
 * result (a repeat answers it; other addresses under the same id are 409
 * request_mismatch), then leaves the Stripe customer on the latest contact
 * (stripeContact). A Stripe failure answers the failure: the instance
 * retries with the same requestId, which finishes it. The scheduler makes
 * installs.owner_email follow (GET /contacts).
 */
async function contact(
  env: Env,
  install: string,
  body: Record<string, unknown>,
  now: number,
): Promise<Response> {
  if (mismatched(body, install)) return bad("install_mismatch", 403);
  const { requestId } = body;
  const from = address(body.fromEmail);
  const to = address(body.toEmail);
  if (
    typeof requestId !== "string" ||
    !REQUEST_ID.test(requestId) ||
    from === null ||
    to === null ||
    from === to
  )
    return bad("bad_body");
  const db = env.BILLING_DB;
  const [, , read, known] = await db.batch([
    db.prepare(CONTACT_REQUEST_SQL).bind(install, requestId, from, to, now),
    db.prepare(CONTACT_SET_SQL).bind(install, requestId, from, to, now),
    db.prepare(CONTACT_READ_SQL).bind(install, requestId),
    db.prepare(CONTACT_KNOWN_SQL).bind(install),
  ]);
  const row = read?.results[0] as
    | { from_email: string; to_email: string }
    | undefined;
  if (!row) {
    if (!known?.results.length) {
      console.log("billing contact unknown", install);
      return bad("contact_unknown", 409);
    }
    console.log("billing contact stale", install);
    return bad("stale_contact", 409);
  }
  if (row.from_email !== from || row.to_email !== to)
    return bad("request_mismatch", 409);
  // Never a 200 while Stripe is behind the contact: the instance retries the
  // same requestId, and the scheduler's settle finishes it meanwhile.
  if (!(await writeStripe(env, install, now))) {
    console.log("billing contact pending", install);
    return bad("contact_pending", 503);
  }
  console.log("billing contact ok", install);
  return Response.json({ requestId, email: to });
}

type Latest = {
  email: string;
  request_id: string;
  seq: number;
  stripe_seq: number;
  stripe_gen: number;
  stripe_customer: string | null;
  customer: string | null;
};

/** Stripe confirmed on the latest contact, for the customer mapped now. */
const settled = (c: Latest) =>
  (c.seq === 0 && c.customer === null) ||
  (c.stripe_seq >= c.seq && c.stripe_customer === c.customer);

function contactStripe(env: Env): StripeConfig {
  return {
    ...stripeConfig(env),
    fetch: (input, init) =>
      fetch(input, { ...init, signal: AbortSignal.timeout(STRIPE_TIMEOUT_MS) }),
  };
}

const sameEmail = (a: string | null, b: string) =>
  a !== null && a.toLowerCase() === b;

/**
 * Moves the install's Stripe customer email to its latest contact; true only
 * when this writer itself confirmed Stripe holds the latest (or it already
 * was confirmed, or there is no customer). No lease: any number of writers
 * may run. Each one marks the install dirty and bumps its generation, writes
 * the contact it read, reads Stripe back, and confirms that seq only if
 * Stripe holds the latest contact and no writer started since. A read-back
 * that does not match, or a failed call (its write may still have landed),
 * marks the install dirty again after its own write. So a writer whose stale
 * write lands last always undoes any confirmation made before it landed; a
 * writer that stopped before reading back is caught by the later read-back
 * (stripe_verify_at) every confirmation schedules. Dirty installs are
 * finished by POST /contacts/settle (the scheduler, each tick) or the
 * instance's retry.
 */
async function writeStripe(
  env: Env,
  install: string,
  now: number,
  preloaded?: Latest,
): Promise<boolean> {
  const db = env.BILLING_DB;
  const first =
    preloaded ??
    (await db.prepare(CONTACT_LATEST_SQL).bind(install).first<Latest>());
  if (!first) return true;
  if (settled(first)) return true;
  const [startRes, curRes] = await db.batch([
    db.prepare(STRIPE_START_SQL).bind(install, now),
    db.prepare(CONTACT_LATEST_SQL).bind(install),
  ]);
  const start = startRes?.results[0] as { stripe_gen: number } | undefined;
  if (!start) return true;
  const gen = start.stripe_gen;
  const cur = curRes?.results[0] as Latest | undefined;
  if (!cur) return true;
  const customerId = cur.customer;
  if (!customerId) {
    const ok = await db
      .prepare(STRIPE_CONFIRM_SQL)
      .bind(install, gen, cur.seq, null, null)
      .run();
    return ok.meta.changes > 0;
  }
  const cfg = contactStripe(env);
  if (cur.seq === 0) {
    let existing: string | null;
    try {
      existing = await stripe(install, () =>
        retrieveCustomerEmail({ customerId }, cfg),
      );
    } catch (e) {
      await db.prepare(STRIPE_DIRTY_SQL).bind(install).run();
      throw e;
    }
    // At seq 0 (no handover yet), never overwrite a non-null email already
    // collected by Stripe Checkout or set at customer creation.
    if (existing !== null) {
      const latest = await db
        .prepare(CONTACT_LATEST_SQL)
        .bind(install)
        .first<Latest>();
      if (latest && latest.seq === 0) {
        const ok = await db
          .prepare(STRIPE_CONFIRM_SQL)
          .bind(install, gen, 0, null, customerId)
          .run();
        return ok.meta.changes > 0;
      }
      await db.prepare(STRIPE_DIRTY_SQL).bind(install).run();
      return false;
    }
  }
  let held: string | null;
  try {
    await stripe(install, () =>
      setCustomerEmail(
        {
          customerId,
          email: cur.email,
          idempotencyKey: `contact-${install}-${cur.request_id}-${cur.seq}-g${gen}`,
        },
        cfg,
      ),
    );
    held = await stripe(install, () =>
      retrieveCustomerEmail({ customerId }, cfg),
    );
  } catch (e) {
    await db.prepare(STRIPE_DIRTY_SQL).bind(install).run();
    throw e;
  }
  const latest = await db
    .prepare(CONTACT_LATEST_SQL)
    .bind(install)
    .first<Latest>();
  if (latest && sameEmail(held, latest.email)) {
    const ok = await db
      .prepare(STRIPE_CONFIRM_SQL)
      .bind(install, gen, latest.seq, now0() + STRIPE_VERIFY_MS, customerId)
      .run();
    if (ok.meta.changes > 0) return true;
    return false;
  }
  await db.prepare(STRIPE_DIRTY_SQL).bind(install).run();
  console.error("billing contact stripe_behind", install);
  return false;
}

/**
 * A confirmed install's later read-back: true when Stripe still holds the
 * latest contact (the read-back is cleared); otherwise it is written again.
 */
async function verifyStripe(env: Env, install: string, now: number) {
  const db = env.BILLING_DB;
  const cur = await db
    .prepare(CONTACT_LATEST_SQL)
    .bind(install)
    .first<Latest>();
  if (!cur) return true;
  if (!settled(cur)) return writeStripe(env, install, now, cur);
  await db.prepare(STRIPE_TRIED_SQL).bind(install, now).run();
  const customerId = cur.customer;
  const held = customerId
    ? await stripe(install, () =>
        retrieveCustomerEmail({ customerId }, contactStripe(env)),
      )
    : cur.email;
  if (cur.seq === 0 ? held !== null : sameEmail(held, cur.email)) {
    const ok = await db
      .prepare(STRIPE_VERIFIED_SQL)
      .bind(install, cur.stripe_gen, cur.seq, now, customerId)
      .run();
    if (ok.meta.changes > 0) return true;
  }
  await db.prepare(STRIPE_DIRTY_SQL).bind(install).run();
  return writeStripe(env, install, now);
}

/**
 * POST /contacts/settle -> { settled, pending }: the scheduler's tick
 * finishes installs whose Stripe email is dirty or due a read-back,
 * SETTLE_MAX at a time, least recently tried first (each try stamps it), so
 * installs that keep failing go to the back and never starve the rest.
 */
async function contactsSettle(env: Env) {
  const { results } = await env.BILLING_DB.prepare(STRIPE_DUE_SQL)
    .bind(now0(), SETTLE_MAX)
    .all<{ install_id: string }>();
  let settled = 0;
  let pending = 0;
  for (const r of results) {
    let ok = false;
    try {
      ok = await verifyStripe(env, r.install_id, now0());
    } catch {
      ok = false;
    }
    if (ok) settled++;
    else pending++;
  }
  return Response.json({ settled, pending });
}

/** GET /contacts?after=<seq>&limit=: each handover after the cursor, by seq. */
async function contactsList(db: D1Database, q: URLSearchParams) {
  const after = q.get("after");
  const raw = q.get("limit");
  const limit =
    raw === null ? CONTACTS_MAX : /^\d{1,4}$/.test(raw) ? Number(raw) : 0;
  if (
    after === null ||
    !/^\d{1,15}$/.test(after) ||
    limit < 1 ||
    limit > CONTACTS_MAX
  )
    return bad("bad_query");
  const { results } = await db
    .prepare(CONTACTS_SQL)
    .bind(Number(after), limit)
    .all<{
      install_id: string;
      email: string;
      from_email: string;
      seq: number;
    }>();
  return Response.json({
    contacts: results.map((r) => ({
      installId: r.install_id,
      email: r.email,
      fromEmail: r.from_email,
      seq: r.seq,
    })),
    next: results.length === limit ? (results.at(-1)?.seq ?? null) : null,
  });
}

/**
 * POST /contacts/seed { contacts: [{ installId, email }] }: the scheduler
 * copies installs.owner_email here, the baseline a first handover compares
 * against. Never overwrites a stored contact.
 */
async function contactsSeed(db: D1Database, req: Request, now: number) {
  const text = await bodyText(req);
  const body = text === null ? null : jsonObject(text);
  const list = body?.contacts;
  if (!Array.isArray(list) || list.length > CONTACTS_MAX)
    return bad("bad_body");
  const rows: [string, string][] = [];
  for (const c of list as { installId?: unknown; email?: unknown }[]) {
    const email = address(c?.email);
    if (
      typeof c?.installId !== "string" ||
      !INSTALL_ID.test(c.installId) ||
      email === null
    )
      return bad("bad_body");
    rows.push([c.installId, email]);
  }
  if (rows.length)
    await db.batch(
      rows.map(([id, email]) =>
        db.prepare(CONTACT_SEED_SQL).bind(id, email, now),
      ),
    );
  return Response.json({ seeded: rows.length });
}

async function seats(
  env: Env,
  install: string,
  body: Record<string, unknown>,
  now: number,
) {
  const db = env.BILLING_DB;
  if (mismatched(body, install)) return bad("install_mismatch", 403);
  const { ts, members } = body as { ts: number; members: unknown };
  if (
    !Number.isInteger(members) ||
    (members as number) < 0 ||
    (members as number) > MAX_CREATORS
  )
    return bad("bad_members");
  // The instance echoes the `at` of the last jump it handled: that jump is
  // cleared (a different or newer one stays), before anything else changes.
  const { jumpAck } = body as { jumpAck?: unknown };
  if (jumpAck !== undefined) {
    if (!Number.isSafeInteger(jumpAck) || (jumpAck as number) <= 0)
      return bad("bad_jump_ack");
    await db.prepare(SEATS_JUMP_ACK_SQL).bind(install, jumpAck).run();
  }
  const written = await db
    .prepare(SEATS_SQL)
    .bind(install, members, ts, now)
    .first();
  if (!written) {
    // An older report never overwrites a newer one.
    const kept = await db
      .prepare(SEATS_READ_SQL)
      .bind(install)
      .first<{ members: number }>();
    console.log("billing seats stale", install);
    return Response.json({
      members: kept?.members ?? members,
      applied: "stale",
      retry: false,
      ...(await pendingJump(db, install, now)),
    });
  }
  console.log("billing seats", install);
  let cur = { members: members as number, ts };
  let r = await applySeats(env, install, cur.members, cur.ts, now);
  // A newer report landed while the Stripe call ran: apply it too.
  for (let i = 0; i < 3 && !r.refused; i++) {
    const latest = await db
      .prepare(SEATS_READ_SQL)
      .bind(install)
      .first<{ members: number; ts: number }>();
    if (!latest || latest.ts === cur.ts) break;
    cur = latest;
    r = await applySeats(env, install, cur.members, cur.ts, now);
  }
  if (r.refused)
    return withJump(r.refused, await pendingJump(db, install, now));
  return Response.json({
    members: cur.members,
    applied: r.outcome,
    retry: SEATS_RETRY.has(r.outcome),
    ...(await pendingJump(db, install, now)),
  });
}

/**
 * The jump kept on the install's row, as `{ jump }` (or nothing): carried by
 * every /seats answer, a refusal's too, until the instance acknowledges its
 * `at` (jumpAck). One never acknowledged is dropped after JUMP_UNACKED_MS, with
 * a log line (#2940).
 */
async function pendingJump(
  db: D1Database,
  install: string,
  now: number,
): Promise<{ jump?: { from: number; to: number; at: number } }> {
  try {
    const j = await db.prepare(SEATS_JUMP_READ_SQL).bind(install).first<{
      jump_from: number | null;
      jump_to: number | null;
      jump_at: number | null;
    }>();
    if (j?.jump_from == null || j.jump_to == null || j.jump_at == null)
      return {};
    if (now - j.jump_at > JUMP_UNACKED_MS) {
      await db.prepare(SEATS_JUMP_EXPIRE_SQL).bind(install, j.jump_at).run();
      console.log("billing_seats_jump_unacked", install);
      return {};
    }
    // `at` names the jump: the instance keys its email on it and echoes it back.
    return { jump: { from: j.jump_from, to: j.jump_to, at: j.jump_at } };
  } catch {
    return {};
  }
}

/** The refusal with the pending jump added to its JSON body (status and headers kept). */
async function withJump(
  res: Response,
  j: { jump?: { from: number; to: number; at: number } },
): Promise<Response> {
  if (!j.jump) return res;
  try {
    const body = (await res.clone().json()) as Record<string, unknown>;
    const headers = new Headers(res.headers);
    headers.delete("content-length");
    return new Response(JSON.stringify({ ...body, ...j }), {
      status: res.status,
      headers,
    });
  } catch {
    return res;
  }
}

const SEATS_BACKLOG_SQL =
  "SELECT s.install_id, s.members, s.ts FROM seats s JOIN tiers t ON t.install_id = s.install_id WHERE t.tier IN ('team', 'business') AND t.status IN ('active', 'past_due') AND t.stripe_subscription_id IS NOT NULL AND coalesce(s.apply_outcome, '') != 'legacy' AND (coalesce(s.applied_quantity, 0) != max(1, s.members) OR s.apply_outcome = 'failed') ORDER BY s.updated_at, s.install_id LIMIT ?1";

/**
 * The daily seats work: every install whose stored count differs from what
 * was applied, or whose last apply failed, is applied again (the instance's
 * own daily /seats would too). Each failure is logged and the next run
 * retries.
 */
export async function applySeatBacklog(env: Env, now: number): Promise<void> {
  if (perMemberFrom(env) === undefined) return;
  const due = await env.BILLING_DB.prepare(SEATS_BACKLOG_SQL)
    .bind(RETRY_BATCH)
    .all<{ install_id: string; members: number; ts: number }>();
  for (const r of due.results) {
    try {
      // A jump the cron applies is kept on the row; the next /seats answer carries it.
      await applySeats(env, r.install_id, r.members, r.ts, now);
    } catch {
      console.error("billing seats cron error", r.install_id);
    }
  }
}

const SEATS_CUSTOMER_SQL =
  "SELECT s.install_id, s.members, s.ts FROM tiers t JOIN seats s ON s.install_id = t.install_id WHERE t.stripe_customer_id = ?1";

/**
 * A subscription that just went live (its checkout completed): apply the
 * stored member count by the normal rules (the checkout priced the count
 * at checkout time, which may have moved since).
 */
async function applySeatsOnCheckout(
  env: Env,
  customer: string,
  now: number,
): Promise<void> {
  const r = await env.BILLING_DB.prepare(SEATS_CUSTOMER_SQL)
    .bind(customer)
    .first<{ install_id: string; members: number; ts: number }>();
  // A correction to what checkout priced: never a jump (#2940). It is marked
  // on the row until an apply lands, so a failed attempt retried later by the
  // cron or /seats is not one either.
  if (r) {
    await env.BILLING_DB.prepare(SEATS_CORRECTION_SQL).bind(r.install_id).run();
    await applySeats(env, r.install_id, r.members, r.ts, now, false);
  }
}

/** Closed months the daily cron re-tries per run (oldest last try first). */
export const RETRY_BATCH = 50;
/** Only months in the last 90 days are scanned. */
export const RETRY_MAX_AGE_MS = 90 * 86_400_000;
/** A month still unapplied this long after it closed is logged at error level. */
export const RETRY_ALERT_AGE_MS = 3 * 86_400_000;
/** A report received within this long is left to the live /usage apply. */
export const RETRY_QUIET_MS = 24 * 3_600_000;

// Unapplied: a month the instance sent once and billing never applied.
// A yearly overage that failed or had no card (its own outcomes) is per
// month: the invoices are independent. A monthly quantity is a "latest
// wins" setting: a NULL or failed month is 'superseded' only when a LATER
// month was applied as a quantity (which only a monthly subscription ever
// records); a yearly install's months never are, so its overage is kept.
// applyQuantity itself answers 'stale' for the same case.
// Months with usage.count NULL were never stored whole. Binds: ?1 the
// current month, ?2 the oldest month scanned, ?3 the latest received_at.
const LATER_APPLIED =
  "EXISTS (SELECT 1 FROM usage l WHERE l.install_id = usage.install_id AND l.month > usage.month AND l.month < ?1 AND l.applied_quantity IS NOT NULL)";
const UNAPPLIED_WHERE =
  "month < ?1 AND month >= ?2 AND received_at <= ?3 AND count IS NOT NULL AND (apply_outcome IS NULL OR apply_outcome IN ('failed', 'overage_failed', 'no_payment_method'))";
const UNAPPLIED_SQL = `SELECT install_id, month, count, apply_outcome FROM usage WHERE ${UNAPPLIED_WHERE} ORDER BY coalesce(retried_at, 0), month, install_id`;
const SUPERSEDE_SQL = `UPDATE usage SET apply_outcome = 'superseded' WHERE month < ?1 AND month >= ?2 AND count IS NOT NULL AND (apply_outcome IS NULL OR apply_outcome = 'failed') AND ${LATER_APPLIED}`;
const RETRIED_SQL =
  "UPDATE usage SET retried_at = ?3 WHERE install_id = ?1 AND month = ?2";
const LATEST_APPLIED_SQL =
  "SELECT month, applied_quantity FROM usage WHERE install_id = ?1 AND applied_quantity IS NOT NULL ORDER BY month DESC LIMIT 1";

/** The first instant after a closed month, epoch ms. */
const closedAt = (month: string) => {
  const [y, m] = month.split("-").map(Number) as [number, number];
  return Date.UTC(y, m, 1);
};

/**
 * The daily cron's retry: each unapplied closed month of the last 90 days
 * goes back through applyQuantity (which hands yearly installs to
 * billOverage) with the same rules and idempotency as a report. Reports
 * received in the last 24 hours are left to the live apply. At most
 * RETRY_BATCH per run, the one tried longest ago first (then oldest month,
 * then install id), so a month that keeps failing cannot starve the others.
 * After a Stripe write, if a later month got applied meanwhile (a live
 * report), that month's quantity is set again so the latest report wins. A
 * month unapplied more than 3 days after it closed is logged at error level.
 */
export async function retryUnapplied(env: Env, now: number): Promise<void> {
  const db = env.BILLING_DB;
  const binds = [
    monthOf(now),
    monthOf(now - RETRY_MAX_AGE_MS),
    now - RETRY_QUIET_MS,
  ];
  await db.prepare(SUPERSEDE_SQL).bind(binds[0], binds[1]).run();
  const rows = (
    await db
      .prepare(UNAPPLIED_SQL)
      .bind(...binds)
      .all<{
        install_id: string;
        month: string;
        count: number;
        apply_outcome: string | null;
      }>()
  ).results;
  let tried = 0;
  for (const r of rows) {
    if (tried >= RETRY_BATCH) break;
    tried += 1;
    try {
      await db.prepare(RETRIED_SQL).bind(r.install_id, r.month, now).run();
      // A month left from the yearly era must not set a monthly quantity if
      // the subscription is monthly now (it ends 'plan_changed').
      await applyQuantity(
        env,
        r.install_id,
        r.month,
        r.count,
        now,
        false,
        r.apply_outcome === "overage_failed" ||
          r.apply_outcome === "no_payment_method",
      );
      const latest = await db
        .prepare(LATEST_APPLIED_SQL)
        .bind(r.install_id)
        .first<{ month: string; applied_quantity: number }>();
      if (latest && latest.month > r.month) {
        console.log("billing usage retry reapply", r.install_id);
        await applyQuantity(
          env,
          r.install_id,
          latest.month,
          latest.applied_quantity,
          now,
          true,
        );
      }
    } catch {
      console.error("billing usage retry error", r.install_id);
    }
  }
  // After the tries: what is still unapplied three days after its month closed.
  const still = (
    await db
      .prepare(UNAPPLIED_SQL)
      .bind(...binds)
      .all<{
        install_id: string;
        month: string;
      }>()
  ).results;
  for (const r of still)
    if (now - closedAt(r.month) > RETRY_ALERT_AGE_MS)
      console.error("billing usage unapplied", r.install_id);
  if (tried > 0) console.log("billing usage retry", tried);
}

/** Gate routes: method, path. /health takes no install. */
const GATE = new Set([
  "GET /tier",
  "GET /health",
  "GET /solo/trial-ending",
  "GET /contacts",
  "POST /contacts/seed",
  "POST /contacts/settle",
  "POST /trial/start",
  "POST /usage",
  "POST /seats",
  "POST /checkout",
  "POST /portal",
  "POST /contact",
  "GET /ai/topups",
  "POST /ai/topup-checkout",
  "POST /ai/auto-reload",
]);

/** True when two of the configured plan or AI top-up price ids are the same (unset ones are skipped). */
export function pricesCollide(
  env: Pick<
    Env,
    | "STRIPE_PRICE_TEAM"
    | "STRIPE_PRICE_BUSINESS"
    | "STRIPE_PRICE_TEAM_YEARLY"
    | "STRIPE_PRICE_BUSINESS_YEARLY"
    | "STRIPE_PRICE_SOLO_MONTHLY"
    | "STRIPE_PRICE_SOLO_YEARLY"
    | "STRIPE_PRICE_SOLO_MONTHLY_LEGACY"
    | "STRIPE_PRICE_SOLO_YEARLY_LEGACY"
    | "STRIPE_PRICE_AI_TOPUP_5"
    | "STRIPE_PRICE_AI_TOPUP_20"
    | "STRIPE_PRICE_AI_TOPUP_10"
    | "STRIPE_PRICE_AI_TOPUP_24"
  >,
): boolean {
  const ids = [
    env.STRIPE_PRICE_TEAM,
    env.STRIPE_PRICE_BUSINESS,
    env.STRIPE_PRICE_TEAM_YEARLY,
    env.STRIPE_PRICE_BUSINESS_YEARLY,
    env.STRIPE_PRICE_SOLO_MONTHLY,
    env.STRIPE_PRICE_SOLO_YEARLY,
    env.STRIPE_PRICE_SOLO_MONTHLY_LEGACY,
    env.STRIPE_PRICE_SOLO_YEARLY_LEGACY,
    env.STRIPE_PRICE_AI_TOPUP_5,
    env.STRIPE_PRICE_AI_TOPUP_20,
    env.STRIPE_PRICE_AI_TOPUP_10,
    env.STRIPE_PRICE_AI_TOPUP_24,
  ].filter((v) => typeof v === "string" && v !== "");
  return new Set(ids).size !== ids.length;
}

/** Whether a subscription's items include a Team or Business price (monthly or yearly). */
function isTeamBusinessItems(env: Env, items: unknown): boolean {
  const ids = [
    env.STRIPE_PRICE_TEAM,
    env.STRIPE_PRICE_BUSINESS,
    env.STRIPE_PRICE_TEAM_YEARLY,
    env.STRIPE_PRICE_BUSINESS_YEARLY,
  ].filter((v) => typeof v === "string" && v !== "");
  return (
    Array.isArray(items) &&
    items.some((i) => {
      const p = (i as { price?: { id?: unknown } } | null)?.price?.id;
      return typeof p === "string" && ids.includes(p);
    })
  );
}

export default {
  async fetch(req, env) {
    let url: URL;
    try {
      url = new URL(req.url);
    } catch {
      return notFound();
    }
    const route = `${req.method} ${url.pathname}`;
    // Two plans sharing a price id would bill one as the other: every route
    // that reads a price fails closed (500 config) until the config is fixed.
    if (
      route !== "GET /health" &&
      (route === "POST /stripe/webhook" || GATE.has(route)) &&
      pricesCollide(env)
    ) {
      await req.body?.cancel();
      console.error("billing config duplicate price ids");
      return bad("config", 500);
    }
    // The one public route: reachable with cf-connecting-ip (Stripe's
    // delivery). billing-core reads and verifies the body; billing doesn't.
    if (route === "POST /stripe/webhook") {
      const secret = env.STRIPE_WEBHOOK_SECRET;
      if (!secret) {
        await req.body?.cancel();
        console.error("billing webhook config");
        return bad("config", 500);
      }
      const paidSignupRes = await maybeHandlePaidSignupWebhook(
        req,
        env,
        Date.now(),
      );
      if (paidSignupRes) return paidSignupRes;
      // The body is read again after the webhook, only to learn that a
      // checkout completed (#2580): the stored member count is then applied.
      const declared = Number(req.headers.get("content-length") ?? 0);
      const copy = declared <= MAX_BODY ? req.clone() : null;
      const res = await handleStripeWebhook(
        req,
        {
          BILLING_DB: env.BILLING_DB,
          STRIPE_WEBHOOK_SECRET: secret,
          STRIPE_PRICE_TEAM: env.STRIPE_PRICE_TEAM,
          STRIPE_PRICE_BUSINESS: env.STRIPE_PRICE_BUSINESS,
          STRIPE_PRICE_TEAM_YEARLY: env.STRIPE_PRICE_TEAM_YEARLY,
          STRIPE_PRICE_BUSINESS_YEARLY: env.STRIPE_PRICE_BUSINESS_YEARLY,
          STRIPE_PRICE_SOLO_MONTHLY: env.STRIPE_PRICE_SOLO_MONTHLY,
          STRIPE_PRICE_SOLO_YEARLY: env.STRIPE_PRICE_SOLO_YEARLY,
          STRIPE_PRICE_SOLO_MONTHLY_LEGACY:
            env.STRIPE_PRICE_SOLO_MONTHLY_LEGACY,
          STRIPE_PRICE_SOLO_YEARLY_LEGACY: env.STRIPE_PRICE_SOLO_YEARLY_LEGACY,
          PER_MEMBER_FROM: env.PER_MEMBER_FROM,
          STRIPE_SECRET_KEY: env.STRIPE_SECRET_KEY,
          OA_ENV: env.OA_ENV,
        },
        Date.now(),
      );
      if (res.ok && copy) {
        try {
          const ev = JSON.parse(await copy.text()) as {
            type?: unknown;
            livemode?: unknown;
            data?: {
              object?: {
                id?: unknown;
                mode?: unknown;
                created?: unknown;
                customer?: unknown;
                subscription?: unknown;
                items?: { data?: unknown };
              };
            };
          };
          const customer = ev.data?.object?.customer;
          if (
            (ev.type === "checkout.session.completed" ||
              ev.type === "checkout.session.async_payment_succeeded") &&
            ev.data?.object?.mode !== "payment" &&
            typeof customer === "string"
          ) {
            // A yearly plan's seat prorations bill monthly: set that first,
            // then apply the stored count. A Stripe failure here asks Stripe
            // to resend the event.
            const sub = ev.data?.object?.subscription;
            if (
              typeof sub === "string" &&
              /^sub_[A-Za-z0-9]{1,255}$/.test(sub)
            ) {
              const yearly = [
                env.STRIPE_PRICE_TEAM_YEARLY,
                env.STRIPE_PRICE_BUSINESS_YEARLY,
              ].filter((v) => typeof v === "string" && v !== "");
              const from = perMemberFrom(env);
              try {
                if (yearly.length > 0 && from !== undefined)
                  await stripe("-", () =>
                    ensureMonthlyPendingInvoices(
                      {
                        subscriptionId: sub,
                        yearlyPriceIds: yearly,
                        createdFrom: from,
                      },
                      stripeConfig(env),
                    ),
                  );
              } catch {
                console.error("billing seats pending_interval failed");
                return bad("unavailable", 503);
              }
            }
            await applySeatsOnCheckout(env, customer, Date.now());
          }
          const obj = ev.data?.object;
          if (
            ev.type === "customer.subscription.deleted" &&
            ev.livemode === (env.OA_ENV === "prod") &&
            perMemberFrom(env) !== undefined &&
            typeof obj?.created === "number" &&
            obj.created * 1000 >= (perMemberFrom(env) as number) &&
            typeof customer === "string" &&
            typeof obj?.id === "string" &&
            isTeamBusinessItems(env, obj.items?.data)
          ) {
            const subscriptionId = obj.id;
            try {
              const r = await stripe("-", () =>
                clearCustomerCredit(
                  { customerId: customer, subscriptionId },
                  stripeConfig(env),
                ),
              );
              // #2588: what was cleared, so it can be given back (amount in
              // minor units; ids only, never a name or address).
              if (r.outcome === "cleared")
                console.log(
                  JSON.stringify({
                    evt: "billing_credit_cleared",
                    subscription: subscriptionId,
                    amount: r.amount,
                  }),
                );
            } catch {
              // Stripe resends nothing for an acked event: ask for a retry.
              console.error("billing seats credit_end failed");
              return bad("unavailable", 503);
            }
          }
        } catch (e) {
          if (e instanceof StripeFailure)
            console.error("billing seats checkout");
          else console.error("billing seats checkout db_error");
        }
      }
      return res;
    }
    // Gate routes only over a binding: an internet request always carries
    // cf-connecting-ip.
    if (!GATE.has(route) || req.headers.has("cf-connecting-ip")) {
      await req.body?.cancel();
      return notFound();
    }
    if (route === "GET /health") return Response.json({ ok: true });
    // The scheduler's trial-reminder read (no install: it lists them). The
    // gate's allowlist never forwards this path, so only a raw binding gets here.
    // The scheduler's contact feed and seed (cloud #721): binding only, never
    // on the gate's allowlist, like the trial-ending read below.
    if (
      route === "GET /contacts" ||
      route === "POST /contacts/seed" ||
      route === "POST /contacts/settle"
    ) {
      try {
        if (route === "POST /contacts/settle") return await contactsSettle(env);
        return route === "GET /contacts"
          ? await contactsList(env.BILLING_DB, url.searchParams)
          : await contactsSeed(env.BILLING_DB, req, now0());
      } catch {
        console.error("billing db_error");
        return bad("unavailable", 503);
      }
    }
    if (route === "GET /solo/trial-ending") {
      try {
        return await soloTrialEnding(env.BILLING_DB, url.searchParams);
      } catch {
        console.error("billing db_error");
        return bad("unavailable", 503);
      }
    }
    // The install is the gate's header and nothing else.
    const install = req.headers.get(GATE_INSTALL_HEADER);
    if (install === null || !INSTALL_ID.test(install)) {
      await req.body?.cancel();
      return notFound();
    }
    const now = Date.now();
    try {
      if (route === "GET /tier") return await tier(env, install, now);
      if (route === "GET /ai/topups") return await aiTopups(env, install);
      // Both POSTs: the install's signature first, before any write.
      const body = await signedBody(req, env, install, url.pathname, now);
      if (body instanceof Response) return body;
      if (
        route === "POST /checkout" ||
        route === "POST /portal" ||
        route === "POST /ai/topup-checkout"
      ) {
        if (body.install !== install) return bad("install_mismatch", 403);
        if (!strictBody(body, url.pathname)) return bad("bad_body");
        // The redirect origin: the gate's header (its props), either an app
        // host on this env's app domain or a custom subdomain matching the
        // install's verified BROKER_REGISTRY origin (prevents open redirects).
        const appHost = req.headers.get(GATE_APP_HOST_HEADER);
        let validAppHost = isAppHost(appHost, env.OA_ENV);
        if (!validAppHost && isCustomAppHost(appHost, env.OA_ENV)) {
          const entry = await lookupInstall(env.BROKER_REGISTRY, install, now);
          if (entry) {
            try {
              const u = new URL(entry.origin);
              validAppHost =
                u.protocol === "https:" &&
                u.port === "" &&
                u.hostname === appHost;
            } catch {
              validAppHost = false;
            }
          }
        }
        if (!validAppHost || appHost === null) {
          console.error("billing bad_app_host", install);
          return bad("bad_app_host", 500);
        }
        try {
          return route === "POST /checkout"
            ? await checkout(env, install, appHost, body)
            : route === "POST /portal"
              ? await portal(env, install, appHost, body, now)
              : await aiTopupCheckout(env, install, appHost, body, now);
        } catch (e) {
          if (e instanceof StripeFailure) return e.res;
          throw e;
        }
      }
      if (!strictBody(body, url.pathname)) return bad("bad_body");
      if (route === "POST /ai/auto-reload") {
        if (body.install !== install) return bad("install_mismatch", 403);
        return await aiAutoReload(env, install, body, now);
      }
      if (route === "POST /trial/start")
        return await trialStart(env, install, body, now);
      if (route === "POST /seats") return await seats(env, install, body, now);
      if (route === "POST /contact") {
        try {
          return await contact(env, install, body, now);
        } catch (e) {
          if (e instanceof StripeFailure) return e.res;
          throw e;
        }
      }
      return await usage(env, install, body, now);
    } catch {
      // Never the error text: it can carry a D1 message.
      console.error("billing db_error", install);
      return bad("unavailable", 503);
    }
  },
  // The daily cron (wrangler.jsonc triggers): prune the webhook dedupe table
  // (#1479). A failure is logged by category only and retried by the next run.
  async scheduled(controller, env) {
    try {
      await retryUnapplied(env, controller.scheduledTime);
    } catch {
      console.error("billing retry db_error");
    }
    try {
      await applySeatBacklog(env, controller.scheduledTime);
    } catch {
      console.error("billing seats db_error");
    }
    try {
      const n = await pruneStripeEvents(
        env.BILLING_DB,
        controller.scheduledTime,
      );
      console.log("billing prune stripe_events", n);
    } catch {
      console.error("billing prune db_error");
    }
  },
} satisfies ExportedHandler<Env>;
