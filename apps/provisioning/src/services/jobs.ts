import {
  type Accepted,
  type ApiRouteId,
  bodyHash,
  type JobKind,
  parseTestInstallActorKey,
  type TransitionActor,
} from "@oa/provisioning-contract";
import {
  busLease,
  MEMBER_ACTOR,
  replacementAccess,
  retainedAccess,
  retainedSlug,
} from "../../../scheduler/src/provapi/fixture-credentials.js";
import {
  disposableName,
  FIXTURE_OWNER,
  INTERACTIVE_CLEANUP,
  interactiveAccess,
  REDLINE_ACTOR,
  REDLINE_OWNER,
  RUN_MS,
  renewFixture,
  STAGING_ORIGIN,
  TEST_ADMIN,
} from "../../../scheduler/src/provapi/fixture-expiry.js";
import {
  ACTIVE_MEMBER,
  BUS_TEST_SUSPENSION,
  DAY,
  ENABLED,
  FIXTURES,
  IDLE,
  isRole,
  type Role,
  RUNNABLE,
  STAGING_APP,
  STAGING_DB,
  VERIFIED,
} from "../../../scheduler/src/provapi/fixture-registry.js";
import { sameRunNotNewer } from "../../../scheduler/src/provapi/fixture-set.js";
import { busAdmission } from "../../../scheduler/src/provapi/fixture-suspension.js";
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
  const headers: Record<string, string> = replay
    ? { [REPLAY_HEADER]: "1" }
    : {};
  if (job.kind === "create" && stagingRequest(w) && disposableName(row.slug)) {
    const lease = await w.env.PLATFORM_DB.prepare(
      `SELECT expires_at FROM staging_fixtures WHERE signup_id=?1 AND install_id=?2
        AND created_by=?3 AND role_state='disposable' AND ${STAGING_DB}`,
    )
      .bind(job.id, job.install_id, w.principal.actorKey)
      .first<{ expires_at: number }>();
    if (lease) headers["oa-fixture-expires-at"] = String(lease.expires_at);
  }
  return {
    status: 202,
    body,
    headers,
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
        j.signupId ? credentialAttempt(p) : (p.fixtureRun ?? jobId),
        now,
        now + 7 * DAY + 60 * 60_000,
        j.installId,
      ),
    );
  return ops;
}

type Caller = Pick<Write, "env" | "surface" | "principal">;

export function stagingRequest({ env, surface, principal }: Caller) {
  if (
    env.OA_ENV !== "staging" ||
    env.APP_DOMAIN !== STAGING_APP ||
    surface.kind !== "http"
  )
    return false;
  const { host, origin } = surface.client;
  return (
    origin === "https://" + host &&
    (origin === STAGING_ORIGIN ||
      ((principal.kind === "admin" || principal.kind === "test-admin") &&
        host === "admin." + STAGING_APP))
  );
}

export function credentialAttempt(p: Principal) {
  return p.kind === "oidc" &&
    p.oidcWorkflow === "test-member" &&
    p.actorKey === MEMBER_ACTOR &&
    p.fixtureRun &&
    p.fixtureAttempt
    ? p.fixtureRun + "-" + p.fixtureAttempt
    : signedAttempt(p);
}

export function signedAttempt(p: Principal): string | null {
  return p.kind === "oidc" &&
    p.oidcWorkflow === "redline" &&
    p.actorKey === REDLINE_ACTOR &&
    p.fixtureRun &&
    p.fixtureAttempt
    ? p.fixtureRun + "-" + p.fixtureAttempt
    : null;
}

