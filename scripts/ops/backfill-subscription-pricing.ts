#!/usr/bin/env node
// Idempotent subscription pricing snapshot backfill (open-artifacts-cloud#1089).
//
// Reads every tiers row that holds a stripe_subscription_id, fetches the live
// Stripe Subscription (GET /v1/subscriptions/<id>), computes the verified
// 0014_subscription_pricing snapshot via @oa/billing-core's
// extractSubscriptionPriceSnapshot, and updates ONLY the 0014 pricing columns.
//
// - Dry-run by default: prints planned updates and executes ZERO SQL writes.
// - Requires explicit `--apply` to persist UPDATE statements.
// - Never mutates `tier`, `status`, or Stripe subscriptions; never logs
//   secrets, Stripe customer emails, or raw Stripe response bodies.
// - Enforces key/env mode parity: staging takes sk_test_/rk_test_; prod takes
//   rk_live_ ONLY (never sk_live_ or test keys).
//
// Usage:
//   STRIPE_SECRET_KEY CLOUDFLARE_API_TOKEN CLOUDFLARE_ACCOUNT_ID BILLING_DB_ID \
//   [STRIPE_PRICE_*] [PER_MEMBER_FROM] \
//     node scripts/ops/backfill-subscription-pricing.ts staging|prod [--apply] [--summary-only]

import { realpathSync } from "node:fs";
import type { SQLInputValue } from "node:sqlite";
import { fileURLToPath } from "node:url";
import {
  extractSubscriptionPriceSnapshot,
  type SnapshotPriceIds,
} from "../../packages/billing-core/src/catalog.ts";
import { type Db, Refused } from "./platform-db.ts";

export { Refused };

export type BackfillErrorCategory =
  | "invalid_usage"
  | "invalid_config"
  | "incomplete_price_catalog"
  | "stripe_request_failed"
  | "d1_request_failed"
  | "d1_malformed_response"
  | "backfill_failed";

export class BackfillRefused extends Refused {
  readonly category: BackfillErrorCategory;
  constructor(category: BackfillErrorCategory, message: string) {
    super(message);
    this.name = "BackfillRefused";
    this.category = category;
  }
}

export function d1Strict({
  token,
  accountId,
  databaseId,
  fetch: f = fetch,
}: {
  token: string;
  accountId: string;
  databaseId: string;
  fetch?: typeof fetch;
}): Db {
  const url = `https://api.cloudflare.com/client/v4/accounts/${accountId}/d1/database/${databaseId}/query`;
  const call = async (
    sql: string,
    params?: SQLInputValue[],
  ): Promise<Record<string, unknown>[]> => {
    let res: Response;
    try {
      res = await f(url, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(params ? { sql, params } : { sql }),
        redirect: "manual",
      });
    } catch {
      throw new BackfillRefused(
        "d1_request_failed",
        "D1 query failed: network error",
      );
    }
    if (!res.ok)
      throw new BackfillRefused(
        "d1_request_failed",
        `D1 query failed: HTTP ${res.status}`,
      );
    let body: unknown;
    try {
      body = await res.json();
    } catch {
      throw new BackfillRefused(
        "d1_malformed_response",
        "malformed D1 query response",
      );
    }
    if (!body || typeof body !== "object" || Array.isArray(body))
      throw new BackfillRefused(
        "d1_malformed_response",
        "malformed D1 query response",
      );
    const envelope = body as { success?: unknown; result?: unknown };
    if (
      envelope.success !== true ||
      !Array.isArray(envelope.result) ||
      envelope.result.length !== 1
    )
      throw new BackfillRefused(
        "d1_malformed_response",
        "malformed D1 query response",
      );
    const stmt = envelope.result[0] as unknown;
    if (!stmt || typeof stmt !== "object" || Array.isArray(stmt))
      throw new BackfillRefused(
        "d1_malformed_response",
        "malformed D1 query response",
      );
    const stmtObj = stmt as { success?: unknown; results?: unknown };
    if (stmtObj.success !== true || !Array.isArray(stmtObj.results))
      throw new BackfillRefused(
        "d1_malformed_response",
        "malformed D1 query response",
      );
    return stmtObj.results as Record<string, unknown>[];
  };
  return {
    all: async (sql, params) => call(sql, params),
    exec: async (sql) => {
      await call(sql);
    },
  };
}

