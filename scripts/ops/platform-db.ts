#!/usr/bin/env node
// The platform-db target of deploy-hosted-platform.sh (design v7 8.4): brings
// oa-<p>-platform up to every pinned migration in apps/platform-db, and reads
// it back. First in the deploy order.
//   1. The lock holds (check-migration-lock.mjs): every file pinned, unchanged;
//      and every pin the tag shares with main's lock (MAIN_MIGRATION_LOCK)
//      matches it: a tag may add a migration, never edit one and re-pin it
//      (pinDrift). Main may be ahead by migrations newer than the tag's newest
//      (skipped, logged); a main pin the tag dropped still refuses.
//   2. Tracker platform_migrations (name, sha256, applied_at). A tracker row
//      that isn't a pinned prefix stops the run. Every 0001-0005 file not in
//      the tracker (all of them when it is empty or absent) is detected by
//      schema (each file's own tables, indexes, triggers and added columns,
//      derived by applying the files here) and recorded with its pin when
//      fully there; a file only partly there, or a gap, stops the run. So a
//      run that stopped between applying or detecting a file and recording it
//      converges on the next (those files ADD COLUMN, which can't rerun).
//   3. Shape check, before any file is recorded: every table, view and index
//      that 0006-0008 create and that exists must match PRAGMA table_info,
//      index_list and index_info exactly, and each index and view its
//      sqlite_master.sql (whitespace collapsed: a partial index's WHERE, a
//      view's body). IF NOT EXISTS would keep an old shape (#859's
//      hand-applied signups); the fix is a new migration.
//   4. Each pinned file not in the tracker, in order: apply, insert its row,
//      read the row back. Every statement is IF NOT EXISTS, so a rerun is safe.
//   5. Read back: the tracker lists every pinned file with its pin, and every
//      0006-0008 object exists with exactly its shape.
// VERIFY_ONLY=1 reads and compares only, and fails while a file is pending.
// The tracker is created first with 0008's own statement, so 0001-0005 can be
// recorded before 0008 runs.
// The token goes in a request header, never argv, and is never printed.
// Usage: CLOUDFLARE_API_TOKEN CLOUDFLARE_ACCOUNT_ID PLATFORM_DB_ID MAIN_MIGRATION_LOCK [VERIFY_ONLY]
//   node scripts/ops/platform-db.ts staging|prod
// The fleet's gate (#1229), same token and ids, no lock needed:
//   node scripts/ops/platform-db.ts mark-verified staging|prod vX.Y.Z
//     writes platform_state `platform_verified:<version>` once every Worker's
//     read-back passed (a rerun keeps the first time; D1 errors are retried);
//   node scripts/ops/platform-db.ts unmark-verified staging|prod
//     deletes every `platform_verified:*` key (a break-glass run).
//   The log names the mark and nothing else (no counts).
// The read-only check before a release writes anything (deploy-env.sh
// --preflight): same token, ids and MAIN_MIGRATION_LOCK; only SELECTs.
//   node scripts/ops/platform-db.ts preflight staging|prod
//     the tracker must be a prefix of this commit's pinned files, each with its
//     pin (a row the commit lacks, or another sha256, refuses); files the
//     tracker lacks are pending, which passes; a missing tracker counts as none.
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { lockProblems } from "./check-migration-lock.mjs";

export class Refused extends Error {}

type Row = Record<string, unknown>;
type All = (sql: string, params?: SQLInputValue[]) => Promise<Row[]>;
/** The live database: rows for a statement, or a file run whole. Both throw on failure. */
export interface Db {
  all: All;
  exec: (sql: string) => Promise<void>;
}
export interface Migration {
  name: string;
  sql: string;
  sha256: string;
}
interface Shape {
  columns: string[];
  indexes: Record<string, string>;
}
interface Expected {
  markers: Record<string, string[]>;
  shapes: Record<string, Shape>;
  /** Index and view name -> its normalized sqlite_master.sql (0006 onward). */
  sqls: Record<string, string>;
}
interface Obj {
  type: string;
  name: string;
  table: string;
}

/** Files 0006 onward are shape-checked; earlier ones are detected by schema. */
const FIRST_CHECKED = "0006";
const TRACKER = /CREATE TABLE IF NOT EXISTS platform_migrations \([^;]*\);/;

/**
 * main's lock against the tag's (design v7 8.4): the tag's own lock vouches
 * only for itself, so every file both locks pin must have the same pin. A
 * changed pin is an edited migration re-pinned, which never reaches a database
 * that recorded the old file. The tag may pin new files. A pin only on main is
 * a migration added after the tag was cut when its name sorts after the tag's
 * newest pin (`aheadOnMain`, skipped for this deploy); at or before it, the
 * tag dropped a pin (a problem). If a newer tag already applied an ahead
 * migration, the tracker check refuses this tag's deploy.
 */
