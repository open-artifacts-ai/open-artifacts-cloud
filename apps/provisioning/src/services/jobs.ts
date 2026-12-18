import {
  type Accepted,
  type ApiRouteId,
  bodyHash,
  type JobKind,
  type TransitionActor,
} from "@oa/provisioning-contract";
import {
  ACTIVE_MEMBER,
  DAY,
  ENABLED,
  FIXTURES,
  IDLE,
  type Role,
  RUNNABLE,
  VERIFIED,
} from "../../../scheduler/src/provapi/fixture-registry.js";
import { auditStatement } from "../audit.js";
import type { Env } from "../env.js";
import { ApiError } from "../errors.js";
import { ulid } from "../ids.js";
import {
  type JobRow,
  jobOf,
  loadJob,
  loadStatus,
  summaryOf,
} from "../model.js";
import type { Principal } from "../principal.js";
import type { RouteResult, Surface } from "../routes/invoke.js";

// The job model (3.6) and idempotency (3.1): one jobs row per accepted
// write, inserted in one D1 batch with whatever else the write needs and
// its job.accepted audit row, then `<WF>.create({ id: jobId, params: {
// jobId } })`. A failed start leaves the job queued for the scheduler's
// sweep (5.8).

export const REPLAY_HEADER = "oa-idempotent-replay";

/** TRANSITIONS' actor for a principal (5.1): O acts as A within its scope. */
export function transitionActor(p: Principal): TransitionActor {
  if (p.kind === "token") return "T";
  if (p.kind === "user") return "U";
  if (p.kind === "system") return "S";
  return "A";
}

export type Workflow = "provision_install" | "manage_install";
/** create and retry run ProvisionInstall; every other kind ManageInstall. */
export const workflowOf = (kind: JobKind): Workflow =>
  kind === "create" || kind === "retry"
    ? "provision_install"
    : "manage_install";
export const binding = (env: Env, w: JobRow["workflow"]) =>
  w === "provision_install" ? env.PROVISION_INSTALL : env.MANAGE_INSTALL;

export type Write = {
  env: Env;
  principal: Principal;
  surface: Surface;
  route?: ApiRouteId;
  requestId: string;
  /** sha256 of canonical { route, installId, body } (bodyHash). */
  hash: string;
};

export async function writeOf(
  env: Env,
  principal: Principal,
  surface: Surface,
  route: ApiRouteId,
  pathId: string | null,
  body: { requestId: string },
): Promise<Write> {
  return {
    env,
    principal,
    surface,
    route,
    requestId: body.requestId,
    hash: await bodyHash(route, pathId, body),
  };
}

const byRequest = (w: Write) =>
  w.env.PLATFORM_DB.prepare(
    "SELECT * FROM jobs WHERE actor_key = ? AND request_id = ?",
  )
    .bind(w.principal.actorKey, w.requestId)
    .first<JobRow>();

/** The 202 body: the job and its install's summary now. */
async function accepted(
  w: Write,
  job: JobRow,
  replay: boolean,
): Promise<RouteResult> {
  const row = await loadStatus(w.env, job.install_id);
  if (!row) throw new ApiError("internal");
  const body: Accepted = { job: jobOf(job), install: summaryOf(w.env, row) };
  return {
    status: 202,
    body,
    headers: replay ? { [REPLAY_HEADER]: "1" } : {},
  };
}

/**
 * The replay check (3.1): the same (actorKey, requestId) and hash is the
 * same job, answered 202 with `oa-idempotent-replay: 1` and audited
 * job.replayed; another hash is 409 idempotency_conflict. Null when the
 * request id is new.
 */
export async function replay(w: Write): Promise<RouteResult | null> {
  const prior = await byRequest(w);
  if (!prior) return null;
  if (prior.body_hash !== w.hash) throw new ApiError("idempotency_conflict");
  await (
    await auditStatement(w.env, {
      action: "job.replayed",
      actor: w.principal,
      outcome: "ok",
      route: w.route,
      installId: prior.install_id,
      jobId: prior.id,
      requestId: w.requestId,
      surface: w.surface,
      detail: { kind: prior.kind },
    })
  ).run();
  return accepted(w, prior, true);
}

export type NewJob = {
  kind: JobKind;
  installId: string;
  /** "self": the job's own id (a create's signup, 0007). */
  signupId?: string | null;
  parentJobId?: string | null;
  /** version, from, to, reason; never an email. */
  args: Record<string, unknown>;
};

/**
 * jobs.actor_label, which JobSchema's actor shows on R14, R15 and R27: never
 * an email (9A.5). An admin or a user is its kind (their labels are
 * emails); a token keeps its label (9A.8), OIDC its repository; any label
 * holding an `@` falls back to the kind.
 */