// Only the authenticated workflow and server-validated create fields decide
// enrollment. Never inspect a job label, request id, version or user-supplied
// expiry. The SELECT reads the first create in this same R4 transaction.
export function registerFixture(
  w: Write,
  signup: string,
  id: string,
  input: {
    slug: string;
    ownerEmail: string;
    testHooks: boolean;
    shared: boolean;
    sendWelcome: boolean;
  },
  now: number,
): D1PreparedStatement[] {
  const { env, principal: p } = w;
  const { slug, ownerEmail, testHooks, shared, sendWelcome } = input;
  const role = isRole(slug) && testHooks;
  if (!role && !disposableName(slug)) return [];
  const redline = p.kind === "oidc" && p.oidcWorkflow === "redline";
  const run = signedAttempt(p);
  const test =
    p.kind === "oidc" && p.oidcWorkflow === "test-install"
      ? parseTestInstallActorKey(p.actorKey)
      : null;
  if (redline && testHooks && (role || slug.startsWith("rl-n-"))) {
    if (!run) throw new ApiError("forbidden");
  } else if (test && testHooks && slug.startsWith("t-")) {
    if (test.mode !== "create" || "oidc:" + test.repositoryId !== REDLINE_ACTOR)
      throw new ApiError("forbidden");
  } else if (
    p.kind === "test-admin" &&
    p.actorKey === TEST_ADMIN &&
    testHooks &&
    slug.startsWith("rl-n-")
  ) {
    // The test-admin session is interactive, never a signed CI attempt.
  } else if (
    !(
      env.OA_ENV === "staging" &&
      (p.kind === "admin" || p.kind === "token") &&
      (slug.startsWith("t-") || slug.startsWith("mt-test-")) &&
      ownerEmail === FIXTURE_OWNER &&
      (shared || testHooks) &&
      !sendWelcome
    )
  ) {
    return [];
  }
  if (!stagingRequest(w) || sendWelcome) throw new ApiError("forbidden");
  if (
    !role &&
    ownerEmail !== (slug.startsWith("rl-n-") ? REDLINE_OWNER : FIXTURE_OWNER)
  )
    throw new ApiError("forbidden");
  const purpose = role ? "redline" : run ? "run" : "interactive";
  const runId = role
    ? null
    : test?.mode === "create"
      ? test.runId
      : (run ?? signup);
  return [
    env.PLATFORM_DB.prepare(`INSERT INTO staging_fixtures
      (environment, install_id, signup_id, slug, created_by, provenance, purpose, topology,
       role_state, role, run_id, generation, lease_id, expires_at, last_activity_at, created_at, updated_at)
      SELECT 'staging',c.install_id,c.signup_id,s.slug,c.actor_key,'create',?1,s.topology,
        ?2,?3,?4,coalesce((SELECT max(generation) FROM staging_fixtures old WHERE old.slug=s.slug),0)+1,
        'create-'||c.id,?5,?6,?6,?6
      FROM jobs c JOIN signups s ON s.signup_id=c.id AND s.job_id=c.id
        JOIN install_lifecycle l ON l.install_id=c.install_id
      WHERE c.id=?7 AND c.signup_id=c.id AND c.install_id=?8 AND c.actor_key=?9 AND c.actor_kind=?10
        AND c.kind='create' AND c.workflow='provision_install' AND c.status='queued'
        AND s.slug=?11 AND s.source='admin' AND s.owner_sub IS NULL AND s.send_welcome=0
        AND s.test_hooks=?12 AND s.topology=?13 AND l.owner_sub IS NULL AND l.source='admin'
        AND ${STAGING_DB}`).bind(
      purpose,
      role ? "retained" : "disposable",
      role ? slug : null,
      runId,
      role ? 0 : now + (run ? RUN_MS : DAY),
      now,
      signup,
      id,
      p.actorKey,
      jobActorKind(p),
      slug,
      testHooks ? 1 : 0,
      shared ? "shared" : "dedicated",
    ),
    guard(
      env,
      "SELECT 1 FROM staging_fixtures WHERE signup_id=?1 AND install_id=?2",
      signup,
      id,
    ),
  ];
}

export type FixtureMaintenance =
  | { suspendId: string; check: D1PreparedStatement }
  | { proof: true };