export function pinDrift(
  mainLockFile: string,
  tagLockFile: string,
): { problems: string[]; aheadOnMain: string[] } {
  const pins = (f: string, what: string): Record<string, unknown> => {
    let lock: { pins?: unknown };
    try {
      lock = JSON.parse(readFileSync(f, "utf8"));
    } catch {
      throw new Refused(`${what} migration lock is missing or not JSON`);
    }
    if (
      !lock?.pins ||
      typeof lock.pins !== "object" ||
      Array.isArray(lock.pins)
    )
      throw new Refused(`${what} migration lock has no pins`);
    return lock.pins as Record<string, unknown>;
  };
  const main = pins(mainLockFile, "main's");
  const tag = pins(tagLockFile, "the tag's");
  if (!Object.keys(main).length)
    throw new Refused("main's migration lock has no pins");
  if (!Object.keys(tag).length)
    throw new Refused("the tag's migration lock has no pins");
  const newest = Object.keys(tag).sort().at(-1) as string;
  const problems: string[] = [];
  const aheadOnMain: string[] = [];
  for (const [name, sha] of Object.entries(main)) {
    if (!(name in tag)) {
      if (name > newest) aheadOnMain.push(name);
      else problems.push(`${name} is pinned on main, not in the tag`);
    } else if (tag[name] !== sha)
      problems.push(`${name}'s pin differs from main's (an edited migration)`);
  }
  aheadOnMain.sort();
  return { problems, aheadOnMain };
}

/** The pinned migrations in `dir`, in order. */
export function loadMigrations(dir: string, lockFile: string): Migration[] {
  let lock: Parameters<typeof lockProblems>[1];
  try {
    lock = JSON.parse(readFileSync(lockFile, "utf8"));
  } catch {
    throw new Refused("the migration lock is missing or not JSON");
  }
  const problems = lockProblems(dir, lock);
  if (problems.length) throw new Refused(problems.join("; "));
  return readdirSync(dir)
    .filter((f) => f.endsWith(".sql"))
    .sort()
    .map((name) => {
      const sql = readFileSync(join(dir, name), "utf8");
      const sha256 = createHash("sha256").update(sql).digest("hex");
      return { name, sql, sha256 };
    });
}

// Schema reads, the same against node:sqlite (expected) and D1 (live).
const objects = async (all: All): Promise<Obj[]> =>
  (
    await all(
      "SELECT type, name, tbl_name FROM sqlite_master WHERE name NOT LIKE 'sqlite\\_%' ESCAPE '\\' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\' AND name <> 'd1_migrations' ORDER BY type, name",
    )
  ).map((r) => ({
    type: String(r.type),
    name: String(r.name),
    table: String(r.tbl_name),
  }));
const columns = async (all: All, t: string): Promise<string[]> =>
  (await all(`PRAGMA table_info(${q(t)})`)).map((c) =>
    [c.name, c.type, c.notnull, c.dflt_value, c.pk].map(String).join("|"),
  );
const SHAPE_CONCURRENCY = 8;

/** Wraps `all` with a single shared semaphore so total in-flight D1 calls stay <= limit (#644). */
function limitAll(all: All, limit: number): All {
  let active = 0;
  const waiting: (() => void)[] = [];
  return async (sql, params) => {
    if (active < limit) {
      active++;
    } else {
      await new Promise<void>((resolve) => {
        waiting.push(resolve);
      });
    }
    try {
      return await all(sql, params);
    } finally {
      const next = waiting.shift();
      if (next) next();
      else active--;
    }
  };
}

const indexes = async (all: All, t: string) => {
  const list = await all(`PRAGMA index_list(${q(t)})`);
  const entries = await Promise.all(
    list.map(async (i) => {
      const cols = (await all(`PRAGMA index_info(${q(String(i.name))})`)).map(
        (c) => `${c.seqno}:${c.name}`,
      );
      return [
        String(i.name),
        `unique=${i.unique} origin=${i.origin} partial=${i.partial} cols=${cols.join(",")}`,
      ] as const;
    }),
  );
  return Object.fromEntries(entries);
};
/** An object's sqlite_master.sql, whitespace collapsed; "" when it has none. */
const sqlOf = async (all: All, name: string): Promise<string> => {
  const r = await all("SELECT sql FROM sqlite_master WHERE name = ?", [name]);
  const v = r[0]?.sql;
  return typeof v === "string"
    ? v.replace(/\s+/g, " ").trim().replace(/;$/, "")
    : "";
};
/** All index and view sqlite_master.sql rows in one query (#644). */
const allSqls = async (all: All): Promise<Record<string, string>> => {
  const out: Record<string, string> = {};
  for (const r of await all(
    "SELECT name, sql FROM sqlite_master WHERE type IN ('index', 'view')",
  )) {
    const v = r.sql;
    out[String(r.name)] =
      typeof v === "string"
        ? v.replace(/\s+/g, " ").trim().replace(/;$/, "")
        : "";
  }
  return out;
};
// Names come from sqlite_master of the files we ship; quoted all the same.
const q = (n: string) => `"${n.replaceAll('"', '""')}"`;

