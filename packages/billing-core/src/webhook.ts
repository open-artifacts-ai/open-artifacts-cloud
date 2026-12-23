// POST billing.<zone>/stripe/webhook, mounted by oa-<p>-billing (#849):
//   handleStripeWebhook(req, { BILLING_DB, STRIPE_WEBHOOK_SECRET }, now)
//
// 1. The raw body is read once (at most MAX_WEBHOOK_BODY bytes, UTF-8) and
//    the Stripe-Signature checked over it, timestamp within 5 minutes,
//    BEFORE anything parses it. Bad: 400 bad_signature, nothing written.
// 2. Idempotency: the event id goes into stripe_events in the same D1 batch
//    as the change, and the change runs only when that insert added the row
//    (changes() = 1). A replay is 200 with no change.
// 3. The customer maps to an install only by tiers.stripe_customer_id: an
//    event can only ever change the row whose customer it names, never an
//    install it names in metadata or anywhere else. An unknown customer is
//    409 and its event id is NOT recorded, so Stripe retries it (billing's
//    /checkout writes the customer id before the session exists; this is
//    the backstop for the window in between) while the event is under an
//    hour old; an older one is recorded and answered 200.
//    Subscription and invoice events apply only to the row's own
//    subscription (or while it has none); the tier comes from the
//    subscription's current price, then its metadata. A suspended row's
//    status and grace are never overwritten; grace runs from `created`.
// 4. Ordering: Stripe delivers out of order. Two streams, each with its own
//    key: the subscription (checkout and customer.subscription.*) keeps its
//    newest applied event's `created` (last_event_created), invoices keep
//    theirs (last_invoice_created). An older event is recorded and skipped.
//    At the same second, nothing changes a lapsed row, so a delayed update
//    or a retried checkout never revives a deleted subscription. An invoice
//    never moves the subscription's key (a later-arriving tier change still
//    applies) and never applies over a newer subscription change.
// 5. The row's tier, status, trial_ends_at and grace_until move as below,
//    with version = version + 1 (installs never accept an older version).
//
// Logs: fixed categories and the install id only; never a body, header or
// Stripe id. Test mode on staging, live mode on prod (OA_ENV picks it): an
// event of the other mode changes nothing.

/** Webhook bodies are a few KB; anything this large is refused unread. */
export const MAX_WEBHOOK_BODY = 1024 * 1024;
/** past_due keeps the paid tier this long (then the install is read-only). */
export const GRACE_MS = 7 * 86_400_000;

export interface WebhookEnv {
  BILLING_DB: D1Database;
  STRIPE_WEBHOOK_SECRET: string;
  /** The Stripe price ids billing sells (optional): a price id matching one names the tier. */
  STRIPE_PRICE_TEAM?: string;
  STRIPE_PRICE_BUSINESS?: string;
  /** Per-creator yearly prices (#2136); empty means unset. */
  STRIPE_PRICE_TEAM_YEARLY?: string;
  STRIPE_PRICE_BUSINESS_YEARLY?: string;
  /** Solo's two prices (#1568 / Offer v2 #1014); either one names the tier solo. */
  STRIPE_PRICE_SOLO_MONTHLY?: string;
  STRIPE_PRICE_SOLO_YEARLY?: string;
  /** Optional grandfathered legacy $1/mo and $10/yr Solo price IDs kept during Offer v2 rollout. */
  STRIPE_PRICE_SOLO_MONTHLY_LEGACY?: string;
  STRIPE_PRICE_SOLO_YEARLY_LEGACY?: string;
  /** Per-member billing start epoch ms (optional); sets pricing_basis on Team/Business snapshots. */
  PER_MEMBER_FROM?: string;
  /**
   * Stripe key (a Worker secret: test on staging, restricted live on prod),
   * only for cancelling the subscription an upgrade replaces. Without it (or
   * with the other mode's key) that cancel can't run: the webhook answers 500 and keeps the intent.
   */
  STRIPE_SECRET_KEY?: string;
  /** staging or prod. Prod takes live events and a live key; anything else, test ones. */
  OA_ENV?: string;
  /** Test seam for that cancel; defaults to the global fetch. */
  stripeFetch?: typeof fetch;
}

/** The price ids that name a tier (from the webhook env, when it has them). */
export type PriceIds = {
  team?: string;
  business?: string;
  teamYearly?: string;
  businessYearly?: string;
  soloMonthly?: string;
  soloYearly?: string;
  soloMonthlyLegacy?: string;
  soloYearlyLegacy?: string;
};

/** The price ids of a webhook env, in PriceIds' shape. */
export const pricesOf = (env: WebhookEnv): PriceIds => ({
  team: env.STRIPE_PRICE_TEAM,
  business: env.STRIPE_PRICE_BUSINESS,
  teamYearly: env.STRIPE_PRICE_TEAM_YEARLY || undefined,
  businessYearly: env.STRIPE_PRICE_BUSINESS_YEARLY || undefined,
  soloMonthly: env.STRIPE_PRICE_SOLO_MONTHLY,
  soloYearly: env.STRIPE_PRICE_SOLO_YEARLY,
  soloMonthlyLegacy: env.STRIPE_PRICE_SOLO_MONTHLY_LEGACY || undefined,
  soloYearlyLegacy: env.STRIPE_PRICE_SOLO_YEARLY_LEGACY || undefined,
});

const anyConfigured = (p: PriceIds): boolean =>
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

import { aiTopupWebhookPackSpec } from "./ai-credits.js";
import {
  customerHasDefaultPaymentMethod,
  extractSubscriptionPriceSnapshot,
  type SubscriptionPriceSnapshot,
} from "./catalog.js";
import {
  cancelSubscription,
  retrieveSubscription,
  type StripeConfig,
} from "./sessions.js";
import { verifyStripeSignature } from "./signature.js";

export { extractSubscriptionPriceSnapshot, type SubscriptionPriceSnapshot };

export type PaidTier = "solo" | "team" | "business";
export type TierStatus = "active" | "past_due" | "lapsed" | "suspended";

/** The event fields we act on; anything else in Stripe's payload is ignored. */
export type StripeEvent = {
  id: string;
  type: string;
  livemode: boolean;
  /** Stripe's event time, epoch seconds: the ordering key. */
  created: number;
  /** data.object */
  object: Record<string, unknown>;
};

export const HANDLED = [
  "checkout.session.completed",
  // A delayed payment method's checkout paid later (#1568): the same change
  // as a paid completed.
  "checkout.session.async_payment_succeeded",
  "customer.updated",
  "customer.subscription.created",
  "customer.subscription.updated",
  "customer.subscription.deleted",
  "invoice.payment_failed",
  "invoice.paid",
  // Overage invoices only (#2246): a void or write-off ends their failure.
  "invoice.voided",
  "invoice.marked_uncollectible",
] as const;

const EVENT_ID = /^evt_[A-Za-z0-9_]{1,255}$/;
const CUSTOMER_ID = /^cus_[A-Za-z0-9]{1,255}$/;
const SUB_ID = /^sub_[A-Za-z0-9]{1,255}$/;

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** The event, or null when it isn't a Stripe event shape. Pure. */
export function parseEvent(text: string): StripeEvent | null {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isObj(raw) || raw.object !== "event") return null;
  const { id, type, livemode, created, data } = raw;
  if (typeof id !== "string" || !EVENT_ID.test(id)) return null;
  if (typeof type !== "string" || typeof livemode !== "boolean") return null;
  if (
    typeof created !== "number" ||
    !Number.isSafeInteger(created) ||
    created < 0
  )
    return null;
  if (!isObj(data) || !isObj(data.object)) return null;
  return { id, type, livemode, created, object: data.object };
}

/** An object's customer id (a string, an expanded customer, or a Customer object itself), or null. */
export function customerOf(o: Record<string, unknown>): string | null {
  const c = o.customer;
  const id =
    typeof c === "string"
      ? c
      : isObj(c)
        ? c.id
        : o.object === "customer"
          ? o.id
          : null;
  return typeof id === "string" && CUSTOMER_ID.test(id) ? id : null;
}

const asTier = (v: unknown): PaidTier | null =>
  v === "solo" || v === "team" || v === "business" ? v : null;

/**
 * A subscription's paid tier, from its current price first, so a plan
 * switch changes the tier: the first item whose price id is one of
 * `prices`, or whose price metadata.tier or lookup_key names one. Only when
 * no price names one: the subscription's metadata.tier (Checkout writes it
 * through subscription_data; it is the tier it was bought at, not the
 * current plan). Null when none does (the tier is then left as it is). Pure.
 */
