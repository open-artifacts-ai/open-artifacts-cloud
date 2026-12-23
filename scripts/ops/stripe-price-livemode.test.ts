import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { EXPECTED_PRICE_SPECS } from "../../packages/billing-core/src/catalog.ts";
import { livemodeProblems, PRICE_VARS } from "./stripe-price-livemode.ts";

const root = join(import.meta.dirname, "../..");
const KEY = "rk_live_NEVERAPPEAR01234";
const PRICES = {
  STRIPE_PRICE_TEAM: "price_Team1",
  STRIPE_PRICE_BUSINESS: "price_Biz1",
  STRIPE_PRICE_SOLO_MONTHLY: "price_SoloM1",
  STRIPE_PRICE_SOLO_YEARLY: "price_SoloY1",
};
const ALL_PRICES: Record<(typeof PRICE_VARS)[number], string> = {
  STRIPE_PRICE_TEAM: "price_Team1",
  STRIPE_PRICE_BUSINESS: "price_Biz1",
  STRIPE_PRICE_SOLO_MONTHLY: "price_SoloM1",
  STRIPE_PRICE_SOLO_YEARLY: "price_SoloY1",
  STRIPE_PRICE_SOLO_MONTHLY_LEGACY: "price_SoloLegM1",
  STRIPE_PRICE_SOLO_YEARLY_LEGACY: "price_SoloLegY1",
  STRIPE_PRICE_TEAM_YEARLY: "price_TeamY1",
  STRIPE_PRICE_BUSINESS_YEARLY: "price_BizY1",
  STRIPE_PRICE_AI_TOPUP_5: "price_AiTop5",
  STRIPE_PRICE_AI_TOPUP_20: "price_AiTop20",
  STRIPE_PRICE_AI_TOPUP_10: "price_AiTop10",
  STRIPE_PRICE_AI_TOPUP_24: "price_AiTop24",
};

const BY_ID: Record<string, Record<string, unknown>> = Object.fromEntries(
  PRICE_VARS.map((name) => {
    const spec = EXPECTED_PRICE_SPECS[name];
    return [
      ALL_PRICES[name],
      {
        id: ALL_PRICES[name],
        livemode: true,
        active: true,
        currency: spec.currency,
        unit_amount: spec.unitAmountCents,
        type: spec.type,
        recurring:
          spec.type === "recurring"
            ? { interval: spec.interval, interval_count: spec.intervalCount }
            : null,
      },
    ];
  }),
);

const validPrice = (id: string, over: Record<string, unknown> = {}) => ({
  ...(BY_ID[id] ?? {
    id,
    livemode: true,
    active: true,
    currency: "usd",
    unit_amount: 1000,
    type: "recurring",
    recurring: { interval: "month", interval_count: 1 },
  }),
  ...over,
});

const fake = (answer: (id: string) => Response | Promise<Response>) => {
  const seen: { url: string; auth: string | null }[] = [];
  const f = (async (url: string, init: RequestInit) => {
    seen.push({
      url,
      auth: new Headers(init.headers).get("authorization"),
    });
    return answer(url.split("/").pop() as string);
  }) as unknown as typeof fetch;
  return { f, seen };
};

