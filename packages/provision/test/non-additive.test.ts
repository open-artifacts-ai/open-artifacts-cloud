import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { pinnedContract } from "../contract/read.ts";
import {
  hasMigrationVerification,
  isReviewedNonAdditive,
  NON_ADDITIVE_MARK,
  nonAdditiveReason,
} from "../src/non-additive.ts";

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

  it("reviewed rule: -- oa:non-additive + -- oa:verify passes, unmarked or incomplete fails", () => {
    const reviewed = `${NON_ADDITIVE_MARK}\n-- oa:verify count(*) unchanged before and after\nALTER TABLE a DROP COLUMN b;`;
    expect(nonAdditiveReason(reviewed)).toBe("marker");
    expect(isReviewedNonAdditive(reviewed)).toBe(true);

    // Unmarked non-additive SQL is held and NOT reviewed.
    for (const sql of [
      "DROP TABLE a;",
      "ALTER TABLE a DROP COLUMN b;",
      "DELETE FROM a;",
      "-- oa:verify looks good\nDROP TABLE a;",
    ]) {
      expect(nonAdditiveReason(sql), sql).not.toBeNull();
      expect(isReviewedNonAdditive(sql), sql).toBe(false);
    }

    // Marker without a non-empty oa:verify in the leading comment header is NOT reviewed.
    for (const sql of [
      `${NON_ADDITIVE_MARK}\nDROP TABLE a;`,
      `${NON_ADDITIVE_MARK}\n-- oa:verify   \nDROP TABLE a;`,
      `${NON_ADDITIVE_MARK}\nDROP TABLE a;\n-- oa:verify too late`,
      `-- comment first\n${NON_ADDITIVE_MARK}\n-- oa:verify check\nDROP TABLE a;`,
      // U+2028 / U+2029 inside a SQL comment line are not ASCII line breaks.
      `${NON_ADDITIVE_MARK}\n-- note\u2028-- oa:verify spoofed\nDROP TABLE a;`,
      `${NON_ADDITIVE_MARK}\n-- note\u2029-- oa:verify spoofed\nDROP TABLE a;`,
    ]) {
      expect(isReviewedNonAdditive(sql), sql).toBe(false);
    }

    // Fleet mode (matching wfp.ts migrationHold) holds even a narrowed UPDATE
    // unless it carries the reviewed header.
    const narrowedUpdate = "UPDATE a SET b = 1 WHERE id = 1;";
    expect(nonAdditiveReason(narrowedUpdate, false)).toBeNull();
    expect(nonAdditiveReason(narrowedUpdate, true)).toBe("update_all");
    expect(isReviewedNonAdditive(narrowedUpdate)).toBe(false);
    const reviewedUpdate = `${NON_ADDITIVE_MARK}\n-- oa:verify row count unchanged\n${narrowedUpdate}`;
    expect(nonAdditiveReason(reviewedUpdate, true)).toBe("marker");
    expect(isReviewedNonAdditive(reviewedUpdate)).toBe(true);
  });

  it("every shipped migration: reviewed ones pass by rule; only legacy unreviewed fleet-held files remain pinned", () => {
    const dir = join(import.meta.dirname, "../../../apps/server/migrations");
    const files = readdirSync(dir)
      .filter((f) => f.endsWith(".sql"))
      .sort();
    const unreviewedHeld: string[] = [];
    const markers = pinnedContract().data.migrations;
    expect(Object.keys(markers).sort()).toEqual(files);
    for (const f of files) {
      const sql = readFileSync(join(dir, f), "utf8");
      const line = sql.split(/\r?\n/, 1)[0];
      const marker =
        line === NON_ADDITIVE_MARK
          ? "non-additive"
          : line === "-- oa:additive-reviewed"
            ? "additive-reviewed"
            : "unmarked";
      // Older exports call headerless files unmarked. Public #5381 can
      // now certify them without a review header. Independently check the
      // actual SQL under the same strict fleet rules as wfp.ts migrationHold.
      const risk = nonAdditiveReason(sql, true);
      if (markers[f] === "additive-verified") {
        expect(marker, f).toBe("unmarked");
        expect(risk, f).toBeNull();
      } else {
        expect(markers[f], f).toBe(marker);
      }
      if (marker !== "unmarked" && f !== "0017_image_format.sql")
        expect(hasMigrationVerification(sql), f).toBe(true);
      if (!risk) continue;
      // Reviewed non-additive migrations (-- oa:non-additive on line 1 plus
      // -- oa:verify in the leading comment header, matching wfp.ts
      // migrationHold) pass automatically without needing a cloud port PR.
      if (isReviewedNonAdditive(sql)) continue;
      unreviewedHeld.push(f);
    }
    // Legacy migrations predating the reviewed header rule that fleet=true
    // holds (narrowed UPDATE/DELETE backfills, plus 0017 without -- oa:verify
    // and 0053 held on purpose for its top-level OR DELETE):
    // https://artifacts.leourbina.com/a/28NbnvQaK2DSXSnJ#thread-f1YEJwHSHHf9rY3q
    // Any new unmarked fleet-held migration fails loudly.
    const expected = [
      "0002_version_format.sql",
      "0009_spaces.sql",
      "0010_guest_lapsed.sql",
      "0014_data_writers.sql",
      "0017_image_format.sql",
      "0021_removed_by_sync.sql",
      "0049_push.sql",
      "0053_account_push.sql",
    ];
    const sql0053 = readFileSync(join(dir, "0053_account_push.sql"), "utf8");
    expect(nonAdditiveReason(sql0053, true)).toBe("delete_all");
    expect(unreviewedHeld).toEqual(expected);
  });
});
