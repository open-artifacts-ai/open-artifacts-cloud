import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { run, TABLES } from "./billing-db.ts";
import { loadMigrations, pinDrift } from "./platform-db.ts";

// billing-db.ts (the billing target's migrations) against a local SQLite
// standing in for D1: every pinned file applied once, in order, each recorded
// with its pin in the same request, then read back.
const root = join(import.meta.dirname, "../..");
const DIR = join(root, "apps/billing/migrations");
const LOCK = join(root, "apps/billing/migration-lock.json");
const migrations = loadMigrations(DIR, LOCK);
const names = migrations.map((m) => m.name);

const fakeDb = (sqlite = new DatabaseSync(":memory:")) => {
  const execs: string[] = [];
  return {
    sqlite,
    execs,
    db: {
      all: async (sql: string, params?: SQLInputValue[]) =>
        sqlite.prepare(sql).all(...(params ?? [])),
      exec: async (sql: string) => {
        execs.push(sql);
        sqlite.exec(sql);
      },
    },
  };
};
const go = async (
  f: ReturnType<typeof fakeDb>,
  o: { verifyOnly?: boolean; migrations?: typeof migrations } = {},
) => {
  const log: string[] = [];
  try {
    await run({
      db: f.db,
      migrations: o.migrations ?? migrations,
      verifyOnly: Boolean(o.verifyOnly),
      now: () => 1_700_000_000_000,
      log: (s) => log.push(s),
    });
    return { ok: true, log, err: "" };
  } catch (e) {
    return { ok: false, log, err: (e as Error).message };
  }
};
const tracked = (f: ReturnType<typeof fakeDb>) =>
  f.sqlite
    .prepare("SELECT name, sha256 FROM billing_migrations ORDER BY name")
    .all() as { name: string; sha256: string }[];

