import { describe, expect, it } from "vitest";
import {
  AI_TOPUP_PACK_SPECS,
  BUSINESS_MONTHLY_USD,
  CHECKOUT_QUOTE_TTL_MS,
  catalogPlanPriceCents,
  EXPECTED_PRICE_SPECS,
  extractSubscriptionPriceSnapshot,
  issueAiTopupQuote,
  issueCheckoutQuote,
  LEGACY_OFFER_REVISION,
  LEGACY_TRANSITION_MS,
  MAX_CHECKOUT_QUOTE_LENGTH,
  OFFER_CATALOG_REVISION,
  OFFER_V2_PLAN_ALLOWANCES,
  SOLO_MONTHLY_USD,
  SOLO_YEARLY_USD,
  TEAM_MONTHLY_USD,
  tierFromSubscription,
  verifyAiTopupQuote,
  verifyCheckoutQuote,
} from "../src/index.js";

const SECRET = "whsec_test_quote_signing_secret_0123456789";
const NOW = Date.UTC(2026, 11, 23, 18, 0, 0);
const INSTALL = "iabc123def45";

const PRICES = {
  team: "price_teamM",
  teamYearly: "price_teamY",
  business: "price_bizM",
  businessYearly: "price_bizY",
  soloMonthly: "price_soloM",
  soloYearly: "price_soloY",
  soloMonthlyLegacy: "price_soloMLeg",
  soloYearlyLegacy: "price_soloYLeg",
};

describe("Offer v2 catalog & expected Stripe price specs (#1089)", () => {
  it("exports canonical revision, TTL, transition window, and USD constants", () => {
    expect(OFFER_CATALOG_REVISION).toBe("offer-v2-2026-12");
    expect(LEGACY_OFFER_REVISION).toBe("offer-v1-legacy");
    expect(LEGACY_TRANSITION_MS).toBe(365 * 86_400_000);
    expect(CHECKOUT_QUOTE_TTL_MS).toBe(45 * 60_000);
    expect(SOLO_MONTHLY_USD).toBe(5);
    expect(SOLO_YEARLY_USD).toBe(50);
    expect(TEAM_MONTHLY_USD).toBe(10);
    expect(BUSINESS_MONTHLY_USD).toBe(25);
    expect(catalogPlanPriceCents("solo", "month")).toBe(500);
    expect(catalogPlanPriceCents("solo", "year")).toBe(5_000);
    expect(catalogPlanPriceCents("team", "month")).toBe(1_000);
    expect(catalogPlanPriceCents("team", "year")).toBe(10_000);
    expect(catalogPlanPriceCents("business", "month")).toBe(2_500);
    expect(catalogPlanPriceCents("business", "year")).toBe(25_000);
  });

  it("pins exact unitAmountCents, currency, type, and interval for every STRIPE_PRICE_* var", () => {
    expect(EXPECTED_PRICE_SPECS.STRIPE_PRICE_SOLO_MONTHLY).toMatchObject({
      unitAmountCents: 500,
      currency: "usd",
      type: "recurring",
      interval: "month",
      intervalCount: 1,
    });
    expect(EXPECTED_PRICE_SPECS.STRIPE_PRICE_SOLO_YEARLY).toMatchObject({
      unitAmountCents: 5_000,
      currency: "usd",
      type: "recurring",
      interval: "year",
      intervalCount: 1,
    });
    expect(EXPECTED_PRICE_SPECS.STRIPE_PRICE_SOLO_MONTHLY_LEGACY).toMatchObject(
      {
        unitAmountCents: 100,
        currency: "usd",
        type: "recurring",
        interval: "month",
        intervalCount: 1,
        legacy: true,
      },
    );
    expect(EXPECTED_PRICE_SPECS.STRIPE_PRICE_SOLO_YEARLY_LEGACY).toMatchObject({
      unitAmountCents: 1_000,
      currency: "usd",
      type: "recurring",
      interval: "year",
      intervalCount: 1,
      legacy: true,
    });
    expect(EXPECTED_PRICE_SPECS.STRIPE_PRICE_AI_TOPUP_10).toMatchObject({
      unitAmountCents: 1_000,
      currency: "usd",
      type: "one_time",
      packUsd: 10,
    });
    expect(EXPECTED_PRICE_SPECS.STRIPE_PRICE_AI_TOPUP_24).toMatchObject({
      unitAmountCents: 2_400,
      currency: "usd",
      type: "one_time",
      packUsd: 24,
    });
  });

  it("keeps active legacy $1/mo and $10/yr Solo on standard 200 monthly AI credits (same_solo_allowance_200cr)", () => {
    for (const [priceId, unitAmount, interval] of [
      [PRICES.soloMonthlyLegacy, 100, "month"],
      [PRICES.soloYearlyLegacy, 1_000, "year"],
    ] as const) {
      const sub = {
        id: "sub_legacy1",
        status: "active",
        created: Math.floor(NOW / 1000) - 86_400,
        items: {
          data: [
            {
              quantity: 1,
              price: {
                id: priceId,
                unit_amount: unitAmount,
                currency: "usd",
                billing_scheme: "per_unit",
                recurring: { interval, interval_count: 1 },
              },
            },
          ],
        },
      };
      const tier = tierFromSubscription(sub, PRICES);
      expect(tier).toBe("solo");
      const allowance = OFFER_V2_PLAN_ALLOWANCES[tier as "solo"];
      expect(allowance.credits).toBe(200);
      expect(allowance.microUsd).toBe(1_000_000);
    }
  });
});

