#!/usr/bin/env node
// Read-only Workers for Platforms (WfP) retirement readiness checker (cloud #990).
//
// Proves every prerequisite before removing dispatch_namespaces bindings or
// deleting an empty dispatch namespace:
//   1. Zero non-deleted `dedicated` installs (ordinary, retained/untracked rl-*
//      fixtures, and disposable fixtures).
//   2. Zero open platform jobs (status not in done/failed/cancelled/canceled).
//   3. Zero active install leases (lease IS NOT NULL AND lease_until > now) and
//      zero unexpired staging_fixtures / staging_fixture_leases reservations.
//   4. Every non-deleted `shared` install that still retains dedicated rollback
//      resources (d1_id, kv_id, or rl_ns >= 0) has a hosted_audit `job.done`
//      record for `migrate_to_shared` AND has cleared the 168h (7-day) rollback
//      retention window (docs/ops/shared-runtime.md).
//   5. On staging: `staging_fixture_sets` has a published_target (revision > 0)
//      whose required retained roles are all backed by live `shared` installs
//      and no bound role still points to `dedicated`.
//   6. Live Cloudflare dispatch namespace reports script_count === 0 AND the
//      paginated GET /scripts list returns 0 scripts.
//
// Strictly read-only: only SELECT queries against platform D1 and GET requests
// against Cloudflare's dispatch namespace endpoints. Never mutates state.
// Token is sent only in the Authorization header, never argv or logs.
//
// Usage:
//   CLOUDFLARE_API_TOKEN=... CLOUDFLARE_ACCOUNT_ID=... PLATFORM_DB_ID=... \
//     node --experimental-strip-types scripts/ops/wfp-retire-readiness.ts staging|prod
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { isRetainedRole, requiredRoles } from "../ci/cloud-fixture-manifest.ts";

export const RETENTION_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

export const DISPATCH_NAMESPACES = {
  staging: "oa-staging",
  prod: "oa-prod",
} as const;

export type TargetEnv = keyof typeof DISPATCH_NAMESPACES;

export type Row = Record<string, unknown>;

export interface ReadOnlyDb {
  all: (sql: string, params?: unknown[]) => Promise<Row[]>;
}

export interface NamespaceSnapshot {
  scriptCount: number;
  listedScripts: string[];
}

export interface ReadOnlyNamespace {
  read: () => Promise<NamespaceSnapshot>;
}

export interface RetentionPendingItem {
  installId: string;
  slug: string;
  state: string;
  reason: "retention_window_active" | "missing_migration_audit";
  completedAt: number | null;
  completedAtIso: string | null;
  eligibleAt: number | null;
  eligibleAtIso: string | null;
  remainingMs: number | null;
  retainedResources: {
    d1Id: boolean;
    kvId: boolean;
    rlNs: boolean;
  };
}

export interface ReadinessCounts {
  dedicatedTotal: number;
  dedicatedNonFixture: number;
  dedicatedRetainedOrUntrackedFixtures: number;
  dedicatedDisposableFixtures: number;
  openJobs: number;
  activeInstallLeases: number;
  unexpiredFixtureLeases: number;
  unexpiredFixtureLeaseRows: number;
  retainedDedicatedResources: number;
  retentionPending: number;
  namespaceScriptCount: number;
  namespaceListedScripts: number;
}

export interface StagingSuccessorsStatus {
  checked: boolean;
  ok: boolean;
  publishedTarget: string | null;
  revision: number | null;
  requiredRoles: string[];
  missingOrUnprovenRoles: string[];
  dedicatedBoundRoles: string[];
}

export interface WfpReadinessReport {
  env: TargetEnv;
  namespace: string;
  now: number;
  nowIso: string;
  ready: boolean;
  blockers: string[];
  counts: ReadinessCounts;
  retentionPending: RetentionPendingItem[];
  stagingSuccessors: StagingSuccessorsStatus;
}

export class ReadinessError extends Error {}

const WRITE_SQL_RE =
  /\b(?:INSERT|UPDATE|DELETE|REPLACE|DROP|ALTER|CREATE|ATTACH|DETACH|VACUUM|REINDEX|PRAGMA|BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE)\b/i;

/**
 * Strips SQL comments and single-quoted string literals so read-only validation
 * checks actual SQL syntax rather than values inside quotes.
 */