/** markers: what one file adds: "table:x", "index:x", "column:t.c", ... */
const local =
  (db: DatabaseSync): All =>
  async (sql, params) =>
    db.prepare(sql).all(...(params ?? [])) as Row[];

async function markersOf(
  db: DatabaseSync,
  before: Awaited<ReturnType<typeof snapshot>>,
): Promise<string[]> {
  const all = local(db);
  const now = await objects(all);
  const had = new Set(before.objects.map((o) => `${o.type}:${o.name}`));
  const out = now
    .map((o) => `${o.type}:${o.name}`)
    .filter((k) => !had.has(k) && !k.startsWith("index:sqlite_autoindex"));
  for (const o of before.objects.filter((o) => o.type === "table")) {
    const was = new Set(before.cols[o.name]);
    for (const c of await columns(all, o.name))
      if (!was.has(c)) out.push(`column:${o.name}.${c.split("|")[0]}`);
  }
  return out;
}

async function snapshot(db: DatabaseSync) {
  const all = local(db);
  const objs = await objects(all);
  const cols: Record<string, string[]> = {};
  for (const o of objs.filter((o) => o.type === "table"))
    cols[o.name] = await columns(all, o.name);
  return { objects: objs, cols };
}

/**
 * What the pinned files build, from a local SQLite: per file its markers
 * (0001-0005 detection), and the shapes of every table, view and index of
 * the checked files (0006 onward).
 */
export async function expected(migrations: Migration[]): Promise<Expected> {
  const db = new DatabaseSync(":memory:");
  const all = local(db);
  const markers: Record<string, string[]> = {};
  const checked: string[] = [];
  const texts: string[] = [];
  for (const m of migrations) {
    const before = await snapshot(db);
    db.exec(m.sql);
    const ks = await markersOf(db, before);
    markers[m.name] = ks;
    if (m.name >= FIRST_CHECKED)
      for (const k of ks) {
        const [type, name] = k.split(":") as [string, string];
        if (type === "table" || type === "view") checked.push(name);
        if (type === "index" || type === "view") texts.push(name);
      }
  }
  const sqls: Record<string, string> = {};
  for (const n of texts) sqls[n] = await sqlOf(all, n);
  const shapes: Record<string, Shape> = {};
  for (const t of checked)
    shapes[t] = {
      columns: await columns(all, t),
      indexes: await indexes(all, t),
    };
  db.close();
  return { markers, shapes, sqls };
}

/**
 * What the live database may hold before a run, once the first `k` files are
 * applied: each object as those `k` files leave it, and an object only a later
 * file makes as that file leaves it (a hand-applied file). The final shape
 * would refuse every pending ALTER TABLE file (0009 on v0.89.0).
 */
async function priorShapes(
  migrations: Migration[],
  k: number,
): Promise<Expected> {
  const out = await expected(migrations.slice(0, k));
  for (let j = k + 1; j <= migrations.length; j++) {
    const at = await expected(migrations.slice(0, j));
    for (const [t, s] of Object.entries(at.shapes)) out.shapes[t] ??= s;
    for (const [n, s] of Object.entries(at.sqls)) out.sqls[n] ??= s;
  }
  return out;
}