export const jobActorLabel = (p: Principal): string =>
  p.kind === "admin" || p.kind === "user" || p.label.includes("@")
    ? p.kind
    : p.label;

/**
 * jobs.actor_kind: the principal's kind, except the staging test admin
 * (#1053), stored as "oidc" so the provisioner's re-check holds it to O's
 * scope (checkOidcScope: staging, `rl-` with test hooks). Its actor_key and
 * label stay its own. The column's CHECK has no "test-admin".
 */
export const jobActorKind = (
  p: Principal,
): Exclude<Principal["kind"], "test-admin"> =>
  p.kind === "test-admin" ? "oidc" : p.kind;

export function jobInsert(
  w: Write,
  id: string,
  j: NewJob,
  now: number,
): D1PreparedStatement {
  return w.env.PLATFORM_DB.prepare(
    `INSERT INTO jobs (id, kind, workflow, install_id, signup_id, parent_job_id, actor_kind, actor_key, actor_label, token_id, request_id, body_hash, args, status, created_at, updated_at)
VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, 'queued', ?14, ?14)`,
  ).bind(
    id,
    j.kind,
    workflowOf(j.kind),
    j.installId,
    j.signupId === "self" ? id : (j.signupId ?? null),
    j.parentJobId ?? null,
    jobActorKind(w.principal),
    w.principal.actorKey,
    jobActorLabel(w.principal),
    w.principal.tokenId ?? null,
    w.requestId,
    w.hash,
    JSON.stringify(j.args),
    now,
  );
}

export type Accept = {
  job: NewJob;
  /** Rows written in the job's batch, before and after the job row; given the new job id. */
  before?: D1PreparedStatement[];
  after?: (jobId: string) => D1PreparedStatement[];
  /** How a constraint error maps when no row has this request id. */
  onConflict: () => Promise<never>;
  /** Start the job; default: its Workflow with { jobId }. */
  start?: (jobId: string) => Promise<void>;
  /** Audit action; default job.accepted. */
  action?: string;
};

const isConstraint = (e: unknown) =>
  e instanceof Error && /constraint/i.test(e.message);

/**
 * Inserts the job with its rows and audit in one batch, then starts it.
 * Race (3.1): on a constraint error the job is re-read by (actor_key,
 * request_id) first: same hash is a 202 replay, another is
 * idempotency_conflict; only with no such row does `onConflict` map it.
 */
export async function accept(w: Write, a: Accept): Promise<RouteResult> {
  const now = Date.now();
  const id = ulid(now);
  const audit = await auditStatement(w.env, {
    action: a.action ?? "job.accepted",
    actor: w.principal,
    outcome: "ok",
    route: w.route,
    installId: a.job.installId,
    jobId: id,
    requestId: w.requestId,
    surface: w.surface,
    detail: { kind: a.job.kind, args: a.job.args },
  });
  try {
    await w.env.PLATFORM_DB.batch([
      ...memberGuards(w, a.job, id, now),
      ...(a.before ?? []),
      jobInsert(w, id, a.job, now),
      ...(a.after?.(id) ?? []),
      audit,
    ]);
  } catch (e) {
    if (!isConstraint(e)) throw e;
    const r = await replay(w);
    if (r) return r;
    return a.onConflict();
  }
  const start =
    a.start ??
    ((jobId: string) =>
      binding(w.env, workflowOf(a.job.kind))
        .create({ id: jobId, params: { jobId } })
        .then(() => {}));
  try {
    await start(id);
  } catch {
    // The job stays queued; the scheduler's sweep starts it (3.6, 5.8).
  }
  const job = await loadJob(w.env, id);
  if (!job) throw new ApiError("internal");
  return accepted(w, job, false);
}

/**
 * A batch statement that aborts the whole batch, as a constraint error,
 * unless `existsSql` finds a row: an INSERT of a NULL id (NOT NULL) that
 * runs only when the condition fails. It never writes a row.
 */
export const guard = (env: Env, existsSql: string, ...binds: unknown[]) =>
  env.PLATFORM_DB.prepare(
    `INSERT INTO jobs (id) SELECT NULL WHERE NOT EXISTS (${existsSql})`,
  ).bind(...binds);

/** The install's open job, for job_in_progress after a constraint race. */
export async function activeJobId(
  env: Env,
  installId: string,
): Promise<string | null> {
  const r = await env.PLATFORM_DB.prepare(
    "SELECT id FROM jobs WHERE install_id = ? AND status IN ('queued', 'running')",
  )
    .bind(installId)
    .first<{ id: string }>();
  return r?.id ?? null;
}

