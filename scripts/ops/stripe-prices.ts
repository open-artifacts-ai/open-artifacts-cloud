#!/usr/bin/env node
// Staging only: makes the staging Stripe prices, idempotently.
//   oa_team_yearly      $100 per creator per year (10000 cents)
//   oa_business_yearly  $250 per creator per year (25000 cents)
// When STRIPE_PRICE_SOLO_MONTHLY is set (as staging-stripe-prices.yml always
// loads via hosted-constants.sh), also ensures Offer v2 (#1014) staging prices:
//   oa_solo_monthly_v2  $5 per month (500 cents, on Solo product)
//   oa_solo_yearly_v2   $50 per year (5000 cents, on Solo product)
//   oa_ai_topup_10      $10 one-time prepaid pack (1000 cents, 1,500 cr / 7_500_000 µUSD)
//   oa_ai_topup_24      $24 one-time prepaid pack (2400 cents, 4,000 cr / 20_000_000 µUSD)
// Each is found by lookup_key and created only if missing. Runs only in CI
// (.github/workflows/staging-stripe-prices.yml); the key never touches a laptop.
// Test-mode keys only (the same guard as staging-solo-clock.ts).
//
// Env: STRIPE_SECRET_KEY (test key only), STRIPE_PRICE_TEAM,
// STRIPE_PRICE_BUSINESS, optional STRIPE_PRICE_SOLO_MONTHLY,
// optional STRIPE_PRICE_AI_TOPUP_5 (to reuse its product for Offer v2 packs),
// DRY_RUN (1 = look, never create). Prints the price ids as VAR=... lines;
// never prints the key.
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Refused, stripeClient } from "./staging-solo-clock.ts";

export { Refused };

type Obj = Record<string, unknown>;

export interface Plan {
  lookupKey: string;
  name: string;
  /** The env var holding the existing price whose product this shares. */
  monthlyEnv: string;
  /** The env var name this id loads as. */
  out: string;
  cents: number;
  interval?: "month" | "year";
}

export interface OneTimePack {
  lookupKey: string;
  name: string;
  out: string;
  cents: number;
  packUsd: 10 | 24;
  packCredits: 1500 | 4000;
  creditMicroUsd: 7_500_000 | 20_000_000;
}

export const PLANS: Plan[] = [
  {
    lookupKey: "oa_team_yearly",
    name: "Team (yearly, per creator)",
    monthlyEnv: "STRIPE_PRICE_TEAM",
    out: "STRIPE_PRICE_TEAM_YEARLY",
    cents: 10000,
    interval: "year",
  },
  {
    lookupKey: "oa_business_yearly",
    name: "Business (yearly, per creator)",
    monthlyEnv: "STRIPE_PRICE_BUSINESS",
    out: "STRIPE_PRICE_BUSINESS_YEARLY",
    cents: 25000,
    interval: "year",
  },
];

export const OFFER_V2_PLANS: Plan[] = [
  {
    lookupKey: "oa_solo_monthly_v2",
    name: "Solo (monthly, Offer v2)",
    monthlyEnv: "STRIPE_PRICE_SOLO_MONTHLY",
    out: "STRIPE_PRICE_SOLO_MONTHLY",
    cents: 500,
    interval: "month",
  },
  {
    lookupKey: "oa_solo_yearly_v2",
    name: "Solo (yearly, Offer v2)",
    monthlyEnv: "STRIPE_PRICE_SOLO_MONTHLY",
    out: "STRIPE_PRICE_SOLO_YEARLY",
    cents: 5000,
    interval: "year",
  },
];

export const OFFER_V2_PACKS: OneTimePack[] = [
  {
    lookupKey: "oa_ai_topup_10",
    name: "Hosted AI Credits: 1,500 cr ($10, Offer v2)",
    out: "STRIPE_PRICE_AI_TOPUP_10",
    cents: 1000,
    packUsd: 10,
    packCredits: 1500,
    creditMicroUsd: 7_500_000,
  },
  {
    lookupKey: "oa_ai_topup_24",
    name: "Hosted AI Credits: 4,000 cr ($24, Offer v2)",
    out: "STRIPE_PRICE_AI_TOPUP_24",
    cents: 2400,
    packUsd: 24,
    packCredits: 4000,
    creditMicroUsd: 20_000_000,
  },
];

const PRICE = /^price_[A-Za-z0-9]{1,255}$/;

export interface Io {
  fetch: typeof fetch;
  log: (s: string) => void;
}

const idOf = (v: unknown): string =>
  typeof v === "string"
    ? v
    : typeof (v as Obj | null)?.id === "string"
      ? String((v as Obj).id)
      : "";

