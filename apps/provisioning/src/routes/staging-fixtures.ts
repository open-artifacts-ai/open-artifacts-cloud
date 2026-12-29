// Private to the existing main-pinned redline-staging.yml OIDC principal.
// The runner names no host, install, owner, lease duration or auth policy.
import {
  CreateInstallSchema,
  RedlineCredsSchema,
  STAGING_TEST_DOMAIN,
} from "@oa/provisioning-contract";
import { z } from "zod";
import {
  isRetainedRole,
  runSlug,
} from "../../../../scripts/ci/cloud-fixture-manifest.js";
import {
  BUS_TEST_SUSPENSION,
  ENABLED,
  FIXTURES,
  fixtureMode,
  IDLE,
  isRole,
  PROVEN,
  pendingId,
  readSet,
  retainedRoles,
  slugFor,
  stable,
  targetSet,
  VERIFIED,
} from "../../../scheduler/src/provapi/fixture-registry.js";
import {
  ensureFixtures,
  policyFor,
  readLive,
} from "../../../scheduler/src/provapi/fixture-roles.js";
import {
  earlierAttempt,
  finishSet,
  pending,
  runsOnly,
  type Snapshot,
  selectSet,
} from "../../../scheduler/src/provapi/fixture-set.js";
import { ApiError } from "../errors.js";
import { platformRelease } from "../services/cache.js";
import { holdJob } from "../services/job-wait.js";
import {
  guard,
  releaseRun,
  signedAttempt,
  stagingRequest,
} from "../services/jobs.js";
import { createInstall, createRunWorkspace } from "./create.js";
import type { HandlerArgs } from "./handlers.js";
import { lifecycleWrite } from "./writes.js";

type Caller = Pick<HandlerArgs, "env" | "ctx" | "principal" | "surface">;
const input = z
  .object({
    action: z.enum(["prepare", "cutover", "acquire", "finish", "recovery"]),
    suite: z.enum(["candidate", "nightly"]),
    target: z.string().refine(stable),
    revision: z.number().int().nonnegative().optional(),
    passed: z.boolean().optional(),
    setupFailed: z.boolean().optional(),
    practice: z.boolean().optional(),
    wait: z.boolean().optional(),
  })
  .strict();

