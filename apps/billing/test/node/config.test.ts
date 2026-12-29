import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { platformNames } from "@oa/provision";
import { describe, expect, it } from "vitest";

const app = join(dirname(fileURLToPath(import.meta.url)), "../..");
// Strip // and /* */ comments outside strings.
const strip = (s: string) =>
  s.replace(
    /("(?:\\.|[^"\\])*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//g,
    (_m, str) => str ?? "",
  );
// biome-ignore lint/suspicious/noExplicitAny: untyped wrangler config
const cfg: any = JSON.parse(
  strip(readFileSync(join(app, "wrangler.jsonc"), "utf8")),
);
// biome-ignore lint/suspicious/noExplicitAny: untyped wrangler config
const broker: any = JSON.parse(
  strip(readFileSync(join(app, "../auth-broker/wrangler.jsonc"), "utf8")),
);
const ENVS = ["staging", "prod"] as const;

const ROUTING = ["route", "routes", "custom_domain", "custom_domains"];

describe("wrangler.jsonc", () => {
  it("names each env's Worker and its own BILLING_DB, and nothing else", () => {
    expect(Object.keys(cfg.env).sort()).toEqual(["prod", "staging"]);
    for (const env of ENVS) {
      const e = cfg.env[env];
      expect(e.name).toBe(platformNames(env).billing);
      expect(e.main).toBe("src/index.ts");
      // One placeholder per env, so filling one env can't bind the other's DB.
      expect(e.d1_databases).toEqual([
        {
          binding: "BILLING_DB",
          database_name: platformNames(env).billing,
          database_id: `{{BILLING_DB_ID_${env.toUpperCase()}}}`,
        },
      ]);
      // The install registry, for the POSTs' signatures: the same namespace
      // (the same placeholder) the auth broker binds in this env.
      expect(e.kv_namespaces).toEqual([
        {
          binding: "BROKER_REGISTRY",
          id: `{{BROKER_REGISTRY_ID_${env.toUpperCase()}}}`,
        },
      ]);
      expect(e.kv_namespaces).toEqual(
        broker.env[env].kv_namespaces.filter(
          (k: { binding: string }) => k.binding === "BROKER_REGISTRY",
        ),
      );
      // Workers Logs would record full URLs.
      expect(e.observability).toEqual({ enabled: false });
      // One daily cron: the stripe_events prune (#1479).
      expect(e.triggers).toEqual({ crons: ["17 3 * * *"] });
      // The env (the app domain the gate's app host must be on) and this
      // env's own price placeholders; the Stripe key is a secret, never here.
      const up = env.toUpperCase();
      expect(e.vars).toEqual({
        ...(env === "staging"
          ? { STAGING_TEST_CLOCK_INSTALLS: "m2-walk,t-seats-2580" }
          : {}),
        OA_ENV: env,
        STRIPE_PRICE_TEAM: `{{STRIPE_PRICE_TEAM_${up}}}`,
        STRIPE_PRICE_BUSINESS: `{{STRIPE_PRICE_BUSINESS_${up}}}`,
        STRIPE_PRICE_SOLO_MONTHLY: `{{STRIPE_PRICE_SOLO_MONTHLY_${up}}}`,
        STRIPE_PRICE_SOLO_YEARLY: `{{STRIPE_PRICE_SOLO_YEARLY_${up}}}`,
        STRIPE_PRICE_SOLO_MONTHLY_LEGACY: `{{STRIPE_PRICE_SOLO_MONTHLY_LEGACY_${up}}}`,
        STRIPE_PRICE_SOLO_YEARLY_LEGACY: `{{STRIPE_PRICE_SOLO_YEARLY_LEGACY_${up}}}`,
        STRIPE_PRICE_TEAM_YEARLY: `{{STRIPE_PRICE_TEAM_YEARLY_${up}}}`,
        STRIPE_PRICE_BUSINESS_YEARLY: `{{STRIPE_PRICE_BUSINESS_YEARLY_${up}}}`,
        STRIPE_PRICE_AI_TOPUP_5: `{{STRIPE_PRICE_AI_TOPUP_5_${up}}}`,
        STRIPE_PRICE_AI_TOPUP_20: `{{STRIPE_PRICE_AI_TOPUP_20_${up}}}`,
        STRIPE_PRICE_AI_TOPUP_10: `{{STRIPE_PRICE_AI_TOPUP_10_${up}}}`,
        STRIPE_PRICE_AI_TOPUP_24: `{{STRIPE_PRICE_AI_TOPUP_24_${up}}}`,
        STRIPE_PORTAL_CONFIG: `{{STRIPE_PORTAL_CONFIG_${up}}}`,
        // #2580: staging bills per member for the done-when run; prod is
        // off until Leo switches it on (see the test below).
        PER_MEMBER_FROM: env === "staging" ? "1796256000000" : "",
      });
      for (const k of [
        "services",
        "r2_buckets",
        "durable_objects",
        "queues",
        "dispatch_namespaces",
      ])
        expect(e).not.toHaveProperty(k);
    }
    expect(platformNames("staging").billing).toBe("oa-s-billing");
    expect(platformNames("prod").billing).toBe("oa-p-billing");
  });

  it("#2580: per-member billing is off in prod; switching it on is Leo's call, never a side effect", () => {
    expect(cfg.env.prod.vars.PER_MEMBER_FROM).toBe("");
    expect(cfg.vars?.PER_MEMBER_FROM).toBeUndefined();
  });

  it("has no routes, custom domains or workers.dev, at the top or in any env", () => {
    for (const c of [cfg, ...ENVS.map((e) => cfg.env[e])]) {
      for (const k of ROUTING) expect(c).not.toHaveProperty(k);
      expect(c.workers_dev).toBe(false);
      expect(c.preview_urls).toBe(false);
    }
    expect(JSON.stringify(cfg)).not.toMatch(/custom_domain|"pattern"|zone_/);
  });

  it("has no top-level name, main or bindings (a deploy without --env can't run)", () => {
    for (const k of [
      "name",
      "main",
      "vars",
      "d1_databases",
      "kv_namespaces",
      "services",
    ])
      expect(cfg).not.toHaveProperty(k);
  });
});