function stripSqlLiteralsAndComments(sql: string): string {
  return sql
    .replace(/--[^\n]*/g, " ")
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/'(?:''|[^'])*'/g, "''");
}

/** Refuses any non-SELECT SQL statement before it can touch D1. */
export function assertReadOnlySql(sql: string): void {
  const cleaned = stripSqlLiteralsAndComments(sql).trim();
  if (!cleaned) throw new ReadinessError("Empty SQL query refused");
  const withoutTrailingSemi = cleaned.replace(/;\s*$/, "");
  if (withoutTrailingSemi.includes(";"))
    throw new ReadinessError("Multi-statement SQL query refused");
  if (!/^(?:SELECT|WITH)\b/i.test(withoutTrailingSemi))
    throw new ReadinessError("Non-SELECT SQL query refused");
  if (WRITE_SQL_RE.test(withoutTrailingSemi))
    throw new ReadinessError("Mutating SQL keyword refused");
}

const isSafeInt = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v);

const toNonNegInt = (v: unknown): number | null => {
  if (typeof v === "number" && Number.isSafeInteger(v) && v >= 0) return v;
  if (typeof v === "bigint" && v >= 0n && v <= BigInt(Number.MAX_SAFE_INTEGER))
    return Number(v);
  return null;
};

const toInt = (v: unknown): number | null => {
  if (typeof v === "number" && Number.isSafeInteger(v)) return v;
  if (
    typeof v === "bigint" &&
    v >= BigInt(Number.MIN_SAFE_INTEGER) &&
    v <= BigInt(Number.MAX_SAFE_INTEGER)
  )
    return Number(v);
  return null;
};

/** Read-only D1 REST client: enforces assertReadOnlySql on every call. */
export function readOnlyD1({
  token,
  accountId,
  databaseId,
  fetch: f = fetch,
}: {
  token: string;
  accountId: string;
  databaseId: string;
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
}): ReadOnlyDb {
  const url = `https://api.cloudflare.com/client/v4/accounts/${accountId}/d1/database/${databaseId}/query`;
  type Result = { success?: boolean; results?: Row[] };
  return {
    all: async (sql: string, params?: unknown[]): Promise<Row[]> => {
      assertReadOnlySql(sql);
      let body: { success?: unknown; result?: unknown; errors?: unknown };
      try {
        const res = await f(url, {
          method: "POST",
          redirect: "error",
          headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify(params ? { sql, params } : { sql }),
        });
        body = (await res.json()) as typeof body;
      } catch {
        throw new ReadinessError(
          "D1 query failed: network error or unparsable response",
        );
      }
      if (body?.success !== true || !Array.isArray(body.result))
        throw new ReadinessError(
          `D1 query failed: ${JSON.stringify(body?.errors ?? null)}`,
        );
      const results = body.result as Result[];
      for (const r of results) {
        if (r?.success === false)
          throw new ReadinessError("D1 query failed: statement error");
      }
      return results[0]?.results ?? [];
    },
  };
}

const MAX_SCRIPT_PAGES = 100;
const SCRIPTS_PER_PAGE = 100;