export function tierFromSubscription(
  sub: Record<string, unknown>,
  prices: PriceIds = {},
): PaidTier | null {
  const items =
    isObj(sub.items) && Array.isArray(sub.items.data) ? sub.items.data : [];
  const configured = anyConfigured(prices);
  for (const item of items) {
    if (!isObj(item) || !isObj(item.price)) continue;
    const p = item.price;
    const byId =
      typeof p.id === "string" && p.id !== ""
        ? p.id === prices.team || p.id === prices.teamYearly
          ? "team"
          : p.id === prices.business || p.id === prices.businessYearly
            ? "business"
            : p.id === prices.soloMonthly ||
                p.id === prices.soloYearly ||
                (prices.soloMonthlyLegacy !== undefined &&
                  p.id === prices.soloMonthlyLegacy) ||
                (prices.soloYearlyLegacy !== undefined &&
                  p.id === prices.soloYearlyLegacy)
              ? "solo"
              : null
        : null;
    // With the configured price ids, only they name a tier; an unknown
    // price falls through to the subscription's metadata.
    const t = configured
      ? byId
      : (byId ??
        (isObj(p.metadata) ? asTier(p.metadata.tier) : null) ??
        asTier(p.lookup_key));
    if (t) return t;
  }
  return isObj(sub.metadata) ? asTier(sub.metadata.tier) : null;
}

/**
 * True when the price ids are configured and a subscription's items have
 * prices, none of which is one of them (a price billing does not sell). Pure.
 */
export function unknownPrice(
  sub: Record<string, unknown>,
  prices: PriceIds,
): boolean {
  if (!anyConfigured(prices)) return false;
  const items =
    isObj(sub.items) && Array.isArray(sub.items.data) ? sub.items.data : [];
  const ids = items.flatMap((i) =>
    isObj(i) && isObj(i.price) && typeof i.price.id === "string"
      ? [i.price.id]
      : [],
  );
  return (
    ids.length > 0 &&
    !ids.some(
      (id) =>
        id === prices.team ||
        id === prices.business ||
        (prices.teamYearly !== undefined && id === prices.teamYearly) ||
        (prices.businessYearly !== undefined && id === prices.businessYearly) ||
        id === prices.soloMonthly ||
        id === prices.soloYearly ||
        (prices.soloMonthlyLegacy !== undefined &&
          id === prices.soloMonthlyLegacy) ||
        (prices.soloYearlyLegacy !== undefined &&
          id === prices.soloYearlyLegacy),
    )
  );
}

/** Stripe subscription status → ours; null leaves the status as it is. Pure. */
export function statusFromSubscription(s: unknown): TierStatus | null {
  switch (s) {
    case "active":
    case "trialing":
      return "active";
    case "past_due":
    case "unpaid":
      return "past_due";
    case "canceled":
    case "paused":
      return "lapsed";
    default:
      // incomplete: the first payment is still pending; nothing changes.
      // incomplete_expired: it never completed; changeFor only drops the id.
      return null;
  }
}

const PAID = "tier IN ('solo', 'team', 'business')";
/**
 * The row's current subscription is live: a paid tier's, active, past_due or
 * suspended (a suspension is ours and keeps the subscription billing),
 * or (during the 30-day Business trial) the Solo subscription under it, whose
 * state lives in solo_status.
 */
export const SUBSCRIPTION_LIVE_SQL =
  "(stripe_subscription_id IS NOT NULL AND ((tier = 'trial' AND coalesce(solo_status, '') IN ('active', 'past_due')) OR (tier IN ('solo', 'team', 'business') AND status IN ('active', 'past_due', 'suspended'))))";
const PREV_LIVE = SUBSCRIPTION_LIVE_SQL;
/** The row is live on a Team or Business subscription. */
const HOLD =
  "(tier IN ('team', 'business') AND stripe_subscription_id IS NOT NULL AND status IN ('active', 'past_due', 'suspended'))";
const CHECKOUT_SESSION_ID = /^cs_[A-Za-z0-9_]{1,255}$/;
const NOT_PAID = "coalesce(tier, '') NOT IN ('solo', 'team', 'business')";

/**
 * When a subscription's scheduled cancel takes effect, in ms (#2138): its
 * cancel_at, else (cancel_at_period_end) the end of the period, which is the
 * trial's end while it is trialing. null: no cancel is scheduled (resumed).
 * undefined: a cancel is scheduled but Stripe named no date, so nothing is
 * recorded. The period end sits on the subscription, or on its first item
 * from newer API versions.
 */
const toMs = (v: unknown): number | null =>
  typeof v === "number" && Number.isFinite(v) && v > 0 ? v * 1000 : null;
const firstItem = (o: Record<string, unknown>): Record<string, unknown> => {
  const items =
    isObj(o.items) && Array.isArray(o.items.data) ? o.items.data : [];
  return isObj(items[0]) ? items[0] : {};
};
/** The end of the current period, in ms: on the subscription, or on its first item (newer API versions). */
const periodEndOf = (o: Record<string, unknown>): number | null =>
  toMs(o.current_period_end) ?? toMs(firstItem(o).current_period_end);

export function cancelsAtOf(
  o: Record<string, unknown>,
): number | null | undefined {
  const cancelAt = toMs(o.cancel_at);
  if (cancelAt !== null) return cancelAt;
  if (o.cancel_at_period_end !== true) return null;
  const end =
    o.status === "trialing"
      ? (toMs(o.trial_end) ?? periodEndOf(o))
      : periodEndOf(o);
  return end ?? undefined;
}

/** The subscription item's price interval, when it is month or year. */
export function intervalOf(
  o: Record<string, unknown>,
): "month" | "year" | null {
  const price = firstItem(o).price;
  const rec = isObj(price) && isObj(price.recurring) ? price.recurring : null;
  return rec && (rec.interval === "month" || rec.interval === "year")
    ? rec.interval
    : null;
}

/**
 * A live subscription's cancel date, billing interval and renewal date (#2138,
 * #2135) as row sets: cancels_at (when a cancel is scheduled, or its resume),
 * billing_interval (month or year), renews_at (the period's end; none while a
 * cancel is scheduled).
 */
export function renewalSets(o: Record<string, unknown>): Set[] {
  const sets: Set[] = [];
  const ends = cancelsAtOf(o);
  if (ends !== undefined) sets.push({ sql: "cancels_at = ?", args: [ends] });
  const interval = intervalOf(o);
  if (interval) sets.push({ sql: "billing_interval = ?", args: [interval] });
  if (o.cancel_at_period_end === true || toMs(o.cancel_at) !== null)
    sets.push({ sql: "renews_at = NULL", args: [] });
  else {
    const end =
      periodEndOf(o) ?? (o.status === "trialing" ? toMs(o.trial_end) : null);
    if (end !== null) sets.push({ sql: "renews_at = ?", args: [end] });
  }
  return sets;
}

/** One column assignment in the row update: SQL and its binds. */
type Set = { sql: string; args: unknown[] };

const parsePerMemberFrom = (raw?: string): number | undefined => {
  if (!raw) return undefined;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : undefined;
};

const isPerMemberSub = (
  sub: Record<string, unknown>,
  perMemberFromMs?: number,
): boolean =>
  perMemberFromMs !== undefined &&
  typeof sub.created === "number" &&
  Number.isFinite(sub.created) &&
  sub.created * 1000 >= perMemberFromMs;

const SNAPSHOT_CLEAR_COLS = [
  "price_id",
  "unit_amount_cents",
  "currency",
  "price_interval",
  "interval_count",
  "price_quantity",
  "pricing_basis",
  "price_source_subscription_id",
  "price_observed_at",
  "offer_revision",
  "pricing_legacy",
  "transition_ends_at",
  "current_period_end",
  "next_price_amount_cents",
  "next_price_currency",
  "next_price_interval",
  "next_price_interval_count",
  "next_price_effective_at",
] as const;

const NEXT_PRICE_COLS = [
  "next_price_amount_cents",
  "next_price_currency",
  "next_price_interval",
  "next_price_interval_count",
  "next_price_effective_at",
] as const;

function clearPricingSnapshotSets(
  opts: { includePaymentMethod?: boolean; onlyWhenReplacingSub?: string } = {},
): Set[] {
  if (opts.onlyWhenReplacingSub) {
    const subId = opts.onlyWhenReplacingSub;
    const cols: readonly string[] = [
      ...SNAPSHOT_CLEAR_COLS,
      "sub_has_payment_method",
    ];
    return cols.map((col) => ({
      sql: `${col} = CASE WHEN stripe_subscription_id IS NOT ? THEN NULL ELSE ${col} END`,
      args: [subId],
    }));
  }
  const sets: Set[] = SNAPSHOT_CLEAR_COLS.map((col) => ({
    sql: `${col} = NULL`,
    args: [],
  }));
  if (opts.includePaymentMethod) {
    sets.push(
      { sql: "sub_has_payment_method = NULL", args: [] },
      {
        sql: "has_payment_method = CASE WHEN coalesce(customer_has_payment_method, 0) = 1 THEN 1 ELSE NULL END",
        args: [],
      },
    );
  }
  return sets;
}