const STRIPE = "https://api.stripe.com";
const TEST_KEY = /^(sk|rk)_test_[A-Za-z0-9]{8,255}$/;
const LIVE_KEY = /^rk_live_[A-Za-z0-9]{8,255}$/;
const SUB_ID = /^sub_[A-Za-z0-9]{1,255}$/;
const PRICE_ID = /^price_[A-Za-z0-9]{1,255}$/;

export type BackfillEnv = "staging" | "prod";

export interface BackfillRow {
  install_id: string;
  stripe_subscription_id: string;
  tier: string | null;
  status: string | null;
  solo_checked_out: number | null;
  version: number;
  has_payment_method: number | null;
  sub_has_payment_method: number | null;
  customer_has_payment_method: number | null;
  last_customer_event_created: number | null;
  pricing_legacy: number | null;
  transition_ends_at: number | null;
}

export interface BackfillSummary {
  scanned: number;
  eligible: number;
  updated: number;
  conflicts: number;
  conflictInstallIds: string[];
  skippedMissing: number;
  skippedTerminal: number;
  skippedNoSnapshot: number;
  legacy: number;
  current: number;
  withPm: number;
  withoutPm: number;
  hasTransitionEnd: number;
  byInterval: {
    month: number;
    year: number;
  };
  apply: boolean;
}

export interface BackfillOptions {
  env: BackfillEnv;
  db: Db;
  stripeKey: string;
  prices: SnapshotPriceIds;
  perMemberFromMs?: number;
  apply: boolean;
  summaryOnly?: boolean;
  fetch?: typeof fetch;
  now?: () => number;
  log?: (msg: string) => void;
}

const REQUIRED_PRICE_FIELDS: readonly [keyof SnapshotPriceIds, string][] = [
  ["soloMonthly", "STRIPE_PRICE_SOLO_MONTHLY"],
  ["soloYearly", "STRIPE_PRICE_SOLO_YEARLY"],
  ["soloMonthlyLegacy", "STRIPE_PRICE_SOLO_MONTHLY_LEGACY"],
  ["soloYearlyLegacy", "STRIPE_PRICE_SOLO_YEARLY_LEGACY"],
  ["team", "STRIPE_PRICE_TEAM"],
  ["business", "STRIPE_PRICE_BUSINESS"],
];

const OPTIONAL_PRICE_FIELDS: readonly [keyof SnapshotPriceIds, string][] = [
  ["teamYearly", "STRIPE_PRICE_TEAM_YEARLY"],
  ["businessYearly", "STRIPE_PRICE_BUSINESS_YEARLY"],
];

export function assertCompleteCatalogPrices(prices: SnapshotPriceIds): void {
  const seen = new Map<string, string>();
  for (const [key, envName] of REQUIRED_PRICE_FIELDS) {
    const val = prices[key];
    if (typeof val !== "string" || !PRICE_ID.test(val))
      throw new BackfillRefused(
        "incomplete_price_catalog",
        `incomplete catalog price mapping: ${envName} must be a valid Stripe price_* ID`,
      );
    const prev = seen.get(val);
    if (prev)
      throw new BackfillRefused(
        "incomplete_price_catalog",
        `catalog price collision between ${prev} and ${envName}`,
      );
    seen.set(val, envName);
  }
  for (const [key, envName] of OPTIONAL_PRICE_FIELDS) {
    const val = prices[key];
    if (val === undefined || val === "") continue;
    if (typeof val !== "string" || !PRICE_ID.test(val))
      throw new BackfillRefused(
        "incomplete_price_catalog",
        `malformed catalog price mapping: ${envName} must be a valid Stripe price_* ID`,
      );
    const prev = seen.get(val);
    if (prev)
      throw new BackfillRefused(
        "incomplete_price_catalog",
        `catalog price collision between ${prev} and ${envName}`,
      );
    seen.set(val, envName);
  }
}

const SELECT_SUBS_SQL =
  "SELECT install_id, stripe_subscription_id, tier, status, solo_checked_out, version, has_payment_method, sub_has_payment_method, customer_has_payment_method, last_customer_event_created, pricing_legacy, transition_ends_at FROM tiers WHERE stripe_subscription_id IS NOT NULL ORDER BY install_id";

