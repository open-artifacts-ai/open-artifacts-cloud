// Jobs the scheduler inserts (purge after grace, the sweep's cleanup) and
// the Workflow calls it makes. Params are exactly { jobId } (design v7 3.6).
import type { WorkflowParams } from "@oa/provisioning-contract";
import {
  newJobId,
  SYSTEM_ACTOR,
  type SystemJobArgs,
  type SystemJobKind,
  systemJobBodyHash,
} from "@oa/provisioning-contract/system";
import {
  createWorkflowInstance,
  isWorkflowExists,
  type WorkflowLike,
} from "@oa/provisioning-contract/workflow";
import { DutyFailure, type ProvapiEnv, Stall, within } from "./env.js";
import {
  EXPIRY_CONCURRENCY,
  EXPIRY_FROM,
  type ExpiryRow,
  expiryArgs,
  expiryHash,
  expiryParams,
  expiryRequest,
  expiryVersion,
  FAILED,
  GUARDED_PHASE,
  retryAllowed,
  validExpiry,
} from "./fixture-expiry.js";
import {
  ENABLED,
  FIXTURE_ACTOR,
  FIXTURES,
  type Fixture,
  fixtureUpgradeHash,
  hopId,
  IDLE,
  RUNNABLE,
  STAGING_APP,
  VERIFIED,
} from "./fixture-registry.js";

/** One Workflow call (create, get, status) past this counts as an rpc_error. */
export const WORKFLOW_CALL_TIMEOUT_MS = 5_000;

export const INSERT_FIXTURE_EXPIRY = `INSERT INTO jobs
    (id,kind,workflow,install_id,signup_id,actor_kind,actor_key,actor_label,request_id,body_hash,args,status,created_at,updated_at)
    SELECT ?9,?3,'manage_install',f.install_id,f.signup_id,'system','${FIXTURE_ACTOR}',
      'staging-fixtures',?10,?11,?12,'queued',?1,?1 FROM ${EXPIRY_FROM}
    WHERE ${GUARDED_PHASE} AND st.active_job_id IS NULL AND coalesce(i.lease_until,0)<=?1
      AND ${FAILED("?3")}=?8 AND f.created_by=?13 AND f.slug=?14 AND f.topology=?15
      AND ${retryAllowed("?3", "?16")}
      AND (SELECT count(*) FROM jobs pending WHERE pending.actor_key='${FIXTURE_ACTOR}'
        AND pending.kind IN ('delete','purge','discard') AND pending.status IN ('queued','running'))<${EXPIRY_CONCURRENCY}
    ON CONFLICT DO NOTHING RETURNING id`;

/** Re-read the exact claim and failure count in the INSERT. A concurrent
 * renewal, hold, job, lease or replacement makes this a no-op. */
export async function insertFixtureExpiry(
  env: ProvapiEnv,
  f: ExpiryRow,
  now: number,
): Promise<string | null> {
  if (
    env.OA_ENV !== "staging" ||
    env.AUTH_BROKER_ORIGIN !== `https://auth.${STAGING_APP}` ||
    !validExpiry(f) ||
    f.release !== expiryVersion(env)
  )
    return null;
  const row = await env.PLATFORM_DB.prepare(INSERT_FIXTURE_EXPIRY)
    .bind(
      ...expiryParams(f, now),
      f.tries,
      newJobId(now),
      expiryRequest(f),
      await expiryHash(f),
      expiryArgs(f),
      f.created_by,
      f.slug,
      f.topology,
      f.release,
    )
    .first<{ id: string }>();
  return row?.id ?? null;
}

// ON CONFLICT DO NOTHING with no target covers every unique index: the
// (actor_key, request_id) idempotency key and jobs_one_active. The guard is
// checked in the same statement, so what it reads cannot change between
// the check and the insert. (SQLite needs a WHERE on an INSERT ... SELECT
// with ON CONFLICT.) `orIgnore` writes INSERT OR IGNORE instead, the form a
// settleFailed extra must take (C5, SettleOptions.extra).
const insertJob = (guard: string, orIgnore = false) =>
  `INSERT ${orIgnore ? "OR IGNORE " : ""}INTO jobs (id, kind, workflow, install_id, signup_id, parent_job_id, actor_kind, actor_key, actor_label, request_id, body_hash, args, status, created_at, updated_at)
SELECT ?1, ?2, 'manage_install', ?3, ?4, ?5, '${SYSTEM_ACTOR.kind}', '${SYSTEM_ACTOR.key}', '${SYSTEM_ACTOR.label}', ?6, ?7, ?10, 'queued', ?8, ?8
WHERE ${guard}
${orIgnore ? "" : "ON CONFLICT DO NOTHING "}RETURNING id`;

export type SystemJob = {
  [K in SystemJobKind]: {
    kind: K;
    installId: string;
    signupId: string | null;
    parentJobId: string | null;
    requestId: string;
    /** `jobs.args`, also hashed into `jobs.body_hash` (systemJobBodyHash). */
    args: SystemJobArgs[K];
  };
}[SystemJobKind];