// A terminally failed, never published generation can be queued for 06b
// without changing the retained binding. A queued job is always resumed,
// never abandoned. There is one extra generation per target at most.
async function retireFailedPrepare(
  a: Caller,
  id: string,
  original: string,
  generation: number,
  target: string,
  revision: number,
  now: number,
  shared: boolean,
) {
  const result =
    await a.env.PLATFORM_DB.prepare(`UPDATE staging_fixtures AS f SET
    role_state='retiring',retire_at=?1,expires_at=?1,updated_at=?1
    WHERE install_id=?2 AND role_state='preparing' AND created_by=?3
      AND (replaces_id=?4 AND generation=?5 AND provenance='create')
      AND (topology='dedicated' OR (?9=1 AND topology='shared' AND migration_held=0
        AND purpose='redline' AND expiry_started_at IS NULL AND slug=role||'-g'||generation))
      AND operator_hold=0 AND ${IDLE} AND ${ENABLED}
      AND NOT EXISTS(SELECT 1 FROM jobs WHERE install_id=f.install_id AND status IN ('queued','running'))
      AND NOT EXISTS(SELECT 1 FROM installs WHERE id=f.install_id AND lease_until>?1)
      AND EXISTS(SELECT 1 FROM staging_fixture_sets WHERE target=?6 AND revision=?7 AND ${VERIFIED}
        AND NOT EXISTS(SELECT 1 FROM json_each(staging_fixture_sets.prepared) WHERE json_extract(value,'$.installId')=f.install_id)
        AND NOT EXISTS(SELECT 1 FROM json_each(staging_fixture_sets.bindings) WHERE json_extract(value,'$.installId')=f.install_id))
      AND EXISTS(SELECT 1 FROM staging_fixtures old WHERE old.role=f.role AND old.install_id=?4
        AND old.role_state='retained' AND old.repair='replace' AND old.operator_hold=0)
      AND EXISTS(SELECT 1 FROM jobs j JOIN signups s ON s.signup_id=j.id
        WHERE j.id=f.signup_id AND j.install_id=f.install_id AND j.signup_id=j.id
          AND j.kind='create' AND j.actor_kind='oidc' AND j.actor_key=f.created_by
          AND s.test_hooks=1 AND s.source='admin' AND s.owner_sub IS NULL AND s.slug=f.slug
          AND (s.install_id IS NULL OR s.install_id=f.install_id)
          AND (f.topology='dedicated' OR (s.topology='shared' AND s.send_welcome=0
            AND s.version=f.prepared_for AND j.workflow='provision_install'))
          AND ((j.status='failed' AND s.status='failed')
            OR (j.status='done' AND s.status='ready' AND (f.repair='replace'
              OR (f.topology='shared' AND f.prepared_for<>?6)
              OR EXISTS(
             SELECT 1 FROM jobs proof WHERE proof.install_id=f.install_id AND proof.kind='redline_creds'
             AND proof.actor_key=f.created_by AND proof.status='failed' AND proof.request_id=?8
             AND (f.topology='dedicated' OR (proof.signup_id=f.signup_id AND proof.actor_kind='oidc'
               AND proof.workflow='manage_install' AND json_type(proof.args,'$.revoke')='true')))))))
    RETURNING install_id`)
      .bind(
        now,
        id,
        a.principal.actorKey,
        original,
        generation,
        target,
        revision,
        pendingId(id, generation, target),
        Number(shared),
      )
      .first();
  return !!result;
}

// A killed #1954 run may miss its finally block. Restore only its own
// suspension after the test lease ends. Never resume an operator hold.
async function restoreBus(
  a: Caller,
  target: string,
  revision: number,
  now: number,
) {
  const sql = `SELECT f.install_id, j.id, j.request_id,f.topology FROM ${FIXTURES}
    JOIN jobs j ON j.id=(SELECT id FROM jobs
      WHERE install_id=f.install_id AND kind IN ('suspend','resume')
        AND (status='done' OR (f.topology='shared' AND kind='suspend' AND status='failed'
          AND st.suspended_at BETWEEN created_at AND updated_at))
      ORDER BY created_at DESC,id DESC LIMIT 1)
    WHERE f.role='rl-busb' AND f.role_state='retained' AND f.operator_hold=0 AND f.migration_held=0
      AND st.state='suspended' AND st.install_state='active' AND st.suspend_reason=?2
      AND j.kind='suspend' AND j.actor_kind='oidc' AND j.actor_key=?3 AND json_extract(j.args,'$.reason')=?2
      AND st.suspended_at BETWEEN j.created_at AND j.updated_at
      AND st.active_job_id IS NULL AND coalesce(st.lease_until,0)<=?1
      AND ${PROVEN} AND ${IDLE} AND ${ENABLED} AND EXISTS (
        SELECT 1 FROM staging_fixture_sets WHERE target=?4 AND revision=?5 AND ${VERIFIED})`;
  const bindings = [
    now,
    BUS_TEST_SUSPENSION,
    a.principal.actorKey,
    target,
    revision,
  ];
  const job = await a.env.PLATFORM_DB.prepare(sql)
    .bind(...bindings)
    .first<{
      install_id: string;
      id: string;
      request_id: string;
      topology: string;
    }>();
  if (!job || !/^rl\d+-\d+-busb-suspend$/.test(job.request_id)) return;
  // Never reuse a failed recovery forever. Retries in one signed attempt
  // coalesce, but a later maintenance attempt can recover after a hold.
  const attempt = signedAttempt(a.principal);
  if (job.topology === "shared" && !attempt) return;
  const requestId =
    job.topology === "shared"
      ? "resume-" + job.id + "-" + attempt
      : "fixture-resume-" + job.id;
  try {
    await lifecycleWrite(
      {
        ...a,
        route: "R8",
        reach: "own",
        input: {
          params: { id: job.install_id },
          body: { requestId },
        },
      },
      {
        suspendId: job.id,
        check: guard(
          a.env,
          sql + " AND j.id=?6 AND j.request_id=?7",
          ...bindings,
          job.id,
          job.request_id,
        ),
      },
    );
  } catch (e) {
    // Selection is advisory. A missing historical lease or a concurrent
    // change can refuse recovery without invalidating unrelated repairs.
    if (
      job.topology === "shared" &&
      e instanceof ApiError &&
      ["forbidden", "invalid_state", "job_in_progress"].includes(e.code)
    )
      return;
    throw e;
  }
}

