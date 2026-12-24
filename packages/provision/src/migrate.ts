import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import type { Cf, D1Result } from "./cf.js";
import type { Env, Topology } from "./names.js";
import type { WorkspaceObjects } from "./r2s3.js";
import { workspaceId } from "./shared.js";

type Cell =
  | string
  | number
  | null
  | ArrayBuffer
  | Uint8Array
  | { integer: string };
export type Snapshot = { name: string; columns: string[]; rows: Cell[][] }[];

/**
 * Returns true if the snapshot's `ai_byok_credentials` table contains any
 * non-tombstone row or any row with non-null `key_ciphertext`. Missing table,
 * empty table, and tombstone-only rows (`tombstone = 1` AND
 * `key_ciphertext IS NULL`) return false. Fails closed if the table exists
 * without the expected columns.
 */
export function snapshotHasActiveByokCredentials(snapshot: Snapshot): boolean {
  const table = snapshot.find((t) => t.name === "ai_byok_credentials");
  if (!table) return false;
  const tombstoneIdx = table.columns.indexOf("tombstone");
  const cipherIdx = table.columns.indexOf("key_ciphertext");
  if (tombstoneIdx < 0 || cipherIdx < 0)
    throw new Error("Unknown ai_byok_credentials schema");
  return table.rows.some((row) => {
    const tomb = row[tombstoneIdx];
    const isTombstone =
      tomb === 1 ||
      (typeof tomb === "object" &&
        tomb !== null &&
        "integer" in tomb &&
        tomb.integer === "1");
    return !isTombstone || row[cipherIdx] !== null;
  });
}
const hash = () => createHash("sha256");
const sha = (data: unknown) =>
  hash().update(JSON.stringify(data)).digest("hex");
const binary = (cell: Cell) =>
  cell instanceof ArrayBuffer
    ? new Uint8Array(cell)
    : cell instanceof Uint8Array
      ? cell
      : null;
function wire(cell: Cell) {
  const b = binary(cell);
  return b ? { blob: Buffer.from(b).toString("base64") } : cell;
}
export function snapshotDigest(snapshot: Snapshot) {
  const tables = snapshot.map(({ name, columns, rows }) => {
    const h = hash().update(JSON.stringify(columns));
    for (const row of rows)
      h.update("\n").update(JSON.stringify(row.map(wire)));
    return { name, rowCount: rows.length, sha256: h.digest("hex") };
  });
  return {
    tables,
    totalRows: tables.reduce((n, t) => n + t.rowCount, 0),
    sha256: sha(tables),
  };
}
export type Verification = ReturnType<typeof snapshotDigest> & {
  foreignKeyOk: boolean;
};
export function verifyDigest(
  source: ReturnType<typeof snapshotDigest>,
  dest: Verification,
) {
  if (
    !dest.foreignKeyOk ||
    source.sha256 !== dest.sha256 ||
    source.totalRows !== dest.totalRows ||
    source.tables.length !== dest.tables.length ||
    source.tables.some((t, i) => {
      const d = dest.tables[i];
      return (
        !d ||
        d.name !== t.name ||
        d.rowCount !== t.rowCount ||
        d.sha256 !== t.sha256
      );
    })
  )
    throw new Error("Snapshot verification failed");
}

// One JSON line per table header or row. Stream across service boundaries so
// RPC never has to serialize the whole database into one message.
export function snapshotStream(data: Snapshot) {
  function* lines() {
    for (const { name, columns, rows } of data) {
      yield { name, columns };
      for (const row of rows) yield row.map(wire);
    }
  }
  const it = lines();
  return new ReadableStream<Uint8Array>({
    type: "bytes",
    pull(controller) {
      const next = it.next();
      if (next.done) controller.close();
      else
        controller.enqueue(
          new TextEncoder().encode(`${JSON.stringify(next.value)}\n`),
        );
    },
  });
}
export async function readSnapshot(
  stream: ReadableStream<Uint8Array>,
): Promise<Snapshot> {
  const data: Snapshot = [];
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let rest = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    const lines = (rest + decoder.decode(value, { stream: true })).split("\n");
    rest = lines.pop() ?? "";
    for (const line of lines) {
      const item = JSON.parse(line);
      if (Array.isArray(item)) {
        const t = data.at(-1);
        if (!t || item.length !== t.columns.length)
          throw new Error("Invalid snapshot row");
        t.rows.push(
          item.map((c) =>
            c?.blob !== undefined
              ? Uint8Array.from(Buffer.from(c.blob, "base64")).buffer
              : c,
          ),
        );
      } else data.push({ name: item.name, columns: item.columns, rows: [] });
    }
  }
  if (rest || decoder.decode() || !data.length)
    throw new Error("Incomplete snapshot");
  return data;
}

