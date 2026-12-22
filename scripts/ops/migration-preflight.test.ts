import { join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { loadMigrations, preflightTracker, Refused } from "./platform-db.ts";

// preflightTracker: the read-only tracker check before a release writes
// anything (deploy-env.sh --preflight). Pending migrations pass; a tracker row
// the commit lacks, a different sha256 or a gap refuses; every statement is a
// SELECT.
const root = join(import.meta.dirname, "../..");
const sets = {
  platform_migrations: loadMigrations(
    join(root, "apps/platform-db/migrations"),
    join(root, "apps/platform-db/migration-lock.json"),
  ),
  billing_migrations: loadMigrations(
    join(root, "apps/billing/migrations"),
    join(root, "apps/billing/migration-lock.json"),
  ),
  gateway_migrations: loadMigrations(
    join(root, "apps/mcp-gateway/migrations"),
    join(root, "apps/mcp-gateway/migration-lock.json"),
  ),
} as const;

const fake = (table: keyof typeof sets, rows: [string, string][] | null) => {
  const sqlite = new DatabaseSync(":memory:");
  if (rows) {
    sqlite.exec(
      `CREATE TABLE ${table} (name TEXT PRIMARY KEY, sha256 TEXT NOT NULL, applied_at INTEGER NOT NULL)`,
    );
    for (const [n, s] of rows)
      sqlite.prepare(`INSERT INTO ${table} VALUES (?1, ?2, 1)`).run(n, s);
  }
  const calls: string[] = [];
  return {
    calls,
    db: {
      all: async (sql: string, params?: SQLInputValue[]) => {
        calls.push(sql);
        return sqlite.prepare(sql).all(...(params ?? []));
      },
      exec: async (sql: string) => {
        calls.push(sql);
        throw new Error("preflight must not exec");
      },
    },
  };
};
const applied = (table: keyof typeof sets, n: number): [string, string][] =>
  sets[table].slice(0, n).map((m) => [m.name, m.sha256]);

for (const table of [
  "platform_migrations",
  "billing_migrations",
  "gateway_migrations",
] as const) {
  describe(`preflightTracker (${table})`, () => {
    const migrations = sets[table];
    const go = (f: ReturnType<typeof fake>) =>
      preflightTracker({ db: f.db, migrations, table });

    it("passes when every pinned file is tracked", async () => {
      const f = fake(table, applied(table, migrations.length));
      expect(await go(f)).toEqual({ tracked: migrations.length, pending: 0 });
    });

    it("passes with pending additive migrations (a prefix is tracked)", async () => {
      const f = fake(table, applied(table, migrations.length - 1));
      expect(await go(f)).toEqual({
        tracked: migrations.length - 1,
        pending: 1,
      });
    });

    it("passes with no tracker table or an empty one (first bring-up)", async () => {
      expect(await go(fake(table, null))).toEqual({
        tracked: 0,
        pending: migrations.length,
      });
      expect(await go(fake(table, []))).toEqual({
        tracked: 0,
        pending: migrations.length,
      });
    });

    it("refuses a tracker row the commit lacks", async () => {
      const f = fake(table, [
        ...applied(table, migrations.length),
        ["9999_from_a_newer_tag.sql", "a".repeat(64)],
      ]);
      await expect(go(f)).rejects.toThrow(
        /9999_from_a_newer_tag\.sql, which is not pinned/,
      );
    });

    it("refuses a sha256 that is not the pin", async () => {
      const rows = applied(table, 2);
      rows[1] = [rows[1]?.[0] as string, "b".repeat(64)];
      await expect(go(fake(table, rows))).rejects.toThrow(Refused);
      await expect(go(fake(table, rows))).rejects.toThrow(/sha256/);
    });

    it("refuses a gap (a tracked file after an untracked one)", async () => {
      const rows = applied(table, 3);
      rows.splice(1, 1);
      await expect(go(fake(table, rows))).rejects.toThrow(/not a prefix/);
    });

    it("only reads", async () => {
      const f = fake(table, applied(table, 2));
      await go(f);
      expect(f.calls.length).toBeGreaterThan(0);
      for (const sql of f.calls) expect(sql).toMatch(/^SELECT /);
    });
  });
}