// All red-line OIDC jobs share the repository actor key. Check the signed
// attempt before replay, then fence the same lease in the acceptance batch.
// Stamp signup_id on R26 for the provisioner's independent generation check.
export async function sharedRunWrite(
  a: Caller,
  id: string,
  slug: string,
  route: string,
  request: { requestId: string; revoke?: unknown; reason?: unknown },
  maintenance?: FixtureMaintenance,
) {
  const p = a.principal;
  if (route === "R7" || route === "R8") {
    const attempt = signedAttempt(p);
    if (!attempt || !stagingRequest(a)) throw new ApiError("forbidden");
    const recoverySuspendId =
      maintenance && "suspendId" in maintenance
        ? maintenance.suspendId
        : undefined;
    const prefix = "rl" + attempt + "-";
    const allowed =
      route === "R7"
        ? request.requestId === prefix + "busb-suspend" &&
          request.reason === BUS_TEST_SUSPENSION
        : recoverySuspendId
          ? request.requestId === "resume-" + recoverySuspendId + "-" + attempt
          : request.requestId === prefix + "busb-resume" ||
            request.requestId === prefix + "rl-busb-cleanup-resume";
    if (!allowed) throw new ApiError("forbidden");
    const sql = busAdmission(route === "R7");
    const args = [id, slug, request.requestId, Date.now()];
    const row = await a.env.PLATFORM_DB.prepare(sql)
      .bind(...args)
      .first<{ signup_id: string }>();
    if (!row) throw new ApiError("forbidden");
    return {
      signupId: row.signup_id,
      check: guard(a.env, sql + " AND f.signup_id=?5", ...args, row.signup_id),
    };
  }
  if (route === "R26" && retainedSlug(slug)) {
    const attempt = credentialAttempt(p);
    if (!attempt || !stagingRequest(a)) throw new ApiError("forbidden");
    if (maintenance && "proof" in maintenance) {
      if (!signedAttempt(p) || request.revoke !== true)
        throw new ApiError("forbidden");
      const sql = `SELECT f.signup_id FROM ${replacementAccess("?1", "?2")} AND i.id=?3 AND f.slug=?4`;
      const args = [Date.now(), request.requestId, id, slug];
      const row = await a.env.PLATFORM_DB.prepare(sql)
        .bind(...args)
        .first<{ signup_id: string }>();
      if (!row) throw new ApiError("forbidden");
      return {
        signupId: row.signup_id,
        check: guard(
          a.env,
          sql + " AND f.signup_id=?5",
          ...args,
          row.signup_id,
        ),
      };
    }
    const role = slug.split("-g")[0];
    const member = role === "rl-agents";
    const expected = member
      ? "test-member-" + attempt
      : "rl" +
        attempt +
        (request.revoke === true ? "-revoke-" : "-creds-") +
        role;
    if (
      member !== (p.oidcWorkflow === "test-member") ||
      request.requestId !== expected
    )
      throw new ApiError("forbidden");
    const sql = `SELECT f.signup_id FROM ${retainedAccess(request.revoke === true ? "1" : "0")}
      AND (i.id=?1 AND f.role=?2 AND f.slug=?3)
      ${member ? "" : `AND EXISTS (SELECT 1 FROM ${busLease("?5")} AND g.run_id=?4)`}`;
    const args = member
      ? [id, role, slug]
      : [id, role, slug, attempt, Date.now()];
    const row = await a.env.PLATFORM_DB.prepare(sql)
      .bind(...args)
      .first<{ signup_id: string }>();
    if (!row) throw new ApiError("forbidden");
    return {
      signupId: row.signup_id,
      check: guard(
        a.env,
        sql + " AND f.signup_id=?" + (args.length + 1),
        ...args,
        row.signup_id,
      ),
    };
  }
  if (
    p.kind === "oidc" &&
    p.oidcWorkflow === "test-install" &&
    stagingRequest(a) &&
    parseTestInstallActorKey(p.actorKey)?.mode === "create" &&
    route === "R26"
  ) {
    const sql = `SELECT f.signup_id FROM ${interactiveAccess("?1")} AND i.id=?2 AND f.slug=?3 AND f.created_by=?4`;
    const args = [Date.now(), id, slug, p.actorKey];
    const row = await a.env.PLATFORM_DB.prepare(sql)
      .bind(...args)
      .first<{ signup_id: string }>();
    if (!row) throw new ApiError("forbidden");
    return {
      signupId: row.signup_id,
      check: guard(a.env, sql + " AND f.signup_id=?5", ...args, row.signup_id),
    };
  }
  if (
    p.kind === "oidc" &&
    p.oidcWorkflow === "test-install" &&
    stagingRequest(a) &&
    parseTestInstallActorKey(p.actorKey) &&
    (route === "R9" || route === "R11")
  ) {
    const args = [id, slug, p.actorKey];
    const row = await a.env.PLATFORM_DB.prepare(INTERACTIVE_CLEANUP)
      .bind(...args)
      .first<{ signup_id: string }>();
    if (!row) throw new ApiError("forbidden");
    return {
      signupId: row.signup_id,
      check: guard(
        a.env,
        INTERACTIVE_CLEANUP + " AND f.signup_id=?4",
        ...args,
        row.signup_id,
      ),
    };
  }
  const attempt = signedAttempt(a.principal);
  if (
    !attempt ||
    !stagingRequest(a) ||
    route !== "R26" ||
    !["rl-n-a-" + attempt, "rl-n-b-" + attempt, "rl-n-" + attempt].includes(
      slug,
    )
  )
    throw new ApiError("forbidden");
  const sql = `SELECT f.signup_id FROM staging_fixtures f JOIN installs i
    ON i.id=f.install_id AND i.inputs_hash=f.signup_id AND i.slug=f.slug
    WHERE f.install_id=?1 AND f.slug=?2 AND f.run_id=?3 AND f.created_by=?4
    AND f.environment='staging' AND f.role_state='disposable' AND f.role IS NULL
    AND f.purpose='run' AND f.provenance='create' AND f.topology='shared'
    AND i.topology='shared' AND i.test_hooks=1 AND i.state='active'
    AND f.expiry_started_at IS NULL AND f.lease_id<>'released-'||f.signup_id
    AND f.expires_at>?5 AND ${STAGING_DB}`;
  const args = [id, slug, attempt, REDLINE_ACTOR, Date.now()];
  const lease = await a.env.PLATFORM_DB.prepare(sql)
    .bind(...args)
    .first<{ signup_id: string }>();
  if (!lease) throw new ApiError("forbidden");
  return {
    signupId: lease.signup_id,
    check: guard(a.env, sql + " AND f.signup_id=?6", ...args, lease.signup_id),
  };
}