/** The live database's shape problems against `want` (missing objects only when strict). */
async function shapeProblems(
  all: All,
  want: Expected,
  strict: boolean,
): Promise<{
  problems: string[];
  live: Map<string, Obj>;
  colsByTable: Map<string, string[]>;
}> {
  const [objList, liveSqls] = await Promise.all([
    objects(all),
    Object.keys(want.sqls).length > 0 ? allSqls(all) : Promise.resolve({}),
  ]);
  const live = new Map(objList.map((o) => [o.name, o]));
  const colsByTable = new Map<string, string[]>();
  const tableChecks = await Promise.all(
    Object.entries(want.shapes).map(async ([t, w]) => {
      const errs: string[] = [];
      if (!live.has(t)) {
        if (strict) errs.push(`${t} is missing`);
        return errs;
      }
      const [cols, idx] = await Promise.all([columns(all, t), indexes(all, t)]);
      colsByTable.set(t, cols);
      if (JSON.stringify(cols) !== JSON.stringify(w.columns))
        errs.push(
          `${t} has columns ${cols.join(", ")}; want ${w.columns.join(", ")}`,
        );
      for (const [n, s] of Object.entries(idx))
        if (w.indexes[n] !== s)
          errs.push(
            w.indexes[n] === undefined
              ? `${t} has an index ${n} the migrations don't make`
              : `index ${n} on ${t} is ${s}; want ${w.indexes[n]}`,
          );
      if (strict)
        for (const n of Object.keys(w.indexes))
          if (idx[n] === undefined) errs.push(`index ${n} on ${t} is missing`);
      return errs;
    }),
  );
  const out = tableChecks.flat();
  for (const [n, w] of Object.entries(want.sqls)) {
    if (!live.has(n)) continue;
    const got = (liveSqls as Record<string, string>)[n] ?? "";
    if (got !== w) out.push(`${n} is \`${got}\`; want \`${w}\``);
  }
  return { problems: out, live, colsByTable };
}

/**
 * Which of `candidates` (untracked 0001-0005 files, in order) the live
 * database has, by schema: a prefix of them, never partial.
 */
async function detect(
  all: All,
  candidates: Migration[],
  want: Expected,
): Promise<Migration[]> {
  const live = new Set((await objects(all)).map((o) => `${o.type}:${o.name}`));
  const colsOf: Record<string, string[]> = {};
  const has = async (k: string) => {
    if (!k.startsWith("column:")) return live.has(k);
    const [t, c] = k.slice("column:".length).split(".") as [string, string];
    if (!live.has(`table:${t}`)) return false;
    colsOf[t] ??= (await columns(all, t)).map((x) => x.split("|")[0] as string);
    return colsOf[t].includes(c);
  };
  const found: Migration[] = [];
  let gap: string | null = null;
  for (const m of candidates) {
    const ks = want.markers[m.name] ?? [];
    let n = 0;
    for (const k of ks) if (await has(k)) n++;
    if (n > 0 && n < ks.length)
      throw new Refused(
        `${m.name} is only partly applied (${n} of ${ks.length} of its objects); fix it by hand, then rerun`,
      );
    if (n === 0) {
      gap ??= m.name;
      continue;
    }
    if (gap)
      throw new Refused(`${m.name} is applied but ${gap} is not; refusing`);
    found.push(m);
  }
  return found;
}

/**
 * Migrates (or, verifyOnly, checks) the live database. `db.all(sql, params)`
 * returns rows; `db.exec(sql)` runs a file. Both throw on any failure.
 */
