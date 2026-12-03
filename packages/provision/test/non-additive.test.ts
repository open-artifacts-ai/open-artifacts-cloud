import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { NON_ADDITIVE_MARK, nonAdditiveReason } from "../src/non-additive.ts";

describe("nonAdditiveReason", () => {
  it("additive SQL passes", () => {
    for (const sql of [
      "CREATE TABLE a (id TEXT);",
      "ALTER TABLE a ADD COLUMN b TEXT;",
      "CREATE INDEX i ON a (b);\nDROP INDEX j;",
      "INSERT INTO a VALUES ('x');",
      "UPDATE a SET b = 1 WHERE c = 2;",
      "DELETE FROM a WHERE b = 1;",
    ])
      expect(nonAdditiveReason(sql)).toBeNull();
  });

  it("the marker holds, on the first line only", () => {
    expect(nonAdditiveReason("-- oa:non-additive\nSELECT 1;")).toBe("marker");
    expect(nonAdditiveReason("-- oa:non-additive  \nSELECT 1;")).toBe("marker");
    expect(nonAdditiveReason("SELECT 1;\n-- oa:non-additive\n")).toBeNull();
  });

  it("a forgotten marker still holds", () => {
    expect(nonAdditiveReason("DROP TABLE a;")).toBe("drop_table");
    expect(nonAdditiveReason("drop\n table `a`;")).toBe("drop_table");
    expect(nonAdditiveReason("DROP TABLE IF EXISTS a;")).toBe("drop_table");
    expect(nonAdditiveReason("ALTER TABLE a DROP COLUMN b;")).toBe(
      "drop_column",
    );
    expect(nonAdditiveReason("ALTER TABLE a DROP b;")).toBe("drop_column");
    expect(nonAdditiveReason("ALTER TABLE a RENAME TO b;")).toBe("rename");
    expect(nonAdditiveReason("ALTER TABLE a RENAME COLUMN b TO c;")).toBe(
      "rename",
    );
  });

  it("a DELETE or UPDATE with no WHERE holds", () => {
    expect(nonAdditiveReason("DELETE FROM a;")).toBe("delete_all");
    expect(nonAdditiveReason("SELECT 1;\n  delete from a")).toBe("delete_all");
    expect(nonAdditiveReason("UPDATE a SET b = 1;")).toBe("update_all");
    expect(
      nonAdditiveReason("UPDATE a SET b = 1 WHERE c;\nUPDATE d SET e = 2;"),
    ).toBe("update_all");
  });

  it("comments and strings aren't read as SQL", () => {
    for (const sql of [
      "-- DROP TABLE a\nCREATE TABLE b (c TEXT);",
      "/* DROP TABLE a; */ CREATE TABLE b (c TEXT);",
      "INSERT INTO a VALUES ('DROP TABLE b;');",
      "INSERT INTO a VALUES ('it''s; DELETE FROM b');",
    ])
      expect(nonAdditiveReason(sql)).toBeNull();
  });

  it("a comment or string can't hide the real thing", () => {
    expect(nonAdditiveReason("/* x */ DROP TABLE a;")).toBe("drop_table");
    expect(nonAdditiveReason("INSERT INTO a VALUES ('x'); DROP TABLE b;")).toBe(
      "drop_table",
    );
    expect(nonAdditiveReason("UPDATE a SET b = 'WHERE c';")).toBe("update_all");
    expect(nonAdditiveReason("DELETE FROM a -- WHERE b\n;")).toBe("delete_all");
  });

  it("a comment can't split a keyword", () => {
    expect(nonAdditiveReason("DROP/**/TABLE a;")).toBe("drop_table");
    expect(nonAdditiveReason("DELETE/**/FROM a;")).toBe("delete_all");
    expect(nonAdditiveReason("UPDATE/* x */a SET b = 1;")).toBe("update_all");
  });

  it("a quoted name can't hide what follows", () => {
    for (const q of [
      '"a--b"',
      "[a--b]",
      "`a--b`",
      `"it's"`,
      "`it's`",
      "[it's]",
    ])
      expect(
        nonAdditiveReason(`CREATE TABLE ${q} (c TEXT); DROP TABLE d;`),
      ).toBe("drop_table");
    expect(nonAdditiveReason('UPDATE "a""b" SET c = 1;')).toBe("update_all");
  });

  it("DML nested past the start of a statement holds", () => {
    expect(
      nonAdditiveReason(
        "CREATE TRIGGER t AFTER INSERT ON a BEGIN DELETE FROM b; END;",
      ),
    ).toBe("trigger_delete_all");
    expect(
      nonAdditiveReason(
        "CREATE TRIGGER t AFTER INSERT ON a BEGIN UPDATE b SET c = CASE WHEN 1 THEN 2 END; END;",
      ),
    ).toBe("trigger_update_all");
    expect(nonAdditiveReason("WITH x AS (SELECT 1) DELETE FROM a;")).toBe(
      "unknown",
    );
    expect(nonAdditiveReason("WITH x AS (SELECT 1) UPDATE a SET b = 1;")).toBe(
      "unknown",
    );
  });

  it("a name that reads like a trigger can't hide the next statement", () => {
    for (const sql of [
      "CREATE TABLE trigger (begin TEXT); DROP TABLE x;",
      "CREATE VIEW trigger AS SELECT 1 AS begin; DROP TABLE x;",
      "CREATE TABLE IF NOT trigger (begin TEXT); DROP TABLE x;",
    ])
      expect(nonAdditiveReason(sql), sql).toBe("drop_table");
    expect(
      nonAdditiveReason(
        "CREATE TEMP TRIGGER t BEGIN SELECT 1; END; DROP TABLE x;",
      ),
    ).toBe("unknown");
  });

  it("a safe trigger passes, and the statement after it is still read", () => {
    const t =
      "CREATE TRIGGER t BEFORE DELETE ON a BEGIN SELECT CASE WHEN old.x THEN RAISE(ABORT, 'no') END; END;";
    expect(nonAdditiveReason(t)).toBeNull();
    expect(nonAdditiveReason(`${t} DROP TABLE b;`)).toBe("drop_table");
  });

  it("a WHERE must narrow the statement itself", () => {
    expect(
      nonAdditiveReason("UPDATE a SET b = (SELECT c FROM d WHERE e = 1);"),
    ).toBe("update_all");
    expect(
      nonAdditiveReason("DELETE FROM a WHERE b IN (SELECT c FROM d);"),
    ).toBeNull();
    for (const w of [
      "1",
      "1 = 1",
      "TRUE",
      "NOT NULL",
      "(1)",
      "1 OR 1",
      "'a' = 'a'",
      "1 IS 1",
      "1e0",
      "NULL IS NULL",
      "1 RETURNING b",
      "a = a",
      "a = a + 0",
      '"a" = [A]',
      "t.a IS t.a",
      "a = t.a",
      "1 < 2",
      "1e0 > 0",
      "NULL IS NOT 1",
      "'a' <> 1",
      "a =",
      "b = 1 OR 1",
      "lower(a) = 'x'",
      "(a = 1)",
      "a",
    ])
      expect(nonAdditiveReason(`DELETE FROM a WHERE ${w};`), w).toBe(
        "delete_all",
      );
    for (const w of [
      "a = 1",
      "a = 'x'",
      "a = b",
      "t.a = t.b",
      '"a" = 1',
      "a IS NULL",
      "a IS NOT NULL",
      "a IN (1, 2)",
      "a NOT IN (SELECT b FROM c)",
      "a LIKE 'x%'",
      "a BETWEEN 1 AND 2",
      "a = new.a",
      "a <> 1",
      "a >= 1",
      "a = 1 AND 1",
      "1 AND a = 1",
      "a = 1 RETURNING b",
      "a = 1 RETURNING a",
      "a = 1 ORDER BY a",
      "a = 1 ORDER BY b LIMIT 1",
    ])
      expect(nonAdditiveReason(`DELETE FROM a WHERE ${w};`), w).toBeNull();
  });

  it("anything that overwrites holds", () => {
    expect(nonAdditiveReason("REPLACE INTO a VALUES (1);")).toBe("replace");
    expect(nonAdditiveReason("INSERT OR REPLACE INTO a VALUES (1);")).toBe(
      "replace",
    );
    expect(nonAdditiveReason("UPDATE OR REPLACE a SET b = 1 WHERE c;")).toBe(
      "replace",
    );
    expect(
      nonAdditiveReason(
        "INSERT INTO a VALUES (1) ON CONFLICT (b) DO UPDATE SET c = 2;",
      ),
    ).toBe("upsert");
    expect(nonAdditiveReason("INSERT OR IGNORE INTO a VALUES (1);")).toBeNull();
  });

  it("anything it can't read holds", () => {
    for (const sql of [
      "PRAGMA writable_schema = 1;",
      "ATTACH DATABASE 'x' AS y;",
      "VACUUM;",
      "DROP TRIGGER t;",
      "DROP VIEW v;",
      "ALTER TABLE a;",
    ])
      expect(nonAdditiveReason(sql)).toBe("unknown");
    for (const sql of [
      "/* DROP TABLE a;",
      "SELECT 'x",
      'SELECT "x',
      "SELECT [x",
    ])
      expect(nonAdditiveReason(sql)).toBe("unreadable");
  });

  it("every shipped migration: only 0017, 0053 and 0068 are held", () => {
    const dir = join(import.meta.dirname, "../../../apps/server/migrations");
    const files = readdirSync(dir).filter((f) => f.endsWith(".sql"));
    const held = files.filter((f) =>
      nonAdditiveReason(readFileSync(join(dir, f), "utf8")),
    );
    // 0053 (public #3026, from v0.253.1) is held on purpose: its DELETE has a
    // top-level OR, so it can't be shown to narrow. It stays held until Leo
    // decides how installs cross it:
    // https://artifacts.leourbina.com/a/28NbnvQaK2DSXSnJ#thread-f1YEJwHSHHf9rY3q
    // Before v0.253.1 the file isn't there, so it isn't expected; any other
    // held file still fails.
    //
    // 0068 (public #3024 step 8, from v0.316.0) is held. A fleet upgrade
    // crosses it only via the reviewed marker plus oa:verify, with a D1
    // bookmark taken first (wfp.ts migrationHold). Leo picked the drop on
    // 2026-12-03. Same rule: absent before v0.316.0, so not expected there.
    const expected = ["0017_image_format.sql"];
    if (files.includes("0053_account_push.sql")) {
      expected.push("0053_account_push.sql");
      const sql = readFileSync(join(dir, "0053_account_push.sql"), "utf8");
      expect(nonAdditiveReason(sql)).toBe("delete_all");
    }
    if (files.includes("0068_drop_old_notification_columns.sql")) {
      expected.push("0068_drop_old_notification_columns.sql");
      const sql = readFileSync(
        join(dir, "0068_drop_old_notification_columns.sql"),
        "utf8",
      );
      expect(nonAdditiveReason(sql)).toBe("marker");
      // Qualifies for the reviewed fleet path as wfp.ts migrationHold
      // defines it: marker on the first line, oa:verify in the header.
      const header = /^(?:--[^\n]*(?:\n|$)|[ \t]*\n)*/.exec(sql)?.[0] ?? "";
      expect(sql.split("\n", 1)[0]).toBe(NON_ADDITIVE_MARK);
      expect(header).toMatch(/^-- oa:verify[ \t]+\S/m);
    }
    expect(held).toEqual(expected);
  });
});
