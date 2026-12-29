#!/usr/bin/env node
// Read-only Workers for Platforms (WfP) retirement readiness checker (cloud #990).
//
// Proves every prerequisite before removing dispatch_namespaces bindings or
// deleting an empty dispatch namespace:
//   0. Account ID matches .github/hosted/<env>.json (and dispatch_namespace,
//      when still present, matches the target namespace; once retired/omitted
//      it defaults to DISPATCH_NAMESPACES[env]), and read-only D1 metadata
//      confirms PLATFORM_DB_ID matches the exact target database name
//      (`oa-s-platform` or `oa-p-platform`) and UUID.
//   1. Zero non-deleted `dedicated` installs (ordinary, retained/untracked
//      fixtures, and disposable fixtures).
//   2. Zero open platform jobs (status not in done/failed/cancelled/canceled).
//   3. Zero active install leases (lease IS NOT NULL AND lease_until > now) and
//      zero unexpired staging_fixtures / staging_fixture_leases reservations.
//   4. Every non-deleted `shared` install that still retains dedicated rollback
//      resources (d1_id, kv_id, or rl_ns >= 0) has a hosted_audit `job.done`
//      record for `migrate_to_shared` AND has cleared the 168h (7-day) rollback
//      retention window (docs/ops/shared-runtime.md).
//   5. On staging: `staging_fixture_sets` has a stable `published_target` equal
//      to `target` (verified in `platform_state` as `platform_verified:<target>`
//      > 0, `revision > 0`), passes full scheduler binding-map validation
//      (`isRole`, valid installId/generation/slug/testDomain, distinct
//      `installId`s, zero dedicated bound roles), satisfies scheduler `ENABLED`
//      evidence (active staging `canary` with `test_hooks = 0` and
//      `staging_fixtures_rehearsed:v1 > 0`), and backs every required retained
//      role with scheduler `REGISTERED_SHARED` + `retainedAccess` evidence
//      (signed `oidc` create job, ready admin `signups` row with
//      `send_welcome = 0`, verified `staging_fixtures` row, `shared_workspaces`
//      row, and active serving `installs` + `install_lifecycle` row without
//      holds). Requires neither an active suite lease nor the expiry switch.
//   6. Live Cloudflare dispatch namespace reports script_count === 0 AND the
//      paginated GET /scripts list returns 0 scripts.
//
// Strictly read-only: only SELECT queries against platform D1 and GET requests
// against Cloudflare's D1 metadata and dispatch namespace endpoints. Never
// mutates state. Token is sent only in the Authorization header, never argv or
// logs.
//
// Usage:
//   CLOUDFLARE_API_TOKEN=... CLOUDFLARE_ACCOUNT_ID=... PLATFORM_DB_ID=... \
//     node --experimental-strip-types scripts/ops/wfp-retire-readiness.ts staging|prod
import { readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  isRetainedRole,
  isRole,
  type Role,
  requiredRoles,
  slugFor,
  spec,
} from "../ci/cloud-fixture-manifest.ts";

export const RETENTION_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

export const DISPATCH_NAMESPACES = {
  staging: "oa-staging",
  prod: "oa-prod",
} as const;

export const PLATFORM_DB_NAMES = {
  staging: "oa-s-platform",
  prod: "oa-p-platform",
} as const;