export async function run({
  db,
  migrations,
  verifyOnly,
  now,
  log,
}: {
  db: Db;
  migrations: Migration[];
  verifyOnly: boolean;
  now: () => number;
  log: (s: string) => void;
}): Promise<void> {
  const all: All = limitAll(
    (sql, params) => db.all(sql, params),
    SHAPE_CONCURRENCY,
  );
  const want = await expected(migrations);
  const pins = new Map(migrations.map((m) => [m.name, m.sha256]));

  const tracked = async () => {
    const t = await all(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'platform_migrations'",
    );
    if (t.length === 0) return null;
    return (
      await all("SELECT name, sha256 FROM platform_migrations ORDER BY name")
    ).map((r) => ({ name: String(r.name), sha256: String(r.sha256) }));
  };
  const rows = await tracked();
  let recorded: Set<string>;
  let bootstrap: Migration[];
  if (rows && rows.length > 0) {
    rows.forEach((r, i) => {
      if (!pins.has(r.name))
        throw new Refused(`the tracker lists ${r.name}, which is not pinned`);
      if (pins.get(r.name) !== r.sha256)
        throw new Refused(`the tracker's sha256 for ${r.name} is not its pin`);
      if (migrations[i]?.name !== r.name)
        throw new Refused(
          `the tracker is not a prefix of the pinned files (at ${r.name})`,
        );
    });
    recorded = new Set(rows.map((r) => r.name));
  } else {
    recorded = new Set();
  }
  const untrackedLegacy = migrations.filter(
    (m) => m.name < FIRST_CHECKED && !recorded.has(m.name),
  );
  bootstrap =
    untrackedLegacy.length > 0 ? await detect(all, untrackedLegacy, want) : [];

  const pending = migrations.filter(
    (m) => !recorded.has(m.name) && !bootstrap.includes(m),
  );
  // Fast path (#644): when platform_migrations already matches every pinned
  // migration (names, order and sha256 verified above) and nothing will run,
  // skip the redundant pre-migration shapeProblems() and second tracked() read
  // and perform one single strict shape + marker verification pass.
  const noChanges =
    rows !== null && bootstrap.length === 0 && pending.length === 0;

  if (!noChanges) {
    const before = (
      await shapeProblems(
        all,
        await priorShapes(migrations, recorded.size + bootstrap.length),
        false,
      )
    ).problems;
    if (before.length)
      throw new Refused(
        `the live schema differs from the migrations (add a new numbered migration): ${before.join("; ")}`,
      );
  }

  if (verifyOnly) {
    if (bootstrap.length || pending.length)
      throw new Refused(
        `not migrated: ${[...bootstrap, ...pending].map((m) => m.name).join(", ")} not in the tracker`,
      );
  } else if (!noChanges) {
    const record = async (m: Migration) => {
      await all(
        "INSERT INTO platform_migrations (name, sha256, applied_at) VALUES (?, ?, ?)",
        [m.name, m.sha256, now()],
      );
      const back = await all(
        "SELECT sha256 FROM platform_migrations WHERE name = ?",
        [m.name],
      );
      if (back.length !== 1 || String(back[0]?.sha256) !== m.sha256)
        throw new Refused(`${m.name}: the tracker row did not read back`);
    };
    if (!rows) {
      const ddl = migrations.map((m) => TRACKER.exec(m.sql)?.[0]).find(Boolean);
      if (!ddl) throw new Refused("no migration creates platform_migrations");
      await db.exec(ddl);
    }
    for (const m of bootstrap) {
      await record(m);
      log(`${m.name}: present, recorded`);
    }
    for (const m of pending) {
      await db.exec(m.sql);
      await record(m);
      log(`${m.name}: applied`);
    }
  }

  if (!noChanges) {
    const after = await tracked();
    const names = (after ?? []).map((r) => r.name).join(",");
    if (names !== migrations.map((m) => m.name).join(","))
      throw new Refused(`the tracker lists '${names}' after the run`);
    for (const r of after ?? [])
      if (pins.get(r.name) !== r.sha256)
        throw new Refused(`the tracker's sha256 for ${r.name} is not its pin`);
  }
  const checked = await shapeProblems(all, want, true);
  const shapes = checked.problems;
  const live = new Set(
    [...checked.live.values()].map((o) => `${o.type}:${o.name}`),
  );
  const missingMarkerTables = new Set<string>();
  for (const ks of Object.values(want.markers))
    for (const k of ks) {
      if (!k.startsWith("column:")) {
        if (!live.has(k)) shapes.push(`${k} is missing`);
        continue;
      }
      const [t] = k.slice("column:".length).split(".") as [string, string];
      if (live.has(`table:${t}`) && !checked.colsByTable.has(t))
        missingMarkerTables.add(t);
    }
  await Promise.all(
    [...missingMarkerTables].map(async (t) => {
      checked.colsByTable.set(t, await columns(all, t));
    }),
  );
  for (const ks of Object.values(want.markers))
    for (const k of ks) {
      if (!k.startsWith("column:")) continue;
      const [t, c] = k.slice("column:".length).split(".") as [string, string];
      const cs = live.has(`table:${t}`)
        ? (checked.colsByTable.get(t) ?? []).map((x) => x.split("|")[0])
        : [];
      if (!cs.includes(c)) shapes.push(`${k} is missing`);
    }
  if (shapes.length)
    throw new Refused(
      noChanges
        ? `the live schema differs from the migrations (add a new numbered migration): ${shapes.join("; ")}`
        : `read back: ${shapes.join("; ")}`,
    );
  log(`${migrations.length} migrations tracked, shapes match`);
}

/**
 * The read-only check before a deploy writes anything: the tracker table's rows
 * must be a prefix of the pinned files, each with its pin. Pending files pass
 * (additive migrations are the deploy's to apply), and a database without the
 * tracker counts as none applied. Only SELECTs. Returns the counts.
 */
export async function preflightTracker({
  db,
  migrations,
  table,
}: {
  db: Db;
  migrations: Migration[];
  table: "platform_migrations" | "billing_migrations" | "gateway_migrations";
}): Promise<{ tracked: number; pending: number }> {
  const exists = await db.all(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?1",
    [table],
  );
  const rows = exists.length
    ? (await db.all(`SELECT name, sha256 FROM ${table} ORDER BY name`)).map(
        (r) => ({ name: String(r.name), sha256: String(r.sha256) }),
      )
    : [];
  const pins = new Map(migrations.map((m) => [m.name, m.sha256]));
  rows.forEach((r, i) => {
    if (!pins.has(r.name))
      throw new Refused(`the tracker lists ${r.name}, which is not pinned`);
    if (pins.get(r.name) !== r.sha256)
      throw new Refused(`the tracker's sha256 for ${r.name} is not its pin`);
    if (migrations[i]?.name !== r.name)
      throw new Refused(
        `the tracker is not a prefix of the pinned files (at ${r.name})`,
      );
  });
  return { tracked: rows.length, pending: migrations.length - rows.length };
}