/** Read-only Cloudflare dispatch namespace reader: strictly GET requests only. */
export function readOnlyDispatchNamespace({
  token,
  accountId,
  namespace,
  fetch: f = fetch,
}: {
  token: string;
  accountId: string;
  namespace: string;
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
}): ReadOnlyNamespace {
  const base = `https://api.cloudflare.com/client/v4/accounts/${accountId}/workers/dispatch/namespaces/${encodeURIComponent(namespace)}`;
  const cfGet = async (
    url: string,
    what: string,
  ): Promise<{
    result?: unknown;
    result_info?: { total_pages?: unknown };
  }> => {
    let res: Response;
    let body: {
      success?: unknown;
      result?: unknown;
      result_info?: { total_pages?: unknown };
      errors?: unknown;
    };
    try {
      res = await f(url, {
        method: "GET",
        redirect: "error",
        headers: {
          authorization: `Bearer ${token}`,
        },
      });
      body = (await res.json()) as typeof body;
    } catch {
      throw new ReadinessError(
        `${what} failed: network error or unparsable response`,
      );
    }
    if (!res.ok || body?.success !== true)
      throw new ReadinessError(
        `${what} failed (HTTP ${res.status}): ${JSON.stringify(body?.errors ?? null)}`,
      );
    return body;
  };

  return {
    read: async (): Promise<NamespaceSnapshot> => {
      const info = await cfGet(base, `dispatch namespace ${namespace} info`);
      const scriptCount = toNonNegInt(
        (info.result as { script_count?: unknown } | null)?.script_count,
      );
      if (scriptCount === null)
        throw new ReadinessError(
          `dispatch namespace ${namespace} info missing numeric script_count`,
        );

      const seen = new Set<string>();
      for (let page = 1; page <= MAX_SCRIPT_PAGES; page++) {
        const list = await cfGet(
          `${base}/scripts?per_page=${SCRIPTS_PER_PAGE}&page=${page}`,
          `dispatch namespace ${namespace} scripts page ${page}`,
        );
        if (!Array.isArray(list.result))
          throw new ReadinessError(
            `dispatch namespace ${namespace} scripts page ${page} returned non-array result`,
          );
        const before = seen.size;
        for (const item of list.result) {
          const id = (item as { id?: unknown } | null)?.id;
          if (typeof id !== "string" || !id)
            throw new ReadinessError(
              `dispatch namespace ${namespace} scripts entry missing id`,
            );
          seen.add(id);
        }
        const totalPages = toNonNegInt(list.result_info?.total_pages);
        if (totalPages !== null) {
          if (page >= totalPages) break;
        } else if (
          list.result.length < SCRIPTS_PER_PAGE ||
          seen.size <= before
        ) {
          break;
        }
        if (page === MAX_SCRIPT_PAGES)
          throw new ReadinessError(
            `dispatch namespace ${namespace} scripts listing exceeded ${MAX_SCRIPT_PAGES} pages`,
          );
      }

      return {
        scriptCount,
        listedScripts: [...seen].sort(),
      };
    },
  };
}

export interface EvaluateOptions {
  env: TargetEnv;
  db: ReadOnlyDb;
  namespaceReader: ReadOnlyNamespace;
  namespace?: string;
  now?: number;
}