const UPDATE_SNAPSHOT_SQL =
  "UPDATE tiers SET price_id = ?1, unit_amount_cents = ?2, currency = ?3, price_interval = ?4, interval_count = ?5, price_quantity = ?6, pricing_basis = ?7, price_source_subscription_id = ?8, price_observed_at = ?9, offer_revision = coalesce(?10, offer_revision), pricing_legacy = CASE WHEN ?11 IS NULL THEN pricing_legacy ELSE ?11 END, transition_ends_at = CASE WHEN ?11 IS NULL THEN transition_ends_at WHEN ?11 = 1 THEN coalesce(transition_ends_at, ?12) ELSE NULL END, sub_has_payment_method = ?13, customer_has_payment_method = coalesce(?14, customer_has_payment_method), has_payment_method = CASE WHEN ?13 = 1 OR coalesce(?14, customer_has_payment_method, 0) = 1 THEN 1 ELSE 0 END, last_customer_event_created = CASE WHEN ?14 IS NOT NULL THEN max(coalesce(last_customer_event_created, 0), ?15) ELSE last_customer_event_created END, current_period_end = ?16 WHERE install_id = ?17 AND version = ?18 AND stripe_subscription_id = ?19 AND coalesce(has_payment_method, 0) = ?20 AND coalesce(sub_has_payment_method, 0) = ?21 AND coalesce(customer_has_payment_method, 0) = ?22 AND coalesce(last_customer_event_created, 0) = ?23 AND coalesce(pricing_legacy, -1) = ?24 AND transition_ends_at IS ?25 RETURNING install_id";

export function assertStripeKeyForEnv(env: BackfillEnv, key: string): void {
  if (env === "prod") {
    if (!LIVE_KEY.test(key))
      throw new BackfillRefused(
        "invalid_config",
        "prod requires a restricted live key (rk_live_); refusing sk_live_ or test keys",
      );
    return;
  }
  if (!TEST_KEY.test(key))
    throw new BackfillRefused(
      "invalid_config",
      "staging requires a Stripe test key (sk_test_/rk_test_)",
    );
}

async function fetchSubscription(
  subscriptionId: string,
  env: BackfillEnv,
  key: string,
  f: typeof fetch,
): Promise<Record<string, unknown> | null> {
  if (!SUB_ID.test(subscriptionId))
    throw new BackfillRefused(
      "d1_malformed_response",
      "invalid stripe_subscription_id in tiers row",
    );
  let res: Response;
  try {
    res = await f(
      `${STRIPE}/v1/subscriptions/${encodeURIComponent(subscriptionId)}?expand[]=customer`,
      {
        method: "GET",
        headers: { authorization: `Bearer ${key}` },
        redirect: "manual",
      },
    );
  } catch {
    throw new BackfillRefused(
      "stripe_request_failed",
      "Stripe GET /v1/subscriptions/<id> network error",
    );
  }
  if (res.status === 404) return null;
  if (!res.ok)
    throw new BackfillRefused(
      "stripe_request_failed",
      `Stripe GET /v1/subscriptions/<id> answered ${res.status}`,
    );
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    throw new BackfillRefused(
      "stripe_request_failed",
      "malformed Stripe subscription response",
    );
  }
  if (typeof body !== "object" || body === null || Array.isArray(body))
    throw new BackfillRefused(
      "stripe_request_failed",
      "malformed Stripe subscription response",
    );
  const sub = body as Record<string, unknown>;
  if (sub.livemode !== (env === "prod"))
    throw new BackfillRefused(
      "stripe_request_failed",
      `Stripe subscription livemode=${String(sub.livemode)} does not match env=${env}`,
    );
  return sub;
}

const TERMINAL_STATUSES = new Set(["canceled", "incomplete_expired"]);