// Interrupted prepares resume the same generation. Reservation, signup,
// lifecycle, and job commit together. Sweep restarts a lost Workflow start.
async function repairs(a: Caller, target: string, now: number) {
  const db = a.env.PLATFORM_DB;
  const set = await readSet(db);
  if (!set || set.target !== target) return;
  const isolateRoles = a.env.REDLINE_SHARED_ROLES === "1";
  const required = retainedRoles(a.env.REDLINE_SHARED_RUNS === "1");
  if (required.has("rl-busb")) await restoreBus(a, target, set.revision, now);
  const pending = await db
    .prepare(`SELECT f.role, f.install_id, p.install_id AS successor,
    (SELECT max(generation) FROM staging_fixtures WHERE role=f.role) AS latest,
    (SELECT count(*) FROM staging_fixtures WHERE role=f.role AND prepared_for=?1) AS attempts
    FROM staging_fixtures f
    LEFT JOIN staging_fixtures p ON p.role=f.role AND p.role_state='preparing' AND p.replaces_id=f.install_id
    WHERE f.role_state='retained' AND f.operator_hold=0 AND f.topology='dedicated'
      AND (f.repair='replace' OR (?2=1 AND f.repair IS NULL AND f.role IN ('rl-busa','rl-busb','rl-agents')))
    ORDER BY f.role LIMIT 5`)
    .bind(target, Number(isolateRoles))
    .all<{
      role: string;
      install_id: string;
      successor: string | null;
      latest: number;
      attempts: number;
    }>();
  for (const item of pending.results) {
    if (!isRole(item.role) || !required.has(item.role)) continue;
    const shared = isolateRoles && isRetainedRole(item.role);
    const prev = await readLive(db, item.install_id, now);
    if (
      !prev ||
      prev.role !== item.role ||
      (prev.repair !== "replace" && !(shared && prev.repair === null))
    )
      continue;
    const role = item.role;
    const resume =
      item.successor &&
      !(await retireFailedPrepare(
        a,
        item.successor,
        item.install_id,
        item.latest,
        target,
        set.revision,
        now,
        shared,
      ));
    const generation = item.latest + Number(!resume);
    const slug = slugFor(role, generation);
    const { tier, ...auth } = policyFor(role, prev.vars, prev.tier);
    if (!resume || !item.successor) {
      if (item.attempts >= 2) continue;
      // Wait for the isolated Worker to catch up without reserving a slug
      // or interrupting the published role. Never fall back to dedicated.
      if (
        shared &&
        (await a.env.REDLINE_TASKS?.version().catch(() => null)) !== target
      )
        continue;
      const body = CreateInstallSchema.parse({
        requestId: `fixture-create-${item.install_id}-${generation}`,
        slug,
        ownerEmail: "redline-owner@" + STAGING_TEST_DOMAIN,
        tier,
        auth: {
          providers: auth.providers,
          domains: auth.domains,
          ...(auth.domainCodes ? { domainCodes: true } : {}),
        },
        testHooks: true,
        version: target,
      });
      await createInstall(
        { ...a, route: "R4", reach: "own", input: { body } },
        {
          role,
          generation,
          shared,
          previousGeneration: prev.generation,
          previous: prev.install_id,
          rowVersion: prev.row_version,
          target,
          revision: set.revision,
        },
      );
    } else {
      const fresh = await readLive(db, item.successor, now);
      if (
        !fresh ||
        fresh.slug !== slug ||
        fresh.generation !== generation ||
        fresh.version !== target ||
        fresh.role_state !== "preparing" ||
        fresh.created_by !== a.principal.actorKey ||
        fresh.replaces_id !== item.install_id ||
        fresh.verified_version === target
      )
        continue;
      const requestId = pendingId(fresh.install_id, generation, target);
      if (
        await db
          .prepare("SELECT 1 FROM jobs WHERE actor_key=?1 AND request_id=?2")
          .bind(a.principal.actorKey, requestId)
          .first()
      )
        continue;
      const body = RedlineCredsSchema.parse({ requestId, revoke: true });
      await lifecycleWrite(
        {
          ...a,
          route: "R26",
          reach: "own",
          input: { params: { id: fresh.install_id }, body },
        },
        { proof: true },
      );
    }
  }
}