describe("livemodeProblems", () => {
  it("passes when every configured price is live, active, and matches catalog amount/interval; GETs only, the key as a bearer", async () => {
    const { f, seen } = fake((id) => Response.json(validPrice(id)));
    expect(await livemodeProblems(PRICES, KEY, f)).toEqual([]);
    expect(seen.map((s) => s.url)).toEqual([
      "https://api.stripe.com/v1/prices/price_Team1",
      "https://api.stripe.com/v1/prices/price_Biz1",
      "https://api.stripe.com/v1/prices/price_SoloM1",
      "https://api.stripe.com/v1/prices/price_SoloY1",
    ]);
    for (const s of seen) expect(s.auth).toBe(`Bearer ${KEY}`);
  });

  it("accepts all 12 Offer v2 + legacy prices when Stripe matches EXPECTED_PRICE_SPECS", async () => {
    const { f, seen } = fake((id) => Response.json(validPrice(id)));
    expect(await livemodeProblems(ALL_PRICES, KEY, f)).toEqual([]);
    expect(seen).toHaveLength(12);
  });

  it("skips an unset optional price", async () => {
    const { f, seen } = fake((id) => Response.json(validPrice(id)));
    await livemodeProblems(
      {
        ...PRICES,
        STRIPE_PRICE_TEAM_YEARLY: "",
        STRIPE_PRICE_SOLO_MONTHLY_LEGACY: "",
        STRIPE_PRICE_SOLO_YEARLY_LEGACY: "",
        STRIPE_PRICE_AI_TOPUP_5: "",
        STRIPE_PRICE_AI_TOPUP_20: "",
        STRIPE_PRICE_AI_TOPUP_10: "",
        STRIPE_PRICE_AI_TOPUP_24: "",
      },
      KEY,
      f,
    );
    expect(seen).toHaveLength(4);
  });

  it("checks configured AI top-up and legacy Solo prices and refuses a test-mode one", async () => {
    const { f } = fake((id) =>
      Response.json(
        validPrice(id, {
          livemode: id !== "price_AiTop5" && id !== "price_AiTop10",
        }),
      ),
    );
    expect(
      await livemodeProblems(
        {
          ...PRICES,
          STRIPE_PRICE_SOLO_MONTHLY_LEGACY: "price_SoloLegM1",
          STRIPE_PRICE_AI_TOPUP_5: "price_AiTop5",
          STRIPE_PRICE_AI_TOPUP_20: "price_AiTop20",
          STRIPE_PRICE_AI_TOPUP_10: "price_AiTop10",
          STRIPE_PRICE_AI_TOPUP_24: "price_AiTop24",
        },
        KEY,
        f,
      ),
    ).toEqual([
      "STRIPE_PRICE_AI_TOPUP_5: the price is not live mode (livemode is not true)",
      "STRIPE_PRICE_AI_TOPUP_10: the price is not live mode (livemode is not true)",
    ]);
  });

  it("refuses a $1 legacy price accidentally wired into STRIPE_PRICE_SOLO_MONTHLY", async () => {
    const { f } = fake((id) =>
      Response.json(
        id === "price_SoloM1"
          ? validPrice(id, { unit_amount: 100 })
          : validPrice(id),
      ),
    );
    expect(await livemodeProblems(PRICES, KEY, f)).toEqual([
      "STRIPE_PRICE_SOLO_MONTHLY: unit_amount mismatch (expected 500 cents)",
    ]);
  });

  it("refuses inactive price, wrong currency, wrong interval, wrong interval_count, and wrong type", async () => {
    const cases: [string, Record<string, unknown>, string][] = [
      ["inactive", { active: false }, "not active"],
      ["wrong currency", { currency: "eur" }, "currency mismatch"],
      [
        "wrong interval",
        { recurring: { interval: "year", interval_count: 1 } },
        "recurring interval mismatch",
      ],
      [
        "wrong interval_count",
        { recurring: { interval: "month", interval_count: 3 } },
        "recurring interval_count mismatch",
      ],
      ["wrong type", { type: "one_time", recurring: null }, "type mismatch"],
    ];
    for (const [label, over, want] of cases) {
      const { f } = fake((id) => Response.json(validPrice(id, over)));
      const probs = await livemodeProblems(
        { STRIPE_PRICE_SOLO_MONTHLY: "price_SoloM1" },
        KEY,
        f,
      );
      expect(probs, label).toHaveLength(1);
      expect(probs[0], label).toContain(want);
    }
  });

  it("refuses a price that is livemode false, naming its variable", async () => {
    const { f } = fake((id) =>
      Response.json(validPrice(id, { livemode: id !== "price_Biz1" })),
    );
    expect(await livemodeProblems(PRICES, KEY, f)).toEqual([
      "STRIPE_PRICE_BUSINESS: the price is not live mode (livemode is not true)",
    ]);
  });

  it("fails closed: not found, a non-200, a missing or non-boolean livemode, a bad body, a thrown fetch", async () => {
    for (const answer of [
      () => Response.json({ error: {} }, { status: 404 }),
      () => Response.json({}, { status: 500 }),
      () => Response.json({}),
      () => Response.json({ livemode: "true" }),
      () => new Response("not json"),
      () => {
        throw new Error("network");
      },
    ]) {
      const { f } = fake(answer);
      expect(
        await livemodeProblems({ STRIPE_PRICE_TEAM: "price_Team1" }, KEY, f),
      ).toHaveLength(1);
    }
  });

  it("names the missing Prices permission on 401 and 403, and keeps 404 as not found", async () => {
    for (const status of [401, 403]) {
      const { f } = fake(() => Response.json({ error: {} }, { status }));
      expect(
        await livemodeProblems({ STRIPE_PRICE_TEAM: "price_Team1" }, KEY, f),
      ).toEqual([
        `STRIPE_PRICE_TEAM: Stripe answered ${status}; the restricted key needs Read on Prices (and Products)`,
      ]);
    }
    const { f } = fake(() => Response.json({ error: {} }, { status: 404 }));
    expect(
      (await livemodeProblems({ STRIPE_PRICE_TEAM: "price_Team1" }, KEY, f))[0],
    ).toContain("not found in live mode");
  });

  it("refuses a malformed price id without a call", async () => {
    const { f, seen } = fake((id) => Response.json(validPrice(id)));
    expect(
      await livemodeProblems({ STRIPE_PRICE_TEAM: "prod_1" }, KEY, f),
    ).toEqual(["STRIPE_PRICE_TEAM is not a Stripe price id"]);
    expect(seen).toEqual([]);
  });

  it("never prints the key or an answer body", async () => {
    const { f } = fake(() =>
      Response.json({ livemode: false, secret: "NEVERAPPEARbody" }),
    );
    const p = (await livemodeProblems(PRICES, KEY, f)).join("\n");
    expect(p).not.toContain(KEY);
    expect(p).not.toContain("NEVERAPPEARbody");
  });
});

describe("the script", () => {
  it("refuses before any call: not prod, a test key, sk_live_, or no key", () => {
    const exec = (arg: string, key: string) =>
      spawnSync(
        "node",
        [
          "--experimental-strip-types",
          "--no-warnings",
          join(root, "scripts/ops/stripe-price-livemode.ts"),
          arg,
        ],
        {
          env: {
            PATH: process.env.PATH ?? "",
            STRIPE_SECRET_KEY: key,
            ...PRICES,
          },
          encoding: "utf8",
        },
      );
    expect(exec("staging", KEY).status).toBe(2);
    for (const key of [
      "",
      "sk_test_abcdefgh1234",
      "rk_test_abcdefgh1234",
      "sk_live_abcdefgh1234",
    ]) {
      const r = exec("prod", key);
      expect(r.status, key).toBe(2);
      if (key) expect(r.stdout + r.stderr).not.toContain(key);
    }
  });
});
