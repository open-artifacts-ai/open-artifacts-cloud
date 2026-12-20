import { describe, expect, it } from "vitest";
import {
  AI_MODEL_CREDIT_WEIGHTS,
  AI_TOPUP_PACK_SPECS,
  aiTopupPackSpec,
  aiTopupWebhookPackSpec,
  createAiTopupCheckoutSession,
  LEGACY_AI_TOPUP_PACK_SPECS,
  MICRO_USD_PER_AI_CREDIT,
  MICRO_USD_PER_USD,
  OFFER_V2_DEFAULT_OVERAGE_CAP_MICRO_USD,
  OFFER_V2_PLAN_ALLOWANCES,
  StripeConfigError,
} from "../src/index.js";

describe("Offer v2 AI credits policy (#1014)", () => {
  it("locks canonical allowances (Free 10, Solo 200, Team 400, Business 1,000), DPA, and $0 overage caps", () => {
    expect(MICRO_USD_PER_USD).toBe(1_000_000);
    expect(MICRO_USD_PER_AI_CREDIT).toBe(5_000);
    expect(OFFER_V2_DEFAULT_OVERAGE_CAP_MICRO_USD).toBe(0);
    expect(AI_MODEL_CREDIT_WEIGHTS).toEqual({
      deepseek: 1,
      luna: 1,
      terra: 4,
      sonnet: 8,
    });
    expect(OFFER_V2_PLAN_ALLOWANCES).toEqual({
      free: {
        credits: 10,
        microUsd: 50_000,
        perMember: false,
        defaultOverageCapMicroUsd: 0,
        standardGdprDpa: false,
      },
      trial: {
        credits: 10,
        microUsd: 50_000,
        perMember: false,
        defaultOverageCapMicroUsd: 0,
        standardGdprDpa: false,
      },
      solo: {
        credits: 200,
        microUsd: 1_000_000,
        perMember: false,
        defaultOverageCapMicroUsd: 0,
        standardGdprDpa: true,
      },
      team: {
        credits: 400,
        microUsd: 2_000_000,
        perMember: true,
        defaultOverageCapMicroUsd: 0,
        standardGdprDpa: true,
      },
      business: {
        credits: 1_000,
        microUsd: 5_000_000,
        perMember: true,
        defaultOverageCapMicroUsd: 0,
        standardGdprDpa: true,
      },
    });
  });

  it("maps active Offer v2 packs ($10 / 1,500 cr and $24 / 4,000 cr) and grandfathers legacy packs on webhook only", () => {
    expect(AI_TOPUP_PACK_SPECS).toEqual({
      10: {
        packUsd: 10,
        amountCents: 1_000,
        packCredits: 1_500,
        creditMicroUsd: 7_500_000,
      },
      24: {
        packUsd: 24,
        amountCents: 2_400,
        packCredits: 4_000,
        creditMicroUsd: 20_000_000,
      },
    });
    expect(LEGACY_AI_TOPUP_PACK_SPECS).toEqual({
      5: {
        packUsd: 5,
        amountCents: 500,
        packCredits: 1_000,
        creditMicroUsd: 5_000_000,
      },
      20: {
        packUsd: 20,
        amountCents: 2_000,
        packCredits: 4_000,
        creditMicroUsd: 20_000_000,
      },
    });
    expect(aiTopupPackSpec(10)?.creditMicroUsd).toBe(7_500_000);
    expect(aiTopupPackSpec(24)?.creditMicroUsd).toBe(20_000_000);
    expect(aiTopupPackSpec(5)).toBeNull();
    expect(aiTopupPackSpec(20)).toBeNull();
    expect(aiTopupWebhookPackSpec("10")?.creditMicroUsd).toBe(7_500_000);
    expect(aiTopupWebhookPackSpec("24")?.creditMicroUsd).toBe(20_000_000);
    expect(aiTopupWebhookPackSpec("5")?.creditMicroUsd).toBe(5_000_000);
    expect(aiTopupWebhookPackSpec("20")?.creditMicroUsd).toBe(20_000_000);
    expect(aiTopupWebhookPackSpec("15")).toBeNull();
  });

  it("createAiTopupCheckoutSession refuses legacy packs and mismatched micro-USD", () => {
    const cfg = {
      secretKey: "sk_test_FAKEfakeFAKEfake0123456789",
      fetch: async () => {
        throw new Error("should not fetch");
      },
    };
    const base = {
      customerId: "cus_Test01",
      installId: "iabc123def45",
      priceId: "price_Test10",
      scopeId: "workspace",
      userId: "usr_1",
      successUrl: "https://acme.open-artifacts-staging.app/settings/plan",
      cancelUrl: "https://acme.open-artifacts-staging.app/settings/plan",
      idempotencyKey: "ai-topup-test-key-01",
    };
    expect(() =>
      createAiTopupCheckoutSession(
        {
          ...base,
          packUsd: 5 as 10,
          creditMicroUsd: 5_000_000,
        },
        cfg,
      ),
    ).toThrow(StripeConfigError);
    expect(() =>
      createAiTopupCheckoutSession(
        {
          ...base,
          packUsd: 10,
          creditMicroUsd: 10_000_000,
        },
        cfg,
      ),
    ).toThrow(StripeConfigError);
  });
});