export function fixtureActivity(a: Caller, id: string, slug: string) {
  const p = a.principal;
  if (
    !stagingRequest(a) ||
    !disposableName(slug) ||
    p.kind === "user" ||
    p.kind === "system" ||
    p.testInstallMode === "delete"
  )
    return [];
  return [
    renewFixture(a.env.PLATFORM_DB, Date.now(), id, slug, {
      actor: p.actorKey,
      run: signedAttempt(p),
    }),
  ];
}

export async function releaseRun(a: Caller, now: number, targetRun?: string) {
  const run = signedAttempt(a.principal);
  if (!run || !stagingRequest(a)) return;
  const leaseRun = targetRun ?? run;
  if (!sameRunNotNewer(run, leaseRun)) return;
  await a.env.PLATFORM_DB.prepare(`UPDATE staging_fixtures SET
    lease_id='released-'||signup_id, expires_at=min(expires_at,?1), updated_at=?1
    WHERE purpose='run' AND run_id=?2 AND created_by=?3 AND role_state='disposable'
    AND expiry_started_at IS NULL AND lease_id<>'released-'||signup_id AND ${STAGING_DB}`)
    .bind(now, leaseRun, a.principal.actorKey)
    .run();
}

export type Replacement = {
  shared: boolean;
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
  // Mark the predecessor only in the same D1 batch as its successor.
  // A concurrent lease, hold or failed signup must roll back both.
  return [
    guard(
      env,
      `SELECT 1 FROM ${FIXTURES} WHERE f.install_id=?2 AND f.role=?3
    AND f.role_state='retained' AND f.generation=?4 AND (f.repair='replace' OR (?9=1 AND f.repair IS NULL))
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
      Number(old.shared),
    ),
    ...(old.shared
      ? [
          env.PLATFORM_DB.prepare(
            "UPDATE staging_fixtures SET repair='replace',verified_at=NULL,updated_at=? WHERE install_id=?",
          ).bind(now, old.previous),
        ]
      : []),
    env.PLATFORM_DB.prepare(`INSERT INTO staging_fixtures
      (environment,install_id,signup_id,slug,created_by,provenance,purpose,topology,role_state,role,generation,
       lease_id,expires_at,created_at,updated_at,replaces_id,prepared_for)
      VALUES ('staging',?1,?2,?3,?4,'create','redline',?11,'preparing',?5,?6,?7,0,?8,?8,?9,?10)`).bind(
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
      old.shared ? "shared" : "dedicated",
    ),
  ];
}
