// biome-ignore-all lint/suspicious/noTemplateCurlyInString: literal workflow expressions
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import {
  LEGACY_OFFER_REVISION,
  LEGACY_TRANSITION_MS,
  OFFER_CATALOG_REVISION,
} from "../../packages/billing-core/src/catalog.ts";
import {
  assertStripeKeyForEnv,
  backfillSubscriptionPricing,
  Refused,
  runBackfillCli,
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

// Exact SQL from packages/billing-core/src/webhook.ts (asserted below so it cannot drift).
const INSERT_KNOWN_EVENT_SQL =
  "INSERT INTO stripe_events (event_id, received_at) SELECT ?1, ?2 WHERE EXISTS (SELECT 1 FROM tiers WHERE stripe_customer_id = ?3) ON CONFLICT (event_id) DO NOTHING";
const CUSTOMER_PM_UPDATE_SQL =
  "UPDATE tiers SET customer_has_payment_method = ?1, has_payment_method = CASE WHEN coalesce(sub_has_payment_method, 0) = 1 OR ?1 = 1 THEN 1 ELSE 0 END, last_customer_event_created = ?2, version = version + 1, updated_at = ?3 WHERE stripe_customer_id = ?4 AND changes() = 1 AND (?2 > coalesce(last_customer_event_created, 0) OR (?2 = coalesce(last_customer_event_created, 0) AND ?1 = 1)) RETURNING install_id";

function applyCustomerUpdatedEvent(
  sqlite: DatabaseSync,
  opts: {
    id: string;
    customerId: string;
    created: number;
    pm: string | null;
    nowMs: number;
  },
): void {
  const webhookSrc = readFileSync(
    join(root, "packages/billing-core/src/webhook.ts"),
    "utf8",
  );
  expect(webhookSrc).toContain(INSERT_KNOWN_EVENT_SQL);
  expect(webhookSrc).toContain(CUSTOMER_PM_UPDATE_SQL);
  const custPm: 0 | 1 = opts.pm ? 1 : 0;
  sqlite
    .prepare(INSERT_KNOWN_EVENT_SQL)
    .run(opts.id, opts.nowMs, opts.customerId);
  sqlite
    .prepare(CUSTOMER_PM_UPDATE_SQL)
    .all(custPm, opts.created, opts.nowMs, opts.customerId);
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
      legacy: 1,
      current: 0,
      withPm: 1,
      withoutPm: 0,
      hasTransitionEnd: 1,
      byInterval: { month: 1, year: 0 },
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
      legacy: 2,
      current: 1,
      withPm: 2,
      withoutPm: 1,
      hasTransitionEnd: 2,
      byInterval: { month: 2, year: 1 },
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
      now: () => 1_765_000_000_000,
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
      now: () => 1_765_000_000_000,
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

  it("add-in-flight: skips backfill write when expanded customer read crosses a whole-second boundary, so customer.updated(T+1, add) applies cleanly", async () => {
    const { sqlite, db, writes } = makeDb();
    const T = 1_800_000_100;
    sqlite
      .prepare(
        "INSERT INTO tiers (install_id, tier, status, stripe_customer_id, stripe_subscription_id, solo_checked_out, has_payment_method, sub_has_payment_method, customer_has_payment_method, version, updated_at) VALUES ('i55555555551', 'solo', 'active', 'cus_add1', 'sub_add1', NULL, 0, 0, 0, 1, 0)",
      )
      .run();
    const logs: string[] = [];
    const clocks = [T * 1000, (T + 2) * 1000];
    let idx = 0;
    const f = (async () =>
      Response.json({
        id: "sub_add1",
        status: "trialing",
        livemode: false,
        created: T - 100,
        trial_end: T + 30 * 86_400,
        default_payment_method: null,
        default_source: null,
        customer: {
          id: "cus_add1",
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
      })) as unknown as typeof fetch;

    const summary = await backfillSubscriptionPricing({
      env: "staging",
      db,
      stripeKey: TEST_KEY,
      prices: PRICES,
      apply: true,
      fetch: f,
      now: () => clocks[idx++] ?? (T + 2) * 1000,
      log: (m) => logs.push(m),
    });

    expect(summary).toMatchObject({
      scanned: 1,
      eligible: 1,
      updated: 0,
      conflicts: 1,
      conflictInstallIds: ["i55555555551"],
    });
    expect(writes).toEqual([]);
    expect(logs.join("\n")).toContain(
      "i55555555551: conflict (clock_boundary)",
    );

    // Subsequent delayed customer.updated(created = T + 1, pm = add) is NOT rejected by a stale T+2 watermark.
    applyCustomerUpdatedEvent(sqlite, {
      id: "evt_add_inflight",
      customerId: "cus_add1",
      created: T + 1,
      pm: "pm_added_t1",
      nowMs: (T + 3) * 1000,
    });
    expect(
      sqlite
        .prepare(
          "SELECT has_payment_method, customer_has_payment_method, last_customer_event_created FROM tiers WHERE install_id = 'i55555555551'",
        )
        .get(),
    ).toEqual({
      has_payment_method: 1,
      customer_has_payment_method: 1,
      last_customer_event_created: T + 1,
    });
  });

  it("inverse removal-in-flight: skips backfill write when expanded customer read crosses a whole-second boundary (or clock skews backward), so customer.updated(T+1, remove) applies cleanly", async () => {
    const { sqlite, db, writes } = makeDb();
    const T = 1_800_000_200;
    sqlite
      .prepare(
        "INSERT INTO tiers (install_id, tier, status, stripe_customer_id, stripe_subscription_id, solo_checked_out, has_payment_method, sub_has_payment_method, customer_has_payment_method, version, updated_at) VALUES ('i55555555552', 'solo', 'active', 'cus_rm1', 'sub_rm1', NULL, 1, 0, 1, 1, 0)",
      )
      .run();
    const clocks = [T * 1000, (T + 2) * 1000];
    let idx = 0;
    const f = (async () =>
      Response.json({
        id: "sub_rm1",
        status: "trialing",
        livemode: false,
        created: T - 100,
        trial_end: T + 30 * 86_400,
        default_payment_method: null,
        default_source: null,
        customer: {
          id: "cus_rm1",
          object: "customer",
          invoice_settings: { default_payment_method: "pm_existing" },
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

    const summary = await backfillSubscriptionPricing({
      env: "staging",
      db,
      stripeKey: TEST_KEY,
      prices: PRICES,
      apply: true,
      fetch: f,
      now: () => clocks[idx++] ?? (T + 2) * 1000,
    });

    expect(summary).toMatchObject({
      scanned: 1,
      eligible: 1,
      updated: 0,
      conflicts: 1,
      conflictInstallIds: ["i55555555552"],
    });
    expect(writes).toEqual([]);

    // Backward clock skew (endSec < startSec) also conflicts without writing.
    const skewClocks = [T * 1000, (T - 1) * 1000];
    let skewIdx = 0;
    const skewSummary = await backfillSubscriptionPricing({
      env: "staging",
      db,
      stripeKey: TEST_KEY,
      prices: PRICES,
      apply: true,
      fetch: f,
      now: () => skewClocks[skewIdx++] ?? (T - 1) * 1000,
    });
    expect(skewSummary).toMatchObject({
      updated: 0,
      conflicts: 1,
      conflictInstallIds: ["i55555555552"],
    });
    expect(writes).toEqual([]);

    // Subsequent delayed customer.updated(created = T + 1, pm = remove) applies cleanly!
    applyCustomerUpdatedEvent(sqlite, {
      id: "evt_rm_inflight",
      customerId: "cus_rm1",
      created: T + 1,
      pm: null,
      nowMs: (T + 3) * 1000,
    });
    expect(
      sqlite
        .prepare(
          "SELECT has_payment_method, customer_has_payment_method, last_customer_event_created FROM tiers WHERE install_id = 'i55555555552'",
        )
        .get(),
    ).toEqual({
      has_payment_method: 0,
      customer_has_payment_method: 0,
      last_customer_event_created: T + 1,
    });
  });

  it("within-same-second control: stamps pre-fetch startSec watermark T; ignores T-60 and tie T removals while applying T+1 add and T+1 removal", async () => {
    const { sqlite, db } = makeDb();
    const T = 1_800_000_300;
    sqlite
      .prepare(
        "INSERT INTO tiers (install_id, tier, status, stripe_customer_id, stripe_subscription_id, solo_checked_out, has_payment_method, sub_has_payment_method, customer_has_payment_method, version, updated_at) VALUES ('i55555555553', 'solo', 'active', 'cus_same1', 'sub_same1', NULL, 0, 0, 0, 1, 0)",
      )
      .run();
    sqlite
      .prepare(
        "INSERT INTO tiers (install_id, tier, status, stripe_customer_id, stripe_subscription_id, solo_checked_out, has_payment_method, sub_has_payment_method, customer_has_payment_method, version, updated_at) VALUES ('i55555555554', 'solo', 'active', 'cus_same2', 'sub_same2', NULL, 0, 0, 0, 1, 0)",
      )
      .run();

    // Two rows, each fetched within the same second: T*1000+100 -> T*1000+400.
    const clocks = [
      T * 1000 + 100,
      T * 1000 + 400,
      T * 1000 + 100,
      T * 1000 + 400,
    ];
    let idx = 0;
    const f = (async (url: string) => {
      const id = new URL(url).pathname.split("/").pop();
      const isFirst = id === "sub_same1";
      return Response.json({
        id,
        status: "trialing",
        livemode: false,
        created: T - 100,
        trial_end: T + 30 * 86_400,
        default_payment_method: null,
        default_source: null,
        customer: {
          id: isFirst ? "cus_same1" : "cus_same2",
          object: "customer",
          invoice_settings: {
            default_payment_method: isFirst ? "pm_same1" : null,
          },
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
      now: () => clocks[idx++] ?? T * 1000 + 400,
    });

    expect(summary).toMatchObject({
      scanned: 2,
      eligible: 2,
      updated: 2,
      conflicts: 0,
      conflictInstallIds: [],
    });
    expect(
      sqlite
        .prepare(
          "SELECT price_observed_at, has_payment_method, customer_has_payment_method, last_customer_event_created FROM tiers WHERE install_id = 'i55555555553'",
        )
        .get(),
    ).toEqual({
      price_observed_at: T * 1000 + 100,
      has_payment_method: 1,
      customer_has_payment_method: 1,
      last_customer_event_created: T,
    });
    expect(
      sqlite
        .prepare(
          "SELECT price_observed_at, has_payment_method, customer_has_payment_method, last_customer_event_created FROM tiers WHERE install_id = 'i55555555554'",
        )
        .get(),
    ).toEqual({
      price_observed_at: T * 1000 + 100,
      has_payment_method: 0,
      customer_has_payment_method: 0,
      last_customer_event_created: T,
    });

    // Row 1 (has PM=1 at watermark T): delayed T-60 removal and tie T removal are ignored!
    applyCustomerUpdatedEvent(sqlite, {
      id: "evt_same_pre",
      customerId: "cus_same1",
      created: T - 60,
      pm: null,
      nowMs: (T + 2) * 1000,
    });
    applyCustomerUpdatedEvent(sqlite, {
      id: "evt_same_tie",
      customerId: "cus_same1",
      created: T,
      pm: null,
      nowMs: (T + 2) * 1000,
    });
    expect(
      sqlite
        .prepare(
          "SELECT has_payment_method, last_customer_event_created FROM tiers WHERE install_id = 'i55555555553'",
        )
        .get(),
    ).toEqual({ has_payment_method: 1, last_customer_event_created: T });

    // Row 1: strictly newer T+1 removal DOES apply!
    applyCustomerUpdatedEvent(sqlite, {
      id: "evt_same_rm_new",
      customerId: "cus_same1",
      created: T + 1,
      pm: null,
      nowMs: (T + 2) * 1000,
    });
    expect(
      sqlite
        .prepare(
          "SELECT has_payment_method, customer_has_payment_method, last_customer_event_created FROM tiers WHERE install_id = 'i55555555553'",
        )
        .get(),
    ).toEqual({
      has_payment_method: 0,
      customer_has_payment_method: 0,
      last_customer_event_created: T + 1,
    });

    // Row 2 (has PM=0 at watermark T): strictly newer T+1 add DOES apply!
    applyCustomerUpdatedEvent(sqlite, {
      id: "evt_same_add_new",
      customerId: "cus_same2",
      created: T + 1,
      pm: "pm_added_same2",
      nowMs: (T + 2) * 1000,
    });
    expect(
      sqlite
        .prepare(
          "SELECT has_payment_method, customer_has_payment_method, last_customer_event_created FROM tiers WHERE install_id = 'i55555555554'",
        )
        .get(),
    ).toEqual({
      has_payment_method: 1,
      customer_has_payment_method: 1,
      last_customer_event_created: T + 1,
    });
  });

  it("summaryOnly: true logs ONLY the aggregate summary with exact cohort counts and ZERO install/Stripe IDs", async () => {
    const { sqlite, db } = makeDb();
    const insert = sqlite.prepare(
      "INSERT INTO tiers (install_id, tier, status, stripe_customer_id, stripe_subscription_id, version, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, 1, 0)",
    );
    insert.run("isecret00001", "solo", "active", "cus_secret1", "sub_secret1");
    insert.run("isecret00002", "solo", "active", "cus_secret2", "sub_secret2");
    insert.run("isecret00003", "team", "active", "cus_secret3", "sub_secret3");
    insert.run("isecret00004", "solo", "lapsed", "cus_secret4", "sub_secret4");
    insert.run("isecret00005", "solo", "lapsed", "cus_secret5", "sub_secret5");
    insert.run("isecret00006", "solo", "active", "cus_secret6", "sub_secret6");

    const createdS = 1_760_000_000;
    const subs: Record<string, Record<string, unknown>> = {
      sub_secret1: {
        id: "sub_secret1",
        status: "active",
        livemode: false,
        created: createdS,
        default_payment_method: "pm_1",
        customer: {
          id: "cus_secret1",
          email: "alice@example.com",
          invoice_settings: { default_payment_method: null },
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
      },
      sub_secret2: {
        id: "sub_secret2",
        status: "trialing",
        livemode: false,
        created: createdS,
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
      sub_secret3: {
        id: "sub_secret3",
        status: "active",
        livemode: false,
        created: createdS,
        default_payment_method: "pm_3",
        items: {
          data: [
            {
              quantity: 2,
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
      sub_secret5: {
        id: "sub_secret5",
        status: "canceled",
        livemode: false,
        created: createdS,
        items: { data: [] },
      },
      sub_secret6: {
        id: "sub_secret6",
        status: "active",
        livemode: false,
        created: createdS,
        items: { data: [] },
      },
    };
    const f = (async (url: string) => {
      const id = new URL(url).pathname.split("/").pop() as string;
      if (!subs[id]) return Response.json({ error: {} }, { status: 404 });
      return Response.json(subs[id]);
    }) as unknown as typeof fetch;

    const logs: string[] = [];
    const summary = await backfillSubscriptionPricing({
      env: "staging",
      db,
      stripeKey: TEST_KEY,
      prices: PRICES,
      apply: false,
      summaryOnly: true,
      fetch: f,
      now: () => 1_765_000_000_000,
      log: (m) => logs.push(m),
    });

    expect(summary).toEqual({
      scanned: 6,
      eligible: 3,
      updated: 0,
      conflicts: 0,
      conflictInstallIds: [],
      skippedMissing: 1,
      skippedTerminal: 1,
      skippedNoSnapshot: 1,
      legacy: 2,
      current: 1,
      withPm: 2,
      withoutPm: 1,
      hasTransitionEnd: 2,
      byInterval: { month: 2, year: 1 },
      apply: false,
    });
    expect(logs).toHaveLength(1);
    expect(logs[0]).toBe(
      "summary (dry-run): scanned=6 eligible=3 updated=0 conflicts=0 missing=1 terminal=1 no_snapshot=1 legacy=2 current=1 with_pm=2 without_pm=1 transition_end=2 month=2 year=1",
    );
    const out = logs.join("\n");
    expect(out).not.toMatch(/isecret\d+/);
    expect(out).not.toMatch(/sub_/);
    expect(out).not.toMatch(/cus_/);
    expect(out).not.toMatch(/price_/);
    expect(out).not.toContain("alice@example.com");
  });

  it("runBackfillCli forces summary-only when CI=true or GITHUB_ACTIONS=true and exits 1 when conflicts > 0", async () => {
    const baseEnv = {
      STRIPE_SECRET_KEY: TEST_KEY,
      STRIPE_PRICE_TEAM: PRICES.team,
      STRIPE_PRICE_TEAM_YEARLY: PRICES.teamYearly,
      STRIPE_PRICE_BUSINESS: PRICES.business,
      STRIPE_PRICE_BUSINESS_YEARLY: PRICES.businessYearly,
      STRIPE_PRICE_SOLO_MONTHLY: PRICES.soloMonthly,
      STRIPE_PRICE_SOLO_YEARLY: PRICES.soloYearly,
      STRIPE_PRICE_SOLO_MONTHLY_LEGACY: PRICES.soloMonthlyLegacy,
      STRIPE_PRICE_SOLO_YEARLY_LEGACY: PRICES.soloYearlyLegacy,
    };

    for (const ciEnv of [{ CI: "true" }, { GITHUB_ACTIONS: "true" }]) {
      const { sqlite, db } = makeDb();
      sqlite
        .prepare(
          "INSERT INTO tiers (install_id, tier, status, stripe_customer_id, stripe_subscription_id, version, updated_at) VALUES ('ici000000001', 'solo', 'active', 'cus_ci1', 'sub_ci1', 1, 0)",
        )
        .run();
      const createdS = 1_760_000_000;
      const f = (async () =>
        Response.json({
          id: "sub_ci1",
          status: "active",
          livemode: false,
          created: createdS,
          default_payment_method: "pm_ci1",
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

      const logs: string[] = [];
      const errs: string[] = [];
      const code = await runBackfillCli(
        ["staging"],
        { ...baseEnv, ...ciEnv },
        {
          db,
          fetch: f,
          now: () => 1_765_000_000_000,
          log: (m) => logs.push(m),
          error: (m) => errs.push(m),
        },
      );
      expect(code).toBe(0);
      expect(errs).toEqual([]);
      expect(logs).toHaveLength(1);
      expect(logs[0]).toContain("summary (dry-run):");
      expect(logs.join("\n")).not.toContain("ici000000001");
      expect(logs.join("\n")).not.toContain("sub_ci1");
      expect(logs.join("\n")).not.toContain("cus_ci1");
    }

    // Conflict causes non-zero exit (1) while still suppressing install IDs in CI.
    const { sqlite, db } = makeDb();
    sqlite
      .prepare(
        "INSERT INTO tiers (install_id, tier, status, stripe_customer_id, stripe_subscription_id, version, updated_at) VALUES ('ici000000002', 'solo', 'active', 'cus_ci2', 'sub_ci2', 1, 0)",
      )
      .run();
    const createdS = 1_760_000_000;
    const racingFetch = (async () => {
      sqlite
        .prepare(
          "UPDATE tiers SET version = 2 WHERE install_id = 'ici000000002'",
        )
        .run();
      return Response.json({
        id: "sub_ci2",
        status: "active",
        livemode: false,
        created: createdS,
        default_payment_method: "pm_ci2",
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

    const conflictLogs: string[] = [];
    const conflictCode = await runBackfillCli(
      ["staging", "--apply"],
      { ...baseEnv, CI: "true" },
      {
        db,
        fetch: racingFetch,
        now: () => 1_765_000_000_000,
        log: (m) => conflictLogs.push(m),
      },
    );
    expect(conflictCode).toBe(1);
    expect(conflictLogs).toHaveLength(1);
    expect(conflictLogs[0]).toContain("conflicts=1");
    expect(conflictLogs.join("\n")).not.toContain("ici000000002");
  });

  it("summaryOnly error sanitization: D1 HTTP 400 and Stripe HTTP 500/401 emit only allowlisted categories and zero sentinels", async () => {
    const baseEnv = {
      CI: "true",
      GITHUB_ACTIONS: "true",
      STRIPE_SECRET_KEY: TEST_KEY,
      CLOUDFLARE_API_TOKEN: "cf_tok_test",
      CLOUDFLARE_ACCOUNT_ID: "26ac346086d4405f7a976d48747a2a75",
      BILLING_DB_ID: "6ca9103e-507e-4541-b3bb-2485e699512b",
      STRIPE_PRICE_TEAM: PRICES.team,
      STRIPE_PRICE_TEAM_YEARLY: PRICES.teamYearly,
      STRIPE_PRICE_BUSINESS: PRICES.business,
      STRIPE_PRICE_BUSINESS_YEARLY: PRICES.businessYearly,
      STRIPE_PRICE_SOLO_MONTHLY: PRICES.soloMonthly,
      STRIPE_PRICE_SOLO_YEARLY: PRICES.soloYearly,
      STRIPE_PRICE_SOLO_MONTHLY_LEGACY: PRICES.soloMonthlyLegacy,
      STRIPE_PRICE_SOLO_YEARLY_LEGACY: PRICES.soloYearlyLegacy,
    };
    const sentinels = [
      "synthetic-only",
      "sub_testid",
      "cus_testid",
      "price_testid",
    ];

    // 1. D1 HTTP 400 returning sentinel strings in errors[0].message
    const d1Out: string[] = [];
    const d1Err: string[] = [];
    const d1Code = await runBackfillCli(
      ["staging", "--summary-only"],
      baseEnv,
      {
        fetch: (async () =>
          Response.json(
            {
              success: false,
              errors: [
                {
                  message: "synthetic-only sub_testid cus_testid price_testid",
                },
              ],
            },
            { status: 400 },
          )) as unknown as typeof fetch,
        log: (m) => d1Out.push(m),
        error: (m) => d1Err.push(m),
      },
    );
    expect(d1Code).toBe(1);
    expect(d1Out).toEqual([]);
    expect(d1Err).toEqual([
      "backfill-subscription-pricing: failed (d1_request_failed)",
    ]);
    for (const s of sentinels)
      expect(d1Out.join("\n") + d1Err.join("\n")).not.toContain(s);

    // 2. Stripe HTTP 500 and HTTP 401 returning sentinel strings in error.message
    for (const status of [500, 401]) {
      const { sqlite, db } = makeDb();
      sqlite
        .prepare(
          "INSERT INTO tiers (install_id, tier, status, stripe_customer_id, stripe_subscription_id, version, updated_at) VALUES ('isecret99999', 'solo', 'active', 'cus_testid', 'sub_testid', 1, 0)",
        )
        .run();
      const sOut: string[] = [];
      const sErr: string[] = [];
      const sCode = await runBackfillCli(
        ["staging", "--summary-only"],
        baseEnv,
        {
          db,
          fetch: (async () =>
            Response.json(
              {
                error: {
                  message: "synthetic-only sub_testid cus_testid price_testid",
                },
              },
              { status },
            )) as unknown as typeof fetch,
          log: (m) => sOut.push(m),
          error: (m) => sErr.push(m),
        },
      );
      expect(sCode).toBe(1);
      expect(sOut).toEqual([]);
      expect(sErr).toEqual([
        "backfill-subscription-pricing: failed (stripe_request_failed)",
      ]);
      for (const s of sentinels)
        expect(sOut.join("\n") + sErr.join("\n")).not.toContain(s);
    }

    // 3. Generic Refused error from custom db is also sanitized to allowlisted category
    const rOut: string[] = [];
    const rErr: string[] = [];
    const rCode = await runBackfillCli(["staging", "--summary-only"], baseEnv, {
      db: {
        all: async () => {
          throw new Refused(
            "synthetic-only sub_testid cus_testid price_testid",
          );
        },
        exec: async () => {},
      },
      log: (m) => rOut.push(m),
      error: (m) => rErr.push(m),
    });
    expect(rCode).toBe(1);
    expect(rOut).toEqual([]);
    expect(rErr).toEqual([
      "backfill-subscription-pricing: failed (backfill_failed)",
    ]);
    for (const s of sentinels)
      expect(rOut.join("\n") + rErr.join("\n")).not.toContain(s);
  });

  it("d1Strict rejects malformed HTTP 200 D1 envelopes and preserves valid empty SELECT and CAS conflict UPDATE RETURNING", async () => {
    const baseEnv = {
      STRIPE_SECRET_KEY: TEST_KEY,
      CLOUDFLARE_API_TOKEN: "cf_tok_test",
      CLOUDFLARE_ACCOUNT_ID: "26ac346086d4405f7a976d48747a2a75",
      BILLING_DB_ID: "6ca9103e-507e-4541-b3bb-2485e699512b",
      STRIPE_PRICE_TEAM: PRICES.team,
      STRIPE_PRICE_TEAM_YEARLY: PRICES.teamYearly,
      STRIPE_PRICE_BUSINESS: PRICES.business,
      STRIPE_PRICE_BUSINESS_YEARLY: PRICES.businessYearly,
      STRIPE_PRICE_SOLO_MONTHLY: PRICES.soloMonthly,
      STRIPE_PRICE_SOLO_YEARLY: PRICES.soloYearly,
      STRIPE_PRICE_SOLO_MONTHLY_LEGACY: PRICES.soloMonthlyLegacy,
      STRIPE_PRICE_SOLO_YEARLY_LEGACY: PRICES.soloYearlyLegacy,
    };

    const malformedPayloads = [
      { success: true, result: [] },
      { success: true, result: [{ success: false, results: [] }] },
      { success: true, result: [{ success: true }] },
    ];
    for (const payload of malformedPayloads) {
      const out: string[] = [];
      const err: string[] = [];
      const code = await runBackfillCli(
        ["staging", "--summary-only"],
        baseEnv,
        {
          fetch: (async () =>
            Response.json(payload, { status: 200 })) as unknown as typeof fetch,
          log: (m) => out.push(m),
          error: (m) => err.push(m),
        },
      );
      expect(code).toBe(1);
      expect(out).toEqual([]);
      expect(err).toEqual([
        "backfill-subscription-pricing: failed (d1_malformed_response)",
      ]);
    }

    // Valid empty SELECT -> exit 0, scanned=0
    const emptyOut: string[] = [];
    const emptyErr: string[] = [];
    const emptyCode = await runBackfillCli(
      ["staging", "--summary-only"],
      baseEnv,
      {
        fetch: (async () =>
          Response.json(
            { success: true, result: [{ success: true, results: [] }] },
            { status: 200 },
          )) as unknown as typeof fetch,
        log: (m) => emptyOut.push(m),
        error: (m) => emptyErr.push(m),
      },
    );
    expect(emptyCode).toBe(0);
    expect(emptyErr).toEqual([]);
    expect(emptyOut).toHaveLength(1);
    expect(emptyOut[0]).toContain("scanned=0");

    // Valid zero-row UPDATE RETURNING -> CAS conflict (conflicts=1), exit 1
    let d1Calls = 0;
    const createdS = 1_760_000_000;
    const casOut: string[] = [];
    const casErr: string[] = [];
    const casCode = await runBackfillCli(
      ["staging", "--apply", "--summary-only"],
      baseEnv,
      {
        now: () => 1_765_000_000_000,
        fetch: (async (url: string) => {
          if (url.includes("/d1/database/")) {
            d1Calls += 1;
            if (d1Calls === 1) {
              return Response.json(
                {
                  success: true,
                  result: [
                    {
                      success: true,
                      results: [
                        {
                          install_id: "icas00000001",
                          stripe_subscription_id: "sub_casd1",
                          tier: "solo",
                          status: "active",
                          solo_checked_out: 1,
                          version: 1,
                          has_payment_method: 0,
                          sub_has_payment_method: 0,
                          customer_has_payment_method: 0,
                          last_customer_event_created: 0,
                          pricing_legacy: null,
                          transition_ends_at: null,
                        },
                      ],
                    },
                  ],
                },
                { status: 200 },
              );
            }
            // UPDATE RETURNING returns 0 rows (CAS conflict)
            return Response.json(
              { success: true, result: [{ success: true, results: [] }] },
              { status: 200 },
            );
          }
          return Response.json({
            id: "sub_casd1",
            status: "active",
            livemode: false,
            created: createdS,
            default_payment_method: "pm_cas_1",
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
        }) as unknown as typeof fetch,
        log: (m) => casOut.push(m),
        error: (m) => casErr.push(m),
      },
    );
    expect(d1Calls).toBe(2);
    expect(casCode).toBe(1);
    expect(casErr).toEqual([]);
    expect(casOut).toHaveLength(1);
    expect(casOut[0]).toContain("conflicts=1");
  });
});

describe("hosted-billing-pricing-backfill.yml", () => {
  const wfPath = join(
    root,
    ".github/workflows/hosted-billing-pricing-backfill.yml",
  );
  const wfText = readFileSync(wfPath, "utf8");
  // biome-ignore lint/suspicious/noExplicitAny: untyped YAML
  const wf: any = parse(wfText);
  // biome-ignore lint/suspicious/noExplicitAny: untyped YAML
  type Step = Record<string, any>;
  const steps: Step[] = wf.jobs.backfill.steps;

  it("is dispatch-only, dry-run by default, main-only, prod-confirmed, and always --summary-only", () => {
    expect(wf.name).toBe("billing-pricing-backfill");
    expect(Object.keys(wf.on)).toEqual(["workflow_dispatch"]);
    const inputs = wf.on.workflow_dispatch.inputs;
    expect(Object.keys(inputs).sort()).toEqual(["confirm", "dry_run", "env"]);
    expect(inputs.env.options).toEqual(["staging", "prod"]);
    expect(inputs.dry_run.default).toBe(true);
    expect(wf.permissions).toEqual({ contents: "read" });
    expect(wf.concurrency).toEqual({
      group: "billing-pricing-backfill-${{ inputs.env }}",
      "cancel-in-progress": false,
    });
    expect(wf.jobs.backfill.environment).toBe(
      "${{ inputs.env == 'prod' && 'hosted-prod-deploy' || 'hosted-staging-deploy' }}",
    );
    const guard = steps[0] as Step;
    expect(guard.run).toContain("refs/heads/main");
    expect(guard.run).toContain('"write prod"');
    expect(guard.run).toContain(
      '[ "$DEPLOY_ENV" = prod ] && [ "$DRY_RUN" != true ]',
    );
    const runStep = steps.at(-1) as Step;
    expect(runStep.run).toContain("--summary-only");
    expect(runStep.run).toContain('if [ "$DRY_RUN" != true ]; then');
    expect(runStep.run).toContain("flags+=(--apply)");
    expect(runStep.env.STRIPE_SECRET_KEY).toBe(
      "${{ secrets.STRIPE_SECRET_KEY }}",
    );
    expect(runStep.env.CLOUDFLARE_API_TOKEN).toBe(
      "${{ secrets.CLOUDFLARE_API_TOKEN }}",
    );
  });

  it("starts with just its sparse checkout and resolves PER_MEMBER_FROM for staging and prod", () => {
    const checkout = steps.find((s) =>
      s.uses?.startsWith("actions/checkout@"),
    ) as Step;
    const paths = checkout.with["sparse-checkout"].trim().split("\n");
    expect(checkout.with["sparse-checkout-cone-mode"]).toBe(false);
    const cwd = mkdtempSync(join(tmpdir(), "oa-backfill-wf-checkout-"));
    try {
      for (const path of paths) {
        expect(path).toMatch(/^(scripts|packages|\.github|apps)\/[\w./-]+$/);
        expect(path.split("/")).not.toContain("..");
        cpSync(join(root, path), join(cwd, path), { recursive: true });
      }
      execFileSync(
        process.execPath,
        [
          "--experimental-strip-types",
          "--no-warnings",
          "--input-type=module",
          "-e",
          `await import("./scripts/ops/backfill-subscription-pricing.ts")`,
        ],
        { cwd, env: {}, timeout: 5000 },
      );
      for (const deployEnv of ["staging", "prod"]) {
        const out = execFileSync(
          process.execPath,
          [
            "-e",
            `
              const fs = require("node:fs");
              const raw = fs.readFileSync("apps/billing/wrangler.jsonc", "utf8").replace(/^\\s*\\/\\/.*$/gm, "");
              const cfg = JSON.parse(raw);
              const v = cfg.env?.[process.env.DEPLOY_ENV]?.vars?.PER_MEMBER_FROM ?? "";
              if (typeof v !== "string" || !/^(\\d+)?$/.test(v)) process.exit(1);
              process.stdout.write(v);
            `,
          ],
          { cwd, env: { DEPLOY_ENV: deployEnv }, encoding: "utf8" },
        );
        if (deployEnv === "staging") expect(out).toMatch(/^\d+$/);
        else expect(out).toBe("");
      }
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("actual workflow setup keeps helper output and GITHUB_ENV private in both staging and prod dry-run and on failure", () => {
    const checkout = steps.find((s) =>
      s.uses?.startsWith("actions/checkout@"),
    ) as Step;
    const paths = checkout.with["sparse-checkout"].trim().split("\n");
    const runStep = steps.find(
      (s) => s.name === "Backfill subscription pricing snapshots",
    ) as Step;
    expect(runStep).toBeDefined();
    // No separate hosted-constants or hosted-resource-ids steps exporting to GITHUB_ENV.
    expect(
      steps.filter(
        (s) =>
          typeof s.run === "string" && s.run.includes("hosted-constants.sh"),
      ),
    ).toHaveLength(1);
    expect(
      steps.filter(
        (s) =>
          typeof s.run === "string" && s.run.includes("hosted-resource-ids.sh"),
      ),
    ).toHaveLength(1);

    const cwd = mkdtempSync(join(tmpdir(), "oa-backfill-wf-privacy-"));
    try {
      for (const path of paths) {
        cpSync(join(root, path), join(cwd, path), { recursive: true });
      }
      const binDir = join(cwd, "mock-bin");
      mkdirSync(binDir);
      const mockCurl = join(binDir, "curl");
      writeFileSync(
        mockCurl,
        `#!/usr/bin/env bash
set -euo pipefail
cat >/dev/null
url="\${!#}"
if [ "\${MOCK_CURL_FAIL:-0}" = 1 ]; then
  printf '{"success":false,"errors":[{"message":"synthetic_billing_db_id_leak price_leak"}]}\\n400'
  exit 0
fi
case "$url" in
  *"/d1/database?"*)
    printf '{"success":true,"result":[{"name":"oa-s-platform","uuid":"11111111-1111-4111-8111-111111111111"},{"name":"oa-s-billing","uuid":"22222222-2222-4222-8222-222222222222"},{"name":"oa-p-platform","uuid":"33333333-3333-4333-8333-333333333333"},{"name":"oa-p-billing","uuid":"44444444-4444-4444-8444-444444444444"}],"result_info":{"total_pages":1}}\\n200'
    ;;
  *"/storage/kv/namespaces?"*)
    printf '{"success":true,"result":[{"title":"oa-s-hosts","id":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"},{"title":"oa-s-broker-registry","id":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"},{"title":"oa-s-directory-registry","id":"cccccccccccccccccccccccccccccccc"},{"title":"oa-p-hosts","id":"dddddddddddddddddddddddddddddddd"},{"title":"oa-p-broker-registry","id":"eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee"},{"title":"oa-p-directory-registry","id":"ffffffffffffffffffffffffffffffff"}],"result_info":{"total_pages":1}}\\n200'
    ;;
  *"/zones?"*)
    printf '{"success":true,"result":[{"name":"open-artifacts-staging.app","id":"1234567890abcdef1234567890abcdef","account":{"id":"26ac346086d4405f7a976d48747a2a75"}},{"name":"open-artifacts.app","id":"fedcba0987654321fedcba0987654321","account":{"id":"26ac346086d4405f7a976d48747a2a75"}}],"result_info":{"total_pages":1}}\\n200'
    ;;
  *)
    printf '{"success":false,"errors":[{"message":"unexpected url"}]}\\n404'
    ;;
esac
`,
      );
      chmodSync(mockCurl, 0o755);

      const mockFetchPath = join(cwd, "mock-fetch.mjs");
      writeFileSync(
        mockFetchPath,
        `globalThis.fetch = async (url) => {
  if (String(url).includes("/d1/database/")) {
    return Response.json({ success: true, result: [{ success: true, results: [] }] });
  }
  return Response.json({ error: { message: "unexpected" } }, { status: 500 });
};
`,
      );

      for (const [deployEnv, stripeKey] of [
        ["staging", TEST_KEY],
        ["prod", LIVE_KEY],
      ] as const) {
        const ghEnvFile = join(cwd, `github-env-${deployEnv}`);
        writeFileSync(ghEnvFile, "");
        const res = spawnSync("bash", ["-e", "-c", runStep.run as string], {
          cwd,
          env: {
            PATH: `${binDir}:${process.env.PATH ?? ""}`,
            GITHUB_ENV: ghEnvFile,
            CI: "true",
            GITHUB_ACTIONS: "true",
            DEPLOY_ENV: deployEnv,
            DRY_RUN: "true",
            STRIPE_SECRET_KEY: stripeKey,
            CLOUDFLARE_API_TOKEN: "cf_tok_mock_1234",
            CF_RETRY_SLEEP: "0",
            NODE_OPTIONS: `--import ${mockFetchPath}`,
          },
          encoding: "utf8",
        });
        expect(res.status, res.stderr).toBe(0);
        expect(res.stderr).toBe("");
        expect(res.stdout.trim()).toBe(
          "backfill-subscription-pricing: summary (dry-run): scanned=0 eligible=0 updated=0 conflicts=0 missing=0 terminal=0 no_snapshot=0 legacy=0 current=0 with_pm=0 without_pm=0 transition_end=0 month=0 year=0",
        );
        const combined = res.stdout + res.stderr;
        expect(combined).not.toMatch(/=price_/);
        expect(combined).not.toMatch(/price_/);
        expect(combined).not.toContain("BILLING_DB_ID");
        expect(combined).not.toContain("CLOUDFLARE_ACCOUNT_ID");
        expect(combined).not.toContain("26ac346086d4405f7a976d48747a2a75");
        expect(combined).not.toContain("22222222-2222-4222-8222-222222222222");
        expect(combined).not.toContain("44444444-4444-4444-8444-444444444444");
        expect(combined).not.toContain("sub_");
        expect(combined).not.toContain("cus_");
        expect(combined).not.toContain("install_id");
        expect(readFileSync(ghEnvFile, "utf8")).toBe("");
      }

      // Failure case 1: hosted-resource-ids.sh fails -> fixed safe diagnostic, empty GITHUB_ENV
      const failIdsEnv = join(cwd, "github-env-fail-ids");
      writeFileSync(failIdsEnv, "");
      const failIds = spawnSync("bash", ["-e", "-c", runStep.run as string], {
        cwd,
        env: {
          PATH: `${binDir}:${process.env.PATH ?? ""}`,
          GITHUB_ENV: failIdsEnv,
          CI: "true",
          GITHUB_ACTIONS: "true",
          DEPLOY_ENV: "staging",
          DRY_RUN: "true",
          STRIPE_SECRET_KEY: TEST_KEY,
          CLOUDFLARE_API_TOKEN: "cf_tok_mock_1234",
          CF_RETRY_SLEEP: "0",
          MOCK_CURL_FAIL: "1",
        },
        encoding: "utf8",
      });
      expect(failIds.status).toBe(1);
      expect(failIds.stdout).toBe("");
      expect(failIds.stderr.trim()).toBe(
        "backfill-subscription-pricing: failed to resolve billing database",
      );
      expect(failIds.stdout + failIds.stderr).not.toContain("price_leak");
      expect(failIds.stdout + failIds.stderr).not.toContain(
        "synthetic_billing_db_id_leak",
      );
      expect(readFileSync(failIdsEnv, "utf8")).toBe("");

      // Failure case 2: hosted-constants.sh fails -> fixed safe diagnostic, empty GITHUB_ENV
      writeFileSync(join(cwd, ".github/hosted/staging.json"), "{bad json");
      const failConstEnv = join(cwd, "github-env-fail-const");
      writeFileSync(failConstEnv, "");
      const failConst = spawnSync("bash", ["-e", "-c", runStep.run as string], {
        cwd,
        env: {
          PATH: `${binDir}:${process.env.PATH ?? ""}`,
          GITHUB_ENV: failConstEnv,
          CI: "true",
          GITHUB_ACTIONS: "true",
          DEPLOY_ENV: "staging",
          DRY_RUN: "true",
          STRIPE_SECRET_KEY: TEST_KEY,
          CLOUDFLARE_API_TOKEN: "cf_tok_mock_1234",
          CF_RETRY_SLEEP: "0",
        },
        encoding: "utf8",
      });
      expect(failConst.status).toBe(1);
      expect(failConst.stdout).toBe("");
      expect(failConst.stderr.trim()).toBe(
        "backfill-subscription-pricing: failed to load hosted constants",
      );
      expect(readFileSync(failConstEnv, "utf8")).toBe("");
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});
