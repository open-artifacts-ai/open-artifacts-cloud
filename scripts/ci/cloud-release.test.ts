import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { FULL, FULL_BILLING, resolveTargets } from "./cloud-release.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");

describe("cloud-release.ts", () => {
  describe("resolveTargets", () => {
    const allPrices = {
      stripe_price_solo_monthly: "price_1",
      stripe_price_solo_yearly: "price_2",
      stripe_price_team: "price_3",
      stripe_price_team_yearly: "price_4",
      stripe_price_business: "price_5",
      stripe_price_business_yearly: "price_6",
    };

    it("returns FULL_BILLING when all 6 prices are valid and FULL when all are empty", () => {
      expect(resolveTargets(JSON.stringify(allPrices))).toBe(FULL_BILLING);
      expect(resolveTargets(JSON.stringify({}))).toBe(FULL);
      expect(
        resolveTargets(
          JSON.stringify({
            ...allPrices,
            stripe_price_solo_monthly: "",
            stripe_price_solo_yearly: "",
            stripe_price_team: "",
            stripe_price_team_yearly: "",
            stripe_price_business: "",
            stripe_price_business_yearly: "",
          }),
        ),
      ).toBe(FULL);
    });

    it("works against committed staging.json and prod.json", () => {
      const staging = readFileSync(
        join(root, ".github/hosted/staging.json"),
        "utf8",
      );
      const prod = readFileSync(join(root, ".github/hosted/prod.json"), "utf8");
      expect(resolveTargets(staging)).toBe(FULL_BILLING);
      expect(resolveTargets(prod)).toBe(FULL_BILLING);
    });

    it("throws on partial or malformed Stripe price ids", () => {
      expect(() =>
        resolveTargets(
          JSON.stringify({ ...allPrices, stripe_price_team_yearly: "" }),
        ),
      ).toThrow(/partly filled/);
      expect(() =>
        resolveTargets(
          JSON.stringify({ ...allPrices, stripe_price_team: "bad_123" }),
        ),
      ).toThrow(/not a Stripe price id/);
    });
  });
});