export async function evaluateWfpReadiness(
  opts: EvaluateOptions,
): Promise<WfpReadinessReport> {
  const { env, db, namespaceReader } = opts;
  const expectedNs = DISPATCH_NAMESPACES[env];
  const namespace = opts.namespace ?? expectedNs;
  if (namespace !== expectedNs)
    throw new ReadinessError(
      `Namespace mismatch for ${env}: expected ${expectedNs}, got ${namespace}`,
    );
  const now = opts.now ?? Date.now();
  if (!isSafeInt(now) || now <= 0)
    throw new ReadinessError("now must be a positive epoch ms integer");

  const blockers: string[] = [];

  // 1. Non-deleted dedicated installs (broken down by fixture classification).
  const dedicatedRows = await db.all(
    `SELECT
       i.id,
       i.slug,
       i.state,
       i.test_hooks,
       f.install_id AS fixture_install_id,
       f.role_state AS fixture_role_state
     FROM installs i
     LEFT JOIN staging_fixtures f ON f.install_id = i.id
     WHERE i.state <> 'deleted' AND i.topology = 'dedicated'
     ORDER BY i.id`,
  );
  let dedicatedNonFixture = 0;
  let dedicatedRetainedOrUntrackedFixtures = 0;
  let dedicatedDisposableFixtures = 0;
  for (const r of dedicatedRows) {
    const slug = String(r.slug ?? "");
    const testHooks = toInt(r.test_hooks) ?? 0;
    const hasFixtureRow = r.fixture_install_id !== null;
    const roleState =
      typeof r.fixture_role_state === "string" ? r.fixture_role_state : null;
    if (testHooks === 0) {
      dedicatedNonFixture++;
    } else if (
      hasFixtureRow &&
      roleState === "disposable" &&
      !slug.startsWith("rl-")
    ) {
      dedicatedDisposableFixtures++;
    } else {
      dedicatedRetainedOrUntrackedFixtures++;
    }
  }
  const dedicatedTotal = dedicatedRows.length;
  if (dedicatedTotal > 0) {
    blockers.push(
      `dedicated installs remain: total=${dedicatedTotal} (nonFixture=${dedicatedNonFixture}, retainedOrUntrackedFixtures=${dedicatedRetainedOrUntrackedFixtures}, disposableFixtures=${dedicatedDisposableFixtures})`,
    );
  }

  // 2. Open jobs.
  const openJobRows = await db.all(
    `SELECT id, kind, install_id, status
     FROM jobs
     WHERE status NOT IN ('done', 'failed', 'cancelled', 'canceled')
     ORDER BY created_at, id`,
  );
  const openJobs = openJobRows.length;
  if (openJobs > 0) {
    blockers.push(`open jobs remain: ${openJobs}`);
  }

  // 3. Active install leases and unexpired staging fixture leases.
  const activeLeaseRows = await db.all(
    `SELECT id, slug, lease, lease_until
     FROM installs
     WHERE lease IS NOT NULL AND (lease_until IS NULL OR lease_until > ?1)
     ORDER BY id`,
    [now],
  );
  const activeInstallLeases = activeLeaseRows.length;
  if (activeInstallLeases > 0) {
    blockers.push(`active install leases remain: ${activeInstallLeases}`);
  }

  const unexpiredFixtureRows = await db.all(
    `SELECT install_id, slug, topology, role_state, lease_id, expires_at
     FROM staging_fixtures
     WHERE role_state <> 'retired'
       AND lease_id IS NOT NULL
       AND (signup_id IS NULL OR lease_id <> 'released-' || signup_id)
       AND expires_at > ?1
     ORDER BY expires_at, install_id`,
    [now],
  );
  const unexpiredFixtureLeases = unexpiredFixtureRows.length;
  if (unexpiredFixtureLeases > 0) {
    blockers.push(
      `unexpired staging_fixtures leases remain: ${unexpiredFixtureLeases}`,
    );
  }

  const unexpiredFixtureLeaseRowsList = await db.all(
    `SELECT lease_id, install_id, generation, purpose, expires_at
     FROM staging_fixture_leases
     WHERE released_at IS NULL AND expires_at > ?1
     ORDER BY expires_at, install_id`,
    [now],
  );
  const unexpiredFixtureLeaseRows = unexpiredFixtureLeaseRowsList.length;
  if (unexpiredFixtureLeaseRows > 0) {
    blockers.push(
      `unexpired staging_fixture_leases rows remain: ${unexpiredFixtureLeaseRows}`,
    );
  }

  // 4. Retained dedicated rollback resources on shared installs + 168h window.
  // Native shared installs have d1_id IS NULL, kv_id IS NULL, and rl_ns < 0.
  const retainedRows = await db.all(
    `SELECT
       i.id,
       i.slug,
       i.state,
       i.d1_id,
       i.kv_id,
       i.rl_ns,
       (
         SELECT MAX(a.at)
         FROM hosted_audit a
         WHERE a.install_id = i.id
           AND a.action = 'job.done'
           AND json_valid(a.detail)
           AND json_extract(a.detail, '$.kind') = 'migrate_to_shared'
       ) AS audit_completed_at,
       (
         SELECT MAX(j.finished_at)
         FROM jobs j
         WHERE j.install_id = i.id
           AND j.kind = 'update'
           AND j.status = 'done'
           AND j.finished_at IS NOT NULL
           AND json_valid(j.args)
           AND json_extract(j.args, '$.action') = 'migrate_to_shared'
       ) AS job_finished_at
     FROM installs i
     WHERE i.state <> 'deleted'
       AND i.topology = 'shared'
       AND (i.d1_id IS NOT NULL OR i.kv_id IS NOT NULL OR i.rl_ns >= 0)
     ORDER BY i.id`,
  );

  const retentionPending: RetentionPendingItem[] = [];
  for (const r of retainedRows) {
    const installId = String(r.id ?? "");
    const slug = String(r.slug ?? "");
    const state = String(r.state ?? "");
    const rlNs = toInt(r.rl_ns);
    const retainedResources = {
      d1Id: r.d1_id !== null && r.d1_id !== undefined,
      kvId: r.kv_id !== null && r.kv_id !== undefined,
      rlNs: rlNs !== null && rlNs >= 0,
    };
    const auditCompletedAt = toNonNegInt(r.audit_completed_at);
    const jobFinishedAt = toNonNegInt(r.job_finished_at);
    if (auditCompletedAt === null || auditCompletedAt === 0) {
      retentionPending.push({
        installId,
        slug,
        state,
        reason: "missing_migration_audit",
        completedAt: null,
        completedAtIso: null,
        eligibleAt: null,
        eligibleAtIso: null,
        remainingMs: null,
        retainedResources,
      });
      blockers.push(
        `retention: ${slug} (${installId}) retains dedicated resources with missing hosted_audit migrate_to_shared job.done timestamp`,
      );
      continue;
    }
    const completedAt =
      jobFinishedAt !== null && jobFinishedAt > auditCompletedAt
        ? jobFinishedAt
        : auditCompletedAt;
    const eligibleAt = completedAt + RETENTION_WINDOW_MS;
    if (eligibleAt > now) {
      const eligibleAtIso = new Date(eligibleAt).toISOString();
      const remainingMs = eligibleAt - now;
      retentionPending.push({
        installId,
        slug,
        state,
        reason: "retention_window_active",
        completedAt,
        completedAtIso: new Date(completedAt).toISOString(),
        eligibleAt,
        eligibleAtIso,
        remainingMs,
        retainedResources,
      });
      blockers.push(
        `retention: ${slug} (${installId}) inside 168h rollback window until ${eligibleAtIso} (${remainingMs}ms remaining)`,
      );
    }
  }

  // 5. Staging shared role successors in staging_fixture_sets.
  const requiredRetainedRoles = [...requiredRoles()]
    .filter((r) => isRetainedRole(r))
    .sort();
  let stagingSuccessors: StagingSuccessorsStatus = {
    checked: false,
    ok: true,
    publishedTarget: null,
    revision: null,
    requiredRoles: [],
    missingOrUnprovenRoles: [],
    dedicatedBoundRoles: [],
  };
  if (env === "staging") {
    const setRows = await db.all(
      `SELECT target, published_target, revision, bindings
       FROM staging_fixture_sets
       WHERE environment = 'staging'
       LIMIT 1`,
    );
    const setRow = setRows[0];
    const publishedTarget =
      typeof setRow?.published_target === "string" &&
      setRow.published_target.length > 0
        ? setRow.published_target
        : null;
    const revision = setRow ? toNonNegInt(setRow.revision) : null;
    let parsedBindings: Record<string, unknown> | null = null;
    if (typeof setRow?.bindings === "string") {
      try {
        const raw = JSON.parse(setRow.bindings) as unknown;
        if (raw && typeof raw === "object" && !Array.isArray(raw))
          parsedBindings = raw as Record<string, unknown>;
      } catch {
        parsedBindings = null;
      }
    }
    const liveSharedRows = await db.all(
      `SELECT id
       FROM installs
       WHERE state <> 'deleted' AND topology = 'shared'`,
    );
    const liveSharedIds = new Set(liveSharedRows.map((r) => String(r.id)));
    const dedicatedBoundRoles: string[] = [];
    const missingOrUnprovenRoles: string[] = [];

    if (parsedBindings) {
      for (const [role, entry] of Object.entries(parsedBindings)) {
        const topology = (entry as { topology?: unknown } | null)?.topology;
        if (topology !== "shared") dedicatedBoundRoles.push(role);
      }
      dedicatedBoundRoles.sort();
      for (const role of requiredRetainedRoles) {
        const entry = parsedBindings[role] as {
          topology?: unknown;
          installId?: unknown;
        } | null;
        if (
          !entry ||
          entry.topology !== "shared" ||
          typeof entry.installId !== "string" ||
          !liveSharedIds.has(entry.installId)
        ) {
          missingOrUnprovenRoles.push(role);
        }
      }
    } else {
      missingOrUnprovenRoles.push(...requiredRetainedRoles);
    }

    const ok =
      publishedTarget !== null &&
      revision !== null &&
      revision > 0 &&
      parsedBindings !== null &&
      dedicatedBoundRoles.length === 0 &&
      missingOrUnprovenRoles.length === 0;
    stagingSuccessors = {
      checked: true,
      ok,
      publishedTarget,
      revision,
      requiredRoles: requiredRetainedRoles,
      missingOrUnprovenRoles,
      dedicatedBoundRoles,
    };
    if (!ok) {
      const reasons: string[] = [];
      if (publishedTarget === null) reasons.push("published_target is null");
      if (revision === null || revision <= 0)
        reasons.push(`revision=${String(revision)}`);
      if (parsedBindings === null) reasons.push("bindings JSON invalid");
      if (dedicatedBoundRoles.length > 0)
        reasons.push(
          `dedicated bound roles: ${dedicatedBoundRoles.join(", ")}`,
        );
      if (missingOrUnprovenRoles.length > 0)
        reasons.push(
          `unproven shared roles: ${missingOrUnprovenRoles.join(", ")}`,
        );
      blockers.push(`staging successors not proven: ${reasons.join("; ")}`);
    }
  }

  // 6. Live Cloudflare dispatch namespace script count & list.
  const nsSnapshot = await namespaceReader.read();
  const namespaceScriptCount = nsSnapshot.scriptCount;
  const namespaceListedScripts = nsSnapshot.listedScripts.length;
  if (namespaceScriptCount > 0 || namespaceListedScripts > 0) {
    blockers.push(
      `dispatch namespace ${namespace} is not empty: script_count=${namespaceScriptCount}, listed=${namespaceListedScripts}`,
    );
  }

  return {
    env,
    namespace,
    now,
    nowIso: new Date(now).toISOString(),
    ready: blockers.length === 0,
    blockers,
    counts: {
      dedicatedTotal,
      dedicatedNonFixture,
      dedicatedRetainedOrUntrackedFixtures,
      dedicatedDisposableFixtures,
      openJobs,
      activeInstallLeases,
      unexpiredFixtureLeases,
      unexpiredFixtureLeaseRows,
      retainedDedicatedResources: retainedRows.length,
      retentionPending: retentionPending.length,
      namespaceScriptCount,
      namespaceListedScripts,
    },
    retentionPending,
    stagingSuccessors,
  };
}