/**
 * A condition the insert also needs: SQL over the insert's own params (?3
 * install id, ?5 parent job id, ?8 now) plus `params` bound from ?9 on.
 * ?10 is the args JSON, so a guard binds at most one param (?9).
 */
export interface JobGuard {
  sql: string;
  params: readonly unknown[];
  /** INSERT OR IGNORE in place of ON CONFLICT DO NOTHING. */
  orIgnore?: boolean;
}

const NO_GUARD: JobGuard = { sql: "1", params: [] };

/** The insert of a queued manage_install job, not yet run. */
export async function systemJobStatement(
  db: D1Database,
  j: SystemJob,
  now: number,
  guard: JobGuard = NO_GUARD,
): Promise<D1PreparedStatement> {
  if (guard.params.length > 1)
    throw new Error("systemJobStatement: a guard binds at most ?9");
  const hash = await systemJobBodyHash(j.kind, j.installId, j.args as never);
  return db
    .prepare(insertJob(guard.sql, guard.orIgnore))
    .bind(
      newJobId(now),
      j.kind,
      j.installId,
      j.signupId,
      j.parentJobId,
      j.requestId,
      hash,
      now,
      guard.params[0] ?? null,
      JSON.stringify(j.args),
    );
}

/**
 * Inserts a queued manage_install job; its id, or null when one exists or
 * the guard does not hold.
 */
export async function insertSystemJob(
  db: D1Database,
  j: SystemJob,
  now: number,
  guard: JobGuard = NO_GUARD,
): Promise<string | null> {
  let r: { id: unknown } | null;
  try {
    r = await (await systemJobStatement(db, j, now, guard)).first<{
      id: unknown;
    }>();
  } catch {
    throw new DutyFailure("db_error");
  }
  return typeof r?.id === "string" ? r.id : null;
}

/** A Workflow call bounded by WORKFLOW_CALL_TIMEOUT_MS; any failure rethrown as is. */
export function wfCall<T>(
  f: () => Promise<T>,
  ms = WORKFLOW_CALL_TIMEOUT_MS,
): Promise<T> {
  return within(Promise.resolve().then(f), ms);
}

// Workflow get and create go through C6's getWorkflowInstance and
// createWorkflowInstance, which translate the binding's not-found and
// already-exists errors (pinned for the local binding; the real one is
// spike S3's) to WorkflowNotFoundError and WorkflowExistsError. Only those
// types count (isWorkflowNotFound, isWorkflowExists, never a message), so
// anything else fails closed: rpc_error, the job left alone.

/**
 * Starts the job's Workflow instance (id = job id). An instance that
 * already exists counts as started. Other failures are rpc_error.
 */
export async function startJob(wf: WorkflowLike, jobId: string): Promise<void> {
  const params: WorkflowParams = { jobId };
  try {
    await wfCall(() => createWorkflowInstance(wf, { id: jobId, params }));
  } catch (e) {
    if (isWorkflowExists(e)) return;
    throw new DutyFailure(e instanceof Stall ? "timeout" : "rpc_error");
  }
}

// Fixture upgrades are independent of fleet rollout. They must never
// receive the reviewed fleet migration bypass.
export async function insertFixtureUpgrade(
  db: D1Database,
  f: Fixture,
  from: string,
  to: string,
  target: string,
  rowVersion: number,
  now: number,
) {
  const args = { from, to, target, generation: f.generation, rowVersion };
  const id = newJobId(now);
  return db
    .prepare(`INSERT INTO jobs
      (id,kind,workflow,install_id,signup_id,actor_kind,actor_key,actor_label,request_id,body_hash,args,status,created_at,updated_at)
    SELECT ?2,'upgrade','manage_install',f.install_id,f.signup_id,'system','${FIXTURE_ACTOR}',
      'staging-fixtures',?3,?4,?5,'queued',?1,?1 FROM ${FIXTURES}
    WHERE f.install_id=?6 AND f.generation=?7 AND i.version=?8 AND i.row_version=?9
      AND f.topology='dedicated' AND f.role_state='retained'
      AND f.lease_id=?11 AND f.expires_at=?12 AND f.expires_at<=?1
      AND f.migration_held=0 AND f.repair IS NULL AND ${RUNNABLE} AND ${IDLE}
      AND ${ENABLED} AND EXISTS (SELECT 1 FROM staging_fixture_sets WHERE target=?10 AND ${VERIFIED})
    ON CONFLICT DO NOTHING RETURNING id`)
    .bind(
      now,
      id,
      hopId(f.install_id, f.generation, from, to),
      await fixtureUpgradeHash(f, from, to),
      JSON.stringify(args),
      f.install_id,
      f.generation,
      from,
      rowVersion,
      target,
      f.lease_id,
      f.expires_at,
    )
    .first<{ id: string }>();
}
