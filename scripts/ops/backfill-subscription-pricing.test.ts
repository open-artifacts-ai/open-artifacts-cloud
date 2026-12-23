import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { describe, expect, it } from "vitest";
import {
  LEGACY_OFFER_REVISION,
  LEGACY_TRANSITION_MS,
  OFFER_CATALOG_REVISION,
} from "../../packages/billing-core/src/catalog.ts";
import {
  assertStripeKeyForEnv,
  backfillSubscriptionPricing,
  Refused,
} from "./backfill-subscription-pricing.ts";
import { loadMigrations } from "./platform-db.ts";

const root = join(import.meta.dirname, "../..");
const DIR = join(root, "apps/billing/migrations");
const LOCK = join(root, "apps/billing/migration-lock.json");
const TEST_KEY = "sk_test_notareal0123";
const LIVE_KEY = "rk_live_notareal0123";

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

function makeDb() {
  const sqlite = new DatabaseSync(":memory:");
  for (const m of loadMigrations(DIR, LOCK)) sqlite.exec(m.sql);
  const writes: string[] = [];
  const db = {
    all: async (sql: string, params?: SQLInputValue[]) => {
      if (!/^\s*SELECT\b/i.test(sql)) writes.push(sql);
      return sqlite.prepare(sql).all(...(params ?? []));
    },
    exec: async (sql: string) => {
      writes.push(sql);
      sqlite.exec(sql);
    },
  };
  return { sqlite, db, writes };
}

describe("assertStripeKeyForEnv", () => {
  it("enforces test keys for staging and rk_live_ only for prod", () => {
    expect(() => assertStripeKeyForEnv("staging", TEST_KEY)).not.toThrow();
    expect(() =>
      assertStripeKeyForEnv("staging", "rk_test_notareal0123"),
    ).not.toThrow();
    expect(() => assertStripeKeyForEnv("staging", LIVE_KEY)).toThrow(Refused);
    expect(() => assertStripeKeyForEnv("prod", LIVE_KEY)).not.toThrow();
    expect(() => assertStripeKeyForEnv("prod", "sk_live_notareal0123")).toThrow(
      Refused,
    );
    expect(() => assertStripeKeyForEnv("prod", TEST_KEY)).toThrow(Refused);
  });
});