describe("bound Checkout quotes", () => {
  it("issues and verifies a compact subscription quote (<1024 chars) and enforces expiry, install, terms, and charge timing", async () => {
    const trialEndMs = NOW + 10 * 86_400_000;
    const trialEndSec = Math.floor(trialEndMs / 1000);
    const quote = await issueCheckoutQuote(
      {
        installId: INSTALL,
        plan: "solo",
        interval: "month",
        amountCents: 500,
        currency: "usd",
        basis: "flat",
        firstChargeAt: trialEndMs,
        expiresAt: NOW + CHECKOUT_QUOTE_TTL_MS,
      },
      SECRET,
    );
    expect(quote).toBeTruthy();
    expect((quote as string).length).toBeLessThan(MAX_CHECKOUT_QUOTE_LENGTH);

    const expected = {
      installId: INSTALL,
      plan: "solo" as const,
      interval: "month" as const,
      amountCents: 500,
      currency: "usd" as const,
      basis: "flat" as const,
      trialEndSec,
    };
    expect(
      await verifyCheckoutQuote(quote as string, expected, SECRET, NOW),
    ).toBe(true);
    // Crossing below 49h (trialEndSec becomes null) fails verification!
    expect(
      await verifyCheckoutQuote(
        quote as string,
        { ...expected, trialEndSec: null },
        SECRET,
        NOW,
      ),
    ).toBe(false);
    // Shifted trial_end second fails verification!
    expect(
      await verifyCheckoutQuote(
        quote as string,
        { ...expected, trialEndSec: trialEndSec + 60 },
        SECRET,
        NOW,
      ),
    ).toBe(false);
    // Expired fails!
    expect(
      await verifyCheckoutQuote(
        quote as string,
        expected,
        SECRET,
        NOW + CHECKOUT_QUOTE_TTL_MS,
      ),
    ).toBe(false);
    // Wrong install, plan, interval, amount, basis, secret, or tampered token fail!
    expect(
      await verifyCheckoutQuote(
        quote as string,
        { ...expected, installId: "izzz999yyy88" },
        SECRET,
        NOW,
      ),
    ).toBe(false);
    expect(
      await verifyCheckoutQuote(
        quote as string,
        { ...expected, interval: "year" },
        SECRET,
        NOW,
      ),
    ).toBe(false);
    expect(
      await verifyCheckoutQuote(
        quote as string,
        { ...expected, amountCents: 100 },
        SECRET,
        NOW,
      ),
    ).toBe(false);
    expect(
      await verifyCheckoutQuote(quote as string, expected, "wrong-secret", NOW),
    ).toBe(false);
    expect(await verifyCheckoutQuote(quote as string, expected, "", NOW)).toBe(
      false,
    );
    expect(
      await verifyCheckoutQuote(`${quote as string}x`, expected, SECRET, NOW),
    ).toBe(false);
  });

  it("issues and verifies bound AI top-up quotes (<1024 chars) and refuses mismatches", async () => {
    const spec = AI_TOPUP_PACK_SPECS[10];
    const quote = await issueAiTopupQuote(
      {
        installId: INSTALL,
        packUsd: 10,
        amountCents: spec.amountCents,
        currency: "usd",
        packCredits: spec.packCredits,
        creditMicroUsd: spec.creditMicroUsd,
        expiresAt: NOW + CHECKOUT_QUOTE_TTL_MS,
      },
      SECRET,
    );
    expect(quote).toBeTruthy();
    expect((quote as string).length).toBeLessThan(MAX_CHECKOUT_QUOTE_LENGTH);

    const expected = {
      installId: INSTALL,
      packUsd: 10 as const,
      amountCents: spec.amountCents,
      currency: "usd" as const,
      packCredits: spec.packCredits,
      creditMicroUsd: spec.creditMicroUsd,
    };
    expect(
      await verifyAiTopupQuote(quote as string, expected, SECRET, NOW),
    ).toBe(true);
    expect(
      await verifyAiTopupQuote(
        quote as string,
        { ...expected, packUsd: 24, amountCents: 2_400 },
        SECRET,
        NOW,
      ),
    ).toBe(false);
    expect(
      await verifyAiTopupQuote(
        quote as string,
        expected,
        SECRET,
        NOW + CHECKOUT_QUOTE_TTL_MS,
      ),
    ).toBe(false);
    expect(await verifyAiTopupQuote(quote as string, expected, "", NOW)).toBe(
      false,
    );
  });
});

