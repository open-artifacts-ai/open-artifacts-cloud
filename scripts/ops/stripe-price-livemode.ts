#!/usr/bin/env node
// Prod's price check (#1568, prod bring-up; hardened in #1089): every
// configured Stripe price id must resolve under the live key with livemode
// true, active true, currency usd, exact expected unit_amount, type, and
// recurring interval/interval_count matching @oa/billing-core's canonical
// EXPECTED_PRICE_SPECS. A test-mode price, an inactive price, or a miswired
// amount/interval (e.g. a $1 legacy price in STRIPE_PRICE_SOLO_MONTHLY) fails
// closed before deploy. Names the STRIPE_PRICE_* variable, never the price
// id's answer body, and never the key.
// Read-only (GET /v1/prices/<id>; the key needs Prices: Read).
// Usage: STRIPE_SECRET_KEY STRIPE_PRICE_* node scripts/ops/stripe-price-livemode.ts prod

import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  EXPECTED_PRICE_SPECS,
  type ExpectedPriceVar,
} from "../../packages/billing-core/src/catalog.ts";

export const PRICE_VARS = [
  "STRIPE_PRICE_TEAM",
  "STRIPE_PRICE_BUSINESS",
  "STRIPE_PRICE_SOLO_MONTHLY",
  "STRIPE_PRICE_SOLO_YEARLY",
  "STRIPE_PRICE_SOLO_MONTHLY_LEGACY",
  "STRIPE_PRICE_SOLO_YEARLY_LEGACY",
  "STRIPE_PRICE_TEAM_YEARLY",
  "STRIPE_PRICE_BUSINESS_YEARLY",
  "STRIPE_PRICE_AI_TOPUP_5",
  "STRIPE_PRICE_AI_TOPUP_20",
  "STRIPE_PRICE_AI_TOPUP_10",
  "STRIPE_PRICE_AI_TOPUP_24",
] as const satisfies readonly ExpectedPriceVar[];

const PRICE = /^price_[A-Za-z0-9]{1,255}$/;

type StripePriceBody = {
  livemode?: unknown;
  active?: unknown;
  currency?: unknown;
  unit_amount?: unknown;
  type?: unknown;
  recurring?: { interval?: unknown; interval_count?: unknown } | null;
};

/**
 * One refusal per configured price that does not resolve with livemode true,
 * active true, and exact catalog currency/unit_amount/type/interval.
 */
export async function livemodeProblems(
  prices: Record<string, string | undefined>,
  key: string,
  f: typeof fetch = fetch,
): Promise<string[]> {
  const out: string[] = [];
  for (const name of PRICE_VARS) {
    const id = prices[name];
    if (!id) continue;
    if (!PRICE.test(id)) {
      out.push(`${name} is not a Stripe price id`);
      continue;
    }
    const spec = EXPECTED_PRICE_SPECS[name];
    try {
      const res = await f(`https://api.stripe.com/v1/prices/${id}`, {
        headers: { authorization: `Bearer ${key}` },
      });
      if (res.status !== 200) {
        out.push(
          res.status === 401 || res.status === 403
            ? `${name}: Stripe answered ${res.status}; the restricted key needs Read on Prices (and Products)`
            : `${name}: Stripe answered ${res.status} (not found in live mode?)`,
        );
        continue;
      }
      const body = (await res.json()) as StripePriceBody;
      if (body.livemode !== true) {
        out.push(`${name}: the price is not live mode (livemode is not true)`);
        continue;
      }
      if (body.active !== true) {
        out.push(`${name}: the price is not active (active is not true)`);
        continue;
      }
      if (
        typeof body.currency !== "string" ||
        body.currency.toLowerCase() !== spec.currency
      ) {
        out.push(`${name}: currency mismatch (expected ${spec.currency})`);
        continue;
      }
      if (body.unit_amount !== spec.unitAmountCents) {
        out.push(
          `${name}: unit_amount mismatch (expected ${spec.unitAmountCents} cents)`,
        );
        continue;
      }
      if (body.type !== spec.type) {
        out.push(`${name}: type mismatch (expected ${spec.type})`);
        continue;
      }
      if (spec.type === "recurring") {
        const rec =
          typeof body.recurring === "object" && body.recurring !== null
            ? body.recurring
            : null;
        if (rec?.interval !== spec.interval) {
          out.push(
            `${name}: recurring interval mismatch (expected ${spec.interval})`,
          );
          continue;
        }
        if (rec?.interval_count !== spec.intervalCount) {
          out.push(
            `${name}: recurring interval_count mismatch (expected ${spec.intervalCount})`,
          );
        }
      }
    } catch {
      out.push(`${name}: the price could not be read; refusing (fail closed)`);
    }
  }
  return out;
}

if (
  process.argv[1] &&
  realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1])
) {
  const fail = (msg: string, code = 1): never => {
    console.error(msg);
    process.exit(code);
  };
  if (process.argv[2] !== "prod")
    fail("usage: stripe-price-livemode.ts prod", 2);
  const key = process.env.STRIPE_SECRET_KEY ?? "";
  if (!/^rk_live_[A-Za-z0-9]{8,255}$/.test(key))
    fail("STRIPE_SECRET_KEY must be a restricted live key (rk_live_)", 2);
  const problems = await livemodeProblems(
    Object.fromEntries(PRICE_VARS.map((n) => [n, process.env[n]])),
    key,
  );
  if (problems.length) {
    for (const p of problems) console.error(p);
    fail(
      `refusing to deploy billing on prod: ${problems.length} price id(s) failed live catalog verification`,
    );
  }
  console.log(
    "billing price check: every configured price is live, active, and matches catalog amount/interval",
  );
}