function paymentMethodSets(
  sub: Record<string, unknown>,
  subPm: 0 | 1,
  custPm: 0 | 1 | null,
  fromCheckout: boolean,
): Set[] {
  const hasSubPmField =
    subPm === 1 ||
    Object.hasOwn(sub, "default_payment_method") ||
    Object.hasOwn(sub, "default_source");
  const sets: Set[] = [];
  if (fromCheckout) {
    if (hasSubPmField)
      sets.push({ sql: "sub_has_payment_method = ?", args: [subPm] });
    if (custPm !== null)
      sets.push({ sql: "customer_has_payment_method = ?", args: [custPm] });
    return sets;
  }
  if (hasSubPmField) {
    sets.push({ sql: "sub_has_payment_method = ?", args: [subPm] });
    if (custPm !== null) {
      sets.push(
        { sql: "customer_has_payment_method = ?", args: [custPm] },
        {
          sql: "has_payment_method = ?",
          args: [subPm === 1 || custPm === 1 ? 1 : 0],
        },
      );
    } else {
      sets.push({
        sql: "has_payment_method = CASE WHEN ? = 1 OR coalesce(customer_has_payment_method, 0) = 1 THEN 1 ELSE 0 END",
        args: [subPm],
      });
    }
  } else if (custPm !== null) {
    sets.push(
      { sql: "customer_has_payment_method = ?", args: [custPm] },
      {
        sql: "has_payment_method = CASE WHEN coalesce(sub_has_payment_method, 0) = 1 OR ? = 1 THEN 1 ELSE 0 END",
        args: [custPm],
      },
    );
  }
  return sets;
}

function pricingSnapshotSets(
  sub: Record<string, unknown>,
  prices: PriceIds,
  now: number,
  perMember: boolean,
  fromCheckout: boolean,
): Set[] {
  const snap = extractSubscriptionPriceSnapshot(sub, prices, now, perMember);
  const subId =
    typeof sub.id === "string" && SUB_ID.test(sub.id) ? sub.id : null;
  const sets: Set[] = [];
  if (snap) {
    sets.push(
      { sql: "price_id = ?", args: [snap.priceId] },
      { sql: "unit_amount_cents = ?", args: [snap.unitAmountCents] },
      { sql: "currency = ?", args: [snap.currency] },
      { sql: "price_interval = ?", args: [snap.priceInterval] },
      { sql: "interval_count = ?", args: [snap.intervalCount] },
      { sql: "price_quantity = ?", args: [snap.priceQuantity] },
      { sql: "pricing_basis = ?", args: [snap.pricingBasis] },
      {
        sql: "price_source_subscription_id = ?",
        args: [snap.sourceSubscriptionId],
      },
      { sql: "price_observed_at = ?", args: [snap.observedAt] },
      { sql: "current_period_end = ?", args: [snap.currentPeriodEnd] },
    );
    if (snap.pricingLegacy === 1) {
      sets.push(
        { sql: "offer_revision = ?", args: [snap.offerRevision] },
        { sql: "pricing_legacy = 1", args: [] },
        {
          sql: "transition_ends_at = CASE WHEN price_source_subscription_id IS ? THEN coalesce(transition_ends_at, ?) ELSE ? END",
          args: [
            snap.sourceSubscriptionId,
            snap.transitionEndsAt,
            snap.transitionEndsAt,
          ],
        },
      );
      for (const col of NEXT_PRICE_COLS)
        sets.push({
          sql: `${col} = CASE WHEN price_source_subscription_id IS NOT ? OR price_id IS NOT ? THEN NULL ELSE ${col} END`,
          args: [snap.sourceSubscriptionId, snap.priceId],
        });
    } else if (snap.pricingLegacy === 0) {
      sets.push(
        { sql: "offer_revision = ?", args: [snap.offerRevision] },
        { sql: "pricing_legacy = 0", args: [] },
        { sql: "transition_ends_at = NULL", args: [] },
      );
      for (const col of NEXT_PRICE_COLS)
        sets.push({ sql: `${col} = NULL`, args: [] });
    } else {
      // Unclassified price (e.g. incomplete price map or custom contract):
      // preserve existing legacy/transition columns on the same subscription.
      const sameSub =
        "stripe_subscription_id IS NULL OR stripe_subscription_id IS ?";
      sets.push(
        {
          sql: `offer_revision = CASE WHEN ${sameSub} THEN offer_revision ELSE NULL END`,
          args: [snap.sourceSubscriptionId],
        },
        {
          sql: `pricing_legacy = CASE WHEN ${sameSub} THEN pricing_legacy ELSE NULL END`,
          args: [snap.sourceSubscriptionId],
        },
        {
          sql: `transition_ends_at = CASE WHEN ${sameSub} THEN transition_ends_at ELSE NULL END`,
          args: [snap.sourceSubscriptionId],
        },
      );
      for (const col of NEXT_PRICE_COLS)
        sets.push({
          sql: `${col} = CASE WHEN ${sameSub} THEN ${col} ELSE NULL END`,
          args: [snap.sourceSubscriptionId],
        });
    }
    sets.push(
      ...paymentMethodSets(
        sub,
        snap.subHasPaymentMethod,
        snap.customerHasPaymentMethod,
        fromCheckout,
      ),
    );
    return sets;
  }

  // Incomplete stub subscription: still record period end / payment method if present.
  const end =
    periodEndOf(sub) ??
    (sub.status === "trialing" ? toMs(sub.trial_end) : null);
  if (end !== null) sets.push({ sql: "current_period_end = ?", args: [end] });
  const subPm: 0 | 1 =
    (typeof sub.default_payment_method === "string"
      ? sub.default_payment_method.length > 0
      : sub.default_payment_method != null) ||
    (typeof sub.default_source === "string"
      ? sub.default_source.length > 0
      : sub.default_source != null)
      ? 1
      : 0;
  const custPm = customerHasDefaultPaymentMethod(sub.customer);
  sets.push(...paymentMethodSets(sub, subPm, custPm, fromCheckout));
  void subId;
  return sets;
}

/**
 * The change an event makes to its customer's row, or null for an event we
 * don't act on. Pure. Grace runs from the event's own time (`created`), not
 * from when it was received, so a late delivery doesn't extend it.
 *
 * A suspended row's status and grace are never overwritten by any event
 * (suspension is set and cleared elsewhere).
 */