async function ensureRecurring(
  stripe: ReturnType<typeof stripeClient>,
  p: Plan,
  env: Record<string, string | undefined>,
  dry: boolean,
  io: Io,
  ids: Record<string, string>,
): Promise<void> {
  const interval = p.interval ?? "year";
  const monthly = env[p.monthlyEnv] ?? "";
  if (!PRICE.test(monthly))
    throw new Refused(`${p.monthlyEnv} is not a Stripe price id`);
  const mp = await stripe("GET", `/v1/prices/${monthly}`);
  const product = idOf(mp.product);
  if (!product) throw new Refused(`no product on ${p.monthlyEnv}`);
  const tax = String(mp.tax_behavior ?? "unspecified");
  const found = await stripe(
    "GET",
    `/v1/prices?lookup_keys[]=${p.lookupKey}&active=true&limit=1`,
  );
  const hit = (found.data as Obj[] | undefined)?.[0];
  if (hit) {
    const rec = hit.recurring as Obj | undefined;
    const bad = [
      hit.unit_amount === p.cents || "amount",
      hit.currency === "usd" || "currency",
      rec?.interval === interval || "interval",
      rec?.interval_count === 1 || "interval_count",
      rec?.usage_type === "licensed" || "usage_type",
      hit.billing_scheme === "per_unit" || "billing_scheme",
      idOf(hit.product) === product || "product",
      String(hit.tax_behavior ?? "unspecified") === tax || "tax_behavior",
    ].filter((x) => x !== true);
    if (bad.length)
      throw new Refused(
        `${p.lookupKey} exists but differs (${bad.join(", ")}): expected $${p.cents / 100}/${interval}, licensed, per unit, on the ${p.monthlyEnv} product with its tax behavior; fix it in Stripe`,
      );
    ids[p.out] = idOf(hit.id);
    io.log(`${p.out}=${ids[p.out]} (found)`);
    return;
  }
  if (dry) {
    io.log(
      `${p.out} would be created: ${p.cents} usd/${interval} on ${product} (dry run)`,
    );
    return;
  }
  const made = await stripe("POST", "/v1/prices", {
    currency: "usd",
    unit_amount: String(p.cents),
    "recurring[interval]": interval,
    product,
    lookup_key: p.lookupKey,
    nickname: p.name,
    ...(tax === "inclusive" || tax === "exclusive"
      ? { tax_behavior: tax }
      : {}),
  });
  ids[p.out] = idOf(made.id);
  if (!ids[p.out]) throw new Refused("no id in the created price");
  io.log(`${p.out}=${ids[p.out]} (created)`);
}

async function ensureOneTimePack(
  stripe: ReturnType<typeof stripeClient>,
  p: OneTimePack,
  sharedProduct: string,
  dry: boolean,
  io: Io,
  ids: Record<string, string>,
): Promise<void> {
  const found = await stripe(
    "GET",
    `/v1/prices?lookup_keys[]=${p.lookupKey}&active=true&limit=1`,
  );
  const hit = (found.data as Obj[] | undefined)?.[0];
  if (hit) {
    const meta = (hit.metadata ?? {}) as Obj;
    const bad = [
      hit.unit_amount === p.cents || "amount",
      hit.currency === "usd" || "currency",
      hit.recurring === undefined || hit.recurring === null || "recurring",
      hit.type === undefined || hit.type === "one_time" || "type",
      hit.billing_scheme === "per_unit" || "billing_scheme",
      meta.kind === undefined || meta.kind === "ai_topup" || "kind",
      meta.pack_usd === undefined ||
        meta.pack_usd === String(p.packUsd) ||
        "pack_usd",
      meta.pack_credits === undefined ||
        meta.pack_credits === String(p.packCredits) ||
        "pack_credits",
      meta.credit_micro_usd === undefined ||
        meta.credit_micro_usd === String(p.creditMicroUsd) ||
        "credit_micro_usd",
    ].filter((x) => x !== true);
    if (bad.length)
      throw new Refused(
        `${p.lookupKey} exists but differs (${bad.join(", ")}): expected $${p.cents / 100} one-time (${p.packCredits} cr / ${p.creditMicroUsd} micro-USD); fix it in Stripe`,
      );
    ids[p.out] = idOf(hit.id);
    io.log(`${p.out}=${ids[p.out]} (found)`);
    return;
  }
  if (dry) {
    io.log(
      `${p.out} would be created: ${p.cents} usd one-time (${p.packCredits} cr, ${p.creditMicroUsd} micro-USD) (dry run)`,
    );
    return;
  }
  const made = await stripe("POST", "/v1/prices", {
    currency: "usd",
    unit_amount: String(p.cents),
    lookup_key: p.lookupKey,
    nickname: p.name,
    "metadata[kind]": "ai_topup",
    "metadata[pack_usd]": String(p.packUsd),
    "metadata[pack_credits]": String(p.packCredits),
    "metadata[credit_micro_usd]": String(p.creditMicroUsd),
    ...(sharedProduct
      ? { product: sharedProduct }
      : { "product_data[name]": p.name }),
  });
  ids[p.out] = idOf(made.id);
  if (!ids[p.out]) throw new Refused("no id in the created price");
  io.log(`${p.out}=${ids[p.out]} (created)`);
}

export async function run(
  env: Record<string, string | undefined>,
  io: Io,
): Promise<Record<string, string>> {
  const stripe = stripeClient(env.STRIPE_SECRET_KEY ?? "", io.fetch);
  const dry = env.DRY_RUN === "1";
  const ids: Record<string, string> = {};
  for (const p of PLANS) {
    await ensureRecurring(stripe, p, env, dry, io, ids);
  }
  if (env.STRIPE_PRICE_SOLO_MONTHLY) {
    for (const p of OFFER_V2_PLANS) {
      await ensureRecurring(stripe, p, env, dry, io, ids);
    }
    let sharedProduct = "";
    const legacyPack = env.STRIPE_PRICE_AI_TOPUP_5 ?? "";
    if (legacyPack) {
      if (!PRICE.test(legacyPack))
        throw new Refused("STRIPE_PRICE_AI_TOPUP_5 is not a Stripe price id");
      const lp = await stripe("GET", `/v1/prices/${legacyPack}`);
      sharedProduct = idOf(lp.product);
      if (!sharedProduct)
        throw new Refused("no product on STRIPE_PRICE_AI_TOPUP_5");
    }
    for (const p of OFFER_V2_PACKS) {
      await ensureOneTimePack(stripe, p, sharedProduct, dry, io, ids);
    }
  }
  return ids;
}

const self = fileURLToPath(import.meta.url);
if (process.argv[1] && realpathSync(process.argv[1]) === self) {
  run(process.env, { fetch, log: (s) => console.log(s) }).catch((e) => {
    console.error(e instanceof Refused ? e.message : "stripe-prices failed");
    process.exit(1);
  });
}
