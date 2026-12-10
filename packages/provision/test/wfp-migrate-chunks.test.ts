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
  migrationChunks,
  migrationSql,
} from "../src/wfp.js";

const enc = (s: string) => new TextEncoder().encode(s);
const file = (n: number, sql: string): ReleaseFile => ({
  name: `${String(n).padStart(4, "0")}_m${n}.sql`,
  bytes: enc(sql),
});
const bytesOf = (c: ReleaseFile[]) =>
  c.reduce((t, f) => t + enc(migrationSql(f)).byteLength + 1, 0);

describe("migrationSql", () => {
  it("is the file, a terminator when it has none, and its row", () => {
    expect(migrationSql(file(1, "CREATE TABLE a (x);\n\n"))).toBe(
      "CREATE TABLE a (x);\nINSERT INTO d1_migrations (name) VALUES ('0001_m1.sql');",
    );
    expect(migrationSql(file(2, "CREATE TABLE b (x)"))).toBe(
      "CREATE TABLE b (x);\nINSERT INTO d1_migrations (name) VALUES ('0002_m2.sql');",
    );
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
    expect(chunks.flat().map((f) => f.name)).toEqual(files.map((f) => f.name));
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
    expect(chunks.map((c) => c.map((f) => f.name))).toEqual([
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