const INSTALL_ID_RE = /^i[a-z0-9]{11}$/;

/** Reads the committed FLEET_CANARY var for `env` from scheduler's wrangler.jsonc. */
export function configuredFleetCanary(
  configPath: string,
  env: "staging" | "prod",
): string | null {
  let raw: string;
  try {
    raw = readFileSync(configPath, "utf8");
  } catch {
    throw new Refused(`cannot read scheduler config at ${configPath}`);
  }
  const stripped = raw.replace(
    /("(?:\\.|[^"\\])*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//g,
    (_m, str) => str ?? "",
  );
  let parsed: { env?: Record<string, { vars?: Record<string, unknown> }> };
  try {
    parsed = JSON.parse(stripped) as typeof parsed;
  } catch {
    throw new Refused(`scheduler config at ${configPath} is not valid JSONC`);
  }
  const v = parsed.env?.[env]?.vars?.FLEET_CANARY;
  const id = typeof v === "string" ? v.trim() : "";
  return INSTALL_ID_RE.test(id) ? id : null;
}

export interface CanaryPreflightResult {
  status:
    | "disabled"
    | "no_installs_table"
    | "unprovisioned"
    | "ok (shared)"
    | "ok (dedicated)";
  canaryId: string | null;
  dedicatedNonTest: number;
}

/**
 * Read-only rollout preflight (#1118): verifies the commit's configured
 * FLEET_CANARY is eligible for the live fleet topology using SELECTs only.
 * A shared canary cannot verify dedicated upgrades while any non-deleted
 * dedicated non-test install exists; test-hook-only dedicated installs do not
 * disqualify a shared canary.
 */
export async function preflightCanary({
  db,
  canaryId,
}: {
  db: Db;
  canaryId: string | null;
}): Promise<CanaryPreflightResult> {
  if (!canaryId)
    return { status: "disabled", canaryId: null, dedicatedNonTest: 0 };
  const exists = await db.all(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'installs'",
  );
  if (exists.length === 0)
    return { status: "no_installs_table", canaryId, dedicatedNonTest: 0 };
  const [canaryRows, dedicatedRows, nonTestRows] = await Promise.all([
    db.all(
      "SELECT id, state, topology, COALESCE(test_hooks, 0) AS test_hooks FROM installs WHERE id = ?1",
      [canaryId],
    ),
    db.all(
      "SELECT COUNT(*) AS n FROM installs WHERE topology IS NOT 'shared' AND state <> 'deleted' AND COALESCE(test_hooks, 0) = 0",
    ),
    db.all(
      "SELECT COUNT(*) AS n FROM installs WHERE state <> 'deleted' AND COALESCE(test_hooks, 0) = 0",
    ),
  ]);
  const dedicatedNonTest = Number(dedicatedRows[0]?.n ?? 0);
  const totalNonTest = Number(nonTestRows[0]?.n ?? 0);
  const canaryRow = canaryRows[0];
  if (!canaryRow) {
    if (totalNonTest === 0)
      return { status: "unprovisioned", canaryId, dedicatedNonTest };
    throw new Refused(
      `canary_unavailable: configured FLEET_CANARY ${canaryId} does not exist in installs while ${totalNonTest} active non-test install(s) exist. Recovery: explicitly configure an eligible active non-test canary in FLEET_CANARY (never auto-select a customer install), or clear FLEET_CANARY to pause rollouts.`,
    );
  }
  const state = String(canaryRow.state ?? "");
  const topology = String(canaryRow.topology ?? "");
  const testHooks = Number(canaryRow.test_hooks ?? 0);
  if (state !== "active" && state !== "upgrading")
    throw new Refused(
      `canary_unavailable: configured FLEET_CANARY ${canaryId} is in state '${state}' (must be 'active' or 'upgrading'). Recovery: explicitly configure an eligible active non-test canary in FLEET_CANARY (never auto-select a customer install).`,
    );
  if (testHooks !== 0)
    throw new Refused(
      `canary_unavailable: configured FLEET_CANARY ${canaryId} has test_hooks=1 and cannot lead fleet rollouts. Recovery: explicitly configure an active non-test (test_hooks=0) canary in FLEET_CANARY.`,
    );
  if (topology === "shared") {
    if (dedicatedNonTest > 0)
      throw new Refused(
        `canary_topology_mismatch: configured FLEET_CANARY ${canaryId} is shared, which cannot verify dedicated upgrades while ${dedicatedNonTest} non-deleted dedicated non-test install(s) exist (fleet upgrades will stall and never reach fleet_done). Recovery: migrate or delete the dedicated non-test install(s) to return to an all-shared fleet, or explicitly configure a dedicated canary in FLEET_CANARY (never auto-select a customer install).`,
      );
    return { status: "ok (shared)", canaryId, dedicatedNonTest };
  }
  if (topology !== "dedicated")
    throw new Refused(
      `canary_unavailable: configured FLEET_CANARY ${canaryId} has unknown topology '${topology}'. Recovery: explicitly configure an eligible canary in FLEET_CANARY.`,
    );
  return { status: "ok (dedicated)", canaryId, dedicatedNonTest };
}