export const ENV_ZONES = {
  staging: {
    app: "open-artifacts-staging.app",
    content: "open-artifacts-staging.page",
  },
  prod: {
    app: "open-artifacts.app",
    content: "open-artifacts.page",
  },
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

export interface HostedEnvConfig {
  accountId: string;
  dispatchNamespace: string;
  appZone: string;
  contentZone: string;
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
  target: string | null;
  publishedTarget: string | null;
  targetVerified: boolean;
  canaryActive: boolean;
  rehearsed: boolean;
  revision: number | null;
  requiredRoles: string[];
  missingOrUnprovenRoles: string[];
  dedicatedBoundRoles: string[];
  invalidBoundRoles: string[];
  duplicateInstallIds: string[];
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

const DEFAULT_HOSTED_DIR = fileURLToPath(
  new URL("../../.github/hosted", import.meta.url),
);
const HEX32_RE = /^[0-9a-f]{32}$/;
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const STABLE_VERSION_RE = /^\d{1,6}\.\d{1,6}\.\d{1,6}$/;
const INSTALL_ID_RE = /^i[a-z0-9]{11}$/;
const PLATFORM_PRINCIPAL_IDS = new Set(["i000000admin", "i00000signup"]);
const STAGING_REHEARSED_KEY = "staging_fixtures_rehearsed:v1";
const REDLINE_ACTOR = "oidc:1444667242";
const STAGING_TEST_DOMAIN = spec("rl-busa").testDomain;
const REDLINE_OWNER = `redline-owner@${STAGING_TEST_DOMAIN}`;
const DISPOSABLE_PURPOSES = new Set(["run", "interactive", "legacy"]);

const isInstallId = (s: unknown): s is string =>
  typeof s === "string" && INSTALL_ID_RE.test(s);

const isPlatformPrincipalId = (id: unknown): boolean =>
  typeof id === "string" && PLATFORM_PRINCIPAL_IDS.has(id);

function isValidSchedulerBinding(role: Role, raw: unknown): boolean {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const b = raw as Record<string, unknown>;
  return (
    isInstallId(b.installId) &&
    !isPlatformPrincipalId(b.installId) &&
    typeof b.generation === "number" &&
    Number.isSafeInteger(b.generation) &&
    b.generation > 0 &&
    b.slug === slugFor(role, b.generation) &&
    b.testDomain === spec(role).testDomain &&
    (b.topology === "dedicated" || b.topology === "shared")
  );
}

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

/** Loads and validates .github/hosted/<env>.json for account/namespace pinning. */
export function loadHostedConfig(
  env: TargetEnv,
  hostedDir = DEFAULT_HOSTED_DIR,
): HostedEnvConfig {
  const path = join(hostedDir, `${env}.json`);
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8")) as unknown;
  } catch {
    throw new ReadinessError(
      `Failed to read hosted config for ${env} at ${path}`,
    );
  }
  const obj = raw as Record<string, unknown> | null;
  const accountId = obj?.account_id;
  const hasDispatchNamespace =
    obj !== null &&
    typeof obj === "object" &&
    Object.hasOwn(obj, "dispatch_namespace");
  const dispatchNamespace = hasDispatchNamespace
    ? obj.dispatch_namespace
    : DISPATCH_NAMESPACES[env];
  const appZone = obj?.app_zone;
  const contentZone = obj?.content_zone;
  if (typeof accountId !== "string" || !HEX32_RE.test(accountId))
    throw new ReadinessError(`Invalid account_id in hosted config for ${env}`);
  if (dispatchNamespace !== DISPATCH_NAMESPACES[env])
    throw new ReadinessError(
      `Invalid dispatch_namespace in hosted config for ${env}: expected ${DISPATCH_NAMESPACES[env]}, got ${String(dispatchNamespace)}`,
    );
  if (typeof appZone !== "string" || !appZone)
    throw new ReadinessError(`Invalid app_zone in hosted config for ${env}`);
  if (typeof contentZone !== "string" || !contentZone)
    throw new ReadinessError(
      `Invalid content_zone in hosted config for ${env}`,
    );
  return {
    accountId,
    dispatchNamespace: DISPATCH_NAMESPACES[env],
    appZone,
    contentZone,
  };
}

/**
 * Verifies by read-only GET metadata that PLATFORM_DB_ID belongs to accountId
 * and has the exact expected platform DB name (`oa-s-platform` / `oa-p-platform`)
 * and UUID before any inventory SQL runs.
 */
export async function verifyPlatformDatabase({
  token,
  accountId,
  databaseId,
  env,
  fetch: f = fetch,
}: {
  token: string;
  accountId: string;
  databaseId: string;
  env: TargetEnv;
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
}): Promise<{ uuid: string; name: string }> {
  const expectedName = PLATFORM_DB_NAMES[env];
  const url = `https://api.cloudflare.com/client/v4/accounts/${accountId}/d1/database/${databaseId}`;
  let res: Response;
  try {
    res = await f(url, {
      method: "GET",
      redirect: "error",
      headers: {
        authorization: `Bearer ${token}`,
      },
    });
  } catch {
    throw new ReadinessError(
      `D1 metadata lookup for ${expectedName} failed: network error`,
    );
  }
  let body: { success?: unknown; result?: unknown; errors?: unknown };
  try {
    body = (await res.json()) as typeof body;
  } catch {
    throw new ReadinessError(
      `D1 metadata lookup for ${expectedName} failed (HTTP ${res.status}): unparsable response`,
    );
  }
  if (!res.ok || body?.success !== true)
    throw new ReadinessError(
      `D1 metadata lookup for ${expectedName} failed (HTTP ${res.status}): ${JSON.stringify(body?.errors ?? null)}`,
    );
  const result = body.result as { uuid?: unknown; name?: unknown } | null;
  if (result?.uuid !== databaseId)
    throw new ReadinessError(
      `D1 database UUID mismatch for ${env}: expected ${databaseId}, got ${String(result?.uuid ?? null)}`,
    );
  if (result?.name !== expectedName)
    throw new ReadinessError(
      `D1 database name mismatch for ${env}: expected ${expectedName}, got ${String(result?.name ?? null)}`,
    );
  return { uuid: databaseId, name: expectedName };
}

/** Read-only D1 REST client: enforces assertReadOnlySql and strict reply checks. */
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
  type Result = { success?: unknown; results?: unknown };
  return {
    all: async (sql: string, params?: unknown[]): Promise<Row[]> => {
      assertReadOnlySql(sql);
      let res: Response;
      try {
        res = await f(url, {
          method: "POST",
          redirect: "error",
          headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify(params ? { sql, params } : { sql }),
        });
      } catch {
        throw new ReadinessError("D1 query failed: network error");
      }
      let body: { success?: unknown; result?: unknown; errors?: unknown };
      try {
        body = (await res.json()) as typeof body;
      } catch {
        throw new ReadinessError(
          `D1 query failed (HTTP ${res.status}): unparsable response`,
        );
      }
      if (!res.ok)
        throw new ReadinessError(
          `D1 query failed (HTTP ${res.status}): ${JSON.stringify(body?.errors ?? null)}`,
        );
      if (body?.success !== true || !Array.isArray(body.result))
        throw new ReadinessError(
          `D1 query failed: ${JSON.stringify(body?.errors ?? null)}`,
        );
      if (body.result.length !== 1)
        throw new ReadinessError(
          `D1 query failed: expected 1 statement result, got ${body.result.length}`,
        );
      const stmt = body.result[0] as Result | null | undefined;
      if (stmt?.success !== true)
        throw new ReadinessError("D1 query failed: statement error");
      if (!Array.isArray(stmt.results))
        throw new ReadinessError(
          "D1 query failed: missing statement results array",
        );
      return stmt.results as Row[];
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

  // 0. Defense-in-depth database environment identity sanity check.
  const otherEnv: TargetEnv = env === "staging" ? "prod" : "staging";
  const otherZones = ENV_ZONES[otherEnv];
  const foreignHostRows = await db.all(
    `SELECT id, slug, app_host, content_host
     FROM installs
     WHERE state <> 'deleted'
       AND (app_host LIKE ?1 OR content_host LIKE ?2)
     LIMIT 1`,
    [`%.${otherZones.app}`, `%.${otherZones.content}`],
  );
  if (foreignHostRows.length > 0) {
    const f = foreignHostRows[0];
    throw new ReadinessError(
      `Database identity mismatch for ${env}: found ${otherEnv} install host (${String(f?.app_host ?? "")})`,
    );
  }
  if (env === "prod") {
    const stagingSetInProd = await db.all(
      `SELECT environment FROM staging_fixture_sets LIMIT 1`,
    );
    if (stagingSetInProd.length > 0) {
      throw new ReadinessError(
        "Database identity mismatch for prod: staging_fixture_sets is populated",
      );
    }
  }

  const blockers: string[] = [];

  // 1. Non-deleted dedicated installs (broken down by registry classification).
  const dedicatedRows = await db.all(
    `SELECT
       i.id,
       i.slug,
       i.state,
       i.test_hooks,
       f.install_id AS fixture_install_id,
       f.role_state AS fixture_role_state,
       f.role AS fixture_role,
       f.purpose AS fixture_purpose
     FROM installs i
     LEFT JOIN staging_fixtures f ON f.install_id = i.id
     WHERE i.state <> 'deleted' AND i.topology = 'dedicated'
     ORDER BY i.id`,
  );
  let dedicatedNonFixture = 0;
  let dedicatedRetainedOrUntrackedFixtures = 0;
  let dedicatedDisposableFixtures = 0;
  for (const r of dedicatedRows) {
    const testHooks = toInt(r.test_hooks) ?? 0;
    const hasFixtureRow = r.fixture_install_id !== null;
    const roleState =
      typeof r.fixture_role_state === "string" ? r.fixture_role_state : null;
    const role = typeof r.fixture_role === "string" ? r.fixture_role : null;
    const purpose =
      typeof r.fixture_purpose === "string" ? r.fixture_purpose : null;
    if (testHooks === 0) {
      dedicatedNonFixture++;
    } else if (
      hasFixtureRow &&
      roleState === "disposable" &&
      role === null &&
      purpose !== null &&
      DISPOSABLE_PURPOSES.has(purpose)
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
    .filter(isRetainedRole)
    .sort();
  let stagingSuccessors: StagingSuccessorsStatus = {
    checked: false,
    ok: true,
    target: null,
    publishedTarget: null,
    targetVerified: false,
    canaryActive: false,
    rehearsed: false,
    revision: null,
    requiredRoles: [],
    missingOrUnprovenRoles: [],
    dedicatedBoundRoles: [],
    invalidBoundRoles: [],
    duplicateInstallIds: [],
  };
  if (env === "staging") {
    const setRows = await db.all(
      `SELECT target, published_target, revision, bindings
       FROM staging_fixture_sets
       WHERE environment = 'staging'
       LIMIT 1`,
    );
    const setRow = setRows[0];
    const target =
      typeof setRow?.target === "string" && setRow.target.length > 0
        ? setRow.target
        : null;
    const publishedTarget =
      typeof setRow?.published_target === "string" &&
      setRow.published_target.length > 0
        ? setRow.published_target
        : null;
    const revision = setRow ? toNonNegInt(setRow.revision) : null;
    const targetStable = target !== null && STABLE_VERSION_RE.test(target);
    const publishedStable =
      publishedTarget !== null && STABLE_VERSION_RE.test(publishedTarget);
    const targetMatchesPublished =
      targetStable && publishedStable && target === publishedTarget;

    let targetVerified = false;
    if (publishedStable) {
      const verifiedRows = await db.all(
        `SELECT value
         FROM platform_state
         WHERE key = 'platform_verified:' || ?1
         LIMIT 1`,
        [publishedTarget],
      );
      const val = verifiedRows[0] ? toNonNegInt(verifiedRows[0].value) : null;
      targetVerified = val !== null && val > 0;
    }

    // Match scheduler ENABLED (STAGING_DB canary + rehearsal marker), without
    // requiring the separate expiry switch or an active suite lease.
    const enabledRows = await db.all(
      `SELECT
         EXISTS (
           SELECT 1
           FROM installs
           WHERE slug = 'canary'
             AND app_host = 'canary.${ENV_ZONES.staging.app}'
             AND content_host = 'canary.${ENV_ZONES.staging.content}'
             AND state = 'active'
             AND test_hooks = 0
         ) AS canary_active,
         EXISTS (
           SELECT 1
           FROM platform_state
           WHERE key = '${STAGING_REHEARSED_KEY}'
             AND value > 0
         ) AS rehearsed`,
    );
    const canaryActive = toInt(enabledRows[0]?.canary_active) === 1;
    const rehearsed = toInt(enabledRows[0]?.rehearsed) === 1;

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

    // Intersect existing release, hold, identity and lifecycle checks with the
    // scheduler's REGISTERED_SHARED + retainedAccess("0") conditions (matching
    // admin signup with send_welcome=0, signed OIDC create job, owner_email,
    // inputs_hash, native shared resource markers, shared_workspaces, and
    // published staging_fixture_sets binding), without requiring an active
    // suite lease or the separate expiry switch.
    const provenRows =
      publishedStable && parsedBindings !== null
        ? await db.all(
            `SELECT
               f.install_id,
               f.role,
               f.slug,
               f.generation
             FROM staging_fixtures f
             JOIN installs i
               ON i.id = f.install_id
              AND i.inputs_hash = f.signup_id
              AND i.slug = f.slug
             JOIN signups s
               ON s.signup_id = f.signup_id
              AND s.install_id = i.id
              AND s.slug = f.slug
             JOIN jobs c
               ON c.id = s.signup_id
              AND c.install_id = i.id
              AND c.signup_id = s.signup_id
             JOIN install_lifecycle l
               ON l.install_id = i.id
             JOIN shared_workspaces sw
               ON sw.install_id = i.id
             WHERE f.environment = 'staging'
               AND f.provenance = 'create'
               AND f.topology = 'shared'
               AND f.purpose = 'redline'
               AND f.role IN ('rl-busa', 'rl-busb', 'rl-agents')
               AND f.run_id IS NULL
               AND f.role_state = 'retained'
               AND f.slug = CASE f.generation WHEN 1 THEN f.role ELSE f.role || '-g' || f.generation END
               AND f.verified_version = ?1
               AND f.operator_hold = 0
               AND f.migration_held = 0
               AND f.repair IS NULL
               AND f.retire_at IS NULL
               AND f.expiry_started_at IS NULL
               AND f.expiry_verified_at IS NULL
               AND i.state = 'active'
               AND i.topology = 'shared'
               AND i.test_hooks = 1
               AND i.rl_ns < 0
               AND i.d1_id IS NULL
               AND i.kv_id IS NULL
               AND i.version = ?1
               AND i.app_host = f.slug || '.${ENV_ZONES.staging.app}'
               AND i.content_host = f.slug || '.${ENV_ZONES.staging.content}'
               AND i.owner_email = '${REDLINE_OWNER}'
               AND s.topology = 'shared'
               AND s.test_hooks = 1
               AND s.source = 'admin'
               AND s.owner_sub IS NULL
               AND s.send_welcome = 0
               AND s.status = 'ready'
               AND c.kind = 'create'
               AND c.workflow = 'provision_install'
               AND c.actor_kind = 'oidc'
               AND c.actor_key = f.created_by
               AND c.actor_key = '${REDLINE_ACTOR}'
               AND c.status = 'done'
               AND l.source = 'admin'
               AND l.owner_sub IS NULL
               AND l.serving_mode = 'serving'
               AND l.suspended_at IS NULL
               AND l.deleted_at IS NULL
               AND l.discarded_at IS NULL
               AND length(sw.sealed) > 0
               AND sw.login_change IS NULL
               AND EXISTS (
                 SELECT 1
                 FROM staging_fixture_sets, json_each(bindings) b
                 WHERE environment = 'staging'
                   AND revision > 0
                   AND target = published_target
                   AND target = f.verified_version
                   AND json_valid(bindings)
                   AND EXISTS (
                     SELECT 1
                     FROM platform_state
                     WHERE key = 'platform_verified:' || staging_fixture_sets.target
                       AND value > 0
                   )
                   AND b.key = f.role
                   AND json_extract(b.value, '$.installId') = i.id
                   AND json_extract(b.value, '$.generation') = f.generation
                   AND json_extract(b.value, '$.slug') = f.slug
                   AND json_extract(b.value, '$.topology') = 'shared'
               )`,
            [publishedTarget],
          )
        : [];

    const provenByRole = new Map<
      string,
      { installId: string; slug: string; generation: number }
    >();
    for (const r of provenRows) {
      const role = typeof r.role === "string" ? r.role : null;
      const installId = typeof r.install_id === "string" ? r.install_id : null;
      const slug = typeof r.slug === "string" ? r.slug : null;
      const generation = toNonNegInt(r.generation);
      if (role && installId && slug && generation !== null && generation > 0) {
        provenByRole.set(role, { installId, slug, generation });
      }
    }

    const dedicatedBoundRoles: string[] = [];
    const invalidBoundRoles: string[] = [];
    const missingOrUnprovenRoles: string[] = [];
    const duplicateInstallIdSet = new Set<string>();
    const seenInstallIds = new Map<string, string>();

    if (parsedBindings) {
      // Validate the entire binding map exactly as scheduler checkSet does
      // (every key must be a manifest role with valid binding shape and unique
      // installId), plus require zero dedicated bindings for WfP retirement.
      for (const [role, entry] of Object.entries(parsedBindings)) {
        const b =
          entry !== null && typeof entry === "object" && !Array.isArray(entry)
            ? (entry as Record<string, unknown>)
            : null;
        if (!isRole(role) || !isValidSchedulerBinding(role, b)) {
          invalidBoundRoles.push(role);
        }
        if (b?.topology === "dedicated") {
          dedicatedBoundRoles.push(role);
        }
        if (typeof b?.installId === "string" && b.installId.length > 0) {
          if (seenInstallIds.has(b.installId)) {
            duplicateInstallIdSet.add(b.installId);
          } else {
            seenInstallIds.set(b.installId, role);
          }
        }
      }
      invalidBoundRoles.sort();
      dedicatedBoundRoles.sort();

      for (const role of requiredRetainedRoles) {
        const entry = parsedBindings[role] as {
          topology?: unknown;
          installId?: unknown;
          generation?: unknown;
          slug?: unknown;
          testDomain?: unknown;
        } | null;
        const generation = toNonNegInt(entry?.generation);
        const expectedSlug =
          generation !== null && generation > 0
            ? slugFor(role, generation)
            : null;
        const proven = provenByRole.get(role);
        const installId =
          typeof entry?.installId === "string" ? entry.installId : null;

        const entryValid =
          isValidSchedulerBinding(role, entry) &&
          entry?.topology === "shared" &&
          installId !== null &&
          !duplicateInstallIdSet.has(installId) &&
          generation !== null &&
          generation > 0 &&
          expectedSlug !== null &&
          proven !== undefined &&
          proven.installId === installId &&
          proven.slug === expectedSlug &&
          proven.generation === generation;

        if (!entryValid) {
          missingOrUnprovenRoles.push(role);
        }
      }
    } else {
      missingOrUnprovenRoles.push(...requiredRetainedRoles);
    }

    const duplicateInstallIds = [...duplicateInstallIdSet].sort();
    const ok =
      targetMatchesPublished &&
      targetVerified &&
      canaryActive &&
      rehearsed &&
      revision !== null &&
      revision > 0 &&
      parsedBindings !== null &&
      dedicatedBoundRoles.length === 0 &&
      invalidBoundRoles.length === 0 &&
      duplicateInstallIds.length === 0 &&
      missingOrUnprovenRoles.length === 0;
    stagingSuccessors = {
      checked: true,
      ok,
      target,
      publishedTarget,
      targetVerified,
      canaryActive,
      rehearsed,
      revision,
      requiredRoles: requiredRetainedRoles,
      missingOrUnprovenRoles,
      dedicatedBoundRoles,
      invalidBoundRoles,
      duplicateInstallIds,
    };
    if (!ok) {
      const reasons: string[] = [];
      if (!canaryActive)
        reasons.push("staging canary install missing or inactive");
      if (!rehearsed)
        reasons.push(`${STAGING_REHEARSED_KEY} missing or not positive`);
      if (!targetStable) reasons.push(`target=${String(target)} is not stable`);
      if (!publishedStable)
        reasons.push(
          `published_target=${String(publishedTarget)} is null or not stable`,
        );
      else if (targetStable && target !== publishedTarget)
        reasons.push(
          `target (${target}) !== published_target (${publishedTarget})`,
        );
      if (publishedStable && !targetVerified)
        reasons.push(
          `platform_verified:${publishedTarget} missing or not positive`,
        );
      if (revision === null || revision <= 0)
        reasons.push(`revision=${String(revision)}`);
      if (parsedBindings === null) reasons.push("bindings JSON invalid");
      if (invalidBoundRoles.length > 0)
        reasons.push(`invalid bound roles: ${invalidBoundRoles.join(", ")}`);
      if (dedicatedBoundRoles.length > 0)
        reasons.push(
          `dedicated bound roles: ${dedicatedBoundRoles.join(", ")}`,
        );
      if (duplicateInstallIds.length > 0)
        reasons.push(
          `duplicate bound installIds: ${duplicateInstallIds.join(", ")}`,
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
  hostedDir?: string;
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
  if (!HEX32_RE.test(CLOUDFLARE_ACCOUNT_ID ?? "")) {
    const error = "CLOUDFLARE_ACCOUNT_ID must be 32 hex";
    stderr(error);
    return { exitCode: 2, error };
  }
  if (!UUID_RE.test(PLATFORM_DB_ID ?? "")) {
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
    const hosted = loadHostedConfig(target, deps.hostedDir);
    if (CLOUDFLARE_ACCOUNT_ID !== hosted.accountId)
      throw new ReadinessError(
        `CLOUDFLARE_ACCOUNT_ID mismatch for ${target}: expected ${hosted.accountId}, got ${CLOUDFLARE_ACCOUNT_ID}`,
      );
    if (namespace !== hosted.dispatchNamespace)
      throw new ReadinessError(
        `DISPATCH_NAMESPACE mismatch for ${target}: expected ${hosted.dispatchNamespace}, got ${namespace}`,
      );
    await verifyPlatformDatabase({
      token: CLOUDFLARE_API_TOKEN,
      accountId: CLOUDFLARE_ACCOUNT_ID as string,
      databaseId: PLATFORM_DB_ID as string,
      env: target,
      fetch: deps.fetch,
    });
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