export interface RunDeps {
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
  now?: () => number;
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
}

export async function run(
  args: string[],
  env: NodeJS.ProcessEnv,
  deps: RunDeps = {},
): Promise<{
  exitCode: number;
  report?: WfpReadinessReport;
  error?: string;
}> {
  const stdout = deps.stdout ?? ((line: string) => console.log(line));
  const stderr = deps.stderr ?? ((line: string) => console.error(line));
  const target = args[0];
  if (args.length !== 1 || (target !== "staging" && target !== "prod")) {
    const error = "usage: wfp-retire-readiness.ts staging|prod";
    stderr(error);
    return { exitCode: 2, error };
  }
  const {
    CLOUDFLARE_API_TOKEN,
    CLOUDFLARE_ACCOUNT_ID,
    PLATFORM_DB_ID,
    DISPATCH_NAMESPACE,
  } = env;
  if (!CLOUDFLARE_API_TOKEN) {
    const error = "CLOUDFLARE_API_TOKEN is required";
    stderr(error);
    return { exitCode: 2, error };
  }
  if (!/^[0-9a-f]{32}$/.test(CLOUDFLARE_ACCOUNT_ID ?? "")) {
    const error = "CLOUDFLARE_ACCOUNT_ID must be 32 hex";
    stderr(error);
    return { exitCode: 2, error };
  }
  if (
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(
      PLATFORM_DB_ID ?? "",
    )
  ) {
    const error = "PLATFORM_DB_ID must be a uuid";
    stderr(error);
    return { exitCode: 2, error };
  }
  const namespace = DISPATCH_NAMESPACE || DISPATCH_NAMESPACES[target];
  if (namespace !== DISPATCH_NAMESPACES[target]) {
    const error = `DISPATCH_NAMESPACE must be ${DISPATCH_NAMESPACES[target]} for ${target}`;
    stderr(error);
    return { exitCode: 2, error };
  }
  try {
    const db = readOnlyD1({
      token: CLOUDFLARE_API_TOKEN,
      accountId: CLOUDFLARE_ACCOUNT_ID as string,
      databaseId: PLATFORM_DB_ID as string,
      fetch: deps.fetch,
    });
    const namespaceReader = readOnlyDispatchNamespace({
      token: CLOUDFLARE_API_TOKEN,
      accountId: CLOUDFLARE_ACCOUNT_ID as string,
      namespace,
      fetch: deps.fetch,
    });
    const report = await evaluateWfpReadiness({
      env: target,
      db,
      namespaceReader,
      namespace,
      now: (deps.now ?? Date.now)(),
    });
    stdout(JSON.stringify(report, null, 2));
    return { exitCode: report.ready ? 0 : 1, report };
  } catch (e) {
    const error =
      e instanceof ReadinessError
        ? e.message
        : "WfP retirement readiness check failed";
    stderr(error);
    return { exitCode: 1, error };
  }
}

if (
  process.argv[1] &&
  realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1])
) {
  const result = await run(process.argv.slice(2), process.env);
  process.exit(result.exitCode);
}