describe("backfillSubscriptionPricing", () => {
  it("dry-run by default reads Stripe and writes ZERO SQL updates", async () => {
    const { sqlite, db, writes } = makeDb();
    sqlite
      .prepare(
        "INSERT INTO tiers (install_id, tier, status, stripe_customer_id, stripe_subscription_id, solo_checked_out, version, updated_at) VALUES (?1, 'solo', 'active', 'cus_1', 'sub_leg1', 1, 2, 0)",
      )
      .run("iabc123def45");
    const logs: string[] = [];
    const createdS = 1_760_000_000;
    const f = (async () =>
      Response.json({
        id: "sub_leg1",
        status: "active",
        livemode: false,
        created: createdS,
        current_period_end: createdS + 30 * 86_400,
        default_payment_method: "pm_1",
        items: {
          data: [
            {
              quantity: 1,
              price: {
                id: PRICES.soloMonthlyLegacy,
                unit_amount: 100,
                currency: "usd",
                billing_scheme: "per_unit",
                recurring: { interval: "month", interval_count: 1 },
              },
            },
          ],
        },
      })) as unknown as typeof fetch;

    const summary = await backfillSubscriptionPricing({
      env: "staging",
      db,
      stripeKey: TEST_KEY,
      prices: PRICES,
      apply: false,
      fetch: f,
      now: () => 1_765_000_000_000,
      log: (m) => logs.push(m),
    });

    expect(summary).toEqual({
      scanned: 1,
      eligible: 1,
      updated: 0,
      conflicts: 0,
      conflictInstallIds: [],
      skippedMissing: 0,
      skippedTerminal: 0,
      skippedNoSnapshot: 0,
      apply: false,
    });
    expect(writes).toEqual([]);
    const row = sqlite
      .prepare("SELECT * FROM tiers WHERE install_id = 'iabc123def45'")
      .get() as Record<string, unknown>;
    expect(row.unit_amount_cents).toBeNull();
    expect(logs.join("\n")).toContain("[dry-run]");
    expect(logs.join("\n")).not.toContain(TEST_KEY);
  });

  it("with --apply updates ONLY 0014 snapshot columns idempotently, preserves tier/status and existing transition_ends_at, and skips 404/terminal rows", async () => {
    const { sqlite, db } = makeDb();
    const insert = sqlite.prepare(
      "INSERT INTO tiers (install_id, tier, status, stripe_customer_id, stripe_subscription_id, solo_checked_out, transition_ends_at, version, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 5, 100)",
    );
    const existingTransition = 1_800_000_000_000;
    insert.run(
      "i11111111111",
      "solo",
      "active",
      "cus_1",
      "sub_leg1",
      1,
      existingTransition,
    );
    insert.run(
      "i22222222222",
      "team",
      "active",
      "cus_2",
      "sub_team1",
      null,
      null,
    );
    insert.run(
      "i33333333333",
      "solo",
      "lapsed",
      "cus_3",
      "sub_gone",
      null,
      null,
    );
    insert.run(
      "i44444444444",
      "solo",
      "lapsed",
      "cus_4",
      "sub_canceled",
      null,
      null,
    );
    insert.run(
      "i55555555555",
      "solo",
      "active",
      "cus_5",
      "sub_leg2",
      null,
      null,
    );

    const createdS = 1_760_000_000;
    const subs: Record<string, Record<string, unknown>> = {
      sub_leg1: {
        id: "sub_leg1",
        status: "active",
        livemode: true,
        created: createdS,
        current_period_end: createdS + 30 * 86_400,
        default_payment_method: "pm_1",
        items: {
          data: [
            {
              quantity: 1,
              price: {
                id: PRICES.soloMonthlyLegacy,
                unit_amount: 100,
                currency: "usd",
                billing_scheme: "per_unit",
                recurring: { interval: "month", interval_count: 1 },
              },
            },
          ],
        },
      },
      sub_team1: {
        id: "sub_team1",
        status: "active",
        livemode: true,
        created: createdS + 10_000,
        current_period_end: createdS + 30 * 86_400,
        default_payment_method: "pm_2",
        items: {
          data: [
            {
              quantity: 3,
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
      },
      sub_canceled: {
        id: "sub_canceled",
        status: "canceled",
        livemode: true,
        created: createdS,
        items: { data: [] },
      },
      sub_leg2: {
        id: "sub_leg2",
        status: "trialing",
        livemode: true,
        created: createdS,
        trial_end: createdS + 30 * 86_400,
        default_payment_method: null,
        items: {
          data: [
            {
              quantity: 1,
              price: {
                id: PRICES.soloYearlyLegacy,
                unit_amount: 1_000,
                currency: "usd",
                billing_scheme: "per_unit",
                recurring: { interval: "year", interval_count: 1 },
              },
            },
          ],
        },
      },
    };
    const f = (async (url: string) => {
      const id = new URL(url).pathname.split("/").pop() as string;
      if (!subs[id]) return Response.json({ error: {} }, { status: 404 });
      return Response.json(subs[id]);
    }) as unknown as typeof fetch;

    const nowMs = 1_765_000_000_000;
    const summary = await backfillSubscriptionPricing({
      env: "prod",
      db,
      stripeKey: LIVE_KEY,
      prices: PRICES,
      perMemberFromMs: (createdS + 5_000) * 1000,
      apply: true,
      fetch: f,
      now: () => nowMs,
    });

    expect(summary).toEqual({
      scanned: 5,
      eligible: 3,
      updated: 3,
      conflicts: 0,
      conflictInstallIds: [],
      skippedMissing: 1,
      skippedTerminal: 1,
      skippedNoSnapshot: 0,
      apply: true,
    });

    const r1 = sqlite
      .prepare("SELECT * FROM tiers WHERE install_id = 'i11111111111'")
      .get() as Record<string, unknown>;
    expect(r1).toMatchObject({
      tier: "solo",
      status: "active",
      version: 5,
      price_id: PRICES.soloMonthlyLegacy,
      unit_amount_cents: 100,
      currency: "usd",
      price_interval: "month",
      pricing_basis: "flat",
      pricing_legacy: 1,
      offer_revision: LEGACY_OFFER_REVISION,
      transition_ends_at: existingTransition,
      has_payment_method: 1,
      price_observed_at: nowMs,
    });

    const r2 = sqlite
      .prepare("SELECT * FROM tiers WHERE install_id = 'i22222222222'")
      .get() as Record<string, unknown>;
    expect(r2).toMatchObject({
      tier: "team",
      status: "active",
      version: 5,
      price_id: PRICES.team,
      unit_amount_cents: 1_000,
      price_quantity: 3,
      pricing_basis: "per_member",
      pricing_legacy: 0,
      offer_revision: OFFER_CATALOG_REVISION,
      transition_ends_at: null,
      has_payment_method: 1,
    });

    const r5 = sqlite
      .prepare("SELECT * FROM tiers WHERE install_id = 'i55555555555'")
      .get() as Record<string, unknown>;
    expect(r5).toMatchObject({
      unit_amount_cents: 1_000,
      price_interval: "year",
      pricing_legacy: 1,
      transition_ends_at: createdS * 1000 + LEGACY_TRANSITION_MS,
      has_payment_method: 0,
    });

    // Running --apply a second time is idempotent.
    const second = await backfillSubscriptionPricing({
      env: "prod",
      db,
      stripeKey: LIVE_KEY,
      prices: PRICES,
      perMemberFromMs: (createdS + 5_000) * 1000,
      apply: true,
      fetch: f,
      now: () => nowMs + 60_000,
    });
    expect(second.updated).toBe(3);
    const r1After = sqlite
      .prepare(
        "SELECT transition_ends_at FROM tiers WHERE install_id = 'i11111111111'",
      )
      .get() as { transition_ends_at: number };
    expect(r1After.transition_ends_at).toBe(existingTransition);
  });

  it("refuses mode mismatch between Stripe subscription livemode and env", async () => {
    const { sqlite, db } = makeDb();
    sqlite
      .prepare(
        "INSERT INTO tiers (install_id, tier, status, stripe_customer_id, stripe_subscription_id, version, updated_at) VALUES ('iabc123def45', 'solo', 'active', 'cus_1', 'sub_wrong', 1, 0)",
      )
      .run();
    const f = (async () =>
      Response.json({
        id: "sub_wrong",
        status: "active",
        livemode: false,
        items: { data: [] },
      })) as unknown as typeof fetch;
    await expect(
      backfillSubscriptionPricing({
        env: "prod",
        db,
        stripeKey: LIVE_KEY,
        prices: PRICES,
        apply: false,
        fetch: f,
      }),
    ).rejects.toThrow(/livemode=false/);
  });

  it("CLI refuses bad args and sk_live_ before any network call", () => {
    const exec = (args: string[], key: string) =>
      spawnSync(
        "node",
        [
          "--experimental-strip-types",
          "--no-warnings",
          join(root, "scripts/ops/backfill-subscription-pricing.ts"),
          ...args,
        ],
        {
          env: {
            PATH: process.env.PATH ?? "",
            STRIPE_SECRET_KEY: key,
            CLOUDFLARE_API_TOKEN: "tok",
            CLOUDFLARE_ACCOUNT_ID: "26ac346086d4405f7a976d48747a2a75",
            BILLING_DB_ID: "6ca9103e-507e-4541-b3bb-2485e699512b",
          },
          encoding: "utf8",
        },
      );
    expect(exec(["dev"], TEST_KEY).status).toBe(2);
    expect(exec(["staging", "--unknown"], TEST_KEY).status).toBe(2);
    const badProd = exec(["prod"], "sk_live_notareal9999");
    expect(badProd.status).toBe(1);
    expect(badProd.stdout + badProd.stderr).not.toContain("sk_live_notareal");
  });

  it("expands customer on Stripe read and reconciles customer-level default_payment_method when subscription overrides are null", async () => {
    const { sqlite, db } = makeDb();
    sqlite
      .prepare(
        "INSERT INTO tiers (install_id, tier, status, stripe_customer_id, stripe_subscription_id, version, updated_at) VALUES ('i11111111111', 'solo', 'active', 'cus_cust1', 'sub_custpm1', 2, 10)",
      )
      .run();
    const seenUrls: string[] = [];
    const createdS = 1_760_000_000;
    const f = (async (url: string) => {
      seenUrls.push(url);
      return Response.json({
        id: "sub_custpm1",
        status: "trialing",
        livemode: false,
        created: createdS,
        trial_end: createdS + 30 * 86_400,
        default_payment_method: null,
        default_source: null,
        customer: {
          id: "cus_cust1",
          object: "customer",
          invoice_settings: { default_payment_method: "pm_123" },
          default_source: null,
        },
        items: {
          data: [
            {
              quantity: 1,
              price: {
                id: PRICES.soloMonthlyLegacy,
                unit_amount: 100,
                currency: "usd",
                billing_scheme: "per_unit",
                recurring: { interval: "month", interval_count: 1 },
              },
            },
          ],
        },
      });
    }) as unknown as typeof fetch;

    const summary = await backfillSubscriptionPricing({
      env: "staging",
      db,
      stripeKey: TEST_KEY,
      prices: PRICES,
      apply: true,
      fetch: f,
      now: () => 1_765_000_000_000,
    });
    expect(seenUrls).toHaveLength(1);
    expect(
      new URL(seenUrls[0] as string).searchParams.getAll("expand[]"),
    ).toEqual(["customer"]);
    expect(summary).toMatchObject({ updated: 1, conflicts: 0 });
    const row = sqlite
      .prepare("SELECT * FROM tiers WHERE install_id = 'i11111111111'")
      .get() as Record<string, unknown>;
    expect(row).toMatchObject({
      sub_has_payment_method: 0,
      customer_has_payment_method: 1,
      has_payment_method: 1,
      pricing_legacy: 1,
    });
  });

  it("optimistic CAS refuses concurrent version/has_payment_method update during Stripe read and reports updated: 0, conflicts: 1", async () => {
    const { sqlite, db } = makeDb();
    sqlite
      .prepare(
        "INSERT INTO tiers (install_id, tier, status, stripe_customer_id, stripe_subscription_id, has_payment_method, version, updated_at) VALUES ('i11111111111', 'solo', 'active', 'cus_cas1', 'sub_cas1', 0, 2, 10)",
      )
      .run();
    const createdS = 1_760_000_000;
    const f = (async () => {
      // Concurrent webhook advances row version 2 -> 3 with newer has_payment_method = 1!
      sqlite
        .prepare(
          "UPDATE tiers SET version = 3, has_payment_method = 1, customer_has_payment_method = 1 WHERE install_id = 'i11111111111'",
        )
        .run();
      return Response.json({
        id: "sub_cas1",
        status: "trialing",
        livemode: false,
        created: createdS,
        default_payment_method: null,
        default_source: null,
        customer: {
          id: "cus_cas1",
          object: "customer",
          invoice_settings: { default_payment_method: null },
          default_source: null,
        },
        items: {
          data: [
            {
              quantity: 1,
              price: {
                id: PRICES.soloMonthlyLegacy,
                unit_amount: 100,
                currency: "usd",
                billing_scheme: "per_unit",
                recurring: { interval: "month", interval_count: 1 },
              },
            },
          ],
        },
      });
    }) as unknown as typeof fetch;

    const summary = await backfillSubscriptionPricing({
      env: "staging",
      db,
      stripeKey: TEST_KEY,
      prices: PRICES,
      apply: true,
      fetch: f,
    });
    expect(summary).toMatchObject({
      scanned: 1,
      eligible: 1,
      updated: 0,
      conflicts: 1,
      conflictInstallIds: ["i11111111111"],
    });
    const row = sqlite
      .prepare("SELECT * FROM tiers WHERE install_id = 'i11111111111'")
      .get() as Record<string, unknown>;
    expect(row).toMatchObject({
      version: 3,
      has_payment_method: 1,
      customer_has_payment_method: 1,
      unit_amount_cents: null,
    });
  });

  it("optimistic CAS refuses concurrent stripe_subscription_id change during Stripe read and reports updated: 0, conflicts: 1", async () => {
    const { sqlite, db } = makeDb();
    sqlite
      .prepare(
        "INSERT INTO tiers (install_id, tier, status, stripe_customer_id, stripe_subscription_id, version, updated_at) VALUES ('i22222222222', 'solo', 'active', 'cus_cas2', 'sub_old1', 2, 10)",
      )
      .run();
    const createdS = 1_760_000_000;
    const f = (async () => {
      // Concurrent Checkout replaces stripe_subscription_id during Stripe read!
      sqlite
        .prepare(
          "UPDATE tiers SET stripe_subscription_id = 'sub_new2' WHERE install_id = 'i22222222222'",
        )
        .run();
      return Response.json({
        id: "sub_old1",
        status: "active",
        livemode: false,
        created: createdS,
        default_payment_method: "pm_1",
        items: {
          data: [
            {
              quantity: 1,
              price: {
                id: PRICES.soloMonthlyLegacy,
                unit_amount: 100,
                currency: "usd",
                billing_scheme: "per_unit",
                recurring: { interval: "month", interval_count: 1 },
              },
            },
          ],
        },
      });
    }) as unknown as typeof fetch;

    const summary = await backfillSubscriptionPricing({
      env: "staging",
      db,
      stripeKey: TEST_KEY,
      prices: PRICES,
      apply: true,
      fetch: f,
    });
    expect(summary).toMatchObject({
      scanned: 1,
      eligible: 1,
      updated: 0,
      conflicts: 1,
      conflictInstallIds: ["i22222222222"],
    });
    const row = sqlite
      .prepare("SELECT * FROM tiers WHERE install_id = 'i22222222222'")
      .get() as Record<string, unknown>;
    expect(row).toMatchObject({
      stripe_subscription_id: "sub_new2",
      unit_amount_cents: null,
    });
  });

  it("refuses empty, partial, or colliding catalog price maps before any Stripe calls or DB writes", async () => {
    const { sqlite, db, writes } = makeDb();
    sqlite
      .prepare(
        "INSERT INTO tiers (install_id, tier, status, stripe_customer_id, stripe_subscription_id, pricing_legacy, version, updated_at) VALUES ('i33333333333', 'solo', 'active', 'cus_cat1', 'sub_cat1', 1, 1, 0)",
      )
      .run();
    let fetchCalled = false;
    const f = (async () => {
      fetchCalled = true;
      return Response.json({});
    }) as unknown as typeof fetch;

    // Empty price map
    await expect(
      backfillSubscriptionPricing({
        env: "staging",
        db,
        stripeKey: TEST_KEY,
        prices: {},
        apply: true,
        fetch: f,
      }),
    ).rejects.toThrow(Refused);

    // Partial price map (missing soloMonthlyLegacy)
    const { soloMonthlyLegacy: _omitted, ...partial } = PRICES;
    await expect(
      backfillSubscriptionPricing({
        env: "staging",
        db,
        stripeKey: TEST_KEY,
        prices: partial,
        apply: true,
        fetch: f,
      }),
    ).rejects.toThrow(Refused);

    // Colliding legacy/current price IDs
    await expect(
      backfillSubscriptionPricing({
        env: "staging",
        db,
        stripeKey: TEST_KEY,
        prices: { ...PRICES, soloMonthlyLegacy: PRICES.soloMonthly },
        apply: true,
        fetch: f,
      }),
    ).rejects.toThrow(Refused);

    expect(fetchCalled).toBe(false);
    expect(writes).toEqual([]);
    const row = sqlite
      .prepare(
        "SELECT pricing_legacy FROM tiers WHERE install_id = 'i33333333333'",
      )
      .get() as { pricing_legacy: number };
    expect(row.pricing_legacy).toBe(1);
  });

  it("writes last_customer_event_created from authoritative ?expand[]=customer read and guards it in CAS WHERE", async () => {
    const { sqlite, db } = makeDb();
    sqlite
      .prepare(
        "INSERT INTO tiers (install_id, tier, status, stripe_customer_id, stripe_subscription_id, version, updated_at) VALUES ('i44444444444', 'solo', 'active', 'cus_ts1', 'sub_ts1', 1, 0)",
      )
      .run();
    const observedMs = 1_800_000_050_500;
    const expectedSec = Math.floor(observedMs / 1000);
    const f = (async () =>
      Response.json({
        id: "sub_ts1",
        status: "active",
        livemode: false,
        created: expectedSec - 100,
        current_period_end: expectedSec + 86_400,
        default_payment_method: null,
        customer: {
          id: "cus_ts1",
          object: "customer",
          invoice_settings: { default_payment_method: "pm_cust_ts1" },
          default_source: null,
        },
        items: {
          data: [
            {
              quantity: 1,
              price: {
                id: PRICES.soloMonthlyLegacy,
                unit_amount: 100,
                currency: "usd",
                billing_scheme: "per_unit",
                recurring: { interval: "month", interval_count: 1 },
              },
            },
          ],
        },
      })) as unknown as typeof fetch;

    const first = await backfillSubscriptionPricing({
      env: "staging",
      db,
      stripeKey: TEST_KEY,
      prices: PRICES,
      apply: true,
      fetch: f,
      now: () => observedMs,
    });
    expect(first).toMatchObject({ updated: 1, conflicts: 0 });
    expect(
      sqlite
        .prepare(
          "SELECT sub_has_payment_method, customer_has_payment_method, has_payment_method, last_customer_event_created FROM tiers WHERE install_id = 'i44444444444'",
        )
        .get(),
    ).toEqual({
      sub_has_payment_method: 0,
      customer_has_payment_method: 1,
      has_payment_method: 1,
      last_customer_event_created: expectedSec,
    });

    // If a concurrent customer.updated advances last_customer_event_created between SELECT and UPDATE, CAS detects a conflict.
    const racingFetch = (async () => {
      sqlite
        .prepare(
          "UPDATE tiers SET last_customer_event_created = ?1 WHERE install_id = 'i44444444444'",
        )
        .run(expectedSec + 10);
      return Response.json({
        id: "sub_ts1",
        status: "active",
        livemode: false,
        created: expectedSec - 100,
        current_period_end: expectedSec + 86_400,
        default_payment_method: null,
        customer: {
          id: "cus_ts1",
          object: "customer",
          invoice_settings: { default_payment_method: "pm_cust_ts1" },
          default_source: null,
        },
        items: {
          data: [
            {
              quantity: 1,
              price: {
                id: PRICES.soloMonthlyLegacy,
                unit_amount: 100,
                currency: "usd",
                billing_scheme: "per_unit",
                recurring: { interval: "month", interval_count: 1 },
              },
            },
          ],
        },
      });
    }) as unknown as typeof fetch;

    const second = await backfillSubscriptionPricing({
      env: "staging",
      db,
      stripeKey: TEST_KEY,
      prices: PRICES,
      apply: true,
      fetch: racingFetch,
      now: () => observedMs + 1000,
    });
    expect(second).toMatchObject({
      updated: 0,
      conflicts: 1,
      conflictInstallIds: ["i44444444444"],
    });
  });
});