const STABLE_TAG = /^v(\d+\.\d+\.\d+)$/;
/** D1 errors are retried: this many attempts, backing off 1 s, then 2 s. */
export const MARK_ATTEMPTS = 3;
const MARK_BACKOFF_MS = 1_000;

async function retried<T>(
  sleep: (ms: number) => Promise<void>,
  f: () => Promise<T>,
): Promise<T> {
  for (let n = 1; ; n++) {
    try {
      return await f();
    } catch (e) {
      if (n >= MARK_ATTEMPTS) throw e;
      await sleep(MARK_BACKOFF_MS * 2 ** (n - 1));
    }
  }
}

/**
 * Writes platform_state `platform_verified:<version>` (the tag without its v;
 * the key the scheduler's fleet duty reads, FLEET_VERIFIED_PREFIX + the target)
 * and reads it back.
 */
export async function markVerified({
  db,
  tag,
  now,
  sleep,
  log,
}: {
  db: Db;
  tag: string;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  log: (s: string) => void;
}): Promise<void> {
  const m = STABLE_TAG.exec(tag);
  if (!m) throw new Refused("tag must be a stable vX.Y.Z");
  const key = `platform_verified:${m[1]}`;
  const t = now();
  await retried(sleep, async () => {
    await db.all(
      "INSERT INTO platform_state (key, value, updated_at) VALUES (?1, ?2, ?2) ON CONFLICT (key) DO NOTHING",
      [key, t],
    );
    const back = await db.all(
      "SELECT value FROM platform_state WHERE key = ?1",
      [key],
    );
    if (back.length !== 1 || typeof back[0]?.value !== "number")
      throw new Refused("read back: the mark is not there");
  });
  log(`${key} written`);
}

/** Deletes every platform_verified:* key, and reads back that none is left. */
export async function unmarkVerified({
  db,
  sleep,
  log,
}: {
  db: Db;
  sleep: (ms: number) => Promise<void>;
  log: (s: string) => void;
}): Promise<void> {
  await retried(sleep, async () => {
    await db.all(
      "DELETE FROM platform_state WHERE key GLOB 'platform_verified:*'",
    );
    const left = await db.all(
      "SELECT key FROM platform_state WHERE key GLOB 'platform_verified:*' LIMIT 1",
    );
    if (left.length) throw new Refused("read back: a mark is still there");
  });
  log("platform_verified marks cleared");
}

/** D1 over the REST API: /query, the token in a header. */
export function d1({
  token,
  accountId,
  databaseId,
  fetch: f = fetch,
}: {
  token: string;
  accountId: string;
  databaseId: string;
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
}): Db {
  const url = `https://api.cloudflare.com/client/v4/accounts/${accountId}/d1/database/${databaseId}/query`;
  type Result = { success?: boolean; results?: Row[] };
  const call = async (
    sql: string,
    params?: SQLInputValue[],
  ): Promise<Result[]> => {
    let body: { success?: unknown; result?: unknown; errors?: unknown };
    try {
      const res = await f(url, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(params ? { sql, params } : { sql }),
      });
      body = (await res.json()) as typeof body;
    } catch {
      throw new Refused(
        "D1 query failed: network error or unparsable response",
      );
    }
    if (body?.success !== true || !Array.isArray(body.result))
      throw new Refused(
        `D1 query failed: ${JSON.stringify(body?.errors ?? null)}`,
      );
    const result = body.result as Result[];
    for (const r of result)
      if (r?.success === false)
        throw new Refused("D1 query failed: a statement failed");
    return result;
  };
  return {
    all: async (sql, params) => (await call(sql, params))[0]?.results ?? [],
    exec: async (sql) => {
      await call(sql);
    },
  };
}

