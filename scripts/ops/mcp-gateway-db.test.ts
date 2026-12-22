import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { run, TABLES } from "./mcp-gateway-db.ts";
import { loadMigrations } from "./platform-db.ts";

// mcp-gateway-db.ts against a local SQLite standing in for D1: every pinned
// file applied once, in order, each recorded with its pin in the same request,
// then read back. Zero sleeps.
const root = join(import.meta.dirname, "../..");
const DIR = join(root, "apps/mcp-gateway/migrations");
const LOCK = join(root, "apps/mcp-gateway/migration-lock.json");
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
    .prepare("SELECT name, sha256 FROM gateway_migrations ORDER BY name")
    .all() as { name: string; sha256: string }[];

describe("mcp-gateway-db.ts", () => {
  it("the repo's lock is frozen and pins every migration file", () => {
    expect(names).toEqual([
      "0001_init.sql",
      "0002_upstream_oauth.sql",
      "0003_hosted_signin.sql",
    ]);
  });

  it("fresh database: applies every file in order, records each in the same batch, and reads back all tables", async () => {
    const f = fakeDb();
    const r = await go(f);
    expect(r.err).toBe("");
    expect(r.ok).toBe(true);
    expect(r.log).toEqual([
      "0001_init.sql applied",
      "0002_upstream_oauth.sql applied",
      "0003_hosted_signin.sql applied",
      "3 migrations tracked, tables present",
    ]);
    expect(tracked(f)).toEqual(
      migrations.map((m) => ({ name: m.name, sha256: m.sha256 })),
    );
    expect(f.execs).toHaveLength(4);
    for (const [i, m] of migrations.entries()) {
      const e = f.execs[i + 1] as string;
      expect(e).toContain(m.sql.trimEnd());
      expect(e).toContain(
        `INSERT INTO gateway_migrations (name, sha256, applied_at) VALUES ('${m.name}', '${m.sha256}', 1700000000000)`,
      );
    }
    // 0003 added hosted column to pending_authorizations.
    const cols = f.sqlite
      .prepare("PRAGMA table_info(pending_authorizations)")
      .all() as { name: string }[];
    expect(cols.map((c) => c.name)).toContain("hosted");
  });

  it("rerun on a migrated database is idempotent", async () => {
    const f = fakeDb();
    await go(f);
    const before = JSON.stringify(tracked(f));
    f.execs.length = 0;
    const r = await go(f);
    expect(r.ok, r.err).toBe(true);
    expect(r.log).toEqual(["3 migrations tracked, tables present"]);
    expect(f.execs).toEqual([
      expect.stringContaining("CREATE TABLE IF NOT EXISTS gateway_migrations"),
    ]);
    expect(JSON.stringify(tracked(f))).toBe(before);
  });

  it("tag with fewer migrations only checks tables from its own migrations, then applies later ones cleanly", async () => {
    const f = fakeDb();
    const tag = migrations.slice(0, 2);
    const r = await go(f, { migrations: tag });
    expect(r.err).toBe("");
    expect(r.log.at(-1)).toBe("2 migrations tracked, tables present");
    expect((await go(f, { migrations: tag, verifyOnly: true })).err).toBe("");
    const later = await go(f);
    expect(later.err).toBe("");
    expect(later.log).toEqual([
      "0003_hosted_signin.sql applied",
      "3 migrations tracked, tables present",
    ]);
  });

  it("read-back refuses if any expected table is missing", async () => {
    const f = fakeDb();
    expect((await go(f)).err).toBe("");
    f.sqlite.exec("DROP TABLE hosted_flows");
    expect((await go(f)).err).toBe("read back: hosted_flows missing");
    expect((await go(f, { verifyOnly: true })).err).toBe(
      "read back: hosted_flows missing",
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

  it("verify only: reads only, fails on missing tracker or pending files, passes when current", async () => {
    const f = fakeDb();
    const none = await go(f, { verifyOnly: true });
    expect(none.ok).toBe(false);
    expect(none.err).toContain(
      "gateway_migrations tracker is missing or unreadable",
    );
    expect(f.execs).toEqual([]);

    await go(f, { migrations: migrations.slice(0, 1) });
    f.execs.length = 0;
    const pend = await go(f, { verifyOnly: true });
    expect(pend.ok).toBe(false);
    expect(pend.err).toContain(
      "0002_upstream_oauth.sql, 0003_hosted_signin.sql pending (verify only)",
    );
    expect(f.execs).toEqual([]);

    await go(f);
    f.execs.length = 0;
    expect((await go(f, { verifyOnly: true })).ok).toBe(true);
    expect(f.execs).toEqual([]);
  });

  it("refuses a tracker row with wrong sha, unpinned name, or gap before running any file", async () => {
    for (const [why, rows, want] of [
      ["wrong sha", [["0001_init.sql", "f".repeat(64)]], "is not its pin"],
      ["not pinned", [["0099_x.sql", "a"]], "is not pinned"],
      [
        "a gap",
        [["0002_upstream_oauth.sql", migrations[1]?.sha256 as string]],
        "not a prefix",
      ],
    ] as const) {
      const f = fakeDb();
      f.sqlite.exec(
        "CREATE TABLE gateway_migrations (name TEXT PRIMARY KEY, sha256 TEXT NOT NULL, applied_at INTEGER NOT NULL)",
      );
      for (const [n, s] of rows)
        f.sqlite
          .prepare("INSERT INTO gateway_migrations VALUES (?, ?, 0)")
          .run(n, s);
      const r = await go(f);
      expect(r.ok, why).toBe(false);
      expect(r.err, why).toContain(want);
      expect(
        f.execs.filter((e) => e.includes("INSERT INTO gateway_migrations")),
        why,
      ).toEqual([]);
    }
  });

  it("a file that fails to apply records nothing", async () => {
    const f = fakeDb();
    const bad = [
      migrations[0] as (typeof migrations)[number],
      {
        name: "0002_upstream_oauth.sql",
        sql: "CREATE TABLE nope (",
        sha256: "a".repeat(64),
      },
    ];
    const r = await go(f, { migrations: bad });
    expect(r.ok).toBe(false);
    expect(tracked(f).map((t) => t.name)).toEqual(["0001_init.sql"]);
  });

  it("CLI refuses bad env or missing/malformed inputs before any API call", () => {
    const base = {
      PATH: process.env.PATH ?? "",
      CLOUDFLARE_API_TOKEN: "t",
      CLOUDFLARE_ACCOUNT_ID: "26ac346086d4405f7a976d48747a2a75",
      GATEWAY_DB_ID: "6ca9103e-507e-4541-b3bb-2485e699512b",
      MAIN_GATEWAY_MIGRATION_LOCK: LOCK,
    };
    const exec = (args: string[], env: Record<string, string>) =>
      spawnSync(
        "node",
        [
          "--experimental-strip-types",
          "--no-warnings",
          join(root, "scripts/ops/mcp-gateway-db.ts"),
          ...args,
        ],
        { env, encoding: "utf8" },
      );
    expect(exec(["dev"], base).status).toBe(2);
    expect(exec(["preflight", "dev"], base).status).toBe(2);
    expect(exec(["prod"], { ...base, CLOUDFLARE_API_TOKEN: "" }).status).toBe(
      2,
    );
    expect(exec(["prod"], { ...base, GATEWAY_DB_ID: "x" }).status).toBe(2);
    expect(
      exec(["staging"], { ...base, CLOUDFLARE_ACCOUNT_ID: "x" }).status,
    ).toBe(2);
    expect(
      exec(["staging"], { ...base, MAIN_GATEWAY_MIGRATION_LOCK: "" }).status,
    ).toBe(2);
  });
});