export function changeFor(
  ev: StripeEvent,
  prices: PriceIds = {},
  /**
   * A checkout's subscription as Stripe reports it when it is adopted:
   * past_due makes the row past_due with grace from the event (default
   * active).
   */
  adopted: "active" | "past_due" = "active",
  /**
   * The checkout's live subscription as read from Stripe: its cancel date,
   * interval and renewal date are recorded with the adoption (the
   * subscription events that carry them may be older than the checkout, so
   * stale).
   */
  live: Record<string, unknown> | null = null,
  /** Observation timestamp in epoch ms (defaults to the event's `created * 1000`). */
  now: number = ev.created * 1000,
  /** Optional PER_MEMBER_FROM cutoff in epoch ms for pricing_basis classification. */
  perMemberFromMs?: number,
): Set[] | null {
  const o = ev.object;
  const graceEnd = ev.created * 1000 + GRACE_MS;
  /**
   * `col = CASE WHEN <keep> THEN col ELSE <value> END`: a suspended row is
   * kept. `paid`: the one invariant of the row: past_due, lapsed and grace
   * apply only to a row on a paid tier (a free or trial row changes only
   * when a subscription goes live, which sets the tier). `stale`: a
   * subscription event older than the last invoice applied leaves status
   * and grace to that invoice (it still moves tier and id).
   */
  const guarded = (
    col: string,
    value: string,
    args: unknown[] = [],
    o: { paid?: boolean; stale?: boolean } = {},
  ): Set => ({
    sql: `${col} = CASE WHEN status = 'suspended'${o.paid ? ` OR ${NOT_PAID}` : ""}${o.stale ? " OR ? < coalesce(last_invoice_created, 0)" : ""} THEN ${col} ELSE ${value} END`,
    args: o.stale ? [ev.created, ...args] : args,
  });
  /**
   * The Solo subscription's state while the Business trial runs over it
   * (tier trial): recorded in solo_status and solo_grace_until, so the row
   * can become Solo when the trial ends. Other rows leave them alone. A
   * suspended row, or an event older than the last invoice (`stale`), too.
   */
  const shadow = (
    col: string,
    value: string,
    args: unknown[] = [],
    stale = false,
  ): Set => ({
    sql: `${col} = CASE WHEN tier = 'trial' AND status IS NOT 'suspended'${stale ? " AND NOT (? < coalesce(last_invoice_created, 0))" : ""} THEN ${value} ELSE ${col} END`,
    args: stale ? [ev.created, ...args] : args,
  });
  /**
   * A Solo-priced event sets tier solo, except on a row in its Business
   * trial: that trial is the row's tier until trial_ends_at passes (read
   * time), and a Solo event never ends it early.
   */
  const SOLO_TIER = "tier = CASE WHEN tier = 'trial' THEN tier ELSE 'solo' END";
  const setTier = (t: PaidTier): Set =>
    t === "solo"
      ? { sql: SOLO_TIER, args: [] }
      : { sql: "tier = ?", args: [t] };
  switch (ev.type) {
    case "checkout.session.completed":
    case "checkout.session.async_payment_succeeded": {
      const sub =
        typeof o.subscription === "string" && SUB_ID.test(o.subscription)
          ? o.subscription
          : null;
      const sets: Set[] = [];
      const payNow =
        o.payment_status === "paid" ||
        o.payment_status === "no_payment_required";
      if (sub) {
        // The row adopts this subscription: its order keys belong to the one
        // it replaced, and must not hold the new one's events back. An
        // unpaid checkout that leaves a live subscription in place resets
        // nothing.
        const adopts = payNow
          ? "1"
          : `NOT (${PREV_LIVE} AND stripe_subscription_id != ?)`;
        const adoptArgs = payNow ? [] : [sub];
        sets.push(
          {
            sql: `last_event_created = CASE WHEN ${adopts} THEN ? ELSE last_event_created END`,
            args: [...adoptArgs, ev.created],
          },
          {
            sql: `last_invoice_created = CASE WHEN ${adopts} AND stripe_subscription_id IS NOT ? THEN NULL ELSE last_invoice_created END`,
            args: [...adoptArgs, sub],
          },
        );
        // An unpaid checkout (a payment still pending) never takes the row's
        // live subscription from it: the row switches when the payment
        // succeeds (async_payment_succeeded). With no live one it records
        // the pending id, so that subscription's invoices apply (N9c).
        // A paid (or nothing-to-pay) Checkout means a card is on file: the
        // no-card trial reminder must skip this install (it keeps
        // solo_trial_ends_at when the Checkout kept the free days).
        if (payNow)
          sets.push(
            { sql: "solo_checked_out = 1", args: [] },
            { sql: "has_payment_method = 1", args: [] },
          );
        sets.push(
          payNow
            ? { sql: "stripe_subscription_id = ?", args: [sub] }
            : {
                sql: `stripe_subscription_id = CASE WHEN ${PREV_LIVE} AND stripe_subscription_id != ? THEN stripe_subscription_id ELSE ? END`,
                args: [sub, sub],
              },
        );
      }
      // Paid (or nothing to pay): active at its tier. Otherwise (an async
      // payment still pending) the status and tier wait for the invoice and
      // subscription events.
      if (
        o.payment_status === "paid" ||
        o.payment_status === "no_payment_required"
      ) {
        const tierNow = isObj(o.metadata) ? asTier(o.metadata.tier) : null;
        if (adopted === "past_due") {
          // A Solo on a row in its Business trial: the trial's own status and
          // grace stay; the Solo's past_due is shadowed below. Anything else
          // is past_due with grace from the event.
          const soloUnderTrial = (
            col: string,
            value: string,
            args: unknown[],
          ) =>
            tierNow === "solo"
              ? {
                  sql: `${col} = CASE WHEN status = 'suspended' OR tier = 'trial' THEN ${col} ELSE ${value} END`,
                  args,
                }
              : guarded(col, value, args);
          sets.push(
            soloUnderTrial("status", "'past_due'", []),
            soloUnderTrial("grace_until", "?", [graceEnd]),
          );
        } else
          sets.push(
            guarded("status", "'active'"),
            guarded("grace_until", "NULL"),
          );
        const tier = tierNow;
        if (tier) sets.push(setTier(tier));
        if (tier === "solo")
          sets.push(
            shadow("solo_status", `'${adopted}'`),
            adopted === "past_due"
              ? shadow("solo_grace_until", "?", [graceEnd])
              : shadow("solo_grace_until", "NULL"),
          );
        // A Solo checkout that charged now (paid, no trial end passed) ends
        // the Solo trial then. One that kept the free days
        // (no_payment_required) keeps it: the new subscription's trialing
        // event sets the same end.
        if (tier === "solo" && o.payment_status === "paid")
          sets.push({
            sql: "solo_trial_ends_at = ?",
            args: [ev.created * 1000],
          });
      }
      // Only a paid Checkout that adopts its subscription advances the
      // Checkout order key: an unpaid one (async) or a Solo held by a live
      // Team leaves the row as it was, and must not make a delayed paid
      // Checkout look out of order (its subscription would be cancelled).
      if (payNow && sub)
        sets.push({
          sql: "last_checkout_created = ?",
          args: [ev.created],
        });
      if (payNow && sub && live && tierFromSubscription(live, prices))
        sets.push(...renewalSets(live));
      if (payNow && sub) {
        const liveSnap = live
          ? extractSubscriptionPriceSnapshot(
              live,
              prices,
              now,
              isPerMemberSub(live, perMemberFromMs),
            )
          : null;
        if (live && liveSnap) {
          sets.push(
            ...pricingSnapshotSets(
              live,
              prices,
              now,
              isPerMemberSub(live, perMemberFromMs),
              true,
            ),
          );
        } else {
          // Replacing an older subscription without a readable pricing
          // snapshot must clear stale pricing columns (never keep old legacy
          // pricing on a newly adopted subscription).
          sets.push(...clearPricingSnapshotSets({ onlyWhenReplacingSub: sub }));
        }
      }
      // This checkout's session is no longer open.
      if (typeof o.id === "string" && CHECKOUT_SESSION_ID.test(o.id))
        sets.push({
          sql: "open_checkout_id = CASE WHEN open_checkout_id = ? THEN NULL ELSE open_checkout_id END",
          args: [o.id],
        });
      if (typeof o.id === "string" && CHECKOUT_SESSION_ID.test(o.id))
        sets.push({
          sql: "open_checkout_key = CASE WHEN open_checkout_id = ? THEN NULL ELSE open_checkout_key END",
          args: [o.id],
        });
      // A Solo checkout that completes on a row live on Team or Business
      // (two sessions open at once) never replaces it: the row keeps its
      // subscription, tier and status, and the NEW subscription is queued
      // for cancel (handleStripeWebhook). The Solo can't downgrade a paying
      // Team.
      const soloPaid =
        payNow && isObj(o.metadata) && asTier(o.metadata.tier) === "solo";
      return sets.length
        ? soloPaid
          ? sets.map((set) => {
              const at = set.sql.indexOf(" = ");
              const col = set.sql.slice(0, at);
              return {
                sql: `${col} = CASE WHEN ${HOLD} THEN ${col} ELSE ${set.sql.slice(at + 3)} END`,
                args: set.args,
              };
            })
          : sets
        : null;
    }
    case "customer.subscription.created":
    case "customer.subscription.updated": {
      const sets: Set[] = [];
      const status = statusFromSubscription(o.status);
      const subId = typeof o.id === "string" && SUB_ID.test(o.id) ? o.id : null;
      if (o.status === "incomplete_expired") {
        // The first payment never completed: nothing it did stays, except
        // that a subscription id it set is dropped (so /checkout can retry).
        return subId
          ? [
              {
                sql: "stripe_subscription_id = CASE WHEN stripe_subscription_id = ? THEN NULL ELSE stripe_subscription_id END",
                args: [subId],
              },
              // Its Solo state (kept under a Business trial) goes with it.
              {
                sql: "solo_status = CASE WHEN stripe_subscription_id = ? THEN NULL ELSE solo_status END",
                args: [subId],
              },
              {
                sql: "solo_grace_until = CASE WHEN stripe_subscription_id = ? THEN NULL ELSE solo_grace_until END",
                args: [subId],
              },
            ]
          : null;
      }
      // A subscription that is or was live sets the tier: active, or past_due
      // (it has been live; incomplete never reaches past_due) so a reordered
      // or Portal-changed past_due update isn't left on the old tier (#1487).
      // Status and grace stay under their own guards.
      const tier =
        status === "active" || status === "past_due"
          ? tierFromSubscription(o, prices)
          : null;
      if (tier) sets.push(setTier(tier));
      const isSolo = tierFromSubscription(o, prices) === "solo";
      if (isSolo) {
        if (status === "active")
          sets.push(
            shadow("solo_status", "'active'", [], true),
            shadow("solo_grace_until", "NULL", [], true),
          );
        else if (status === "past_due")
          sets.push(
            shadow("solo_status", "'past_due'", [], true),
            shadow(
              "solo_grace_until",
              "coalesce(solo_grace_until, ?)",
              [graceEnd],
              true,
            ),
          );
        else if (status === "lapsed")
          sets.push(
            shadow("solo_status", "'lapsed'", [], true),
            shadow("solo_grace_until", "NULL", [], true),
          );
      }
      if (status === "active")
        sets.push(
          guarded("status", "'active'", [], { stale: true }),
          guarded("grace_until", "NULL", [], { stale: true }),
        );
      else if (status === "past_due")
        sets.push(
          guarded("status", "'past_due'", [], { paid: true, stale: true }),
          guarded("grace_until", "coalesce(grace_until, ?)", [graceEnd], {
            paid: true,
            stale: true,
          }),
        );
      else if (status === "lapsed")
        sets.push(
          guarded("status", "'lapsed'", [], { paid: true, stale: true }),
          guarded("grace_until", "NULL", [], { paid: true, stale: true }),
        );
      // Stripe's own trial (trialing), when one runs: its end. Not Solo's:
      // its 30-day no-card trial must leave trial_ends_at null, or the first
      // invite could never start the 30-day Business trial (billing's
      // TRIAL_SQL needs it unset); the Solo trial ends by cancel (lapsed).
      if (o.status === "trialing" && typeof o.trial_end === "number")
        sets.push({
          sql: isSolo ? "solo_trial_ends_at = ?" : "trial_ends_at = ?",
          args: [o.trial_end * 1000],
        });
      else if (isSolo && status === "active")
        // A Solo subscription that is live and not trialing (paid): when it
        // went live, once. Also what says a Solo subscription id is a live
        // one, not a pending first payment (/trial/start snapshots only those).
        sets.push({
          sql: "solo_trial_ends_at = CASE WHEN solo_trial_ends_at IS NULL OR solo_trial_ends_at > ? THEN ? ELSE solo_trial_ends_at END",
          args: [ev.created * 1000, ev.created * 1000],
        });
      // A scheduled cancel, or its resume (#2138), on a live subscription of
      // any tier. Under the same ordering guard as everything above.
      if (
        tierFromSubscription(o, prices) &&
        (status === "active" || status === "past_due")
      ) {
        sets.push(...renewalSets(o));
      }
      if (status === "active" || status === "past_due") {
        sets.push(
          ...pricingSnapshotSets(
            o,
            prices,
            now,
            isPerMemberSub(o, perMemberFromMs),
            false,
          ),
        );
      }
      // incomplete (status null) changes nothing, not even the id.
      if (status && subId)
        sets.push({ sql: "stripe_subscription_id = ?", args: [subId] });
      return sets.length ? sets : null;
    }
    case "customer.subscription.deleted":
      // Ended: read-only on the install at once; nothing is deleted. A Solo
      // subscription that ends under a running Business trial is recorded
      // for when the trial ends.
      return [
        { sql: "cancels_at = NULL", args: [] },
        { sql: "renews_at = NULL", args: [] },
        { sql: "billing_interval = NULL", args: [] },
        ...clearPricingSnapshotSets({ includePaymentMethod: true }),
        guarded("status", "'lapsed'", [], { paid: true }),
        guarded("grace_until", "NULL", [], { paid: true }),
        ...(tierFromSubscription(o, prices) === "solo"
          ? [
              shadow("solo_status", "'lapsed'"),
              shadow("solo_grace_until", "NULL"),
            ]
          : []),
      ];
    case "invoice.payment_failed":
      // Grace from the first failure; a suspended or lapsed row stays so.
      return [
        {
          sql: `status = CASE WHEN status IN ('active', 'past_due') AND ${PAID} THEN 'past_due' ELSE status END`,
          args: [],
        },
        {
          sql: `grace_until = CASE WHEN status IN ('active', 'past_due') AND ${PAID} THEN coalesce(grace_until, ?) ELSE grace_until END`,
          args: [graceEnd],
        },
        // Under a running Business trial: the Solo subscription's own state.
        shadow(
          "solo_status",
          "CASE WHEN solo_status IN ('active', 'past_due') THEN 'past_due' ELSE solo_status END",
        ),
        shadow(
          "solo_grace_until",
          "CASE WHEN solo_status IN ('active', 'past_due') THEN coalesce(solo_grace_until, ?) ELSE solo_grace_until END",
          [graceEnd],
        ),
      ];
    case "invoice.paid":
      // Only a past_due row comes back: an old invoice never revives a
      // lapsed or suspended one.
      return [
        {
          sql: `status = CASE WHEN status = 'past_due' AND ${PAID} THEN 'active' ELSE status END`,
          args: [],
        },
        {
          sql: `grace_until = CASE WHEN status = 'past_due' AND ${PAID} THEN NULL ELSE grace_until END`,
          args: [],
        },
        shadow(
          "solo_status",
          "CASE WHEN solo_status = 'past_due' THEN 'active' ELSE solo_status END",
        ),
        shadow(
          "solo_grace_until",
          "CASE WHEN solo_status = 'past_due' THEN NULL ELSE solo_grace_until END",
        ),
      ];
    default:
      return null;
  }
}

