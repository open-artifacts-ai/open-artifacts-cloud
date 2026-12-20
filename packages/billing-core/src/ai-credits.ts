// Offer v2 hosted AI credit policy, allowances, model multipliers, and prepaid
// rollover pack specs (open-artifacts-cloud#1014, decision adopt_offer_v2_full
// on https://hq.open-artifacts.app/a/H4NzGjBNY5aJ1Rk4).
//
// All monetary values are exact integer micro-USD ($1.00 = 1_000_000).
// 1 user-facing AI credit = $0.005 = 5_000 micro-USD (DeepSeek v4.1 Flash 1214).

/** Integer micro-USD per 1 US dollar ($1.00 = 1_000_000 micro-USD). */
export const MICRO_USD_PER_USD = 1_000_000 as const;

/** Integer micro-USD per 1 user-facing AI credit ($0.005 = 5_000 micro-USD). */
export const MICRO_USD_PER_AI_CREDIT = 5_000 as const;

/** Canonical Offer v2 model credit multipliers (1 / 1 / 4 / 8). */
export const AI_MODEL_CREDIT_WEIGHTS = {
  deepseek: 1,
  luna: 1,
  terra: 4,
  sonnet: 8,
} as const;
export type AiModelCreditFamily = keyof typeof AI_MODEL_CREDIT_WEIGHTS;

/**
 * Default AI overage hard spend cap across all plans (in integer micro-USD).
 * Offer v2 includes default $0-overage hard spend caps on Solo, Team, and
 * Business: users only consume included credits plus explicitly purchased
 * prepaid rollover packs unless they opt in to auto-reload or raise their cap.
 */
export const OFFER_V2_DEFAULT_OVERAGE_CAP_MICRO_USD = 0 as const;

export type OfferV2PlanTier = "free" | "trial" | "solo" | "team" | "business";

export interface OfferV2PlanAllowance {
  /** Monthly included AI credits (non-rollover). */
  readonly credits: number;
  /** Exact integer micro-USD equivalent (credits * MICRO_USD_PER_AI_CREDIT). */
  readonly microUsd: number;
  /** True when the allowance scales per workspace member seat. */
  readonly perMember: boolean;
  /** Default AI overage hard spend cap in integer micro-USD ($0 = 0). */
  readonly defaultOverageCapMicroUsd: 0;
  /** True when the standard GDPR DPA is included on the tier. */
  readonly standardGdprDpa: boolean;
}

/**
 * Offer v2 monthly included AI credit allowances and trust defaults:
 * - Free / Trial: 10 cr ($0.05 = 50_000 µUSD)
 * - Solo ($5/mo, $50/yr): 200 cr ($1.00 = 1_000_000 µUSD), DPA + $0 overage cap
 * - Team ($10/member/mo, $100/yr): 400 cr / member ($2.00 = 2_000_000 µUSD), DPA + $0 overage cap
 * - Business ($25/member/mo, $250/yr): 1,000 cr / member ($5.00 = 5_000_000 µUSD), DPA + $0 overage cap
 */
export const OFFER_V2_PLAN_ALLOWANCES: Readonly<
  Record<OfferV2PlanTier, OfferV2PlanAllowance>
> = {
  free: {
    credits: 10,
    microUsd: 10 * MICRO_USD_PER_AI_CREDIT,
    perMember: false,
    defaultOverageCapMicroUsd: OFFER_V2_DEFAULT_OVERAGE_CAP_MICRO_USD,
    standardGdprDpa: false,
  },
  trial: {
    credits: 10,
    microUsd: 10 * MICRO_USD_PER_AI_CREDIT,
    perMember: false,
    defaultOverageCapMicroUsd: OFFER_V2_DEFAULT_OVERAGE_CAP_MICRO_USD,
    standardGdprDpa: false,
  },
  solo: {
    credits: 200,
    microUsd: 200 * MICRO_USD_PER_AI_CREDIT,
    perMember: false,
    defaultOverageCapMicroUsd: OFFER_V2_DEFAULT_OVERAGE_CAP_MICRO_USD,
    standardGdprDpa: true,
  },
  team: {
    credits: 400,
    microUsd: 400 * MICRO_USD_PER_AI_CREDIT,
    perMember: true,
    defaultOverageCapMicroUsd: OFFER_V2_DEFAULT_OVERAGE_CAP_MICRO_USD,
    standardGdprDpa: true,
  },
  business: {
    credits: 1_000,
    microUsd: 1_000 * MICRO_USD_PER_AI_CREDIT,
    perMember: true,
    defaultOverageCapMicroUsd: OFFER_V2_DEFAULT_OVERAGE_CAP_MICRO_USD,
    standardGdprDpa: true,
  },
} as const;