export async function fixtureRoute(a: Caller, raw: unknown): Promise<Snapshot> {
  const { env, principal: p } = a;
  if (
    env.OA_ENV !== "staging" ||
    p.kind !== "oidc" ||
    p.oidcWorkflow !== "redline" ||
    !p.fixtureRun
  )
    throw new ApiError("forbidden");
  const parsed = input.safeParse(raw);
  if (!parsed.success) throw new ApiError("invalid_input");
  const { action, target, suite, passed, revision } = parsed.data;
  // A retry shares its numeric run id with the previous attempt. Give the
  // lease, coverage and finish CAS the same signed identity as the workspace.
  const isolated = env.REDLINE_SHARED_RUNS === "1";
  const attempt = isolated ? signedAttempt(p) : null;
  if (
    env.REDLINE_SHARED_ROLES === "1" &&
    action !== "finish" &&
    (!isolated || !stagingRequest(a))
  )
    throw new ApiError("forbidden");
  if (isolated && !attempt) throw new ApiError("forbidden");
  if (attempt) {
    try {
      runSlug("rl-a", attempt);
    } catch {
      throw new ApiError("forbidden");
    }
  }
  const r = {
    runId: attempt ?? p.fixtureRun,
    isolated,
    target,
    suite,
    practice: parsed.data.practice,
  };
  const db = env.PLATFORM_DB;
  const now = Date.now();
  // A new release may have arrived. Completion still belongs to the old run.
  if (action === "finish") {
    if (!isolated) await releaseRun(a, now);
    let finishedRun = r.runId;
    const result = await finishSet(
      db,
      r,
      now,
      passed === true,
      parsed.data.setupFailed,
      (runId) => {
        finishedRun = runId;
      },
    );
    if (isolated && result.status !== "blocked")
      await releaseRun(a, now, finishedRun);
    return result;
  }
  if (platformRelease(env) !== target) return { status: "blocked" };
  // A release gate on its own workspace does not wait for the retained-role
  // rehearsal. Everything that can touch a retained role still does.
  const runs = runsOnly(r) && (action === "prepare" || action === "acquire");
  const mode = await fixtureMode(db, target, runs ? "runs" : "roles");
  if (mode === "blocked") return { status: mode };
  if (isolated && mode !== "active")
    return {
      status: suite === "nightly" && action !== "recovery" ? mode : "blocked",
    };
  // Never reserve a name or a workspace the isolated Worker would refuse.
  if (runs && (await env.REDLINE_TASKS?.version().catch(() => null)) !== target)
    return { status: "blocked" };
  if (action === "recovery") {
    const due =
      mode === "active" &&
      (await db
        .prepare(`SELECT suite FROM staging_fixture_coverage
      WHERE tag=?1 AND state='pending' AND NOT EXISTS (SELECT 1 FROM staging_fixture_coverage
        WHERE tag=?1 AND suite='nightly' AND state<>'pending') ORDER BY suite DESC LIMIT 1`)
        .bind(target)
        .first<{ suite: string }>());
    if (!due) return { status: "blocked" };
    // A stranded release gate gets a full staging-only proof. It cannot
    // change the failed release workflow or authorize production.
    if (due.suite === "candidate") await pending(db, r, now);
  }
  if (isolated && action !== "cutover") {
    const set = await targetSet(db, target, now);
    if (!set || !env.SHARED_SIGNUPS) return { status: "blocked" };
    if (revision !== undefined && set.revision !== revision)
      return pending(db, r, now);
    // Ordinary release preparation never waits for a singleton upgrade.
    // The nightly still needs live proof of the retained bus pair, owned by
    // the routeless scheduler (never probed from this same-zone Worker).
    if (suite === "nightly" && action !== "acquire") {
      const state = await ensureFixtures(env, now);
      if (state === "blocked" || state === "observe")
        return { status: "blocked" };
      await repairs(a, target, now);
    }
    if (!r.practice) {
      const completed = await db
        .prepare(
          "SELECT run_id FROM staging_fixture_coverage WHERE tag=? AND suite=? AND state<>'pending'",
        )
        .bind(target, suite)
        .first<{ run_id: string }>();
      if (completed && !earlierAttempt(r, completed.run_id))
        return selectSet(db, r, now, "prepare");
    }
    // Never create nightly run workspaces when the isolated Worker is behind.
    if (
      !runs &&
      env.REDLINE_SHARED_ROLES === "1" &&
      (await env.REDLINE_TASKS?.version().catch(() => null)) !== target
    )
      return { status: "blocked" };
    for (const role of suite === "candidate"
      ? (["rl-a"] as const)
      : (["rl-a", "rl-b"] as const)) {
      const created = await createRunWorkspace(a, role, target, runs);
      const job = (created.body as { job: { id: string; status: string } }).job;
      if (job.status === "done") continue;
      if (
        (job.status === "queued" || job.status === "running") &&
        parsed.data.wait &&
        env.JOB_WAIT &&
        (action === "prepare" || action === "recovery")
      ) {
        const row = await db
          .prepare(
            "SELECT updated_at FROM jobs WHERE id=? AND status IN ('queued','running')",
          )
          .bind(job.id)
          .first<{ updated_at: number }>();
        if (row) await holdJob(env, job.id, 20000, row.updated_at);
        return { status: "waiting" };
      }
      return pending(db, r, now);
    }
    return selectSet(
      db,
      r,
      Date.now(),
      action === "acquire" ? "acquire" : "prepare",
      { revision },
    );
  }
  if (action === "prepare" || action === "recovery") {
    const state = await ensureFixtures(env, now);
    if (state === "blocked" || state === "observe") return { status: state };
    await repairs(a, target, now);
    if (parsed.data.wait && suite === "candidate" && env.JOB_WAIT) {
      const job = await db
        .prepare(`SELECT j.id,j.updated_at FROM jobs j JOIN staging_fixtures f ON j.install_id=f.install_id
        WHERE j.status IN ('queued','running') AND f.role_state IN ('retained','preparing')
        AND (f.role='rl-a' OR NOT EXISTS (SELECT 1 FROM staging_fixture_sets WHERE revision>0))
        ORDER BY f.role LIMIT 1`)
        .first<{ id: string; updated_at: number }>();
      if (job) {
        await holdJob(env, job.id, 20_000, job.updated_at);
        return { status: "waiting" };
      }
    }
    return selectSet(db, r, Date.now(), "prepare");
  }
  if (
    env.REDLINE_SHARED_ROLES === "1" &&
    (await env.REDLINE_TASKS?.version().catch(() => null)) !== target
  )
    return { status: "blocked" };
  return selectSet(db, r, now, action, { revision });
}