describe("billing-db.ts", () => {
  it("the repo's lock is frozen and pins every file (the wrapper refuses a deploy otherwise)", () => {
    expect(names).toEqual([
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
  });

  it("a fresh database: every file applied in order, each with its tracker row in the same request, then read back", async () => {
    const f = fakeDb();
    const r = await go(f);
    expect(r.err).toBe("");
    expect(r.log).toEqual([
      "0001_init.sql applied",
      "0002_solo_tier.sql applied",
      "0003_solo_checked_out.sql applied",
      "0004_test_clock.sql applied",
      "0005_usage_applied.sql applied",
      "0006_overage.sql applied",
      "0007_retry.sql applied",
      "0008_cancels_at.sql applied",
      "0009_seats.sql applied",
      "0010_seat_jump.sql applied",
      "0011_contacts.sql applied",
      "0012_ai_credits.sql applied",
      "0013_ai_credits_offer_v2.sql applied",
      "0014_subscription_pricing.sql applied",
      "0015_paid_signups.sql applied",
      "15 migrations tracked, tables present",
    ]);
    expect(tracked(f)).toEqual(
      migrations.map((m) => ({ name: m.name, sha256: m.sha256 })),
    );
    // Tracker creation, then one request per file carrying its own record.
    expect(f.execs).toHaveLength(16);
    for (const [i, m] of migrations.entries()) {
      const e = f.execs[i + 1] as string;
      expect(e).toContain(m.sql.trimEnd());
      expect(e).toContain(
        `INSERT INTO billing_migrations (name, sha256, applied_at) VALUES ('${m.name}', '${m.sha256}', 1700000000000)`,
      );
    }
    // 0002 left tiers able to hold solo.
    f.sqlite.exec(
      "INSERT INTO tiers (install_id, tier, status, updated_at) VALUES ('i1', 'solo', 'active', 0)",
    );
  });

  it("0007 marks closed months stored without an outcome 'legacy', so the cron never bills old reports (#2210)", async () => {
    const f = fakeDb();
    await go(f, { migrations: migrations.slice(0, 6) });
    f.sqlite.exec(
      "INSERT INTO usage (install_id, month, creators_json, count, received_at) VALUES ('i1', '2020-01', '[]', 3, 1), ('i1', '2999-01', '[]', 3, 1)",
    );
    f.sqlite.exec(
      "INSERT INTO usage (install_id, month, creators_json, count, received_at, apply_outcome) VALUES ('i1', '2020-02', '[]', 3, 1, 'failed')",
    );
    const r = await go(f);
    expect(r.err).toBe("");
    expect(
      f.sqlite
        .prepare("SELECT month, apply_outcome AS o FROM usage ORDER BY month")
        .all(),
    ).toEqual([
      { month: "2020-01", o: "legacy" },
      { month: "2020-02", o: "failed" },
      { month: "2999-01", o: null },
    ]);
  });

  it("a rerun on a migrated database changes nothing", async () => {
    const f = fakeDb();
    await go(f);
    const before = JSON.stringify(tracked(f));
    f.execs.length = 0;
    const r = await go(f);
    expect(r.ok, r.err).toBe(true);
    expect(r.log).toEqual(["15 migrations tracked, tables present"]);
    expect(f.execs).toEqual([
      expect.stringContaining("CREATE TABLE IF NOT EXISTS billing_migrations"),
    ]);
    expect(JSON.stringify(tracked(f))).toBe(before);
  });

  it("a tag without a migration main pins (skipped) is not asked for that migration's tables (#725)", async () => {
    // The prod run of v0.327.0: main's script and lock, the tag's files,
    // which stop before 0011_contacts.
    const f = fakeDb();
    const tag = migrations.filter((m) => m.name < "0011");
    const r = await go(f, { migrations: tag });
    expect(r.err).toBe("");
    expect(r.log.at(-1)).toBe("10 migrations tracked, tables present");
    // The same database passes verify only too, then takes 0011+0012 later.
    expect((await go(f, { migrations: tag, verifyOnly: true })).err).toBe("");
    const later = await go(f);
    expect(later.err).toBe("");
    expect(later.log).toEqual([
      "0011_contacts.sql applied",
      "0012_ai_credits.sql applied",
      "0013_ai_credits_offer_v2.sql applied",
      "0014_subscription_pricing.sql applied",
      "0015_paid_signups.sql applied",
      "15 migrations tracked, tables present",
    ]);
  });

  it("cloud #725 from the tag (#727): a tag with ten billing migrations, main's lock with eleven; the tag's own script passes", async () => {
    // v0.327.0 as prod ran it: its files stop before 0011_contacts. The tag's
    // lock is main's first ten pins (pins never change once frozen).
    const tagDir = mkdtempSync(join(tmpdir(), "oa-billing-725-"));
    mkdirSync(join(tagDir, "migrations"));
    const lock = JSON.parse(readFileSync(LOCK, "utf8")) as {
      pins: Record<string, string>;
    };
    const ten = Object.keys(lock.pins).filter((n) => n < "0011");
    expect(ten).toHaveLength(10);
    for (const n of ten)
      copyFileSync(join(DIR, n), join(tagDir, "migrations", n));
    const tagLock = join(tagDir, "migration-lock.json");
    writeFileSync(
      tagLock,
      JSON.stringify({
        ...lock,
        pins: Object.fromEntries(ten.map((n) => [n, lock.pins[n]])),
      }),
    );
    expect(Object.keys(lock.pins)).toHaveLength(15);
    // The guard on main's lock: nothing edited or dropped, 0011..0015 only ahead.
    expect(pinDrift(LOCK, tagLock)).toEqual({
      problems: [],
      aheadOnMain: [
        "0011_contacts.sql",
        "0012_ai_credits.sql",
        "0013_ai_credits_offer_v2.sql",
        "0014_subscription_pricing.sql",
        "0015_paid_signups.sql",
      ],
    });
    const tagFiles = loadMigrations(join(tagDir, "migrations"), tagLock);
    // A script from the fixtures, beside this checkout's platform-db.ts
    // (unchanged since v0.327.0) as its own import.
    const scriptOf = async (fixture: string) => {
      const dir = mkdtempSync(join(tmpdir(), "oa-billing-script-"));
      for (const f of ["platform-db.ts", "check-migration-lock.mjs"])
        copyFileSync(join(import.meta.dirname, f), join(dir, f));
      copyFileSync(
        join(import.meta.dirname, "test-fixtures", fixture),
        join(dir, "billing-db.ts"),
      );
      return (await import(join(dir, "billing-db.ts"))) as {
        run: typeof run;
      };
    };
    const apply = async (script: { run: typeof run }) => {
      const f = fakeDb();
      const log: string[] = [];
      try {
        await script.run({
          db: f.db,
          migrations: tagFiles,
          verifyOnly: false,
          now: () => 1_700_000_000_000,
          log: (x) => log.push(x),
        });
        return { err: "", log };
      } catch (e) {
        return { err: (e as Error).message, log };
      }
    };
    // The tag's own script (v0.327.0's billing-db.ts): passes.
    const own = await apply(await scriptOf("billing-db-v0.327.0.ts.txt"));
    expect(own.err).toBe("");
    expect(own.log.at(-1)).toBe("10 migrations tracked, tables present");
    // #725 itself, PR 728's fixture: main's script of the time (b360173) on
    // the same tag asked for 0011's tables and refused.
    const mains = await apply(await scriptOf("billing-db-b360173.ts.txt"));
    expect(mains.err).toBe("read back: contacts, contact_requests missing");
  });

  it("a migration in the tag still has its tables read back: one missing refuses", async () => {
    const f = fakeDb();
    expect((await go(f)).err).toBe("");
    f.sqlite.exec("DROP TABLE contact_requests");
    expect((await go(f)).err).toBe("read back: contact_requests missing");
    expect((await go(f, { verifyOnly: true })).err).toBe(
      "read back: contact_requests missing",
    );
  });

  it("every read-back table names the pinned file that creates it", () => {
    for (const [t, file] of Object.entries(TABLES)) {
      const m = migrations.find((x) => x.name === file);
      expect(m, `${t}: ${file}`).toBeDefined();
      expect(m?.sql).toMatch(
        new RegExp(`CREATE TABLE (?:IF NOT EXISTS )?${t}\\b`),
      );
    }
  });

  it("a file added later is applied alone; the earlier ones are not run again", async () => {
    const f = fakeDb();
    await go(f, { migrations: migrations.slice(0, 1) });
    // 0002 on top of a database that has only 0001 and its record.
    const r = await go(f);
    expect(r.log[0]).toBe("0002_solo_tier.sql applied");
    expect(tracked(f).map((t) => t.name)).toEqual(names);
  });

  it("verify only: reads only; passes on a migrated database, fails while a file is pending", async () => {
    const f = fakeDb();
    // No tracker yet: not "pending", an accurate message, and still a refusal.
    const none = await go(f, { verifyOnly: true });
    expect(none.ok).toBe(false);
    expect(none.err).toContain(
      "billing_migrations tracker is missing or unreadable",
    );
    expect(none.err).not.toContain("pending");
    expect(f.execs).toEqual([]);
    // A tracker that is behind: that is pending.
    await go(f, { migrations: migrations.slice(0, 1) });
    f.execs.length = 0;
    const pend = await go(f, { verifyOnly: true });
    expect(pend.ok).toBe(false);
    expect(pend.err).toContain(
      "0002_solo_tier.sql, 0003_solo_checked_out.sql, 0004_test_clock.sql, 0005_usage_applied.sql, 0006_overage.sql, 0007_retry.sql, 0008_cancels_at.sql, 0009_seats.sql, 0010_seat_jump.sql, 0011_contacts.sql, 0012_ai_credits.sql, 0013_ai_credits_offer_v2.sql, 0014_subscription_pricing.sql, 0015_paid_signups.sql pending (verify only)",
    );
    expect(f.execs).toEqual([]);
    await go(f);
    f.execs.length = 0;
    expect((await go(f, { verifyOnly: true })).ok).toBe(true);
    expect(f.execs).toEqual([]);
  });

  it("a tracker row that isn't its pin, isn't pinned or isn't a prefix stops the run before any file", async () => {
    for (const [why, rows, want] of [
      ["wrong sha", [["0001_init.sql", "f".repeat(64)]], "is not its pin"],
      ["not pinned", [["0009_x.sql", "a"]], "is not pinned"],
      [
        "a gap",
        [["0002_solo_tier.sql", migrations[1]?.sha256 as string]],
        "not a prefix",
      ],
    ] as const) {
      const f = fakeDb();
      f.sqlite.exec(
        "CREATE TABLE billing_migrations (name TEXT PRIMARY KEY, sha256 TEXT NOT NULL, applied_at INTEGER NOT NULL)",
      );
      for (const [n, s] of rows)
        f.sqlite
          .prepare("INSERT INTO billing_migrations VALUES (?, ?, 0)")
          .run(n, s);
      const r = await go(f);
      expect(r.ok, why).toBe(false);
      expect(r.err, why).toContain(want);
      expect(
        f.execs.filter((e) => e.includes("INSERT INTO billing_migrations")),
        why,
      ).toEqual([]);
    }
  });

  it("a file that fails to apply records nothing (the request carries its record, so it fails whole)", async () => {
    const f = fakeDb();
    const bad = [
      migrations[0] as (typeof migrations)[number],
      {
        name: "0002_solo_tier.sql",
        sql: "CREATE TABLE nope (",
        sha256: "a".repeat(64),
      },
    ];
    const r = await go(f, { migrations: bad });
    expect(r.ok).toBe(false);
    expect(tracked(f).map((t) => t.name)).toEqual(["0001_init.sql"]);
  });

  it("the script refuses before any call: not staging or prod, no token, a bad account or database id, no main lock", () => {
    const base = {
      PATH: process.env.PATH ?? "",
      CLOUDFLARE_API_TOKEN: "t",
      CLOUDFLARE_ACCOUNT_ID: "26ac346086d4405f7a976d48747a2a75",
      BILLING_DB_ID: "6ca9103e-507e-4541-b3bb-2485e699512b",
      MAIN_BILLING_MIGRATION_LOCK: LOCK,
    };
    const exec = (arg: string, env: Record<string, string>) =>
      spawnSync(
        "node",
        [
          "--experimental-strip-types",
          "--no-warnings",
          join(root, "scripts/ops/billing-db.ts"),
          arg,
        ],
        { env, encoding: "utf8" },
      );
    expect(exec("dev", base).status).toBe(2);
    // Prod takes the same arguments and refuses the same way.
    expect(exec("prod", { ...base, CLOUDFLARE_API_TOKEN: "" }).status).toBe(2);
    expect(exec("prod", { ...base, BILLING_DB_ID: "x" }).status).toBe(2);
    expect(exec("staging", { ...base, CLOUDFLARE_API_TOKEN: "" }).status).toBe(
      2,
    );
    expect(
      exec("staging", { ...base, CLOUDFLARE_ACCOUNT_ID: "x" }).status,
    ).toBe(2);
    expect(exec("staging", { ...base, BILLING_DB_ID: "x" }).status).toBe(2);
    expect(
      exec("staging", { ...base, MAIN_BILLING_MIGRATION_LOCK: "" }).status,
    ).toBe(2);
  });
});