/**
 * A yearly overage invoice (metadata.kind "overage"): a one-off for extra
 * creators. It names no subscription, so it never moves tier, status,
 * last_invoice_created or the subscription's grace, even if a Stripe API
 * version attached one.
 */
const isOverage = (o: Record<string, unknown>): boolean =>
  isObj(o.metadata) && o.metadata.kind === "overage";

/**
 * The subscription an event is about (null when it names none): a
 * subscription event's own id, an invoice's subscription (top level, or
 * under parent.subscription_details on newer API versions). Checkout is not
 * asked: it is the event that sets the row's subscription.
 */
export function subscriptionOf(ev: StripeEvent): string | null {
  const o = ev.object;
  const idOf = (v: unknown) => (isObj(v) ? v.id : v);
  let v: unknown;
  if (ev.type.startsWith("customer.subscription.")) v = o.id;
  else if (ev.type.startsWith("invoice.") && isOverage(o)) return null;
  else {
    v = idOf(o.subscription);
    if (v === undefined || v === null) {
      const d = isObj(o.parent) ? o.parent.subscription_details : null;
      v = isObj(d) ? idOf(d.subscription) : null;
    }
  }
  return typeof v === "string" && SUB_ID.test(v) ? v : null;
}

/** A subscription event that ends or lapses the subscription (never takes a first one). */
const lapses = (ev: StripeEvent): boolean =>
  ev.type === "customer.subscription.deleted" ||
  ((ev.type === "customer.subscription.created" ||
    ev.type === "customer.subscription.updated") &&
    statusFromSubscription(ev.object.status) === "lapsed");

const json = (body: unknown, status = 200) => Response.json(body, { status });

const INVOICE_ID = /^in_[A-Za-z0-9]{1,255}$/;
const SESSION_ID = /^cs_[A-Za-z0-9_]{1,119}$/;
const PAYMENT_INTENT_ID = /^pi_[A-Za-z0-9_]{1,255}$/;
const AI_SCOPE_ID = /^[A-Za-z0-9_.:-]{1,64}$/;
const AI_USER_ID = /^[A-Za-z0-9_.:-]{1,128}$/;
const OVERAGE_INSTALL = /^i[a-z0-9]{11}$/;
const OVERAGE_MONTH = /^\d{4}-(?:0[1-9]|1[0-2])$/;
const OVERAGE_GUARD =
  " WHERE install_id = ?1 AND month = ?2 AND invoice_id = ?3 AND changes() = 1 AND EXISTS (SELECT 1 FROM tiers WHERE install_id = ?1 AND stripe_customer_id = ?5) RETURNING 1 AS ok";
const OVERAGE_PAID_SQL = `UPDATE overage SET paid_at = max(coalesce(paid_at, 0), ?4)${OVERAGE_GUARD}`;
const OVERAGE_VOID_SQL = `UPDATE overage SET voided_at = max(coalesce(voided_at, 0), ?4)${OVERAGE_GUARD}`;
const OVERAGE_FAILED_SQL = `UPDATE overage SET failed_at = max(coalesce(failed_at, 0), ?4), amount_due = coalesce(?6, amount_due), payment_attempts = payment_attempts + 1${OVERAGE_GUARD}`;
const AI_TOPUP_INSERT_SQL =
  "INSERT INTO ai_topups (grant_id, install_id, stripe_session_id, stripe_event_id, stripe_payment_intent_id, pack_usd, credit_micro_usd, kind, user_id, scope_id, created_at) SELECT ?1, t.install_id, ?2, ?3, ?4, ?5, ?6, 'prepaid_topup', ?7, ?8, ?9 FROM tiers t WHERE t.stripe_customer_id = ?10 AND t.install_id = ?11 AND changes() = 1 ON CONFLICT DO NOTHING";

const isAiTopupCheckout = (ev: StripeEvent): boolean =>
  (ev.type === "checkout.session.completed" ||
    ev.type === "checkout.session.async_payment_succeeded") &&
  ev.object.mode === "payment" &&
  isObj(ev.object.metadata) &&
  ev.object.metadata.kind === "ai_topup";

/**
 * Paid one-time hosted AI credit top-up checkout (open-artifacts#5212).
 * Records an immutable, idempotent grant in `ai_topups` for the customer's
 * own install without touching subscription tier/status/ordering state.
 */