// Run as a script (paths compared after symlinks, as macOS's /var is one).
if (
  process.argv[1] &&
  realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1])
) {
  const mode =
    process.argv[2] === "mark-verified" ||
    process.argv[2] === "unmark-verified" ||
    process.argv[2] === "preflight"
      ? process.argv[2]
      : null;
  const env = mode ? process.argv[3] : process.argv[2];
  const fail = (msg: string, code = 1): never => {
    console.error(msg);
    process.exit(code);
  };
  if (env !== "staging" && env !== "prod")
    fail(
      "usage: platform-db.ts [mark-verified staging|prod vX.Y.Z | unmark-verified staging|prod | preflight staging|prod | staging|prod]",
      2,
    );
  if (mode === "mark-verified" && !process.argv[4])
    fail(`usage: platform-db.ts ${mode} staging|prod vX.Y.Z`, 2);
  const { CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID, PLATFORM_DB_ID } =
    process.env;
  if (!CLOUDFLARE_API_TOKEN) fail("CLOUDFLARE_API_TOKEN is required", 2);
  if (!/^[0-9a-f]{32}$/.test(CLOUDFLARE_ACCOUNT_ID ?? ""))
    fail("CLOUDFLARE_ACCOUNT_ID must be 32 hex", 2);
  if (
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(
      PLATFORM_DB_ID ?? "",
    )
  )
    fail("PLATFORM_DB_ID must be a uuid", 2);
  if (mode && mode !== "preflight") {
    try {
      const db = d1({
        token: CLOUDFLARE_API_TOKEN as string,
        accountId: CLOUDFLARE_ACCOUNT_ID as string,
        databaseId: PLATFORM_DB_ID as string,
      });
      const log = (s: string) => console.log(`oa-${env?.[0]}-platform: ${s}`);
      // MARK_SLEEP_MS=0 (tests): the retries' waits cost nothing.
      const sleep = (ms: number) =>
        new Promise<void>((r) =>
          setTimeout(r, process.env.MARK_SLEEP_MS === "0" ? 0 : ms),
        );
      if (mode === "mark-verified")
        await markVerified({
          db,
          tag: process.argv[4] as string,
          now: () => Date.now(),
          sleep,
          log,
        });
      else await unmarkVerified({ db, sleep, log });
      process.exit(0);
    } catch (e) {
      fail(
        `oa-${env?.[0]}-platform: ${e instanceof Refused ? e.message : "failed"}; refusing`,
      );
    }
  }
  // main's lock (deploy-hosted-platform.yml copies it from main's checkout).
  const mainLock = process.env.MAIN_MIGRATION_LOCK;
  if (!mainLock)
    fail("MAIN_MIGRATION_LOCK (main's migration-lock.json) is required", 2);
  const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
  const lockFile = join(root, "apps/platform-db/migration-lock.json");
  const verifyOnly = Boolean(process.env.VERIFY_ONLY);
  try {
    const drift = pinDrift(mainLock as string, lockFile);
    if (drift.problems.length) throw new Refused(drift.problems.join("; "));
    for (const n of drift.aheadOnMain)
      console.error(
        `oa-${env?.[0]}-platform: main pins ${n}, not in this tag yet; skipped`,
      );
    if (mode === "preflight") {
      const db = d1({
        token: CLOUDFLARE_API_TOKEN as string,
        accountId: CLOUDFLARE_ACCOUNT_ID as string,
        databaseId: PLATFORM_DB_ID as string,
      });
      const r = await preflightTracker({
        db,
        migrations: loadMigrations(
          join(root, "apps/platform-db/migrations"),
          lockFile,
        ),
        table: "platform_migrations",
      });
      const canary = await preflightCanary({
        db,
        canaryId: configuredFleetCanary(
          join(root, "apps/scheduler/wrangler.jsonc"),
          env as "staging" | "prod",
        ),
      });
      console.log(
        `oa-${env?.[0]}-platform: preflight ok, ${r.tracked} tracked, ${r.pending} pending, canary ${canary.status}`,
      );
      process.exit(0);
    }
    await run({
      db: d1({
        token: CLOUDFLARE_API_TOKEN as string,
        accountId: CLOUDFLARE_ACCOUNT_ID as string,
        databaseId: PLATFORM_DB_ID as string,
      }),
      migrations: loadMigrations(
        join(root, "apps/platform-db/migrations"),
        lockFile,
      ),
      verifyOnly,
      now: () => Date.now(),
      log: (s) => console.log(`oa-${env?.[0]}-platform: ${s}`),
    });
  } catch (e) {
    fail(
      `oa-${env?.[0]}-platform: ${e instanceof Refused ? e.message : "failed"}; refusing`,
    );
  }
}
