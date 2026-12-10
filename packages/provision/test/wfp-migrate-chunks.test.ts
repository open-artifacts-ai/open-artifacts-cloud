// #845: a create's D1 migrations go out in chunks (migrationChunks), each
// file still followed by its own d1_migrations row (migrationSql), and the
// independent pre-flight and resource steps run at once (allInOrder). Pure
// units here; the create path is in wfp-create.test.ts ("#845 chunked
// migrations").
import { describe, expect, it } from "vitest";
import type { ReleaseFile } from "../src/release.js";
import {
  allInOrder,
  MIGRATION_CHUNK_BYTES,
  MIGRATION_CHUNK_FILES,
  type MigrationText,
  migrationChunks,
  migrationSql,
} from "../src/wfp.js";

const enc = (s: string) => new TextEncoder().encode(s);
const file = (n: number, sql: string): ReleaseFile => ({
  name: `${String(n).padStart(4, "0")}_m${n}.sql`,
  bytes: enc(sql),
});
const bytesOf = (c: MigrationText[]) =>
  c.reduce((t, m) => t + enc(m.sql).byteLength + 1, 0);
const names = (chunks: MigrationText[][]) =>
  chunks.map((c) => c.map((m) => m.file.name));

describe("migrationSql", () => {
  it("is the file, a terminator when it has none, and its row", () => {
    expect(migrationSql(file(1, "CREATE TABLE a (x);\n\n"))).toBe(
      "CREATE TABLE a (x);\nINSERT INTO d1_migrations (name) VALUES ('0001_m1.sql');",
    );
    expect(migrationSql(file(2, "CREATE TABLE b (x)"))).toBe(
      "CREATE TABLE b (x);\nINSERT INTO d1_migrations (name) VALUES ('0002_m2.sql');",
    );
  });

  it("never ends the file on a trailing -- comment: the terminator and the row start their own lines", () => {
    const row = (n: number) =>
      `INSERT INTO d1_migrations (name) VALUES ('${String(n).padStart(4, "0")}_m${n}.sql');`;
    // A statement with no ';' before a trailing comment: the ';' never
    // lands inside the comment.
    expect(migrationSql(file(3, "CREATE TABLE c (x) -- the c table"))).toBe(
      `CREATE TABLE c (x) -- the c table\n;\n${row(3)}`,
    );
    // A comment that itself ends in ';' does not end the statement.
    expect(migrationSql(file(4, "CREATE TABLE d (x) -- done;"))).toBe(
      `CREATE TABLE d (x) -- done;\n;\n${row(4)}`,
    );
    // Ended before the comment: nothing added but the row on its own line.
    expect(migrationSql(file(5, "CREATE TABLE e (x); -- the e table"))).toBe(
      `CREATE TABLE e (x); -- the e table\n${row(5)}`,
    );
    expect(migrationSql(file(6, "CREATE TABLE f (x); /* f */"))).toBe(
      `CREATE TABLE f (x); /* f */\n${row(6)}`,
    );
    // '--' and ';' inside a string or a quoted name are not a comment or an end.
    expect(migrationSql(file(7, "INSERT INTO g VALUES ('a--b;')"))).toBe(
      `INSERT INTO g VALUES ('a--b;');\n${row(7)}`,
    );
    expect(migrationSql(file(8, 'CREATE TABLE "h;--" (x)'))).toBe(
      `CREATE TABLE "h;--" (x);\n${row(8)}`,
    );
  });

  it("adds no empty statement for an empty or comment-only file", () => {
    const row = (n: number) =>
      `INSERT INTO d1_migrations (name) VALUES ('${String(n).padStart(4, "0")}_m${n}.sql');`;
    expect(migrationSql(file(1, ""))).toBe(row(1));
    expect(migrationSql(file(2, "  \n\t\n"))).toBe(row(2));
    expect(migrationSql(file(3, "-- nothing yet"))).toBe(
      `-- nothing yet\n${row(3)}`,
    );
    expect(migrationSql(file(4, "/* nothing; */"))).toBe(
      `/* nothing; */\n${row(4)}`,
    );
  });

  it("each text runs in SQLite with exactly its row", async () => {
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(":memory:");
    db.exec(
      "CREATE TABLE d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE)",
    );
    const files = [
      file(1, "CREATE TABLE a (x) -- trailing"),
      file(2, ""),
      file(3, "-- only a comment"),
      file(4, "CREATE TABLE b (x); -- ended"),
      file(5, "INSERT INTO a VALUES ('--;')"),
    ];
    db.exec(files.map(migrationSql).join("\n"));
    expect(
      db.prepare("SELECT name FROM d1_migrations ORDER BY id").all(),
    ).toEqual(files.map((f) => ({ name: f.name })));
    expect(db.prepare("SELECT x FROM a").all()).toEqual([{ x: "--;" }]);
  });

  it("refuses a name that is not a migration file name", () => {
    for (const name of [
      "0001_x.sql'); DROP TABLE users; --",
      "1_x.sql",
      "0001_X.sql",
    ])
      expect(() => migrationSql({ name, bytes: enc("SELECT 1;") })).toThrow(
        /unexpected migration file name/,
      );
  });
});