async function aiTopupPayment(
  db: D1Database,
  ev: StripeEvent,
  customer: string,
  now: number,
): Promise<Response> {
  const known = (
    await db.prepare(KNOWN).bind(customer).first<{ known: number }>()
  )?.known;
  if (!known) {
    if (now / 1000 - ev.created < UNKNOWN_RETRY_S) {
      log("unknown_customer");
      return json({ error: "unknown_customer" }, 409);
    }
    await db.prepare(INSERT_EVENT).bind(ev.id, now).run();
    log("unknown_customer");
    return json({ received: true });
  }
  if (ev.object.payment_status !== "paid") {
    const res = await db.batch([
      db.prepare(INSERT_KNOWN_EVENT).bind(ev.id, now, customer),
    ]);
    log((res[0]?.meta.changes ?? 0) > 0 ? "ai_topup_unpaid" : "replay");
    return json({ received: true });
  }
  const m = isObj(ev.object.metadata) ? ev.object.metadata : {};
  const install = m.install_id;
  const sessionId = ev.object.id;
  const spec =
    typeof m.pack_usd === "string" ? aiTopupWebhookPackSpec(m.pack_usd) : null;
  const packUsd = spec?.packUsd ?? null;
  const expectedCents = spec?.amountCents ?? null;
  const creditMicroUsd = spec?.creditMicroUsd ?? null;
  const currency =
    typeof ev.object.currency === "string"
      ? ev.object.currency.toLowerCase()
      : "";
  const subtotal = ev.object.amount_subtotal;
  const total = ev.object.amount_total;
  const amountOk =
    expectedCents !== null &&
    (typeof subtotal === "number"
      ? subtotal === expectedCents &&
        (total === undefined ||
          (typeof total === "number" && total >= expectedCents))
      : total === expectedCents);
  const metaMicroOk =
    m.credit_micro_usd === undefined ||
    m.credit_micro_usd === String(creditMicroUsd);
  const metaCreditsOk =
    spec !== null &&
    (m.pack_credits === undefined ||
      m.pack_credits === String(spec.packCredits));
  if (
    !(ev.created > 0) ||
    typeof install !== "string" ||
    !OVERAGE_INSTALL.test(install) ||
    typeof sessionId !== "string" ||
    !SESSION_ID.test(sessionId) ||
    packUsd === null ||
    creditMicroUsd === null ||
    currency !== "usd" ||
    !amountOk ||
    !metaMicroOk ||
    !metaCreditsOk
  ) {
    await db.prepare(INSERT_KNOWN_EVENT).bind(ev.id, now, customer).run();
    log("ai_topup_bad_metadata");
    return json({ received: true });
  }
  const scopeId =
    typeof m.scope_id === "string" && AI_SCOPE_ID.test(m.scope_id)
      ? m.scope_id
      : "workspace";
  const userId =
    typeof m.user_id === "string" && AI_USER_ID.test(m.user_id)
      ? m.user_id
      : null;
  const pi = ev.object.payment_intent;
  const paymentIntentId =
    typeof pi === "string" && PAYMENT_INTENT_ID.test(pi) ? pi : null;
  const res = await db.batch([
    db.prepare(INSERT_KNOWN_EVENT).bind(ev.id, now, customer),
    db
      .prepare(AI_TOPUP_INSERT_SQL)
      .bind(
        `topup_${sessionId}`,
        sessionId,
        ev.id,
        paymentIntentId,
        packUsd,
        creditMicroUsd,
        userId,
        scopeId,
        ev.created * 1000,
        customer,
        install,
      ),
  ]);
  if ((res[0]?.meta.changes ?? 0) === 0) {
    log("replay");
    return json({ received: true });
  }
  log(
    (res[1]?.meta.changes ?? 0) > 0 ? "ai_topup_recorded" : "ai_topup_ignored",
    install,
  );
  return json({ received: true });
}

/**
 * invoice.paid / invoice.payment_failed of a yearly overage invoice (#2246):
 * recorded on the overage row (paid_at / failed_at, Stripe's event time in
 * ms, and the failure count) and nowhere else: tier, status, grace and the
 * ordering keys are never touched. The row must hold this very invoice for
 * the customer's own install. Deduped by event id like every event; an
 * unknown customer is retried while young, as elsewhere.
 */
async function overagePayment(
  db: D1Database,
  ev: StripeEvent,
  customer: string,
  now: number,
): Promise<Response> {
  const m = isObj(ev.object.metadata) ? ev.object.metadata : {};
  const install = m.install;
  const month = m.month;
  const invoice = ev.object.id;
  const known = (
    await db.prepare(KNOWN).bind(customer).first<{ known: number }>()
  )?.known;
  if (!known) {
    if (now / 1000 - ev.created < UNKNOWN_RETRY_S) {
      log("unknown_customer");
      return json({ error: "unknown_customer" }, 409);
    }
    await db.prepare(INSERT_EVENT).bind(ev.id, now).run();
    log("unknown_customer");
    return json({ received: true });
  }
  if (
    typeof install !== "string" ||
    !OVERAGE_INSTALL.test(install) ||
    typeof month !== "string" ||
    !OVERAGE_MONTH.test(month) ||
    typeof invoice !== "string" ||
    !INVOICE_ID.test(invoice)
  ) {
    await db.prepare(INSERT_EVENT).bind(ev.id, now).run();
    log("overage_bad_metadata");
    return json({ received: true });
  }
  const sql =
    ev.type === "invoice.paid"
      ? OVERAGE_PAID_SQL
      : ev.type === "invoice.payment_failed"
        ? OVERAGE_FAILED_SQL
        : OVERAGE_VOID_SQL;
  const due = ev.object.amount_due;
  const amount =
    typeof due === "number" && Number.isSafeInteger(due) && due >= 0
      ? due
      : null;
  const binds: (string | number | null)[] = [
    install,
    month,
    invoice,
    ev.created * 1000,
    customer,
  ];
  if (sql === OVERAGE_FAILED_SQL) binds.push(amount);
  const res = await db.batch<{ ok?: number }>([
    db.prepare(INSERT_KNOWN_EVENT).bind(ev.id, now, customer),
    db.prepare(sql).bind(...binds),
  ]);
  if ((res[0]?.meta.changes ?? 0) === 0) {
    log("replay");
    return json({ received: true });
  }
  log(res[1]?.results[0]?.ok ? "overage_recorded" : "overage_no_row", install);
  return json({ received: true });
}

const CUSTOMER_PM_UPDATE_SQL =
  "UPDATE tiers SET customer_has_payment_method = ?1, has_payment_method = CASE WHEN coalesce(sub_has_payment_method, 0) = 1 OR ?1 = 1 THEN 1 ELSE 0 END, last_customer_event_created = ?2, version = version + 1, updated_at = ?3 WHERE stripe_customer_id = ?4 AND changes() = 1 AND (?2 > coalesce(last_customer_event_created, 0) OR (?2 = coalesce(last_customer_event_created, 0) AND ?1 = 1)) RETURNING install_id";

/**
 * `customer.updated`: reconciles the customer-level default payment method
 * (`invoice_settings.default_payment_method` / `default_source`) with any
 * subscription-level payment method override (`sub_has_payment_method`) without
 * moving subscription/invoice/checkout ordering keys.
 */
async function customerUpdated(
  db: D1Database,
  ev: StripeEvent,
  customer: string,
  now: number,
): Promise<Response> {
  const known = (
    await db.prepare(KNOWN).bind(customer).first<{ known: number }>()
  )?.known;
  if (!known) {
    if (now / 1000 - ev.created < UNKNOWN_RETRY_S) {
      log("unknown_customer");
      return json({ error: "unknown_customer" }, 409);
    }
    await db.prepare(INSERT_EVENT).bind(ev.id, now).run();
    log("unknown_customer");
    return json({ received: true });
  }
  const custPm: 0 | 1 = customerHasDefaultPaymentMethod(ev.object) ?? 0;
  const res = await db.batch<{ install_id?: string }>([
    db.prepare(INSERT_KNOWN_EVENT).bind(ev.id, now, customer),
    db.prepare(CUSTOMER_PM_UPDATE_SQL).bind(custPm, ev.created, now, customer),
  ]);
  if ((res[0]?.meta.changes ?? 0) === 0) {
    log("replay");
    return json({ received: true });
  }
  const install = res[1]?.results[0]?.install_id ?? null;
  log(install ? "customer_updated" : "stale", install);
  return json({ received: true });
}

/** One fixed-category line, the install id only (never a Stripe id). */
const log = (category: string, install?: string | null) =>
  console.log("billing webhook", category, ...(install ? [install] : []));