// A cutover between reach and acceptance aborts the entire write. Minting
// a member session protects the physical generation for its cookie lifetime.
// Revocation cuts the PAT, but does not end an existing browser session.
function memberGuards(w: Write, j: NewJob, jobId: string, now: number) {
  const { env, principal: p } = w;
  if (p.kind !== "oidc" || p.oidcWorkflow !== "test-member") return [];
  if (env.OA_ENV !== "staging") throw new ApiError("forbidden");
  const ops = [
    guard(
      env,
      `SELECT 1 FROM install_status st WHERE st.install_id=?1 AND ${ACTIVE_MEMBER}`,
      j.installId,
    ),
  ];
  if (j.kind === "upgrade")
    ops.push(
      guard(
        env,
        `SELECT 1 WHERE NOT EXISTS (SELECT 1 FROM staging_fixtures
    WHERE install_id=?1 AND role='rl-agents' AND role_state='retained' AND ${ENABLED})`,
        j.installId,
      ),
    );
  if (j.kind === "redline_creds" && j.args.revoke === false)
    ops.push(
      // Don't let fresh browser sessions keep a stale generation leased
      // indefinitely. Revocation of the active binding remains available.
      guard(
        env,
        `SELECT 1 WHERE NOT (${ENABLED}) OR EXISTS (
          SELECT 1 FROM staging_fixtures f JOIN installs i ON i.id=f.install_id
          JOIN staging_fixture_sets ON staging_fixture_sets.environment='staging' AND revision>0
          WHERE f.install_id=?1 AND f.role='rl-agents' AND f.role_state='retained'
            AND f.operator_hold=0 AND f.migration_held=0 AND f.repair IS NULL
            AND f.verified_version=target AND i.row_version=f.verified_row_version
            AND (i.version=target OR (i.topology='shared' AND EXISTS (
              SELECT 1 FROM shared_workspaces w WHERE w.install_id=i.id)))
            AND ${VERIFIED})`,
        j.installId,
      ),
      env.PLATFORM_DB.prepare(`UPDATE staging_fixtures SET lease_id=?1,expires_at=max(expires_at,?2),
      last_activity_at=?3,updated_at=?3 WHERE install_id=?4 AND role='rl-agents' AND role_state='retained' AND ${ENABLED}`).bind(
        "member-" + jobId,
        now + 7 * DAY + 60 * 60_000,
        now,
        j.installId,
      ),
      env.PLATFORM_DB.prepare(
        `INSERT INTO staging_fixture_leases(lease_id,install_id,generation,run_id,purpose,created_at,expires_at)
      SELECT ?1,install_id,generation,?2,'member',?3,?4 FROM staging_fixtures
      WHERE install_id=?5 AND role='rl-agents' AND role_state='retained' AND ${ENABLED}`,
      ).bind(
        "member-" + jobId,
        p.fixtureRun ?? jobId,
        now,
        now + 7 * DAY + 60 * 60_000,
        j.installId,
      ),
    );
  return ops;
}

export type Replacement = {
  role: Role;
  generation: number;
  previousGeneration: number;
  previous: string;
  rowVersion: number;
  target: string;
  revision: number;
};
export function registerReplacement(
  env: Env,
  old: Replacement,
  jobId: string,
  installId: string,
  slug: string,
  creator: string,
  now: number,
) {
  // A losing R4 must leave no orphan job, slug reservation or signup.
  return [
    guard(
      env,
      `SELECT 1 FROM ${FIXTURES} WHERE f.install_id=?2 AND f.role=?3
    AND f.role_state='retained' AND f.generation=?4 AND f.repair='replace'
    AND ?8=(SELECT max(generation)+1 FROM staging_fixtures WHERE role=f.role)
    AND i.row_version=?5 AND f.topology='dedicated' AND ${RUNNABLE} AND ${IDLE} AND ${ENABLED}
    AND EXISTS (SELECT 1 FROM staging_fixture_sets WHERE target=?6 AND revision=?7 AND ${VERIFIED})`,
      now,
      old.previous,
      old.role,
      old.previousGeneration,
      old.rowVersion,
      old.target,
      old.revision,
      old.generation,
    ),
    env.PLATFORM_DB.prepare(`INSERT INTO staging_fixtures
      (environment,install_id,signup_id,slug,created_by,provenance,purpose,topology,role_state,role,generation,
       lease_id,expires_at,created_at,updated_at,replaces_id,prepared_for)
      VALUES ('staging',?1,?2,?3,?4,'create','redline','dedicated','preparing',?5,?6,?7,0,?8,?8,?9,?10)`).bind(
      installId,
      jobId,
      slug,
      creator,
      old.role,
      old.generation,
      "create-" + jobId,
      now,
      old.previous,
      old.target,
    ),
  ];
}