describe("extractSubscriptionPriceSnapshot", () => {
  it("extracts legacy $1/mo Solo with 12-month transition window and payment method", () => {
    const createdS = Math.floor(Date.UTC(2026, 10, 1, 0, 0, 0) / 1000);
    const periodEndS = Math.floor(Date.UTC(2026, 11, 1, 0, 0, 0) / 1000);
    const snap = extractSubscriptionPriceSnapshot(
      {
        id: "sub_leg1",
        status: "active",
        created: createdS,
        current_period_end: periodEndS,
        default_payment_method: "pm_card_1",
        items: {
          data: [
            {
              quantity: 1,
              price: {
                id: PRICES.soloMonthlyLegacy,
                unit_amount: 100,
                currency: "USD",
                billing_scheme: "per_unit",
                recurring: { interval: "month", interval_count: 1 },
              },
            },
          ],
        },
      },
      PRICES,
      NOW,
      false,
    );
    expect(snap).toEqual({
      priceId: PRICES.soloMonthlyLegacy,
      unitAmountCents: 100,
      currency: "usd",
      priceInterval: "month",
      intervalCount: 1,
      priceQuantity: 1,
      pricingBasis: "flat",
      sourceSubscriptionId: "sub_leg1",
      observedAt: NOW,
      offerRevision: LEGACY_OFFER_REVISION,
      pricingLegacy: 1,
      transitionEndsAt: createdS * 1000 + LEGACY_TRANSITION_MS,
      hasPaymentMethod: 1,
      currentPeriodEnd: periodEndS * 1000,
    });
  });

  it("extracts current Offer v2 Team as per_member or per_creator with null transitionEndsAt", () => {
    const sub = {
      id: "sub_team1",
      status: "active",
      created: Math.floor(NOW / 1000),
      items: {
        data: [
          {
            quantity: 4,
            current_period_end: Math.floor((NOW + 30 * 86_400_000) / 1000),
            price: {
              id: PRICES.team,
              unit_amount: 1_000,
              currency: "usd",
              billing_scheme: "per_unit",
              recurring: { interval: "month", interval_count: 1 },
            },
          },
        ],
      },
    };
    const perMember = extractSubscriptionPriceSnapshot(sub, PRICES, NOW, true);
    expect(perMember).toMatchObject({
      unitAmountCents: 1_000,
      priceQuantity: 4,
      pricingBasis: "per_member",
      pricingLegacy: 0,
      offerRevision: OFFER_CATALOG_REVISION,
      transitionEndsAt: null,
      hasPaymentMethod: 0,
    });
    const perCreator = extractSubscriptionPriceSnapshot(
      sub,
      PRICES,
      NOW,
      false,
    );
    expect(perCreator?.pricingBasis).toBe("per_creator");
  });

  it("classifies multi-item, tiered, metered, and fractional prices as contract with null amount", () => {
    const cases = [
      {
        name: "multi-item",
        items: [
          {
            quantity: 1,
            price: {
              id: PRICES.soloMonthly,
              unit_amount: 500,
              currency: "usd",
              recurring: { interval: "month", interval_count: 1 },
            },
          },
          {
            quantity: 1,
            price: {
              id: PRICES.team,
              unit_amount: 1_000,
              currency: "usd",
              recurring: { interval: "month", interval_count: 1 },
            },
          },
        ],
      },
      {
        name: "tiered",
        items: [
          {
            quantity: 1,
            price: {
              id: "price_tiered1",
              unit_amount: null,
              currency: "usd",
              billing_scheme: "tiered",
              recurring: { interval: "month", interval_count: 1 },
            },
          },
        ],
      },
      {
        name: "metered",
        items: [
          {
            quantity: 1,
            price: {
              id: "price_metered1",
              unit_amount: 100,
              currency: "usd",
              billing_scheme: "per_unit",
              recurring: {
                interval: "month",
                interval_count: 1,
                usage_type: "metered",
              },
            },
          },
        ],
      },
      {
        name: "fractional decimal",
        items: [
          {
            quantity: 1,
            price: {
              id: "price_frac1",
              unit_amount: 12,
              unit_amount_decimal: "12.5",
              currency: "usd",
              billing_scheme: "per_unit",
              recurring: { interval: "month", interval_count: 1 },
            },
          },
        ],
      },
    ];
    for (const c of cases) {
      const snap = extractSubscriptionPriceSnapshot(
        { id: "sub_complex1", status: "active", items: { data: c.items } },
        PRICES,
        NOW,
        false,
      );
      expect(snap, c.name).toMatchObject({
        priceId: null,
        unitAmountCents: null,
        pricingBasis: "contract",
        pricingLegacy: 0,
        transitionEndsAt: null,
      });
    }
  });
});