describe("migrationChunks", () => {
  it("keeps every file, in order, exactly once", () => {
    const files = Array.from({ length: 92 }, (_, i) =>
      file(i + 1, `CREATE TABLE t${i} (x);`.repeat((i % 7) * 40 + 1)),
    );
    const chunks = migrationChunks(files);
    expect(names(chunks).flat()).toEqual(files.map((f) => f.name));
    expect(chunks.length).toBeLessThan(files.length / 4);
  });

  it("stays within the byte and file limits", () => {
    const files = Array.from({ length: 200 }, (_, i) =>
      file(i + 1, `CREATE TABLE t${i} (x);`.repeat(i % 50)),
    );
    for (const c of migrationChunks(files)) {
      expect(c.length).toBeLessThanOrEqual(MIGRATION_CHUNK_FILES);
      expect(bytesOf(c)).toBeLessThanOrEqual(MIGRATION_CHUNK_BYTES);
    }
  });

  it("puts a file larger than the limit alone", () => {
    const big = file(2, `-- ${"x".repeat(MIGRATION_CHUNK_BYTES)}\nSELECT 1;`);
    const chunks = migrationChunks([
      file(1, "SELECT 1;"),
      big,
      file(3, "SELECT 1;"),
    ]);
    expect(names(chunks)).toEqual([
      ["0001_m1.sql"],
      ["0002_m2.sql"],
      ["0003_m3.sql"],
    ]);
  });

  it("splits on the file count", () => {
    const files = Array.from({ length: 7 }, (_, i) => file(i + 1, "SELECT 1;"));
    expect(migrationChunks(files, 1 << 20, 3).map((c) => c.length)).toEqual([
      3, 3, 1,
    ]);
  });

  it("puts a file with a PRAGMA or a TEMP object in a chunk of its own", () => {
    const files = [
      file(1, "CREATE TABLE a (x);"),
      file(2, "CREATE TABLE b (x);"),
      file(3, "PRAGMA defer_foreign_keys = ON;\nCREATE TABLE c (x);"),
      file(4, "CREATE TABLE d (x);"),
      file(5, "CREATE TEMP TABLE scratch (x);\nDROP TABLE scratch;"),
      file(6, "create temporary view v as select 1;"),
      file(7, "CREATE TABLE e (x);"),
      file(8, "CREATE TABLE f (x);"),
      file(9, "pragma foreign_keys = off;"),
    ];
    expect(names(migrationChunks(files))).toEqual([
      ["0001_m1.sql", "0002_m2.sql"],
      ["0003_m3.sql"],
      ["0004_m4.sql"],
      ["0005_m5.sql"],
      ["0006_m6.sql"],
      ["0007_m7.sql", "0008_m8.sql"],
      ["0009_m9.sql"],
    ]);
  });

  it("makes each file's text once, the text migrationSql makes", () => {
    const files = [file(1, "CREATE TABLE a (x)"), file(2, "SELECT 1; -- x")];
    const [chunk] = migrationChunks(files);
    expect(chunk?.map((m) => m.sql)).toEqual(files.map(migrationSql));
    expect(chunk?.map((m) => m.file)).toEqual(files);
  });

  it("has no chunk for no files", () => {
    expect(migrationChunks([])).toEqual([]);
  });

  it("refuses a bad name before any chunk is made", () => {
    expect(() =>
      migrationChunks([
        file(1, "SELECT 1;"),
        { name: "x.sql", bytes: enc("") },
      ]),
    ).toThrow(/unexpected migration file name/);
  });
});

/** A promise settled from outside, so ordering is set by the test, not timers. */
function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((a, b) => {
    resolve = a;
    reject = b;
  });
  return { promise, resolve, reject };
}

describe("allInOrder", () => {
  it("answers every value in the order given, not the order settled", async () => {
    const a = deferred<number>();
    const b = deferred<string>();
    const p = allInOrder([() => a.promise, () => b.promise] as const);
    b.resolve("b");
    a.resolve(1);
    expect(await p).toEqual([1, "b"]);
  });

  it("starts every task at once", async () => {
    const started: string[] = [];
    const a = deferred<void>();
    const p = allInOrder([
      async () => {
        started.push("a");
        await a.promise;
      },
      async () => {
        started.push("b");
      },
    ] as const);
    await Promise.resolve();
    await Promise.resolve();
    expect(started).toEqual(["a", "b"]);
    a.resolve();
    await p;
  });

  it("throws the first failure in task order, even when a later one fails first", async () => {
    const a = deferred<void>();
    const b = deferred<void>();
    const p = allInOrder([() => a.promise, () => b.promise] as const);
    b.reject(new Error("second"));
    a.reject(new Error("first"));
    await expect(p).rejects.toThrow("first");
  });

  it("waits for every task to settle before it throws", async () => {
    const slow = deferred<void>();
    let settled = false;
    const p = allInOrder([
      async () => {
        throw new Error("fast failure");
      },
      async () => {
        await slow.promise;
        settled = true;
      },
    ] as const);
    let done = false;
    p.catch(() => {
      done = true;
    });
    for (let i = 0; i < 5; i++) await Promise.resolve();
    expect(done).toBe(false);
    slow.resolve();
    await expect(p).rejects.toThrow("fast failure");
    expect(settled).toBe(true);
  });

  it("turns a synchronous throw into a rejection", async () => {
    await expect(
      allInOrder([
        () => {
          throw new Error("sync");
        },
      ] as const),
    ).rejects.toThrow("sync");
  });
});