export async function backfillSubscriptionPricing(
  opts: BackfillOptions,
): Promise<BackfillSummary> {
  assertStripeKeyForEnv(opts.env, opts.stripeKey);
  assertCompleteCatalogPrices(opts.prices);
  const f = opts.fetch ?? fetch;
  const now = opts.now ?? (() => Date.now());
  const log = opts.log ?? (() => {});
  const summaryOnly = opts.summaryOnly === true;
  const logDetail = (msg: string) => {
    if (!summaryOnly) log(msg);
  };

  const rows = (await opts.db.all(SELECT_SUBS_SQL)) as unknown as BackfillRow[];
  const summary: BackfillSummary = {
    scanned: rows.length,
    eligible: 0,
    updated: 0,
    conflicts: 0,
    conflictInstallIds: [],
    skippedMissing: 0,
    skippedTerminal: 0,
    skippedNoSnapshot: 0,
    legacy: 0,
    current: 0,
    withPm: 0,
    withoutPm: 0,
    hasTransitionEnd: 0,
    byInterval: {
      month: 0,
      year: 0,
    },
    apply: opts.apply,
  };

  for (const row of rows) {
    const fetchStartMs = now();
    const sub = await fetchSubscription(
      row.stripe_subscription_id,
      opts.env,
      opts.stripeKey,
      f,
    );
    const fetchEndMs = now();
    if (!sub) {
      summary.skippedMissing += 1;
      logDetail(`${row.install_id}: skipped (subscription missing in Stripe)`);
      continue;
    }
    if (typeof sub.status === "string" && TERMINAL_STATUSES.has(sub.status)) {
      summary.skippedTerminal += 1;
      logDetail(`${row.install_id}: skipped (terminal status=${sub.status})`);
      continue;
    }
    const startSec = Math.floor(fetchStartMs / 1000);
    const endSec = Math.floor(fetchEndMs / 1000);
    const perMember =
      opts.perMemberFromMs !== undefined &&
      typeof sub.created === "number" &&
      Number.isFinite(sub.created) &&
      sub.created * 1000 >= opts.perMemberFromMs;
    const snap = extractSubscriptionPriceSnapshot(
      sub,
      opts.prices,
      fetchStartMs,
      perMember,
    );
    if (!snap) {
      summary.skippedNoSnapshot += 1;
      logDetail(`${row.install_id}: skipped (no extractable pricing snapshot)`);
      continue;
    }
    const subPm: 0 | 1 = snap.subHasPaymentMethod;
    const custPm: 0 | 1 | null = snap.customerHasPaymentMethod;
    const effectiveHasPm: 0 | 1 =
      subPm === 1 || (custPm ?? row.customer_has_payment_method ?? 0) === 1
        ? 1
        : 0;
    const effectiveTransitionEndsAt =
      snap.pricingLegacy === null
        ? row.transition_ends_at
        : snap.pricingLegacy === 1
          ? (row.transition_ends_at ?? snap.transitionEndsAt)
          : null;
    summary.eligible += 1;
    if (snap.pricingLegacy === 1) summary.legacy += 1;
    else if (snap.pricingLegacy === 0) summary.current += 1;
    if (effectiveHasPm === 1) summary.withPm += 1;
    else summary.withoutPm += 1;
    if (effectiveTransitionEndsAt !== null) summary.hasTransitionEnd += 1;
    if (snap.priceInterval === "month") summary.byInterval.month += 1;
    else if (snap.priceInterval === "year") summary.byInterval.year += 1;
    if (custPm !== null && endSec !== startSec) {
      summary.conflicts += 1;
      summary.conflictInstallIds.push(row.install_id);
      logDetail(
        `${row.install_id}: ${opts.apply ? "" : "[dry-run] "}conflict (clock_boundary)`,
      );
      continue;
    }
    const desc = `amount=${String(snap.unitAmountCents)} ${String(snap.currency)}/${String(snap.priceInterval)} basis=${snap.pricingBasis} legacy=${String(snap.pricingLegacy)} subPm=${subPm} custPm=${String(custPm)} hasPm=${effectiveHasPm}`;
    if (!opts.apply) {
      logDetail(`${row.install_id}: [dry-run] would backfill (${desc})`);
      continue;
    }
    const written = await opts.db.all(UPDATE_SNAPSHOT_SQL, [
      snap.priceId,
      snap.unitAmountCents,
      snap.currency,
      snap.priceInterval,
      snap.intervalCount,
      snap.priceQuantity,
      snap.pricingBasis,
      snap.sourceSubscriptionId,
      snap.observedAt,
      snap.offerRevision,
      snap.pricingLegacy,
      snap.transitionEndsAt,
      subPm,
      custPm,
      startSec,
      snap.currentPeriodEnd,
      row.install_id,
      row.version,
      row.stripe_subscription_id,
      row.has_payment_method ?? 0,
      row.sub_has_payment_method ?? 0,
      row.customer_has_payment_method ?? 0,
      row.last_customer_event_created ?? 0,
      row.pricing_legacy ?? -1,
      row.transition_ends_at,
    ]);
    if (written.length === 1) {
      summary.updated += 1;
      logDetail(`${row.install_id}: updated (${desc})`);
    } else {
      summary.conflicts += 1;
      summary.conflictInstallIds.push(row.install_id);
      logDetail(
        `${row.install_id}: conflict (row changed concurrently; retry)`,
      );
    }
  }

  log(
    `summary (${opts.apply ? "apply" : "dry-run"}): scanned=${summary.scanned} eligible=${summary.eligible} updated=${summary.updated} conflicts=${summary.conflicts} missing=${summary.skippedMissing} terminal=${summary.skippedTerminal} no_snapshot=${summary.skippedNoSnapshot} legacy=${summary.legacy} current=${summary.current} with_pm=${summary.withPm} without_pm=${summary.withoutPm} transition_end=${summary.hasTransitionEnd} month=${summary.byInterval.month} year=${summary.byInterval.year}`,
  );
  return summary;
}