/** Active Offer v2 prepaid rollover credit pack prices in whole USD ($10 and $24). */
export type AiTopupPackUsd = 10 | 24;

/** Legacy v1 prepaid credit pack prices grandfathered for in-flight webhooks only. */
export type AiTopupLegacyPackUsd = 5 | 20;

/** Any prepaid credit pack price stored in or read from `ai_topups`. */
export type AiTopupAnyPackUsd = AiTopupPackUsd | AiTopupLegacyPackUsd;

export interface AiTopupPackSpec<
  T extends AiTopupAnyPackUsd = AiTopupAnyPackUsd,
> {
  readonly packUsd: T;
  readonly amountCents: number;
  readonly packCredits: number;
  readonly creditMicroUsd: number;
}

/**
 * Active Offer v2 prepaid rollover credit packs (+16% to +20% uncached margin):
 * - $10 -> 1,500 credits = 7_500_000 micro-USD ($7.50 face value)
 * - $24 -> 4,000 credits = 20_000_000 micro-USD ($20.00 face value)
 */
export const AI_TOPUP_PACK_SPECS: Readonly<
  Record<AiTopupPackUsd, AiTopupPackSpec<AiTopupPackUsd>>
> = {
  10: {
    packUsd: 10,
    amountCents: 1_000,
    packCredits: 1_500,
    creditMicroUsd: 1_500 * MICRO_USD_PER_AI_CREDIT,
  },
  24: {
    packUsd: 24,
    amountCents: 2_400,
    packCredits: 4_000,
    creditMicroUsd: 4_000 * MICRO_USD_PER_AI_CREDIT,
  },
} as const;

/**
 * Legacy v1 packs kept strictly for grandfathering in-flight Stripe webhooks
 * and reading historical `ai_topups` grants. New checkouts refuse these packs.
 */
export const LEGACY_AI_TOPUP_PACK_SPECS: Readonly<
  Record<AiTopupLegacyPackUsd, AiTopupPackSpec<AiTopupLegacyPackUsd>>
> = {
  5: {
    packUsd: 5,
    amountCents: 500,
    packCredits: 1_000,
    creditMicroUsd: 1_000 * MICRO_USD_PER_AI_CREDIT,
  },
  20: {
    packUsd: 20,
    amountCents: 2_000,
    packCredits: 4_000,
    creditMicroUsd: 4_000 * MICRO_USD_PER_AI_CREDIT,
  },
} as const;

/** Look up an active Offer v2 pack spec ($10 or $24); null for legacy or unknown values. */
export function aiTopupPackSpec(
  packUsd: unknown,
): AiTopupPackSpec<AiTopupPackUsd> | null {
  if (packUsd === 10 || packUsd === "10") return AI_TOPUP_PACK_SPECS[10];
  if (packUsd === 24 || packUsd === "24") return AI_TOPUP_PACK_SPECS[24];
  return null;
}

/**
 * Look up a pack spec for verified Stripe webhook fulfillment: accepts active
 * Offer v2 packs ($10 -> 1,500 cr, $24 -> 4,000 cr) and grandfathered legacy
 * v1 packs ($5 -> 1,000 cr, $20 -> 4,000 cr) so in-flight payments never drop.
 */
export function aiTopupWebhookPackSpec(
  packUsd: unknown,
): AiTopupPackSpec<AiTopupAnyPackUsd> | null {
  const v2 = aiTopupPackSpec(packUsd);
  if (v2) return v2;
  if (packUsd === 5 || packUsd === "5") return LEGACY_AI_TOPUP_PACK_SPECS[5];
  if (packUsd === 20 || packUsd === "20") return LEGACY_AI_TOPUP_PACK_SPECS[20];
  return null;
}
