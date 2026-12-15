import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import type { Cf } from "../src/cf.js";
import {
  copyR2BetweenDedicatedAndShared,
  d1ExportSnapshot,
  d1ImportSnapshot,
  readSnapshot,
  snapshotDigest,
  snapshotStream,
  verifyDigest,
} from "../src/migrate.js";
import { type WorkspaceObjects, workspaceObjects } from "../src/r2s3.js";
import { nodeD1 } from "./d1-node.js";

const schema = `
create table parent(id integer primary key autoincrement, value blob);
create table child(id text primary key, ref integer references parent(id)) without rowid;
create table journal(n integer);
create trigger trace after insert on parent begin insert into journal values(NEW.id); end;
insert into parent(value) values(X'0102');
`;
function fixture() {
  const sql = new DatabaseSync(":memory:");
  const db = nodeD1(sql);
  const cf: Pick<Cf, "accountId" | "d1Query" | "d1Batch"> = {
    accountId: "test",
    async d1Query(_, query, params = []) {
      const result = await db
        .prepare(query)
        .bind(...params)
        .all();
      return JSON.parse(
        JSON.stringify([result], (_, v) =>
          v instanceof Uint8Array ? Array.from(v) : v,
        ),
      );
    },
    async d1Batch(_, statements) {
      return db.batch(
        statements.map(({ sql, params = [] }) =>
          db
            .prepare(sql)
            .bind(
              ...params.map((v) => (Array.isArray(v) ? Uint8Array.from(v) : v)),
            ),
        ),
      );
    },
  };
  return { sql, cf };
}
it("paginates and restores binary, 64-bit rows, sequence, triggers and deferred FK references", async () => {
  const src = fixture();
  src.sql.exec(
    schema +
      `
 insert into child values ('key',1);
 with recursive n(i) as (select 1 union all select i+1 from n where i<280) insert into journal select i from n;
 insert into parent(id,value) values (9223372036854775806,X'00FF10');
 insert into journal(rowid,n) values(-9223372036854775808,-9223372036854775808);
 update sqlite_sequence set seq=9223372036854775807;
 `,
  );
  const data = await d1ExportSnapshot(src.cf, "test", "src");
  const table = data.find((t) => t.name === "parent");
  expect(table?.rows[1]?.[0]).toEqual({ integer: "9223372036854775806" });
  expect(table?.rows[1]?.[2]).toEqual(Uint8Array.of(0, 255, 16).buffer);
  const round = await readSnapshot(snapshotStream(data));
  expect(round).toEqual(data);
  const dst = fixture();
  const proof = await d1ImportSnapshot(
    dst.cf,
    "test",
    "dst",
    round,
    async () => {
      dst.sql.exec(schema);
    },
  );
  expect(proof).toMatchObject(snapshotDigest(data));
  expect(proof.tables.at(-1)?.name).toBe("sqlite_sequence");
  expect(dst.sql.prepare("select count(*) n from journal").get()?.n).toBe(283);
  dst.sql.exec("insert into parent(id) values(3)");
  expect(dst.sql.prepare("select count(*) n from journal").get()?.n).toBe(284);
  for (const wrong of [
    { foreignKeyOk: false },
    { sha256: "bad" },
    { tables: [] },
  ])
    expect(() => verifyDigest(proof, { ...proof, ...wrong })).toThrow();
});
it("fails closed on schema drift, foreign keys and out-of-range integers", async () => {
  const { sql, cf } = fixture();
  sql.exec(schema);
  const data = await d1ExportSnapshot(cf, "test", "src");
  await expect(
    d1ImportSnapshot(cf, "test", "dst", data.slice(1)),
  ).rejects.toThrow("schema");
  data[0]?.rows.push(["bad", 99]);
  await expect(d1ImportSnapshot(cf, "test", "dst", data)).rejects.toThrow(
    /foreign key/i,
  );
  data[0]?.rows.pop();
  data[1]?.rows.push([1, { integer: "9223372036854775808" }]);
  await expect(d1ImportSnapshot(cf, "test", "dst", data)).rejects.toThrow(
    "integer",
  );
  expect(sql.prepare("select count(*) n from parent").get()?.n).toBe(1);
});