const USAGE =
  "usage: backfill-subscription-pricing.ts staging|prod [--apply] [--summary-only]";

export interface CliRunDeps {
  db?: Db;
  fetch?: typeof fetch;
  now?: () => number;
  log?: (msg: string) => void;
  error?: (msg: string) => void;
}

export async function runBackfillCli(
  args: readonly string[],
  env: Record<string, string | undefined>,
  deps: CliRunDeps = {},
): Promise<number> {
  const errLog = deps.error ?? ((msg: string) => console.error(msg));
  const outLog = deps.log ?? ((msg: string) => console.log(msg));
  const envArg = args[0];
  const rest = args.slice(1);
  const inCi = env.CI === "true" || env.GITHUB_ACTIONS === "true";
  const summaryOnly = inCi || rest.includes("--summary-only");
  const fail = (
    category: BackfillErrorCategory,
    detail: string,
    code = 1,
  ): number => {
    errLog(
      summaryOnly
        ? `backfill-subscription-pricing: failed (${category})`
        : `backfill-subscription-pricing: ${detail}`,
    );
    return code;
  };
  if (envArg !== "staging" && envArg !== "prod")
    return fail("invalid_usage", USAGE, 2);
  if (rest.some((a) => a !== "--apply" && a !== "--summary-only"))
    return fail("invalid_usage", USAGE, 2);
  const apply = rest.includes("--apply");

  let db = deps.db;
  if (!db) {
    const token = env.CLOUDFLARE_API_TOKEN;
    if (!token)
      return fail("invalid_config", "CLOUDFLARE_API_TOKEN is required", 2);
    const accountId = env.CLOUDFLARE_ACCOUNT_ID ?? "";
    if (!/^[0-9a-f]{32}$/.test(accountId))
      return fail("invalid_config", "CLOUDFLARE_ACCOUNT_ID must be 32 hex", 2);
    const databaseId = env.BILLING_DB_ID ?? "";
    if (!/^[0-9a-f]{8}-([0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(databaseId))
      return fail("invalid_config", "BILLING_DB_ID must be a uuid", 2);
    db = d1Strict({
      token,
      accountId,
      databaseId,
      fetch: deps.fetch,
    });
  }
  const perMemberRaw = Number(env.PER_MEMBER_FROM);
  const perMemberFromMs =
    env.PER_MEMBER_FROM && Number.isFinite(perMemberRaw) && perMemberRaw > 0
      ? perMemberRaw
      : undefined;
  try {
    const summary = await backfillSubscriptionPricing({
      env: envArg,
      db,
      stripeKey: env.STRIPE_SECRET_KEY ?? "",
      prices: {
        team: env.STRIPE_PRICE_TEAM || undefined,
        business: env.STRIPE_PRICE_BUSINESS || undefined,
        teamYearly: env.STRIPE_PRICE_TEAM_YEARLY || undefined,
        businessYearly: env.STRIPE_PRICE_BUSINESS_YEARLY || undefined,
        soloMonthly: env.STRIPE_PRICE_SOLO_MONTHLY || undefined,
        soloYearly: env.STRIPE_PRICE_SOLO_YEARLY || undefined,
        soloMonthlyLegacy: env.STRIPE_PRICE_SOLO_MONTHLY_LEGACY || undefined,
        soloYearlyLegacy: env.STRIPE_PRICE_SOLO_YEARLY_LEGACY || undefined,
      },
      perMemberFromMs,
      apply,
      summaryOnly,
      fetch: deps.fetch,
      now: deps.now,
      log: (s) => outLog(`backfill-subscription-pricing: ${s}`),
    });
    return summary.conflicts > 0 ? 1 : 0;
  } catch (err) {
    if (err instanceof BackfillRefused) return fail(err.category, err.message);
    if (err instanceof Refused) return fail("backfill_failed", err.message);
    return fail("backfill_failed", "failed");
  }
}

if (
  process.argv[1] &&
  realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1])
) {
  process.exit(await runBackfillCli(process.argv.slice(2), process.env));
}