describe("migrations", () => {
  it("0001_init through 0015_paid_signups are the migrations; 0001 creates the three tables", () => {
    const dir = join(app, "migrations");
    expect(readdirSync(dir).sort()).toEqual([
      "0001_init.sql",
      "0002_solo_tier.sql",
      "0003_solo_checked_out.sql",
      "0004_test_clock.sql",
      "0005_usage_applied.sql",
      "0006_overage.sql",
      "0007_retry.sql",
      "0008_cancels_at.sql",
      "0009_seats.sql",
      "0010_seat_jump.sql",
      "0011_contacts.sql",
      "0012_ai_credits.sql",
      "0013_ai_credits_offer_v2.sql",
      "0014_subscription_pricing.sql",
      "0015_paid_signups.sql",
    ]);
    const sql = readFileSync(join(dir, "0001_init.sql"), "utf8");
    for (const t of ["tiers", "stripe_events", "usage"])
      expect(sql).toMatch(new RegExp(`CREATE TABLE ${t} \\(`));
    // The webhook's event ordering (@oa/billing-core): nullable, NULL is 0.
    expect(sql).toMatch(
      /\n {2}last_event_created INTEGER,\n {2}last_invoice_created INTEGER\n\);/,
    );
  });

  it("0002 rebuilds tiers with solo allowed and 0001's columns kept", () => {
    const sql = readFileSync(
      join(app, "migrations/0002_solo_tier.sql"),
      "utf8",
    );
    expect(sql).toMatch(
      /tier TEXT CHECK \(tier IN \('free', 'solo', 'trial', 'team', 'business'\)\)/,
    );
    const cols = (t: string) =>
      [...t.matchAll(/^ {2}(\w+) [A-Z]/gm)].map((m) => m[1]);
    const init = readFileSync(join(app, "migrations/0001_init.sql"), "utf8");
    const tiers = (t: string) =>
      t.slice(t.indexOf("CREATE TABLE tiers"), t.indexOf(");") + 2);
    // 0001's columns, then the Solo columns (0002 is not frozen: billing has
    // never been deployed).
    expect(cols(tiers(sql.replace("tiers_new", "tiers")))).toEqual([
      ...cols(tiers(init)),
      "last_checkout_created",
      "solo_trial_ends_at",
      "solo_status",
      "solo_grace_until",
      "open_checkout_id",
      "open_checkout_key",
    ]);
    expect(sql).toMatch(
      /DROP TABLE tiers;\nALTER TABLE tiers_new RENAME TO tiers;/,
    );
  });

  it("0003 adds solo_checked_out to tiers", () => {
    const sql = readFileSync(
      join(app, "migrations/0003_solo_checked_out.sql"),
      "utf8",
    );
    expect(sql).toMatch(
      /ALTER TABLE tiers ADD COLUMN solo_checked_out INTEGER;/,
    );
  });

  it("0004 adds stripe_test_clock_id to tiers", () => {
    const sql = readFileSync(
      join(app, "migrations/0004_test_clock.sql"),
      "utf8",
    );
    expect(sql).toMatch(
      /ALTER TABLE tiers ADD COLUMN stripe_test_clock_id TEXT;/,
    );
  });

  it("0010 adds the jump columns to seats (#2940)", () => {
    const sql = readFileSync(
      join(app, "migrations/0010_seat_jump.sql"),
      "utf8",
    );
    for (const c of ["jump_from", "jump_to", "jump_at"])
      expect(sql).toMatch(
        new RegExp(`ALTER TABLE seats ADD COLUMN ${c} INTEGER;`),
      );
    expect(sql).toMatch(
      /ALTER TABLE seats ADD COLUMN correction_pending INTEGER NOT NULL DEFAULT 0;/,
    );
  });

  it("0011 creates contacts and contact_requests (cloud #721)", () => {
    const sql = readFileSync(join(app, "migrations/0011_contacts.sql"), "utf8");
    expect(sql).toMatch(
      /CREATE TABLE IF NOT EXISTS contacts \(\n {2}install_id TEXT PRIMARY KEY,/,
    );
    expect(sql).toMatch(/PRIMARY KEY \(install_id, request_id\)/);
    expect(sql).not.toMatch(/ALTER|DROP|DELETE|UPDATE/);
  });

  it("0012 creates ai_topups and ai_auto_reload (open-artifacts#5212)", () => {
    const sql = readFileSync(
      join(app, "migrations/0012_ai_credits.sql"),
      "utf8",
    );
    expect(sql).toMatch(
      /CREATE TABLE IF NOT EXISTS ai_topups \(\n {2}grant_id TEXT PRIMARY KEY,/,
    );
    expect(sql).toMatch(
      /CREATE TABLE IF NOT EXISTS ai_auto_reload \(\n {2}install_id TEXT PRIMARY KEY,/,
    );
    expect(sql).not.toMatch(/ALTER|DROP|DELETE|UPDATE/);
  });

  it("0009 creates the seats table keyed by install (#2580)", () => {
    const sql = readFileSync(join(app, "migrations/0009_seats.sql"), "utf8");
    expect(sql).toMatch(
      /CREATE TABLE seats \(\n {2}install_id TEXT PRIMARY KEY,/,
    );
    for (const c of [
      "members",
      "ts",
      "applied_quantity",
      "applied_at",
      "apply_outcome",
      "updated_at",
    ])
      expect(sql).toMatch(new RegExp(`\\n {2}${c} `));
  });

  it("0008 adds cancels_at, renews_at and billing_interval to tiers (#2138, #2135)", () => {
    const sql = readFileSync(
      join(app, "migrations/0008_cancels_at.sql"),
      "utf8",
    );
    for (const c of [
      "cancels_at INTEGER",
      "renews_at INTEGER",
      "billing_interval TEXT",
    ])
      expect(sql).toContain(`ALTER TABLE tiers ADD COLUMN ${c};`);
  });

  it("0007 adds the retry and overage payment columns (#2210, #2246)", () => {
    const sql = readFileSync(join(app, "migrations/0007_retry.sql"), "utf8");
    for (const col of [
      "usage ADD COLUMN retried_at INTEGER",
      "overage ADD COLUMN paid_at INTEGER",
      "overage ADD COLUMN failed_at INTEGER",
      "overage ADD COLUMN voided_at INTEGER",
      "overage ADD COLUMN amount_due INTEGER",
      "overage ADD COLUMN payment_attempts INTEGER NOT NULL DEFAULT 0",
    ])
      expect(sql).toContain(`ALTER TABLE ${col};`);
  });

  it("0006 records the overage billed per install and month (#2235)", () => {
    const sql = readFileSync(join(app, "migrations/0006_overage.sql"), "utf8");
    expect(sql).toMatch(/CREATE TABLE overage \(/);
    expect(sql).toContain("PRIMARY KEY (install_id, month)");
  });

  it("0005 records what a usage report applied (#2123)", () => {
    const sql = readFileSync(
      join(app, "migrations/0005_usage_applied.sql"),
      "utf8",
    );
    for (const col of [
      "applied_quantity INTEGER",
      "applied_at INTEGER",
      "apply_outcome TEXT",
    ])
      expect(sql).toContain(`ALTER TABLE usage ADD COLUMN ${col};`);
  });

  it("is the schema @oa/billing-core tests against, byte for byte", () => {
    for (const f of readdirSync(join(app, "migrations")))
      expect(readFileSync(join(app, "migrations", f), "utf8"), f).toBe(
        readFileSync(
          join(app, "../../packages/billing-core/test/migrations", f),
          "utf8",
        ),
      );
  });
});

describe("migration lock", () => {
  it("is frozen and pins every migration by its sha256 (the staging deploy applies and records them; a pinned file never changes)", () => {
    const lock = JSON.parse(
      readFileSync(join(app, "migration-lock.json"), "utf8"),
    );
    expect(lock.frozen).toBe(true);
    expect(Object.keys(lock.pins).sort()).toEqual(
      readdirSync(join(app, "migrations")).sort(),
    );
    // The deploy's own checker (scripts/ops/check-migration-lock.mjs, also run
    // by the wrapper): exit 0 means frozen, every file pinned, every pin held.
    // Run as a script, not imported: it is untyped JavaScript.
    expect(() =>
      execFileSync(
        "node",
        [
          join(app, "../../scripts/ops/check-migration-lock.mjs"),
          join(app, "migrations"),
          join(app, "migration-lock.json"),
        ],
        { stdio: "pipe" },
      ),
    ).not.toThrow();
  });
});

const wrangler = (args: string[]) =>
  execFileSync("pnpm", ["exec", "wrangler", "deploy", "--dry-run", ...args], {
    cwd: app,
    stdio: "pipe",
    env: { ...process.env, WRANGLER_SEND_METRICS: "false", CI: "1" },
  });

describe("bundle", () => {
  it("wrangler deploy without --env is refused, with or without --name", () => {
    const out = mkdtempSync(join(tmpdir(), "oa-billing-"));
    expect(() => wrangler(["--outdir", out])).toThrow(
      /name of your worker|entry-point/,
    );
    expect(() =>
      wrangler(["--name", platformNames("prod").billing, "--outdir", out]),
    ).toThrow(/entry-point/);
  });

  it("0013 widens pack_usd CHECK on ai_topups and ai_auto_reload for Offer v2 (#1014)", () => {
    const sql = readFileSync(
      join(app, "migrations/0013_ai_credits_offer_v2.sql"),
      "utf8",
    );
    expect(sql).toMatch(/CREATE TABLE ai_topups_new \(/);
    expect(sql).toMatch(/CREATE TABLE ai_auto_reload_new \(/);
    expect(
      sql.match(
        /pack_usd INTEGER NOT NULL CHECK \(pack_usd IN \(5, 10, 20, 24\)\)/g,
      ),
    ).toHaveLength(2);
    expect(sql).toMatch(
      /DROP TABLE ai_topups;\nALTER TABLE ai_topups_new RENAME TO ai_topups;/,
    );
    expect(sql).toMatch(/CREATE INDEX IF NOT EXISTS ai_topups_install_created/);
    expect(sql).toMatch(
      /CREATE UNIQUE INDEX IF NOT EXISTS ai_topups_payment_intent/,
    );
    expect(sql).toMatch(
      /DROP TABLE ai_auto_reload;\nALTER TABLE ai_auto_reload_new RENAME TO ai_auto_reload;/,
    );
  });

  it("0014 adds nullable subscription pricing snapshot columns to tiers (#1089)", () => {
    const sql = readFileSync(
      join(app, "migrations/0014_subscription_pricing.sql"),
      "utf8",
    );
    for (const col of [
      "price_id TEXT",
      "unit_amount_cents INTEGER",
      "currency TEXT",
      "price_interval TEXT",
      "interval_count INTEGER",
      "price_quantity INTEGER",
      "pricing_basis TEXT",
      "price_source_subscription_id TEXT",
      "price_observed_at INTEGER",
      "offer_revision TEXT",
      "pricing_legacy INTEGER",
      "transition_ends_at INTEGER",
      "has_payment_method INTEGER",
      "sub_has_payment_method INTEGER",
      "customer_has_payment_method INTEGER",
      "last_customer_event_created INTEGER",
      "current_period_end INTEGER",
      "next_price_amount_cents INTEGER",
      "next_price_currency TEXT",
      "next_price_interval TEXT",
      "next_price_interval_count INTEGER",
      "next_price_effective_at INTEGER",
    ])
      expect(sql).toContain(`ALTER TABLE tiers ADD COLUMN ${col};`);
    expect(sql).not.toMatch(/DROP|DELETE|UPDATE|CREATE TABLE/);
  });

  it("0015 creates paid_signups and its indexes (cloud #1175)", () => {
    const sql = readFileSync(
      join(app, "migrations/0015_paid_signups.sql"),
      "utf8",
    );
    expect(sql).toMatch(
      /CREATE TABLE paid_signups \(\n {2}intent_id TEXT PRIMARY KEY,/,
    );
    expect(sql).toContain("billing_ref TEXT UNIQUE NOT NULL,");
    expect(sql).toContain("stripe_customer_id TEXT UNIQUE,");
    expect(sql).toContain("stripe_checkout_session_id TEXT UNIQUE,");
    expect(sql).toContain("checkout_url TEXT,");
    expect(sql).toContain("'pending_checkout'");
    expect(sql).toContain("'payment_pending'");
    expect(sql).toContain("'failed'");
    expect(sql).toContain(
      "CREATE INDEX idx_paid_signups_status ON paid_signups(status, updated_at);",
    );
    expect(sql).toContain(
      "CREATE INDEX idx_paid_signups_customer ON paid_signups(stripe_customer_id);",
    );
    expect(sql).not.toMatch(/ALTER|DROP|DELETE|UPDATE/);
  });

  it("wrangler deploy --dry-run is under 256 KB per env", () => {
    for (const env of ENVS) {
      const out = mkdtempSync(join(tmpdir(), "oa-billing-"));
      wrangler(["--env", env, "--outdir", out]);
      const bytes = readdirSync(out)
        .filter((f) => f.endsWith(".js"))
        .reduce((n, f) => n + statSync(join(out, f)).size, 0);
      expect(bytes).toBeGreaterThan(0);
      // 50 KB until Solo (#1568) added the trial, upgrade and cancel paths;
      // 64 KB until the staging test clocks (the clock call and its gate);
      // 72 KB until per-creator quantity (#2123: the usage apply path);
      // 80 KB until the yearly overage invoice (#2235);
      // 128 KB with per-member seats (#2580);
      // 144 KB with the contact handover and its Stripe settle (#721);
      // 160 KB with hosted AI top-ups (#974) and Offer v2 pack/legacy Solo support (#1014);
      // 192 KB with subscription pricing snapshots, offer catalog, and bound Checkout quotes (#1089);
      // 256 KB with paid multi-workspace signup checkout, reconciliation & install binding (#1175);
      // 96 KB until the cron retry and overage payment state (#2210, #2246).
      expect(bytes).toBeLessThan(256 * 1024);
    }
  });
});