const id = "iaaaaaaaaaaa";
const shared = "oa-s-shared-files/";
const dedicated = `oa-s-${id}/`;
function storage() {
  const keys = new Map([
    [`${dedicated}a`, "one"],
    [`${dedicated}b`, "two"],
    [`${shared}other/a`, "other"],
  ]);
  const store: WorkspaceObjects = {
    async list(bucket, prefix) {
      return {
        objects: [...keys]
          .filter(([k]) => k.startsWith(`${bucket}/${prefix}`))
          .map(([k, etag]) => ({
            key: k.slice(bucket.length + 1),
            etag,
            size: etag.length,
          })),
      };
    },
    async copy(from, key, to, dest) {
      keys.set(`${to}/${dest}`, keys.get(`${from}/${key}`) as string);
    },
    async remove(bucket, key) {
      keys.delete(`${bucket}/${key}`);
    },
  };
  return { keys, store };
}
it("reconciles overwrites and deletions between passes and reverses the prefix", async () => {
  const { keys, store } = storage();
  expect(
    await copyR2BetweenDedicatedAndShared(store, "staging", id, "shared", true),
  ).toMatchObject({ copied: 2 });
  keys.delete(`${dedicated}b`);
  keys.set(`${dedicated}a`, "new");
  keys.set(`${dedicated}c`, "extra");
  const result = await copyR2BetweenDedicatedAndShared(
    store,
    "staging",
    id,
    "shared",
  );
  expect(result).toMatchObject({ objectCount: 2, totalBytes: 8, copied: 2 });
  expect(keys.has(`${shared + id}/b`)).toBe(false);
  expect(keys.get(`${shared}other/a`)).toBe("other");
  keys.delete(`${dedicated}c`);
  expect(
    await copyR2BetweenDedicatedAndShared(store, "staging", id, "dedicated"),
  ).toMatchObject({
    copied: 1,
    skipped: 1,
    manifestSha256: result.manifestSha256,
  });
});
it("rejects traversal and manifest divergence", async () => {
  for (const k of ["../victim", "..a", "a/../b", "x/%2e%2e/a", "a\\..", "/a"]) {
    const { keys, store } = storage();
    keys.set(dedicated + k, "unsafe");
    await expect(
      copyR2BetweenDedicatedAndShared(store, "staging", id, "shared"),
    ).rejects.toThrow("key");
  }
  const { store } = storage();
  store.copy = async () => {};
  await expect(
    copyR2BetweenDedicatedAndShared(store, "staging", id, "shared"),
  ).rejects.toThrow("manifest");
});

it("signs paginated S3 lists and conditional, metadata-preserving copies only to this tenant", async () => {
  const requests: Request[] = [];
  const client = workspaceObjects({
    accountId: "a".repeat(32),
    credentials: { accessKeyId: "test", secretAccessKey: "test" },
    env: "staging",
    id,
    target: "shared",
    fetch: async (url, init) => {
      const req = new Request(url, init);
      requests.push(req);
      return new Response(
        req.method === "GET"
          ? "<ListBucketResult><KeyCount>1</KeyCount><Contents><Key>dir%2Fa%20b</Key><Size>42</Size><ETag>&quot;abc&quot;</ETag></Contents><IsTruncated>true</IsTruncated><NextContinuationToken>next+</NextContinuationToken></ListBucketResult>"
          : "<CopyObjectResult><ETag>abc</ETag></CopyObjectResult>",
      );
    },
  });
  const src = dedicated.slice(0, -1),
    dst = shared.slice(0, -1);
  expect(await client.list(src, "", "cursor+")).toEqual({
    objects: [{ key: "dir/a b", size: 42, etag: "abc" }],
    cursor: "next+",
  });
  expect(
    new URL(requests[0]?.url ?? "").searchParams.get("continuation-token"),
  ).toBe("cursor+");
  await client.copy(src, "dir/a b", dst, `${id}/dir/a b`, "abc");
  const h = requests[1]?.headers;
  expect(h?.get("authorization")).toMatch(/^AWS4-HMAC-SHA256/);
  expect(h?.get("x-amz-copy-source")).toBe(`/${dedicated}dir/a%20b`);
  expect(h?.get("x-amz-copy-source-if-match")).toBe('"abc"');
  expect(h?.get("x-amz-metadata-directive")).toBe("COPY");
  await expect(client.remove(src, "a")).rejects.toThrow();
  await expect(client.remove(dst, "other/a")).rejects.toThrow();
  await expect(client.list(dst, "")).rejects.toThrow();
  expect(requests).toHaveLength(2);
});