const quote = (s: string) => `"${s.replaceAll('"', '""')}"`;
type Db = Pick<Cf, "accountId" | "d1Query" | "d1Batch">;
function checked(result: D1Result[], n: number) {
  if (result.length !== n || result.some((r) => r.success === false))
    throw new Error("D1 migration failed");
  return result;
}
function database(cf: Db, accountId: string, id: string) {
  if (cf.accountId !== accountId || !id)
    throw new Error("Invalid migration database");
  return {
    async query(sql: string, params: unknown[] = []) {
      const rows = checked(await cf.d1Query(id, sql, params), 1)[0]?.results;
      if (!rows) throw new Error("Missing D1 results");
      return rows;
    },
    async batch(statements: { sql: string; params?: unknown[] }[]) {
      if (statements.length)
        checked(
          await cf.d1Batch(id, statements, { once: true }),
          statements.length,
        );
    },
  };
}
type Database = ReturnType<typeof database>;
const stagePrefix = "__oa_migration_stage_";
async function layout(db: Database) {
  const tables = await db.query(`select name,wr from pragma_table_list
    where schema='main' and type in ('table','virtual')
    and (name not glob 'sqlite_*' or name='sqlite_sequence')
    and name not glob '_cf_*' and name not glob '${stagePrefix}*'
    order by name='sqlite_sequence', name`);
  if (!tables.length) throw new Error("Missing destination schema");
  const result = [];
  for (const t of tables) {
    const name = String(t.name);
    const info = await db.query(
      "select name,pk from pragma_table_info(?) order by cid",
      [name],
    );
    const columns = info.map((c) => String(c.name));
    if (!t.wr) columns.unshift("_rowid_");
    const order = t.wr
      ? info
          .filter((c) => c.pk)
          .sort((a, b) => Number(a.pk) - Number(b.pk))
          .map((c) => quote(String(c.name)))
          .join(",")
      : "_rowid_";
    result.push({ name, columns, order });
  }
  return result;
}
function projection(col: string, i: number) {
  const c = quote(col);
  return `CASE WHEN typeof(${c})='integer' AND ${c} NOT BETWEEN -9007199254740991 AND 9007199254740991 THEN CAST(${c} AS TEXT) ELSE ${c} END AS v${i}, typeof(${c}) AS t${i}`;
}
function decode(value: unknown, type: unknown): Cell {
  if (type === "integer" && typeof value === "string")
    return { integer: value };
  if (type === "blob") {
    if (value instanceof ArrayBuffer) return value;
    if (
      value instanceof Uint8Array ||
      (Array.isArray(value) &&
        value.every((n) => Number.isInteger(n) && n >= 0 && n <= 255))
    )
      return Uint8Array.from(value).buffer;
  }
  if (
    (type === "null" && value === null) ||
    (type === "text" && typeof value === "string") ||
    (typeof value === "number" &&
      (type === "integer"
        ? Number.isSafeInteger(value)
        : type === "real" && Number.isFinite(value)))
  )
    return value;
  throw new Error("Invalid D1 snapshot cell");
}
export async function d1ExportSnapshot(
  cf: Db,
  accountId: string,
  dbId: string,
): Promise<Snapshot> {
  const db = database(cf, accountId, dbId);
  const data: Snapshot = [];
  for (const { name, columns, order } of await layout(db)) {
    const rows: Cell[][] = [];
    const sql = `select ${columns.map(projection)} from ${quote(name)} order by ${order} limit ? offset ?`;
    for (;;) {
      const page = await db.query(sql, [128, rows.length]);
      for (const r of page)
        rows.push(columns.map((_, i) => decode(r[`v${i}`], r[`t${i}`])));
      if (page.length < 128) break;
    }
    data.push({ name, columns, rows });
  }
  return data;
}
function bind(cell: Cell, params: unknown[]) {
  const bytes = binary(cell);
  if (bytes) {
    params.push(Buffer.from(bytes).toString("hex"));
    return "unhex(?)";
  }
  if (cell !== null && typeof cell === "object") {
    if (
      !("integer" in cell) ||
      !/^-?\d{1,19}$/.test(cell.integer) ||
      BigInt.asIntN(64, BigInt(cell.integer)).toString() !== cell.integer
    )
      throw new Error("Invalid snapshot integer");
    params.push(cell.integer);
    return "cast(? as integer)";
  }
  params.push(cell);
  return "?";
}
// Stage in the offline target only. Separate REST batches cannot share a
// deferred-FK transaction. Publish all tables together, including cycles,
// with triggers disabled only inside the final transaction.
export async function d1ImportSnapshot(
  cf: Db,
  accountId: string,
  dbId: string,
  data: Snapshot,
  applyMigrations?: () => Promise<void>,
) {
  await applyMigrations?.();
  const db = database(cf, accountId, dbId);
  const tables = await layout(db);
  if (
    tables.length !== data.length ||
    tables.some(
      ({ name, columns }, i) =>
        data[i]?.name !== name ||
        JSON.stringify(columns) !== JSON.stringify(data[i]?.columns),
    )
  )
    throw new Error("Snapshot schema mismatch");
  const triggers = await db.query(
    "select name,sql from sqlite_master where type='trigger' order by rowid",
  );
  const publish = [
    "PRAGMA defer_foreign_keys=ON",
    ...triggers.map((t) => `drop trigger ${quote(String(t.name))}`),
    ...tables.map((t) => `delete from ${quote(t.name)}`),
  ];
  for (const { name, columns, rows } of data) {
    const stage = quote(stagePrefix + name);
    const cols = columns.map((_, i) => `c${i}`);
    const drop = `drop table if exists ${stage}`;
    if (name === "sqlite_sequence") publish.push("delete from sqlite_sequence");
    if (rows.length) {
      await db.batch([
        { sql: drop },
        { sql: `create table ${stage} (${cols})` },
      ]);
      let batch: { sql: string; params: unknown[] }[] = [];
      let size = 0;
      for (const row of rows) {
        if (row.length !== columns.length)
          throw new Error("Snapshot row mismatch");
        const params: unknown[] = [];
        const sql = `insert into ${stage} values (${row.map((c) => bind(c, params))})`;
        const rowSize = JSON.stringify(params).length;
        if (batch.length >= 50 || size + rowSize > 256000) {
          await db.batch(batch);
          batch = [];
          size = 0;
        }
        size += rowSize;
        batch.push({ sql, params });
      }
      await db.batch(batch);
      publish.push(
        `insert into ${quote(name)} (${columns.map(quote)}) select ${cols} from ${stage} order by rowid`,
      );
    }
    publish.push(drop);
  }
  publish.push(...triggers.map((t) => String(t.sql)));
  await db.batch(publish.map((sql) => ({ sql })));
  if ((await db.query("pragma foreign_key_check")).length)
    throw new Error("Invalid snapshot references");
  const dest = {
    ...snapshotDigest(await d1ExportSnapshot(cf, accountId, dbId)),
    foreignKeyOk: true,
  };
  verifyDigest(snapshotDigest(data), dest);
  return dest;
}

