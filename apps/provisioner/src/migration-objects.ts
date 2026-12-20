import { Buffer } from "node:buffer";
import {
  type Cf,
  type MigrationStep,
  type Snapshot,
  sha256Hex,
} from "@oa/provision";
import type { DoKind, DoSnapshot } from "@oa/provision/shared";
import type { OpsCtx } from "./ops.js";
import { refused } from "./recheck.js";

const pageSize = 25;
const concurrency = 6;
type ObjectRef = [DoKind, string];
const checksum = (refs: ObjectRef[]) => sha256Hex(JSON.stringify(refs));

// Bind each page to the exported snapshot. Replay reads identifiers from
// the verified dedicated DB, never payloads or unbounded lists from the
// Workflow checkpoint. SQLite BINARY order is UTF-8 byte order.
export function inventory(data: Snapshot) {
  const pages = [];
  for (const kind of ["artifact_runtime", "bus_hub", "doc_room"] as const) {
    const table = data.find(
      (t) => t.name === (kind === "bus_hub" ? "users" : "artifacts"),
    );
    if (!table || !table.columns.includes("id"))
      throw refused("Missing DO inventory");
    const id = table.columns.indexOf("id");
    const doc = table.columns.indexOf("doc");
    const type = table.columns.indexOf("kind");
    // The pinned physical schema uses doc=1 for collaborative documents.
    const filter =
      kind !== "doc_room"
        ? ""
        : type >= 0
          ? "kind='doc'"
          : doc >= 0
            ? "doc=1"
            : null;
    if (filter === null) throw refused("Unknown document schema");
    const refs: ObjectRef[] = [];
    for (const row of table.rows) {
      if (filter && !(type >= 0 ? row[type] === "doc" : row[doc] === 1))
        continue;
      const key = row[id];
      if (typeof key !== "string" || !key || key === "." || key === "..")
        throw refused("Invalid DO name");
      refs.push([kind, kind === "bus_hub" ? `bus:${key}` : key]);
    }
    refs.sort((a, b) => Buffer.compare(Buffer.from(a[1]), Buffer.from(b[1])));
    const hashes = [];
    for (let i = 0; i < refs.length; i += pageSize)
      hashes.push(checksum(refs.slice(i, i + pageSize)));
    pages.push({ kind, filter, hashes });
  }
  return pages;
}

async function dedicated(
  ctx: OpsCtx,
  script: string,
  kind: DoKind,
  name: string,
  payload?: DoSnapshot,
) {
  if (!ctx.env.DISPATCHER) throw refused("Dedicated hosting is disabled");
  const worker = ctx.env.DISPATCHER.get(script, { props: { MIGRATION: true } });
  const url = `https://migration.internal/do/${kind}/${encodeURIComponent(name)}`;
  const res = await worker.fetch(url, {
    method: payload ? "PUT" : "GET",
    redirect: "manual",
    ...(payload
      ? {
          headers: { "content-type": "application/json" },
          body: JSON.stringify(payload),
        }
      : {}),
  });
  if (!payload && (res.status === 404 || res.status === 405))
    throw refused(
      "Source release does not support DO snapshot migration; upgrade install first",
    );
  if (!res.ok) throw refused("Dedicated DO transfer failed");
  return res.json<DoSnapshot>();
}

export async function transferObjects(
  ctx: OpsCtx,
  id: string,
  script: string,
  d1: string,
  forward: boolean,
  plan: ReturnType<typeof inventory>,
  client: () => Promise<Pick<Cf, "d1Query">>,
  run: MigrationStep,
) {
  const control = ctx.env.SHARED_CONTROL;
  if (!control) throw refused("Missing shared control");
  let copied = 0;
  for (const { kind, filter, hashes } of plan) {
    for (const [index, expected] of hashes.entries()) {
      copied += await run(`do_${kind}_${index}`, async () => {
        const table = kind === "bus_hub" ? "users" : "artifacts";
        const [page] = await (await client()).d1Query(
          d1,
          `select id from ${table} ${filter ? "where " + filter : ""} order by id collate binary limit ? offset ?`,
          [pageSize, index * pageSize],
        );
        if (!page?.results || page.success === false)
          throw refused("DO inventory unavailable");
        const rows: ObjectRef[] = page.results.map((r) => [
          kind,
          kind === "bus_hub" ? `bus:${r.id}` : String(r.id),
        ]);
        if (checksum(rows) !== expected) throw refused("DO inventory changed");
        let next = 0;
        let hasFailed = false;
        let firstError: unknown;
        const tenant = { installId: id };
        const copyOne = async (name: string) => {
          const data = forward
            ? await dedicated(ctx, script, kind, name)
            : await control.exportDo?.(tenant, kind, name);
          if (hasFailed) return 0;
          if (
            !data ||
            data.kind !== kind ||
            !Array.isArray(data.tables) ||
            typeof data.empty !== "boolean" ||
            !/^[a-f0-9]{64}$/.test(data.sha256)
          )
            throw refused("Invalid DO snapshot");
          if (data.empty) {
            if (
              Object.keys(data.kv ?? {}).length ||
              data.tables.some((t) => !Array.isArray(t?.rows) || t.rows.length)
            )
              throw refused("Invalid empty DO snapshot");
            return 0;
          }
          const result = forward
            ? await control.importDo?.(tenant, kind, name, data)
            : await dedicated(ctx, script, kind, name, data);
          if (result?.sha256 !== data.sha256)
            throw refused("DO checksum mismatch");
          return 1;
        };
        const counts = await Promise.all(
          Array.from(
            { length: Math.min(concurrency, rows.length) },
            async () => {
              let workerCount = 0;
              while (!hasFailed) {
                const row = rows[next++];
                if (!row) return workerCount;
                try {
                  workerCount += await copyOne(row[1]);
                } catch (err) {
                  if (!hasFailed) {
                    hasFailed = true;
                    firstError = err;
                  }
                  return workerCount;
                }
              }
              return workerCount;
            },
          ),
        );
        if (hasFailed) throw firstError;
        return counts.reduce((sum, n) => sum + n, 0);
      });
    }
  }
  return copied;
}