async function rawText(req: Request): Promise<string | null> {
  const declared = req.headers.get("content-length");
  if (declared !== null && !(Number(declared) <= MAX_WEBHOOK_BODY)) {
    await req.body?.cancel();
    return null;
  }
  // Read the stream with a byte cap: a body with no (or a false)
  // Content-Length is never buffered past MAX_WEBHOOK_BODY.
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

/** An unknown customer's event is retried (409) only while this young. */
const UNKNOWN_RETRY_S = 3600;
const INSERT_EVENT =
  "INSERT INTO stripe_events (event_id, received_at) VALUES (?1, ?2) ON CONFLICT (event_id) DO NOTHING";
/** Recorded only when the customer is known (an unknown one is retried). */
const INSERT_KNOWN_EVENT =
  "INSERT INTO stripe_events (event_id, received_at) SELECT ?1, ?2 WHERE EXISTS (SELECT 1 FROM tiers WHERE stripe_customer_id = ?3) ON CONFLICT (event_id) DO NOTHING";
const KNOWN =
  "SELECT EXISTS (SELECT 1 FROM tiers WHERE stripe_customer_id = ?) AS known";
/**
 * The two ordering streams (Stripe delivers out of order). The subscription
 * (checkout.session.completed, customer.subscription.*) orders by its own
 * last applied event (last_event_created); invoices by theirs
 * (last_invoice_created), so an invoice never advances the subscription's
 * key and never blocks a later-arriving genuine tier change.
 */
export type EventStream = "subscription" | "invoice" | "checkout";
export const streamOf = (type: string): EventStream =>
  type.startsWith("invoice.")
    ? "invoice"
    : type.startsWith("checkout.session.")
      ? "checkout"
      : "subscription";

/**
 * Subscription: newer than its last applied event; at the same second,
 * never on a lapsed row (a delayed update or retried checkout can't revive
 * it). Invoice: not older than the last invoice applied, nor than the
 * subscription's state (a delayed invoice never undoes a newer change).
 */
const IN_ORDER: Record<Exclude<EventStream, "checkout">, string> = {
  subscription:
    "(?1 > coalesce(last_event_created, 0) OR (?1 = coalesce(last_event_created, 0) AND status IS NOT 'lapsed'))",
  invoice:
    "(?1 >= coalesce(last_invoice_created, 0) AND ?1 >= coalesce(last_event_created, 0))",
};
/**
 * A checkout is ordered against other checkouts only (last_checkout_created):
 * a newer event for the row's old subscription must not make a delayed
 * upgrade Checkout stale, or the row never recovers and both subscriptions
 * bill. An older Checkout still never replaces a newer one. The
 * subscription-stream rule is kept for a Checkout of the row's own current
 * subscription (a retry or async_payment_succeeded): it can't revive a lapse.
 * See handleStripeWebhook for the combined condition.
 */
const IN_ORDER_CHECKOUT = "(?1 >= coalesce(last_checkout_created, 0))";
const ORDER_COLUMN: Record<EventStream, string> = {
  subscription: "last_event_created",
  invoice: "last_invoice_created",
  checkout: "last_checkout_created",
};

/**
 * How long a webhook event id is kept for dedupe: Stripe retries a failed
 * delivery for up to 3 days, and a signature older than 5 minutes is refused,
 * so 30 days is a wide margin (#1479).
 */
export const STRIPE_EVENT_RETENTION_MS = 30 * 86_400_000;

/**
 * Deletes the stripe_events rows received more than STRIPE_EVENT_RETENTION_MS
 * before `now`; answers how many. A pruned id that arrives again is handled
 * as any event: ordered by `created` against the row, so an old event never
 * undoes newer state, and recorded again.
 */
export async function pruneStripeEvents(
  db: D1Database,
  now: number,
): Promise<number> {
  const r = await db
    .prepare("DELETE FROM stripe_events WHERE received_at < ?1")
    .bind(now - STRIPE_EVENT_RETENTION_MS)
    .run();
  return r.meta.changes;
}

/**
 * Cancels every subscription queued for this customer (pending_cancels: the
 * one an upgrade replaced, or a paid one the row did not adopt) and removes
 * each only after its own cancel succeeded. Idempotent: the cancel repeats
 * safely. Answers the ids it could not cancel (no or live key, Stripe down):
 * they are kept, and the webhook answers 500 only when the event itself queued
 * one of them (Stripe's retry, a replay of the recorded event, runs this
 * again); any other event still tries and answers 200.
 */
async function settleCancels(
  db: D1Database,
  customer: string,
  env: WebhookEnv,
): Promise<{ id: string; event: string | null }[]> {
  const { results } = await db
    .prepare(
      "SELECT p.subscription_id, p.event_id, t.stripe_subscription_id AS current_id FROM pending_cancels p LEFT JOIN tiers t ON t.stripe_customer_id = p.customer_id WHERE p.customer_id = ?",
    )
    .bind(customer)
    .all<{
      subscription_id: string;
      event_id: string | null;
      current_id: string | null;
    }>();
  if (results.length === 0) return [];
  const cfg = stripeConfigOf(env);
  const failed: { id: string; event: string | null }[] = [];
  for (const { subscription_id: id, event_id, current_id } of results) {
    // Never the row's own subscription: dropped without a Stripe call (a
    // queued id can end up current, e.g. a stale queue meeting a later
    // adoption).
    if (id === current_id) {
      await db
        .prepare(
          "DELETE FROM pending_cancels WHERE subscription_id = ? AND customer_id = ?",
        )
        .bind(id, customer)
        .run();
      log("pending_is_current_dropped");
      continue;
    }
    try {
      await cancelSubscription({ subscriptionId: id }, cfg);
    } catch {
      log("cancel_failed");
      failed.push({ id, event: event_id });
      continue;
    }
    await db
      .prepare(
        "DELETE FROM pending_cancels WHERE subscription_id = ? AND customer_id = ?",
      )
      .bind(id, customer)
      .run();
    log("subscription_canceled");
  }
  return failed;
}

const QUEUE_UNADOPTED =
  "INSERT OR IGNORE INTO pending_cancels (subscription_id, customer_id, event_id) SELECT ?1, ?2, ?3 WHERE EXISTS (SELECT 1 FROM tiers WHERE stripe_customer_id = ?2 AND stripe_subscription_id IS NOT ?1)";

/** The one Stripe config every read and cancel of the webhook uses. */
const stripeConfigOf = (env: WebhookEnv): StripeConfig => ({
  secretKey: env.STRIPE_SECRET_KEY ?? "",
  ...(env.OA_ENV === "prod" ? { live: true } : {}),
  ...(env.stripeFetch ? { fetch: env.stripeFetch } : {}),
});

/** The Stripe webhook route. Never throws: a D1 error is 500 (Stripe retries). */
export async function handleStripeWebhook(
  req: Request,
  env: WebhookEnv,
  now: number,
): Promise<Response> {
  if (req.method !== "POST") {
    await req.body?.cancel();
    return json({ error: "method_not_allowed" }, 405);
  }
  const secret = env.STRIPE_WEBHOOK_SECRET ?? "";
  if (!secret.startsWith("whsec_")) {
    await req.body?.cancel();
    log("misconfigured");
    return json({ error: "misconfigured" }, 500);
  }
  const text = await rawText(req);
  if (text === null) {
    log("bad_body");
    return json({ error: "bad_body" }, 400);
  }
  const sig = await verifyStripeSignature(
    text,
    req.headers.get("stripe-signature"),
    secret,
    now,
  );
  if (!sig.ok) {
    log(`bad_signature_${sig.reason}`);
    return json({ error: "bad_signature" }, 400);
  }
  const ev = parseEvent(text);
  if (!ev) {
    log("bad_event");
    return json({ error: "bad_event" }, 400);
  }
  // Prod is live mode, everything else is test mode: an event of the other
  // mode (a misconfigured endpoint) is acknowledged and changes nothing.
  if (ev.livemode !== (env.OA_ENV === "prod")) {
    log("livemode_ignored");
    return json({ received: true });
  }
  const perMemberFromMs = parsePerMemberFrom(env.PER_MEMBER_FROM);
  let change = changeFor(
    ev,
    pricesOf(env),
    "active",
    null,
    now,
    perMemberFromMs,
  );
  const customer = customerOf(ev.object);
  try {
    const db = env.BILLING_DB;
    if (
      customer &&
      (ev.type === "invoice.paid" ||
        ev.type === "invoice.payment_failed" ||
        ev.type === "invoice.voided" ||
        ev.type === "invoice.marked_uncollectible") &&
      isOverage(ev.object)
    )
      return await overagePayment(db, ev, customer, now);
    if (customer && isAiTopupCheckout(ev))
      return await aiTopupPayment(db, ev, customer, now);
    if (ev.type === "customer.updated") {
      const custId =
        typeof ev.object.id === "string" && CUSTOMER_ID.test(ev.object.id)
          ? ev.object.id
          : null;
      if (!custId) {
        const res = await db.batch([db.prepare(INSERT_EVENT).bind(ev.id, now)]);
        log((res[0]?.meta.changes ?? 0) > 0 ? "no_customer" : "replay");
        return json({ received: true });
      }
      return await customerUpdated(db, ev, custId, now);
    }
    if (!change || !customer) {
      const res = await db.batch([db.prepare(INSERT_EVENT).bind(ev.id, now)]);
      const fresh = (res[0]?.meta.changes ?? 0) > 0;
      log(!fresh ? "replay" : !change ? "ignored_type" : "no_customer");
      return json({ received: true });
    }
    if (
      (ev.type === "customer.subscription.created" ||
        ev.type === "customer.subscription.updated") &&
      unknownPrice(ev.object, pricesOf(env))
    )
      log("unknown_price");
    const isCheckout =
      ev.type === "checkout.session.completed" ||
      ev.type === "checkout.session.async_payment_succeeded";
    // Checkout names the subscription it sets (?n+2); the other events the
    // one they are about.
    const eventSub = isCheckout
      ? typeof ev.object.subscription === "string" &&
        SUB_ID.test(ev.object.subscription)
        ? ev.object.subscription
        : null
      : subscriptionOf(ev);
    // A paid checkout replaces the row's live subscription: read which one
    // (to queue it for cancel after the update). It is only ever queued when
    // the row then holds the checkout's subscription, and never the row's
    // current one, so a stale read can't cancel what is live.
    const paidSub =
      isCheckout &&
      eventSub &&
      (ev.object.payment_status === "paid" ||
        ev.object.payment_status === "no_payment_required")
        ? eventSub
        : null;
    // Adopting a subscription different from the row's: read it from Stripe
    // first and apply its actual state. One that is not live (its deleted or
    // past_due events arrived first and were dropped) is not adopted and
    // cancels nothing of the row's; past_due is adopted as past_due. A failed
    // read (or no or a live key) answers 500 before anything is written, so
    // Stripe retries. Not needed for the row's own subscription, or a Solo
    // held by a live Team (it is never adopted).
    let adopted: "active" | "past_due" = "active";
    let live: Record<string, unknown> | null = null;
    if (paidSub) {
      const cur = await db
        .prepare(
          "SELECT stripe_subscription_id AS id, tier, status, billing_interval, renews_at, cancels_at FROM tiers WHERE stripe_customer_id = ?",
        )
        .bind(customer)
        .first<{
          id: string | null;
          tier: string | null;
          status: string | null;
          billing_interval: string | null;
          renews_at: number | null;
          cancels_at: number | null;
        }>();
      const heldByTeam =
        (cur?.tier === "team" || cur?.tier === "business") &&
        (cur.status === "active" ||
          cur.status === "past_due" ||
          cur.status === "suspended");
      const soloPaid =
        isObj(ev.object.metadata) && asTier(ev.object.metadata.tier) === "solo";
      if (cur && cur.id !== paidSub && !(soloPaid && heldByTeam)) {
        const cfg = stripeConfigOf(env);
        let state: string;
        try {
          const got = await retrieveSubscription(
            { subscriptionId: paidSub },
            cfg,
          );
          state = got.status;
          live = got.subscription ?? null;
        } catch {
          log("subscription_read_failed");
          return json({ error: "unavailable" }, 500);
        }
        const liveState = statusFromSubscription(state);
        if (liveState !== "active" && liveState !== "past_due") {
          // Not live. Only a TERMINAL state is recorded: canceled and
          // incomplete_expired can never come back, and a 404 is only taken as
          // gone once the event is old (Stripe may not have a just-created
          // subscription yet, like an unknown customer, UNKNOWN_RETRY_S).
          // Anything else (incomplete, paused, a state we don't know) may
          // still become live: while the event is young the webhook answers
          // 500 and Stripe retries; after that it answers 200 without
          // recording it, so a later resend (a Dashboard resend once it is
          // active) is read again and adopts it. Never queued: this path
          // returns before the batch, so nothing is cancelled either way.
          const young = now / 1000 - ev.created < UNKNOWN_RETRY_S;
          const terminal =
            state === "canceled" ||
            state === "incomplete_expired" ||
            (state === "missing" && !young);
          if (!terminal) {
            log(young ? "subscription_not_live_yet" : "not_live_unrecorded");
            return young
              ? json({ error: "unavailable" }, 500)
              : json({ received: true });
          }
          const r = await db.batch([
            db.prepare(INSERT_KNOWN_EVENT).bind(ev.id, now, customer),
          ]);
          log((r[0]?.meta.changes ?? 0) > 0 ? "not_live" : "replay");
          return json({ received: true });
        }
        adopted = liveState;
      } else if (
        cur &&
        cur.id === paidSub &&
        (cur.billing_interval === null ||
          (cur.renews_at === null && cur.cancels_at === null))
      ) {
        // The row's own subscription, whose renewal data its subscription
        // events never delivered (they were older than this checkout): read
        // it. Best effort: a failed read leaves it for the next event.
        try {
          const got = await retrieveSubscription(
            { subscriptionId: paidSub },
            stripeConfigOf(env),
          );
          const st = statusFromSubscription(got.status);
          if (st === "active" || st === "past_due")
            live = got.subscription ?? null;
        } catch {
          log("subscription_read_failed");
        }
      }
    }
    if (adopted !== "active" || live)
      change =
        changeFor(ev, pricesOf(env), adopted, live, now, perMemberFromMs) ??
        change;
    const stream = streamOf(ev.type);
    const sets = [
      ...change,
      // A checkout sets its own key in changeFor (only when it adopts).
      ...(stream === "checkout"
        ? []
        : [{ sql: `${ORDER_COLUMN[stream]} = ?`, args: [ev.created] }]),
      { sql: "version = version + 1", args: [] },
      { sql: "updated_at = ?", args: [now] },
    ];
    // The sets use plain `?`; the WHERE binds by number after them.
    const n = sets.reduce((k, s) => k + s.args.length, 0);
    const at = `?${n + 3}`;
    const subOrder = IN_ORDER.subscription.replaceAll("?1", at);
    const order =
      stream === "invoice"
        ? IN_ORDER.invoice.replaceAll("?1", at)
        : stream === "subscription"
          ? subOrder
          : // A Checkout: for another subscription than the row's, only
            // against other Checkouts (so a resubscribe or a delayed upgrade
            // applies, an older one never replaces a newer); for the row's
            // own subscription also the subscription order, so a retried
            // Checkout can't revive a deleted subscription.
            eventSub
            ? `(${IN_ORDER_CHECKOUT.replaceAll("?1", at)} AND (stripe_subscription_id IS NOT ?${n + 2} OR ${subOrder}))`
            : subOrder;
    // Subscription and invoice events apply only to the row's own
    // subscription (or while it has none: checkout sets it). An invoice
    // naming no subscription (a one-off) never moves the row.
    const own = isCheckout
      ? ""
      : ev.type.startsWith("invoice.")
        ? // Only the row's own subscription: with none (or an unfinished
          // first payment) an invoice has nothing to move.
          eventSub
          ? ` AND stripe_subscription_id = ?${n + 2}`
          : " AND 0"
        : // A lapse (deleted, canceled) must be the row's own subscription: a
          // row with none is never lapsed by a stray one. Anything else may
          // also take the first live subscription of a row that has none.
          lapses(ev)
          ? ` AND stripe_subscription_id = ?${n + 2}`
          : ` AND (stripe_subscription_id IS NULL OR stripe_subscription_id = ?${n + 2})`;
    const queue: D1PreparedStatement[] = [];
    // A paid checkout replaces the row's live subscription. Which one is read
    // INSIDE the batch, before the update and under the same order and hold
    // conditions (never the row's current subscription, and never when the
    // checkout won't be adopted), so concurrent checkouts can't orphan one:
    // D1 runs a batch as one transaction. The event insert stays the statement
    // right before the update (its changes() gates the update).
    const preQueue: D1PreparedStatement[] = paidSub
      ? [
          db
            .prepare(
              `INSERT OR IGNORE INTO pending_cancels (subscription_id, customer_id, event_id) SELECT stripe_subscription_id, stripe_customer_id, ?4 FROM tiers WHERE stripe_customer_id = ?1 AND ${PREV_LIVE} AND stripe_subscription_id != ?2 AND ${IN_ORDER_CHECKOUT.replaceAll("?1", "?3")}${
                isObj(ev.object.metadata) &&
                asTier(ev.object.metadata.tier) === "solo"
                  ? ` AND NOT ${HOLD}`
                  : ""
              }`,
            )
            .bind(customer, paidSub, ev.created, ev.id),
        ]
      : [];
    // A paid subscription the row did not adopt (an older Checkout, or a Solo
    // on a live Team) is queued for cancel, in the same batch: never one the
    // row holds. Runs on a replay too, so a lost queue can't stay lost.
    if (paidSub)
      queue.push(db.prepare(QUEUE_UNADOPTED).bind(paidSub, customer, ev.id));
    const res = await db.batch<{ known?: number; install_id?: string }>([
      db.prepare(KNOWN).bind(customer),
      ...preQueue,
      db.prepare(INSERT_KNOWN_EVENT).bind(ev.id, now, customer),
      db
        .prepare(
          // changes() is the event insert's: 1 the first time, 0 on a
          // replay or an unknown customer.
          `UPDATE tiers SET ${sets.map((s) => s.sql).join(", ")} WHERE stripe_customer_id = ?${n + 1} AND changes() = 1${own} AND ${order} RETURNING install_id`,
        )
        .bind(...sets.flatMap((s) => s.args), customer, eventSub, ev.created),
      ...queue,
    ]);
    if (!res[0]?.results[0]?.known) {
      if (now / 1000 - ev.created < UNKNOWN_RETRY_S) {
        // Not recorded: Stripe retries until billing has written the customer.
        log("unknown_customer");
        return json({ error: "unknown_customer" }, 409);
      }
      // Too old to wait for: record it so Stripe stops retrying.
      await db.batch([db.prepare(INSERT_EVENT).bind(ev.id, now)]);
      log("unknown_customer");
      return json({ received: true });
    }
    const failed = await settleCancels(db, customer, env);
    // Only the event's own queued cancels fail it: the replaced subscription
    // and the paid one the row did not adopt.
    const settled = !failed.some((f) => f.event === ev.id);
    const evIdx = 1 + preQueue.length;
    if ((res[evIdx]?.meta.changes ?? 0) === 0) {
      log("replay");
      return settled
        ? json({ received: true })
        : json({ error: "unavailable" }, 500);
    }
    const install = res[evIdx + 1]?.results[0]?.install_id ?? null;
    log(install ? "applied" : "stale", install);
    return settled
      ? json({ received: true })
      : json({ error: "unavailable" }, 500);
  } catch {
    // Never the error text: it can carry a D1 message.
    log("db_error");
    return json({ error: "unavailable" }, 500);
  }
}