export function checkObjectKey(key: string) {
  if (
    !key ||
    key.startsWith("..") ||
    /[\\\p{Cc}]|%(?:2e|2f|5c|25)/iu.test(key) ||
    key.split("/").some((part) => !part || part === "." || part === "..")
  )
    throw new Error("Invalid workspace object key");
}
export type MigrationStep = <T>(
  name: string,
  work: () => Promise<T>,
) => Promise<T>;
export async function copyR2BetweenDedicatedAndShared(
  store: WorkspaceObjects | (() => Promise<WorkspaceObjects>),
  env: Env,
  id: string,
  target: Topology,
  online = false,
  run: MigrationStep = (_, work) => work(),
) {
  const client = async () => (typeof store === "function" ? store() : store);
  const phase = online ? "online" : "delta";
  let pageNumber = 0;
  if (
    !workspaceId(id) ||
    !["prod", "staging"].includes(env) ||
    !["shared", "dedicated"].includes(target)
  )
    throw new Error("Invalid workspace");
  const base = env === "prod" ? "oa-p-" : "oa-s-";
  const shared = { bucket: `${base}shared-files`, prefix: `${id}/` };
  const dedicated = { bucket: base + id, prefix: "" };
  const [src, dst] =
    target === "shared"
      ? ([dedicated, shared] as const)
      : ([shared, dedicated] as const);
  const list = async ({ bucket, prefix }: typeof shared) => {
    const map = new Map<string, { size: number; etag: string }>();
    let cursor: string | undefined;
    do {
      const page: Awaited<ReturnType<WorkspaceObjects["list"]>> = await run(
        `r2_${phase}_list_${pageNumber++}`,
        async () => (await client()).list(bucket, prefix, cursor),
      );
      for (const { key, size, etag } of page.objects) {
        if (
          !key.startsWith(prefix) ||
          !Number.isSafeInteger(size) ||
          size < 0 ||
          !etag
        )
          throw new Error("Invalid R2 manifest");
        const k = key.slice(prefix.length);
        checkObjectKey(k);
        if (map.has(k)) throw new Error("Duplicate object");
        map.set(k, { size, etag });
      }
      if (cursor && cursor === page.cursor)
        throw new Error("Invalid R2 cursor");
      cursor = page.cursor;
    } while (cursor);
    return map;
  };
  const manifest = (m: Awaited<ReturnType<typeof list>>) =>
    sha([...m].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  const source = await list(src);
  const dest = await list(dst);
  // Keep the plan deterministic across Workflow replays. Only the list
  // pages and counters cross checkpoints, never credentials or file bodies.
  type Op = { key: string; action: "copy" | "remove" | "compare" };
  const pending: Op[] = [];
  let totalBytes = 0;
  let copied = 0;
  for (const [key, obj] of source) {
    totalBytes += obj.size;
    const old = dest.get(key);
    if (old?.size === obj.size && old.etag === obj.etag) continue;
    pending.push({ key, action: "copy" });
    copied++;
  }
  if (!online)
    for (const key of dest.keys())
      if (!source.has(key)) pending.push({ key, action: "remove" });
  const batches = async (label: string, ops: Op[], after?: typeof dest) => {
    for (let i = 0; i < ops.length; i += 50) {
      const chunk = ops.slice(i, i + 50);
      await run(`r2_${phase}_${label}_${i / 50}`, async () => {
        const api = await client();
        for (const { key, action } of chunk) {
          if (action === "remove") {
            await api.remove(dst.bucket, dst.prefix + key);
            continue;
          }
          const obj = source.get(key);
          if (!obj) throw new Error("Missing source");
          if (action === "copy") {
            await api.copy(
              src.bucket,
              src.prefix + key,
              dst.bucket,
              dst.prefix + key,
              obj.etag,
            );
          } else {
            const replacement = after?.get(key);
            if (
              !api.digest ||
              !replacement ||
              (await api.digest(src.bucket, src.prefix + key, obj.etag)) !==
                (await api.digest(
                  dst.bucket,
                  dst.prefix + key,
                  replacement.etag,
                ))
            )
              throw new Error("Multipart R2 digest mismatch");
          }
        }
        return chunk.length;
      });
    }
  };
  await batches("write", pending);
  const manifestSha256 = manifest(source);
  if (!online) {
    const after = await list(dst);
    if (
      after.size !== source.size ||
      manifest(await list(src)) !== manifestSha256
    )
      throw new Error("R2 manifest mismatch");
    const verify: Op[] = [];
    for (const [key, obj] of source) {
      const other = after.get(key);
      if (other?.size !== obj.size) throw new Error("R2 manifest mismatch");
      if (other.etag === obj.etag) continue;
      // CopyObject can normalize a multipart ETag. Compare both streams
      // under If-Match rather than accepting a same-size replacement.
      if (!/-[1-9]\d*$/.test(obj.etag)) throw new Error("R2 manifest mismatch");
      verify.push({ key, action: "compare" });
    }
    await batches("verify", verify, after);
  }
  return {
    objectCount: source.size,
    totalBytes,
    copied,
    skipped: source.size - copied,
    manifestSha256,
  };
}
