// ManageInstall (design v7 5.4-5.7): every job kind but create and retry
// (upgrade, rollback, suspend, resume, delete, restore, purge, discard,
// release_lease, cleanup, redline_creds, update), one instance per job. Instance id =
// job id; params are exactly { jobId } (3.6). Each kind's steps are
// JOB_STEPS[kind]: every kind but cleanup starts with the 2.5 recheck, and
// the kind is read from D1 (step `load`), so operate picks the steps. As in
// workflow.ts, the class's prototype is exactly constructor and run (2.6);
// helpers are module functions.
//
// Write order (5.5): exposure goes down HOSTS first (pause, then the D1
// record) and up D1 first (the record, then unpause). Each step checks
// first, so a replay of any step changes nothing: upgrade and rollback
// compare installs.version with the job's fixed {from, to}.
import {
  WorkflowEntrypoint,
  type WorkflowEvent,
  type WorkflowStep,
} from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import {
  bucketVersions,
  HOSTED_DOMAINS,
  isCustomAppHost,
  leaseJobPart,
  OwnerTokenLimit,
  ProvisionRefused,
  ProvisionRetry,
  type R2CatalogBucket,
  r2BindingReleaseReader,
  releaseGate,
  settleFailedStatements,
  TEST_FAIL_HEALTH_PREFIX,
  TEST_KILL_AFTER_WRITE_PREFIX,
  TEST_KILL_UPGRADE_PREFIX,
  type UpgradeResult,
} from "@oa/provision";
import {
  BACKFILL_BYOK_KEY_ACTION,
  CUSTOM_DOMAIN_ACTION,
  parseSelftestRevokeTargets,
  SELFTEST_REVOKE_ACTION,
  type SelftestRevokeTarget,
} from "@oa/provision/shared";
import { compareVersions } from "@oa/provision/versions";
import {
  checkRedlineCreds,
  type JobKind,
  oauthJobOf,
  parseTestInstallActorKey,
  redlineCredsJobArgs,
  TEST_INSTALL,
  TEST_MEMBER,
  type WorkflowParams,
  WorkflowParamsSchema,
} from "@oa/provisioning-contract";
import {
  replacementJob,
  retainedJob,
  retainedSlug,
} from "../../scheduler/src/provapi/fixture-credentials.js";
import {
  DISCARD_INTERACTIVE,
  EXPIRY_ALLOWED,
  interactiveCleanupJob,
  interactiveCredential,
  REDLINE_ACTOR,
} from "../../scheduler/src/provapi/fixture-expiry.js";
import {
  ACTIVE_MEMBER,
  ENABLED,
  FIXTURE_ACTOR,
  FIXTURES,
  type Fixture,
  fixtureUpgradeHash,
  hopId,
  IDLE,
  PROVEN,
  stable,
  VERIFIED,
} from "../../scheduler/src/provapi/fixture-registry.js";
import {
  busJob,
  busUpdate,
} from "../../scheduler/src/provapi/fixture-suspension.js";
import { codeOf, tagFail } from "./errors.js";
import { jobEnded } from "./job-wait.js";
import { checkLoginJob, isLoginJob, loginRedeploy } from "./login-change.js";
import {
  type MigrationAction,
  migrate,
  publishMigration,
  restoreSource,
} from "./migrate.js";
import {
  checkAuthProviders,
  dropCopyKeySettled,
  leftKeyOpen,
  type OAuthOp,
  oauthCopy,
  parseOAuthOp,
  seeLeftKey,
  setOAuthStore,
} from "./oauth-store.js";
import {
  auditCloseSockets,
  auditResumeClear,
  clearInstallSuspendMarker,
  closeInstallSocketsCounted,
  finishSelftests,
  installHasResumeJob,
  installRow,
  liveMode,
  modeStatement,
  provisionerWith,
  reconcile,
  renderOptions,
  storedVars,
  sweepTokens,
} from "./ops.js";
import { deployEnv, jobHolder, transient } from "./provisioner.js";
import {
  checkExpiry,
  checkJob,
  checkOidcScope,
  checkTokenLive,
  checkTransition,
  readStatus,
  refused,
  type StatusRow,
} from "./recheck.js";
import { redlineArgs, redlineCreds } from "./redline.js";
import {
  backfillSharedByokKey,
  cleanupStaleCustomDomainHost,
  commitCustomDomainAttach,
  commitCustomDomainDb,
  createCustomDomainAttach,
  cutCustomDomainSessions,
  fenceShared,
  publish,
  publishCustomDomain,
  purgeRetainedShared,
  purgeShared,
  reserveCustomDomainAttach,
  setSharedMode,
  setupCustomDomainProvider,
} from "./shared.js";
import {
  argsOf,
  auditStatement,
  doneAuditStatement,
  doneStatement,
  failedAuditStatement,
  type JobRow,
  jobCode,
  jobStep,
  markStep,
  readJob,
} from "./steps.js";
import { workspace } from "./tenant-config.js";
import {
  type CreateCtx,
  RELEASE_GATE_STEP,
  RUNTIME_IO,
  type WorkflowEnv,
} from "./workflow.js";
export type ManageEnv = WorkflowEnv;
type ManageKind = Exclude<JobKind, "create" | "retry">;
const KINDS: readonly ManageKind[] = [
  "upgrade",
  "rollback",
  "suspend",
  "resume",
  "delete",
  "restore",
  "purge",
  "discard",
  "release_lease",
  "cleanup",
  "redline_creds",
  "update",
];

/** The rechecked job: its kind, install and args (never an email). */
export type ManageJob = {
  expiry?: { graceMs: number; failedCreate: boolean };
  shared?: true;
  retainedShared?: true;
  interactiveCleanup?: true;
  busTransition?: true;
  replacementProof?: true;
  migration?: { kind: MigrationAction; allowDirectoryReset: boolean };
  selftestRevoke?: { approvalRef: string; tokens: SelftestRevokeTarget[] };
  customDomain?: { customHost: string | null; attachOnly?: boolean };
  backfillByokKey?: { dryRun: boolean };
  jobId: string;
  kind: ManageKind;
  installId: string;
  slug: string | null;
  appHost: string | null;
  testHooks: boolean;
  /** The job's signup (a create's); its owner token label is ss-<id>. */
  signupId: string | null;
  /** The sign-in copy stays disabled on rewrites (5.4 registryDisabled). */
  registryDisabled: boolean;
  suspended: boolean;
  args: {
    from?: string;
    to?: string;
    reason?: string;
    force?: boolean;
    /** upgrade: a person chose to cross a held migration (MIG-2). */
    nonAdditive?: boolean;
    reviewedFleetMigration?: boolean;
    /** upgrade: the #1106 test seam (request id prefix; staging rl-f- only). */
    testFailCheck?: "health" | "kill" | "kill_after_write";
    /** redline_creds: the R26 variant (C6 RedlineCredsSchema; never the key). */
    revoke?: boolean;
    hookKeyOnly?: boolean;
  };
  /** update: R29's mode or R30's copy (#1008). */
  oauth?: OAuthOp;
  /** update: an instance's login-domain change (#2520), the platform's own job. */
  login?: boolean;
  /** update with AUTH_PROVIDERS (cloud#435): the install's source, for ownerVars. */
  source?: "admin" | "self-serve";
  /** upgrade, rollback: the install is already on `to`; nothing to do. */
  already?: boolean;
  /** purge: the skip reason for the directory revoke, if any. */
  skipDirectoryRevoke?: string;
};

/**
 * upgrade and rollback: 2 retries, 2 minutes; an attempt up to 45 minutes
 * (3.6 says "2 attempts"; read as retries, like 5.2's Retries column).
 */
export const MANAGE_UPLOAD_STEP = {
  retries: { limit: 2, delay: "2 minutes", backoff: "exponential" },
  timeout: "45 minutes",
} as const;
/** purge: revoke_pending and lease refusals retry with bounded backoff (5.6). */
export const PURGE_STEP = {
  retries: { limit: 6, delay: "2 minutes", backoff: "exponential" },
  timeout: "45 minutes",
} as const;
/** suspend, resume, delete, restore, release_lease, cleanup: a lease may be held. */
export const LEASED_STEP = {
  retries: { limit: 5, delay: "1 minute", backoff: "exponential" },
} as const;

/**
 * fleet_wake (cloud #264): the send is retried with a backoff, 1 s doubling;
 * a send that still fails is logged and the job's outcome stands (the
 * scheduler's 2-minute tick is the backup).
 */
export const FLEET_WAKE_STEP = {
  retries: { limit: 4, delay: "1 second", backoff: "exponential" },
  timeout: "10 seconds",
} as const;

/**
 * cloud #264, Leo: "Everything should be event-based, push, never PULL (no
 * waits, sleeps, polls)". A job's end is the fleet's next event: the
 * canary's upgrade ending starts its probe and smoke, the last of the rest
 * ending writes fleet_done, a failed one halts its version, and any job
 * that leaves an install idle lets the fleet reach it. So every job posts
 * { jobId } to oa-<p>-fleet-wake once it is done or failed (the scheduler
 * reads nothing from the body). Never throws.
 */
async function wakeFleet(
  ctx: CreateCtx,
  step: WorkflowStep,
  jobId: string,
): Promise<void> {
  const q = ctx.env.FLEET_WAKE;
  if (q === undefined) return;
  try {
    await step.do("fleet_wake", FLEET_WAKE_STEP, async () => {
      await q.send({ jobId });
      return { sent: true };
    });
  } catch {
    console.warn("provisioner fleet_wake failed", jobId);
  }
}

/** Soft delete grace (5.6). */
export const GRACE_MS = 7 * 86_400_000;
/** The fixed, audited skip reason for a purge of a never-routed create (5.2). */
export const NEVER_ROUTED = "never_routed";

export class ManageInstall extends WorkflowEntrypoint<
  ManageEnv,
  WorkflowParams
> {
  async run(
    event: Readonly<WorkflowEvent<WorkflowParams>>,
    step: WorkflowStep,
  ): Promise<void> {
    return runManage({ env: this.env, io: RUNTIME_IO }, event, step);
  }
}

/**
 * What one run of a job knows beyond its step results: the lease its
 * upgrade or rollback claimed, and whether what serves is dirty. Never in
 * jobs.args, which stays the request {version, from, to, reason} (8.3).
 * Neither has to survive the isolate: a replayed render reads the job's
 * own hosted_audit rows (renderOutcome), and fail stores the lease it
 * judged this job's in its step result, which fail_release compares.
 */
export type RunState = {
  claimedLease?: string | null;
  dirty: boolean;
  migration?: boolean;
};

/** ManageInstall.run, on any CreateCtx. */
export async function runManage(
  ctx: CreateCtx,
  event: Readonly<WorkflowEvent<WorkflowParams>>,
  step: WorkflowStep,
): Promise<void> {
  const params = WorkflowParamsSchema.safeParse(event.payload);
  if (!params.success) throw new NonRetryableError("internal");
  const { jobId } = params.data;
  const run: RunState = { dirty: false };
  try {
    await operate(ctx, jobId, step, run);
  } catch (e) {
    const f = await step.do("fail", async () => {
      try {
        return await fail(ctx, jobId, run);
      } catch (x) {
        throw new Error(codeOf(x));
      }
    });
    // The job is failed now: its held reads answer before any lease wait.
    await jobEnded(ctx.env, step, jobId);
    // The job is failed now: a failed fleet upgrade halts its version on
    // this event, before any lease wait below.
    await wakeFleet(ctx, step, jobId);
    // An upgrade or rollback left upgrading under its lease: wait it out,
    // then release it without force (5.4 fail).
    if (f.leaseUntil !== null) {
      if (f.leaseUntil >= ctx.io.now())
        await step.sleepUntil("lease_expiry", new Date(f.leaseUntil + 1));
      await step.do("fail_release", async () => {
        try {
          return await releaseExpired(ctx, jobId, f.lease);
        } catch (x) {
          throw new Error(codeOf(x));
        }
      });
    }
    throw e;
  }
  await jobEnded(ctx.env, step, jobId);
  await wakeFleet(ctx, step, jobId);
}

// This receipt is committed with the primary serving gate. A replay after
// a lost step result must neither reopen the gate nor clear sockets twice.
async function resumed(ctx: CreateCtx, job: ManageJob) {
  return !!(await ctx.env.PLATFORM_DB.prepare(`SELECT 1 FROM jobs op
    JOIN install_lifecycle l ON l.install_id=op.install_id
    JOIN hosted_audit a ON a.install_id=op.install_id AND a.actor='job:'||op.id
    WHERE op.id=?1 AND op.install_id=?2 AND op.status='running' AND op.kind='resume'
      AND a.action='fixture.bus.resumed' AND a.at BETWEEN op.created_at AND ?3
      AND l.serving_mode='serving' AND l.suspended_at IS NULL AND l.suspend_reason IS NULL
      AND NOT EXISTS (SELECT 1 FROM jobs newer WHERE newer.install_id=op.install_id
        AND newer.kind IN ('suspend','resume') AND (newer.created_at,newer.id)>(op.created_at,op.id))`)
    .bind(job.jobId, job.installId, ctx.io.now())
    .first());
}

// For isolated bus tests the primary-read gate is authoritative even
// while KV propagates. Record the pause with its exact reason before
// touching KV. Publish and clear the marker before reopening that gate.
async function busMode(ctx: CreateCtx, job: ManageJob, suspend: boolean) {
  const db = ctx.env.PLATFORM_DB;
  const { data, row } = await workspace(ctx.env, job.installId, "manage");
  const commit = async () => {
    const result = await fenceShared(
      db,
      job.installId,
      db
        .prepare(busUpdate(suspend))
        .bind(job.installId, job.jobId, ctx.io.now()),
      suspend
        ? undefined
        : db
            .prepare(`INSERT INTO hosted_audit(at,install_id,action,actor)
        SELECT ?1,?2,'fixture.bus.resumed','job:'||?3 WHERE changes()=1`)
            .bind(ctx.io.now(), job.installId, job.jobId),
    );
    if (!result.meta.changes) throw refused("bus session changed");
  };
  if (suspend) {
    await commit();
    return publish(ctx, data, "paused", false, row.slug);
  }
  if (
    !(await db
      .prepare(busJob(false))
      .bind(job.installId, job.jobId, ctx.io.now())
      .first())
  )
    throw refused("bus suspension changed");
  try {
    await publish(ctx, data, "serving", false, row.slug);
    await commit();
  } catch (error) {
    // A KV write can succeed before another fails or a hold arrives.
    // Read the primary before compensating an ambiguous D1 commit.
    if (await resumed(ctx, job)) return;
    if (
      await db
        .prepare(`SELECT 1 FROM install_lifecycle l JOIN installs i ON i.id=l.install_id
        WHERE l.install_id=?1 AND l.serving_mode='paused' AND l.suspended_at IS NOT NULL
          AND l.deleted_at IS NULL AND i.topology='shared' AND i.test_hooks=1 AND i.state='active'`)
        .bind(job.installId)
        .first()
    )
      await publish(ctx, data, "paused", true, row.slug);
    throw error;
  }
}

/**
 * Reads the job's kind, then runs JOB_STEPS[kind], each its own step.do:
 * the recheck (state and the kind's TRANSITIONS) first, except for cleanup.
 */
async function operate(
  ctx: CreateCtx,
  jobId: string,
  step: WorkflowStep,
  run: RunState,
): Promise<void> {
  const { kind } = await step.do("load", async () => {
    const job = await readJob(ctx, jobId);
    if (!job || !(KINDS as readonly string[]).includes(job.kind))
      throw new NonRetryableError("invalid_state");
    if (job.actor_key === FIXTURE_ACTOR && job.kind === "cleanup")
      throw new NonRetryableError("invalid_state");
    return { kind: job.kind as ManageKind };
  });
  const s = <T>(
    name: string,
    config: Parameters<typeof jobStep>[4],
    fn: () => Promise<T>,
  ) => jobStep(ctx, step, jobId, name, config, fn);
  if (kind === "cleanup") return cleanup(ctx, jobId, step);
  const job = await s("recheck", undefined, () => recheck(ctx, jobId));
  const checkOwner = async () => {
    if (
      ctx.env.OA_ENV !== "staging" ||
      !(await interactiveCleanupJob(
        ctx.env.PLATFORM_DB,
        job.installId,
        job.kind,
        jobId,
        ctx.io.now(),
      ))
    )
      throw refused("interactive fixture changed");
  };
  const claimExpiry = async (lease?: string, verified?: boolean) => {
    await checkExpiry(ctx, jobId, job.installId, job.kind, { lease, verified });
  };
  const p = (j: ManageJob) =>
    provisionerWith(ctx, labelOf(j), j.jobId, {
      registryDisabled: j.registryDisabled,
      ...(j.expiry ? { fixtureExpiry: claimExpiry } : {}),
    });
  switch (job.kind) {
    case "upgrade": {
      if (!job.already) {
        const g = await s("release_gate", RELEASE_GATE_STEP, () =>
          releaseGate({
            release: r2BindingReleaseReader(
              ctx.env.RELEASES as unknown as R2CatalogBucket,
              deployEnv(ctx.env.OA_ENV),
            ),
            env: deployEnv(ctx.env.OA_ENV),
            version: job.args.to as string,
            testHooks: job.testHooks,
            versions: () =>
              bucketVersions(ctx.env.RELEASES as unknown as R2CatalogBucket),
            above: job.args.from as string,
          }),
        );
        const u = await s("upload", MANAGE_UPLOAD_STEP, () =>
          render(ctx, job, "upgrade", g.version, run),
        );
        if (u.dirty) await pauseDirty(ctx, step, job, "upgrade", run);
      }
      break;
    }
    case "rollback":
      if (!job.already) {
        const u = await s("upload", MANAGE_UPLOAD_STEP, () =>
          render(ctx, job, "rollback", job.args.to as string, run),
        );
        if (u.dirty) await pauseDirty(ctx, step, job, "rollback", run);
      }
      break;
    case "suspend":
      await s("pause", LEASED_STEP, async () => {
        if (job.busTransition) await busMode(ctx, job, true);
        else if (job.shared) await setSharedMode(ctx, job.installId, "paused");
        else
          await (await p(job)).pause(job.installId, "paused", {
            kind: "suspend",
          });
        if (!job.busTransition)
          await transient(modeStatement(ctx, job.installId, "paused").run());
        // #1182: then the sockets opened before the pause; never throws.
        const { outcome: closeSockets, attempts } =
          await closeInstallSocketsCounted(ctx, job.installId);
        await auditCloseSockets(
          ctx,
          job.installId,
          jobId,
          closeSockets,
          attempts,
        );
        return { mode: "paused", closeSockets };
      });
      await s("record", undefined, async () =>
        job.busTransition
          ? { changed: 1 }
          : record(
              ctx,
              "UPDATE install_lifecycle SET suspended_at = COALESCE(suspended_at, ?2), suspend_reason = ?3, updated_at = ?2 WHERE install_id = ?1",
              job.installId,
              ctx.io.now(),
              job.args.reason ?? null,
            ),
      );
      break;
    case "resume":
      await s("record", undefined, async () =>
        job.busTransition
          ? { changed: 0 }
          : record(
              ctx,
              "UPDATE install_lifecycle SET suspended_at = NULL, suspend_reason = NULL, updated_at = ?2 WHERE install_id = ?1",
              job.installId,
              ctx.io.now(),
            ),
      );
      await s("unpause", LEASED_STEP, async () => {
        // The install's bus suspend marker goes first: HOSTS is still paused,
        // so a serving install never refuses bus connects. Retried inside;
        // the final outcome is audited. An install on a release with the job
        // (RESUME_JOB_MIN_VERSION) throws on a non-ok outcome, so the step
        // retries and the job goes red before HOSTS flips; an older install
        // rejects the unknown job, so it never fails the resume.
        if (job.busTransition && (await resumed(ctx, job)))
          return { mode: "serving" };
        if (
          job.busTransition &&
          !(await ctx.env.PLATFORM_DB.prepare(busJob(false))
            .bind(job.installId, jobId, ctx.io.now())
            .first())
        )
          throw refused("bus suspension changed");
        const clear = await clearInstallSuspendMarker(ctx, job.installId);
        await auditResumeClear(
          ctx,
          job.installId,
          jobId,
          clear.outcome,
          clear.attempts,
        );
        if (
          clear.outcome !== "ok" &&
          (job.busTransition || (await installHasResumeJob(ctx, job.installId)))
        )
          throw new Error(
            `resume: the install's bus suspend marker was not cleared (${clear.outcome} after ${clear.attempts} attempts)`,
          );
        if (job.busTransition) await busMode(ctx, job, false);
        else if (job.shared) await setSharedMode(ctx, job.installId, "serving");
        else await (await p(job)).unpause(job.installId, { kind: "resume" });
        if (!job.busTransition)
          await transient(modeStatement(ctx, job.installId, "serving").run());
        return { mode: "serving" };
      });
      break;
    case "delete":
      await s("close", LEASED_STEP, async () => {
        if (job.expiry && !job.shared)
          await checkExpiry(ctx, jobId, job.installId, job.kind);
        if (job.shared) {
          if (job.expiry) await claimExpiry();
          if (job.interactiveCleanup) await checkOwner();
          await setSharedMode(
            ctx,
            job.installId,
            "closed",
            !!job.expiry || !!job.interactiveCleanup,
          );
        } else
          await (await p(job)).pause(job.installId, "closed", {
            kind: "delete",
          });
        if (job.shared || job.expiry) {
          const close = await closeInstallSocketsCounted(ctx, job.installId);
          if (close.outcome !== "ok") throw new Error("install close failed");
        }
        if (job.expiry || job.interactiveCleanup)
          await ctx.env.PLATFORM_DB.prepare(
            "UPDATE jobs SET sealed=NULL WHERE install_id=? AND kind='redline_creds' AND sealed IS NOT NULL",
          )
            .bind(job.installId)
            .run();
        await transient(modeStatement(ctx, job.installId, "closed").run());
        return { mode: "closed" };
      });
      await s("record", undefined, async () => {
        if (job.expiry) await claimExpiry();
        const now = ctx.io.now();
        return record(
          ctx,
          "UPDATE install_lifecycle SET deleted_at = COALESCE(deleted_at, ?2), purge_at = COALESCE(purge_at, ?3), updated_at = ?2 WHERE install_id = ?1",
          job.installId,
          now,
          now + (job.expiry?.graceMs ?? GRACE_MS),
        );
      });
      break;
    case "restore":
      // Clearing purge_at first cancels the scheduled purge.
      await s("record", undefined, () =>
        record(
          ctx,
          "UPDATE install_lifecycle SET deleted_at = NULL, purge_at = NULL, updated_at = ?2 WHERE install_id = ?1",
          job.installId,
          ctx.io.now(),
        ),
      );
      await s("reopen", LEASED_STEP, async () => {
        const mode = job.suspended ? "paused" : "serving";
        if (job.shared) {
          if (
            mode === "serving" &&
            (await clearInstallSuspendMarker(ctx, job.installId)).outcome !==
              "ok"
          )
            throw new Error("shared resume failed");
          await setSharedMode(ctx, job.installId, mode);
        } else {
          const w = await p(job);
          if (mode === "paused")
            await w.pause(job.installId, "paused", { kind: "restore" });
          else await w.unpause(job.installId, { kind: "restore" });
        }
        await transient(modeStatement(ctx, job.installId, mode).run());
        return { mode };
      });
      break;
    case "purge":
      if (job.shared || job.retainedShared) {
        // Checkpoint each bounded page. A large workspace must not consume
        // the transient retry budget just because it has more data.
        for (let page = 0; ; page++) {
          const finished = await jobStep(
            ctx,
            step,
            jobId,
            `shared_purge_${page}`,
            PURGE_STEP,
            () =>
              job.shared
                ? purgeShared(
                    ctx,
                    job.installId,
                    job.skipDirectoryRevoke,
                    job.expiry
                      ? (verified) => claimExpiry(undefined, verified)
                      : job.interactiveCleanup
                        ? checkOwner
                        : undefined,
                  )
                : purgeRetainedShared(ctx, job.installId),
            page === 0 ? "unroute" : "teardown",
          );
          if (finished) break;
          // Space resumable passes (e.g. Vectorize deletion settlement) so the
          // workflow does not hot-spin through step limits while waiting.
          await step.sleep(
            `shared_purge_wait_${page}`,
            Math.min(30_000, 2_000 * 2 ** Math.min(page, 4)),
          );
        }
      }
      await s("unroute", PURGE_STEP, async () => {
        if (job.expiry && !job.shared) {
          if (await verifiedExpiry(ctx, job)) return { state: "deleted" };
          await claimExpiry();
        }
        if (!job.shared)
          await (await p(job)).delete(job.installId, job.installId, {
            ...(job.skipDirectoryRevoke
              ? { skipDirectoryRevoke: job.skipDirectoryRevoke }
              : {}),
            // A settled revoke goes straight on to teardown.
            onPoll: (p) =>
              markStep(
                ctx,
                jobId,
                p.state === "done" || p.state === "skipped"
                  ? "teardown"
                  : "revoke_directory",
              ),
          });
        await markStep(ctx, jobId, "teardown");
        await transient(modeStatement(ctx, job.installId, "unmapped").run());
        await dropMemberIndex(ctx, job.installId);
        // The install is gone: free its self-serve account claim (#1046). A
        // replay or an install that never claimed one changes nothing. A
        // suspended install keeps it: the claim is the ban, so a suspended
        // owner cannot sign up again (the scheduler skips these too).
        if (job.suspended) console.warn(PURGE_KEPT_CLAIM, job.installId);
        else
          await record(ctx, FREE_ACCOUNT_ON_PURGE, job.installId, ctx.io.now());
        return { state: "deleted" };
      });
      break;
    case "discard":
      await s("free", undefined, async () => {
        const now = ctx.io.now();
        if (job.expiry) {
          if (await verifiedExpiry(ctx, job)) return { changed: 0 };
          await claimExpiry();
          const db = ctx.env.PLATFORM_DB;
          await db.batch([
            db
              .prepare(`UPDATE install_lifecycle SET deleted_at=?2,purge_at=?2,discarded_at=?2,
              serving_mode='unmapped',updated_at=?2 WHERE install_id=?1
              AND NOT EXISTS (SELECT 1 FROM installs WHERE id=?1)
              AND NOT EXISTS (SELECT 1 FROM hosts WHERE install_id=?1)
              AND NOT EXISTS (SELECT 1 FROM shared_workspaces WHERE install_id=?1)
              AND suspended_at IS NULL
              AND EXISTS(SELECT 1 FROM staging_fixtures f JOIN jobs j ON j.id=?3
                WHERE ${EXPIRY_ALLOWED} AND f.install_id=?1 AND f.expiry_started_at IS NOT NULL AND f.operator_hold=0
                AND f.migration_held=0 AND j.install_id=f.install_id AND j.signup_id=f.signup_id
                AND j.kind='discard' AND j.actor_key='${FIXTURE_ACTOR}' AND j.status='running')`)
              .bind(job.installId, now, jobId),
            db
              .prepare(`UPDATE staging_fixtures SET expiry_verified_at=?2,expiry_cleanup_job=?3,
              role_state='retired',updated_at=?2 WHERE install_id=?1 AND expiry_started_at IS NOT NULL
              AND EXISTS(SELECT 1 FROM install_status WHERE install_id=?1 AND state='deleted'
                AND discarded_at=?2 AND active_job_id=?3 AND install_state IS NULL)`)
              .bind(job.installId, now, jobId),
            db
              .prepare(`DELETE FROM signup_secret WHERE signup_id=(SELECT signup_id FROM staging_fixtures
              WHERE install_id=?1 AND expiry_cleanup_job=?2 AND expiry_verified_at IS NOT NULL)`)
              .bind(job.installId, jobId),
          ]);
          if (!(await verifiedExpiry(ctx, job)))
            throw refused("fixture allocation changed");
          return { changed: 1 };
        }
        if (job.interactiveCleanup) {
          const result = await record(
            ctx,
            DISCARD_INTERACTIVE,
            job.installId,
            job.kind,
            jobId,
            now,
          );
          if (!result.changed) throw refused("fixture allocation changed");
          await dropMemberIndex(ctx, job.installId);
          return result;
        }
        const r = await record(
          ctx,
          "UPDATE install_lifecycle SET deleted_at = COALESCE(deleted_at, ?2), purge_at = COALESCE(purge_at, ?2), discarded_at = COALESCE(discarded_at, ?2), serving_mode = 'unmapped', updated_at = ?2 WHERE install_id = ?1",
          job.installId,
          now,
        );
        await dropMemberIndex(ctx, job.installId);
        return r;
      });
      break;
    case "release_lease":
      await s("release", undefined, async () => {
        const row = await installRow(ctx, job.installId);
        if (!row?.lease) return { released: false };
        const r = await (await p(job)).releaseLease(
          job.installId,
          job.installId,
          { force: job.args.force === true },
        );
        return { released: r.released };
      });
      break;
    case "redline_creds":
      await redlineCreds(ctx, step, jobId, job);
      break;
    case "update":
      if (job.migration) {
        run.migration = true;
        const move = { installId: job.installId, jobId, ...job.migration };
        // A recovery outage must not settle the job and release the lock
        // while hosts are inconsistent. Each retry group is checkpointed.
        const recover = async (
          name: string,
          work: () => Promise<boolean | void>,
        ) => {
          for (let round = 0; ; round++) {
            try {
              return await step.do(
                round ? `${name}_${round}` : name,
                LEASED_STEP,
                async () => {
                  try {
                    return (await work()) === true;
                  } catch {
                    throw new Error("Migration recovery unavailable");
                  }
                },
              );
            } catch {
              console.warn("Migration recovery retry", jobId, name, round);
            }
          }
        };
        let drainStarted = false;
        try {
          await migrate(ctx, move, undefined, (name, work) => {
            if (name === "drain") drainStarted = true;
            return jobStep(
              ctx,
              step,
              jobId,
              name,
              {
                ...MANAGE_UPLOAD_STEP,
                retries: { limit: 0, delay: "1 second" },
              },
              work,
              "redeploy",
            );
          });
        } catch (error) {
          const committed = await recover(
            "cutover_status",
            async () => (await readJob(ctx, jobId))?.status === "done",
          );
          if (!committed) {
            if (drainStarted)
              await recover("restore_source", () => restoreSource(ctx, move));
            throw error;
          }
        }
        await recover("publish_topology", () => publishMigration(ctx, move));
        return;
      }
      if (job.selftestRevoke) {
        const sr = job.selftestRevoke;
        await jobStep(
          ctx,
          step,
          jobId,
          "revoke_selftest_tokens",
          { retries: { limit: 0, delay: "1 second" } },
          async () => {
            const control = ctx.env.SHARED_CONTROL;
            if (!control?.revokeAbandonedSelftestTokens)
              throw new Error("Selftest revoke unavailable");
            const res = await control.revokeAbandonedSelftestTokens(
              job.installId,
              {
                tokens: sr.tokens,
                now: ctx.io.now(),
                approvalRef: sr.approvalRef,
                jobId,
              },
            );
            if (res.activeBefore - res.activeAfter !== res.revokedIds.length)
              throw refused("active token count drift");
            await transient(
              auditStatement(
                ctx,
                job.installId,
                "ci_token.revoke_abandoned",
                {
                  approvalRef: sr.approvalRef,
                  requested: sr.tokens.length,
                  revoked: res.revokedIds.length,
                  skipped: res.skippedIds.length,
                  activeBefore: res.activeBefore,
                  activeAfter: res.activeAfter,
                },
                jobId,
              ).run(),
            );
            return res;
          },
          "update_vars",
        );
        break;
      }
      if (job.customDomain) {
        const cd = job.customDomain;
        if (cd.attachOnly) {
          const hostname = cd.customHost as string;
          const reserved = await jobStep(
            ctx,
            step,
            jobId,
            "custom_domain_attach_reserve",
            LEASED_STEP,
            () => reserveCustomDomainAttach(ctx, job.installId, hostname),
            "update_vars",
          );
          if (!reserved.alreadyOwned) {
            const created = await jobStep(
              ctx,
              step,
              jobId,
              "custom_domain_attach_create",
              LEASED_STEP,
              () => createCustomDomainAttach(ctx, job.installId, hostname),
              "update_vars",
            );
            await jobStep(
              ctx,
              step,
              jobId,
              "custom_domain_attach_link",
              LEASED_STEP,
              () =>
                commitCustomDomainAttach(
                  ctx,
                  job.installId,
                  hostname,
                  created.customHostnameId,
                ),
              "update_vars",
            );
          }
          break;
        }
        if (cd.customHost !== null) {
          await jobStep(
            ctx,
            step,
            jobId,
            "custom_domain_provider_setup",
            LEASED_STEP,
            () =>
              setupCustomDomainProvider(
                ctx,
                job.installId,
                cd.customHost as string,
              ),
            "update_vars",
          );
        }
        const committed = await jobStep(
          ctx,
          step,
          jobId,
          "custom_domain_db",
          LEASED_STEP,
          () => commitCustomDomainDb(ctx, job.installId, cd.customHost),
          "update_vars",
        );
        if (
          cd.customHost === null &&
          committed.alreadyDefault &&
          committed.pendingCustomHosts.length === 0
        ) {
          // Genuine no-op unbind (already on default host with no active or
          // pending custom_domain_claims row): do not emit custom_domain.unbind.
          break;
        }
        if (!committed.attachingOnly) {
          await jobStep(
            ctx,
            step,
            jobId,
            "custom_domain_cut_sessions",
            LEASED_STEP,
            () => cutCustomDomainSessions(ctx, job.installId),
            "update_vars",
          );
          await jobStep(
            ctx,
            step,
            jobId,
            "custom_domain_publish",
            LEASED_STEP,
            () => publishCustomDomain(ctx, job.installId),
            "update_vars",
          );
        }
        if (cd.customHost === null) {
          await jobStep(
            ctx,
            step,
            jobId,
            "custom_domain_cleanup_stale",
            LEASED_STEP,
            async () => {
              const cleanup = await cleanupStaleCustomDomainHost(
                ctx,
                job.installId,
              );
              await transient(
                auditStatement(
                  ctx,
                  job.installId,
                  "custom_domain.unbind",
                  {
                    appHost: committed.appHost,
                    previousAppHost: committed.previousAppHost,
                    cleanedHosts: cleanup.cleanedHosts.join(","),
                  },
                  jobId,
                ).run(),
              );
              return cleanup;
            },
            "update_vars",
          );
        } else {
          await jobStep(
            ctx,
            step,
            jobId,
            "custom_domain_audit",
            LEASED_STEP,
            async () => {
              await transient(
                auditStatement(
                  ctx,
                  job.installId,
                  "custom_domain.set",
                  {
                    appHost: committed.appHost,
                    previousAppHost: committed.previousAppHost,
                  },
                  jobId,
                ).run(),
              );
              return { audited: true };
            },
            "update_vars",
          );
        }
        break;
      }
      if (job.backfillByokKey) {
        const { dryRun } = job.backfillByokKey;
        await jobStep(
          ctx,
          step,
          jobId,
          "backfill_byok_key",
          LEASED_STEP,
          async () => {
            const res = await backfillSharedByokKey(ctx, job.installId, {
              dryRun,
            });
            await transient(
              auditStatement(
                ctx,
                job.installId,
                "vars.done",
                {
                  action: BACKFILL_BYOK_KEY_ACTION,
                  status: res.status,
                  ...(dryRun ? { dryRun: true } : {}),
                },
                jobId,
              ).run(),
            );
            return res;
          },
          "update_vars",
        );
        break;
      }
      if (job.login)
        await s("redeploy", MANAGE_UPLOAD_STEP, () =>
          loginRedeploy(ctx, job, labelOf(job)),
        );
      else if (job.oauth?.op === "set")
        await setOAuthStore(ctx, step, job, labelOf(job), job.oauth);
      else await oauthCopy(ctx, step, job, labelOf(job));
      break;
  }
  // #1008: a left copy key's alert shuts only once a secret list sees it gone.
  // Only then is the step there: no other upgrade changes.
  if (
    (job.kind === "upgrade" ||
      job.kind === "rollback" ||
      (job.kind === "update" && job.oauth?.op === "set")) &&
    !job.shared &&
    (await leftKeyOpen(ctx, job.installId))
  )
    await jobStep(
      ctx,
      step,
      jobId,
      "copy_key_check",
      undefined,
      () => seeLeftKey(ctx, jobId, job.installId),
      job.kind === "update" ? "mode_live" : "health",
    );
  await s("done", undefined, async () => {
    if (job.interactiveCleanup && job.kind !== "delete") {
      const now = ctx.io.now();
      const db = ctx.env.PLATFORM_DB;
      // The TTL trigger only settles scheduler-claimed expiry jobs. An
      // owner cleanup records its own receipt after the final route check.
      await db.batch([
        db
          .prepare(`UPDATE install_lifecycle SET deleted_at=coalesce(deleted_at,?2),
          purge_at=coalesce(purge_at,?2) WHERE install_id=?1 AND serving_mode='unmapped'
          AND EXISTS(SELECT 1 FROM installs WHERE id=?1 AND state='deleted')`)
          .bind(job.installId, now),
        db
          .prepare(`UPDATE staging_fixtures SET role_state='retired',expiry_cleanup_job=?2,
          expiry_verified_at=?3,updated_at=?3 WHERE install_id=?1 AND signup_id=?4
          AND role_state='disposable' AND purpose='interactive' AND topology='shared'
          AND expiry_started_at IS NULL AND operator_hold=0 AND migration_held=0
          AND EXISTS (SELECT 1 FROM install_status WHERE install_id=?1 AND active_job_id=?2
            AND signup_id=?4 AND state='deleted' AND serving_mode='unmapped' AND deleted_at IS NOT NULL)
          AND NOT EXISTS (SELECT 1 FROM hosts WHERE install_id=?1)
          AND NOT EXISTS (SELECT 1 FROM shared_workspaces WHERE install_id=?1)`)
          .bind(job.installId, jobId, now, job.signupId),
        db
          .prepare(`DELETE FROM signup_secret WHERE signup_id=(SELECT signup_id FROM staging_fixtures
          WHERE install_id=?1 AND expiry_cleanup_job=?2 AND expiry_verified_at IS NOT NULL)`)
          .bind(job.installId, jobId),
      ]);
    }
    if (
      (job.expiry || job.interactiveCleanup) &&
      job.kind !== "delete" &&
      !(await verifiedExpiry(ctx, job))
    )
      throw refused("fixture cleanup is incomplete");
    return finish(ctx, job);
  });
}

async function verifiedExpiry(ctx: CreateCtx, job: ManageJob) {
  return !!(await ctx.env.PLATFORM_DB.prepare(`SELECT 1 FROM install_status st
    JOIN staging_fixtures f ON st.install_id=f.install_id AND f.signup_id IS st.signup_id
    WHERE f.install_id=?1 AND f.role_state='retired' AND f.expiry_verified_at IS NOT NULL
      AND f.expiry_cleanup_job=?2 AND st.active_job_id=?2 AND st.state='deleted'
      AND st.serving_mode='unmapped' AND st.deleted_at IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM hosts WHERE install_id=?1)
      AND NOT EXISTS (SELECT 1 FROM shared_workspaces WHERE install_id=?1)
      AND (st.install_state='deleted' OR (st.install_state IS NULL AND st.discarded_at IS NOT NULL))`)
    .bind(job.installId, job.jobId)
    .first());
}

/** Logged when a suspended install's purge keeps its signup claim. */
const PURGE_KEPT_CLAIM = "purge of a suspended install keeps its signup claim:";

/** The owner token label of a job: its signup's, else the job's own. */
const labelOf = (j: { signupId: string | null; jobId: string }) =>
  `ss-${j.signupId ?? j.jobId}`;

/**
 * Purge frees the account's one-install claim (#1046). The claim's signup is
 * one of this install's jobs' signup_id; a claim already freed is untouched.
 */
const FREE_ACCOUNT_ON_PURGE = `UPDATE signup_accounts SET freed_at = ?2
WHERE freed_at IS NULL
  AND signup_id IN (SELECT signup_id FROM jobs WHERE install_id = ?1 AND signup_id IS NOT NULL)`;

/**
 * cloud #849: a purged or discarded install leaves the member index (its rows
 * and its sync progress). A soft delete keeps them: a restore needs them, and
 * the lookup's lifecycle join already hides them.
 */
async function dropMemberIndex(
  ctx: CreateCtx,
  installId: string,
): Promise<void> {
  await transient(
    ctx.env.PLATFORM_DB.batch([
      ctx.env.PLATFORM_DB.prepare(
        "DELETE FROM member_index WHERE install_id = ?1",
      ).bind(installId),
      ctx.env.PLATFORM_DB.prepare(
        "DELETE FROM member_index_installs WHERE install_id = ?1",
      ).bind(installId),
    ]),
  );
}

/** One lifecycle write; the step's output is the change count only. */
async function record(
  ctx: CreateCtx,
  sql: string,
  ...binds: unknown[]
): Promise<{ changed: number }> {
  const r = await transient(
    ctx.env.PLATFORM_DB.prepare(sql)
      .bind(...binds)
      .run(),
  );
  return { changed: r.meta.changes ?? 0 };
}

/**
 * #1501: this job's dead attempt left the row upgrading on `to` (it died
 * after the version write). Its lease carries this job's part and its
 * previous_version is the job's from: render again, never "the version
 * moved". Any other row on `to` (another job's lease, another previous
 * version, not upgrading) stays refused.
 */
function killedOnTarget(
  row: {
    state: string;
    version: string | null;
    previous_version: string | null;
    lease: string | null;
  },
  jobId: string,
  from: string,
  to: string,
): boolean {
  return (
    row.state === "upgrading" &&
    row.version === to &&
    row.previous_version === from &&
    row.lease !== null &&
    row.lease.startsWith(leaseJobPart(jobHolder(jobId)))
  );
}

/**
 * upgrade or rollback with the CLI's derived options (5.4) and the outcome
 * mapping: ok is done; a dirty serving script is returned (the step result
 * carries it to pause_dirty, and on a replay too); a forward fix is
 * `upgrade_incomplete`; a rollback is `upgrade_rolled_back`. An earlier
 * render of this job (an attempt whose result was lost with its isolate)
 * is read back from its hosted_audit rows (renderOutcome) and mapped the
 * same way, never rendered again. recheck found the install off `to`, and
 * jobs_one_active keeps other jobs off it, so `to` serving with no
 * finished render on record is paused as dirty.
 */
async function render(
  ctx: CreateCtx,
  job: ManageJob,
  kind: "upgrade" | "rollback",
  to: string,
  run: RunState,
): Promise<{ version: string; dirty?: true }> {
  // An earlier attempt in this run found it dirty: never render again.
  if (run.dirty) return { version: to, dirty: true };
  const row = await installRow(ctx, job.installId);
  if (!row) throw refused("no installs row");
  const onTo = row.version === to && row.state === "active";
  const killedOnTo =
    kind === "upgrade" &&
    killedOnTarget(row, job.jobId, job.args.from as string, to);
  const done = await renderOutcome(ctx, job, kind);
  if (done === "dirty") {
    run.dirty = true;
    return { version: to, dirty: true };
  }
  if (done === "clean" && onTo) return { version: to };
  if (done === "rolled_back") throw rolledBack(to, job.args.from as string);
  if (done === "incomplete") throw incomplete(kind, to);
  if (onTo) return { version: to, dirty: true };
  if (row.version !== job.args.from && !killedOnTo)
    throw refused("the version moved");
  const w = await renderOptions(ctx, {
    jobId: job.jobId,
    label: labelOf(job),
    installId: job.installId,
    slug: row.slug,
    appHost: row.app_host,
    vars: storedVars(row.vars),
    testHooks: row.test_hooks === 1,
    registryDisabled: job.registryDisabled,
    onClaim: (lease) => {
      run.claimedLease = lease;
    },
  });
  const r: UpgradeResult =
    kind === "upgrade"
      ? await w
          .upgrade(job.installId, to, {
            nonAdditive: job.args.nonAdditive === true,
            ...(job.args.reviewedFleetMigration
              ? { reviewedFleetMigration: true }
              : {}),
            ...(job.args.testFailCheck
              ? { testFailCheck: job.args.testFailCheck }
              : {}),
          })
          .catch((e: unknown) => {
            // A prior attempt may have started migrations or uploaded. Only
            // identify a local quota hold before this job's first upgrade.start.
            if (
              e instanceof OwnerTokenLimit &&
              done === null &&
              row.state === "active"
            )
              throw tagFail(e, "mint_token");
            throw e;
          })
      : await w.rollback(job.installId);
  if (r.ok) return { version: r.to };
  if (r.prodDirty) {
    run.dirty = true;
    return { version: to, dirty: true };
  }
  if (kind === "upgrade" && r.rolledBack && !r.forwardFix)
    throw rolledBack(to, r.from);
  throw incomplete(kind, to);
}

const rolledBack = (to: string, from: string) =>
  new ProvisionRefused(
    `upgrade to ${to} failed and rolled back to ${from}`,
    "upgrade_rolled_back",
  );
const incomplete = (kind: string, to: string) =>
  new ProvisionRefused(
    `${kind} to ${to} did not finish; a forward fix is needed`,
    "upgrade_incomplete",
  );

/** The rows that start an upload, and those that end one. */
const RENDER_ROWS = [
  "upgrade.start",
  "rollback.start",
  "verify_clean.refused",
  "upgrade.done",
  "rollback.done",
  "upgrade.forward_fix",
  "upgrade.incomplete",
  "rollback.incomplete",
  "rollback.unhealthy",
] as const;

/**
 * How this job's last finished render ended, from WfpProvisioner's own
 * hosted_audit rows (written as job:<jobId>, 4.9, each before the operation
 * returns): durable where the run's memory is not. The last upload is the
 * last upgrade.start or rollback.start (an upgrade's auto-rollback comes
 * after its upgrade.start). A verify_clean.refused after it is dirty
 * (what serves failed the check); else a .done is clean, and the other end
 * rows are incomplete. An upgrade whose last upload is its auto-rollback is
 * rolled_back unless dirty. null means no start. An unfinished render
 * is retried too, but may already have changed the install.
 */
async function renderOutcome(
  ctx: CreateCtx,
  job: ManageJob,
  kind: "upgrade" | "rollback",
): Promise<
  "clean" | "dirty" | "rolled_back" | "incomplete" | "started" | null
> {
  const r = await transient(
    ctx.env.PLATFORM_DB.prepare(
      `SELECT action FROM hosted_audit WHERE install_id = ?1 AND actor = ?2 AND action IN (${RENDER_ROWS.map((a) => `'${a}'`).join(", ")}) ORDER BY id`,
    )
      .bind(job.installId, `job:${job.jobId}`)
      .all<{ action: string }>(),
  );
  const rows = r.results.map((x) => x.action);
  const i = Math.max(
    rows.lastIndexOf("upgrade.start"),
    rows.lastIndexOf("rollback.start"),
  );
  if (i < 0) return null;
  const after = rows.slice(i + 1);
  if (after.includes("verify_clean.refused")) return "dirty";
  const ended = after.some((a) => !a.endsWith(".start"));
  if (!ended) return "started";
  if (kind === "upgrade" && rows[i] === "rollback.start") return "rolled_back";
  return after.some((a) => a.endsWith(".done")) ? "clean" : "incomplete";
}

/**
 * A dirty serving script, paused (its own step, so a retry only pauses
 * again), then `prod_dirty`. jobs.step stays upload (JOB_STEPS).
 */
async function pauseDirty(
  ctx: CreateCtx,
  step: WorkflowStep,
  job: ManageJob,
  kind: "upgrade" | "rollback",
  run: RunState,
): Promise<never> {
  // Set before the pause: a pause that fails still fails prod_dirty.
  run.dirty = true;
  await jobStep(
    ctx,
    step,
    job.jobId,
    "pause_dirty",
    LEASED_STEP,
    async () => {
      // Lowering exposure only warns near expiry (5.5, 5.7): the pause runs
      // as a suspend whatever the parent kind, so an upgrade's "refuse"
      // never keeps the dirty script serving.
      await (await provisionerWith(ctx, labelOf(job), job.jobId)).pause(
        job.installId,
        "paused",
        { kind: "suspend" },
      );
      await transient(modeStatement(ctx, job.installId, "paused").run());
      throw new ProvisionRefused(
        `${kind} left a script that fails verify_clean; paused`,
        "prod_dirty",
      );
    },
    "upload",
  );
  throw new NonRetryableError("prod_dirty");
}

/**
 * The job done, audited; only while it is open. The audit comes first, on
 * the job still open, so it follows only the batch that marks it done (not
 * a cancel that won the race, nor a replay).
 */
async function finish(
  ctx: CreateCtx,
  job: { jobId: string; kind: string; installId: string },
): Promise<{ done: true }> {
  if (
    job.kind === "upgrade" ||
    job.kind === "rollback" ||
    job.kind === "update"
  )
    await finishSelftests(ctx, job.installId, job.jobId);
  await transient(
    ctx.env.PLATFORM_DB.batch([
      doneAuditStatement(ctx, job),
      doneStatement(ctx, job.jobId),
    ]),
  );
  return { done: true };
}

const STRING = (v: unknown, max: number): v is string =>
  typeof v === "string" && v.length > 0 && v.length <= max;

/** The 2.5 rechecks for a ManageInstall job (purge preconditions included). */
async function recheck(ctx: CreateCtx, jobId: string): Promise<ManageJob> {
  const env = deployEnv(ctx.env.OA_ENV);
  const job = checkJob(await readJob(ctx, jobId), "manage_install", KINDS);
  await checkTokenLive(ctx, job);
  const kind = job.kind as ManageKind;
  const expiry =
    job.actor_key === FIXTURE_ACTOR && kind !== "upgrade"
      ? await checkExpiry(ctx, jobId, job.install_id, kind)
      : undefined;
  if (
    !expiry &&
    env === "staging" &&
    (await ctx.env.PLATFORM_DB.prepare(
      "SELECT 1 FROM staging_fixtures WHERE install_id=? AND expiry_started_at IS NOT NULL",
    )
      .bind(job.install_id)
      .first())
  )
    throw refused("staging fixture retirement in progress");
  const st = await readStatus(ctx, job.install_id);
  if (!st) throw refused("no lifecycle row");
  const row = await installRow(ctx, job.install_id);
  const args = argsOf(job);
  // 2.5: a user (the API's self-serve owner) acts on a self-serve install only.
  if (job.actor_kind === "user" && st.source !== "self-serve")
    throw refused("a user acts only on a self-serve install");
  const migration =
    kind === "update" &&
    (args.action === "migrate_to_shared" ||
      args.action === "migrate_to_dedicated");
  if (!ctx.env.DISPATCHER && (migration || row?.topology === "dedicated"))
    throw refused("Dedicated hosting is disabled");
  const selftestRevoke =
    kind === "update" && args.action === SELFTEST_REVOKE_ACTION;
  const customDomain =
    kind === "update" && args.action === CUSTOM_DOMAIN_ACTION;
  const backfillByokKey =
    kind === "update" && args.action === BACKFILL_BYOK_KEY_ACTION;
  let selftestTargets: SelftestRevokeTarget[] | null = null;
  if (migration) {
    if (
      st.state !== "active" ||
      st.active_job_id !== jobId ||
      st.serving_mode !== "serving" ||
      row?.state !== "active" ||
      row.test_hooks !== 0 ||
      args.action === "migrate_to_" + row.topology ||
      typeof args.reason !== "string" ||
      args.reason.trim().length < 8 ||
      (args.allowDirectoryReset !== undefined &&
        typeof args.allowDirectoryReset !== "boolean")
    )
      throw refused("Invalid topology change");
    if (
      job.actor_kind !== "admin" &&
      !(
        job.actor_kind === "token" &&
        job.token_id &&
        (await ctx.env.PLATFORM_DB.prepare(
          "SELECT 1 FROM agent_tokens,json_each(agent_tokens.scopes) s WHERE agent_tokens.id=? AND kind='oauth' AND s.value='installs:write'",
        )
          .bind(job.token_id)
          .first())
      )
    )
      throw refused("Invalid migration principal");
  } else if (selftestRevoke) {
    const expectedLabel = st.signup_id ? `ss-${st.signup_id}` : null;
    selftestTargets = expectedLabel
      ? parseSelftestRevokeTargets(args.tokens, expectedLabel)
      : null;
    if (
      st.state !== "active" ||
      st.active_job_id !== jobId ||
      row?.state !== "active" ||
      row.topology !== "shared" ||
      row.test_hooks !== 0 ||
      !expectedLabel ||
      !selftestTargets ||
      typeof args.reason !== "string" ||
      args.reason.trim().length < 8 ||
      typeof args.approvalRef !== "string" ||
      args.approvalRef.trim().length < 1 ||
      args.approvalRef.trim().length > 200
    )
      throw refused("Invalid selftest token revocation");
    if (
      job.actor_kind !== "admin" &&
      !(
        job.actor_kind === "token" &&
        job.token_id &&
        (await ctx.env.PLATFORM_DB.prepare(
          "SELECT 1 FROM agent_tokens,json_each(agent_tokens.scopes) s WHERE agent_tokens.id=? AND kind='oauth' AND s.value='installs:write'",
        )
          .bind(job.token_id)
          .first())
      )
    )
      throw refused("Invalid selftest revoke principal");
  } else if (customDomain) {
    if (ctx.env.CUSTOM_DOMAINS_DEPLOY !== "on")
      throw refused("custom domains are disabled");
    const attachOnly = args.attachOnly === true;
    if (
      (args.attachOnly !== undefined && typeof args.attachOnly !== "boolean") ||
      (attachOnly && args.customHost === null)
    )
      throw refused("Invalid custom domain change");
    if (
      st.state !== "active" ||
      st.active_job_id !== jobId ||
      row?.state !== "active" ||
      row.topology !== "shared" ||
      row.test_hooks !== 0 ||
      (args.customHost !== null && !isCustomAppHost(args.customHost, env)) ||
      typeof args.reason !== "string" ||
      args.reason.trim().length < 8
    )
      throw refused("Invalid custom domain change");
    const defaultAppHost = `${row.slug}.${HOSTED_DOMAINS[env].app}`;
    const claim = await transient(
      ctx.env.PLATFORM_DB.prepare(
        "SELECT host, state FROM custom_domain_claims WHERE install_id = ?1",
      )
        .bind(job.install_id)
        .first<{ host: string; state: string }>(),
    );
    if (
      args.customHost !== null &&
      ((row.app_host !== defaultAppHost && row.app_host !== args.customHost) ||
        (claim !== null &&
          (claim.host !== args.customHost || claim.state === "unbinding")))
    )
      throw refused(
        "unbind the current custom domain before attaching a new one",
      );
    if (
      job.actor_kind !== "admin" &&
      !(
        job.actor_kind === "token" &&
        job.token_id &&
        (await ctx.env.PLATFORM_DB.prepare(
          "SELECT 1 FROM agent_tokens,json_each(agent_tokens.scopes) s WHERE agent_tokens.id=? AND kind='oauth' AND s.value='installs:write'",
        )
          .bind(job.token_id)
          .first())
      )
    )
      throw refused("Invalid custom domain principal");
  } else if (backfillByokKey) {
    const isSystemBackfill =
      job.actor_kind === "system" &&
      job.token_id === null &&
      job.actor_key.startsWith("system:");
    const hasValidReason =
      typeof args.reason === "string" && args.reason.trim().length >= 8;
    if (
      st.state !== "active" ||
      st.active_job_id !== jobId ||
      row?.state !== "active" ||
      row.topology !== "shared" ||
      row.test_hooks !== 0 ||
      (args.dryRun !== undefined && typeof args.dryRun !== "boolean") ||
      (!isSystemBackfill && !hasValidReason) ||
      (args.reason !== undefined && !hasValidReason)
    )
      throw refused("Invalid BYOK key backfill");
    if (
      !isSystemBackfill &&
      job.actor_kind !== "admin" &&
      !(
        job.actor_kind === "token" &&
        job.token_id &&
        (await ctx.env.PLATFORM_DB.prepare(
          "SELECT 1 FROM agent_tokens,json_each(agent_tokens.scopes) s WHERE agent_tokens.id=? AND kind='oauth' AND s.value='installs:write'",
        )
          .bind(job.token_id)
          .first())
      )
    )
      throw refused("Invalid BYOK key backfill principal");
  } else if (!expiry) await checkKind(ctx, job, kind, st);
  const interactiveCleanup =
    !expiry &&
    (!row || row.topology === "shared") &&
    env === "staging" &&
    st.test_hooks === 1 &&
    ["delete", "purge", "discard"].includes(kind) &&
    !!job.signup_id &&
    job.signup_id === st.signup_id &&
    (await interactiveCleanupJob(
      ctx.env.PLATFORM_DB,
      job.install_id,
      kind,
      jobId,
      ctx.io.now(),
    ));
  if (
    !row &&
    kind === "discard" &&
    !expiry &&
    !interactiveCleanup &&
    st.signup_id &&
    (await ctx.env.PLATFORM_DB.prepare(
      "SELECT 1 FROM signups WHERE signup_id=? AND topology='shared' AND test_hooks=1",
    )
      .bind(st.signup_id)
      .first())
  )
    throw refused("invalid interactive cleanup");
  const replacementProof =
    kind === "redline_creds" && job.request_id.startsWith("fixture-proof-");
  const busTransition =
    env === "staging" &&
    !!ctx.env.REDLINE_CONTROL &&
    row?.topology === "shared" &&
    row.test_hooks === 1 &&
    (kind === "suspend" || kind === "resume") &&
    !!(await ctx.env.PLATFORM_DB.prepare(busJob(kind === "suspend"))
      .bind(job.install_id, jobId, ctx.io.now())
      .first());
  if (
    row?.topology === "shared" &&
    ((row.test_hooks === 1 &&
      !expiry &&
      !interactiveCleanup &&
      !busTransition &&
      kind !== "redline_creds") ||
      ["upgrade", "rollback", "release_lease"].includes(kind) ||
      (kind === "redline_creds" &&
        (env !== "staging" ||
          !ctx.env.REDLINE_APP ||
          !job.signup_id ||
          job.signup_id !== st.signup_id ||
          (retainedSlug(row.slug)
            ? !(await ctx.env.PLATFORM_DB.prepare(
                `SELECT 1 FROM jobs, ${replacementProof ? replacementJob("?2") : retainedJob("?2")} AND jobs.id=?1`,
              )
                .bind(jobId, ctx.io.now())
                .first())
            : job.actor_key !== REDLINE_ACTOR &&
              !(await ctx.env.PLATFORM_DB.prepare(
                `SELECT 1 FROM jobs WHERE id=?1 AND ${interactiveCredential("?2")}`,
              )
                .bind(jobId, ctx.io.now())
                .first())) ||
          row.test_hooks !== 1)))
  )
    throw refused("shared installs use the App release");
  const out: ManageJob = {
    ...(expiry ? { expiry } : {}),
    ...(interactiveCleanup ? { interactiveCleanup: true } : {}),
    ...(replacementProof ? { replacementProof: true } : {}),
    ...(busTransition ? { busTransition: true } : {}),
    ...(row?.topology === "shared" ? { shared: true } : {}),
    jobId,
    kind,
    installId: job.install_id,
    slug: row?.slug ?? st.slug,
    appHost: row?.app_host ?? null,
    testHooks: (row?.test_hooks ?? st.test_hooks) === 1,
    signupId: st.signup_id,
    registryDisabled: st.suspended_at !== null || st.deleted_at !== null,
    suspended: st.suspended_at !== null,
    args: {},
  };
  if (
    kind === "purge" &&
    !out.shared &&
    (await ctx.env.PLATFORM_DB.prepare(
      "SELECT 1 FROM shared_workspaces WHERE install_id=?",
    )
      .bind(out.installId)
      .first())
  )
    out.retainedShared = true;
  if (out.retainedShared && expiry)
    throw refused("unresolved fixture migration");
  const createdBy =
    job.actor_kind === "oidc" && st.signup_id
      ? ((
          await transient(
            ctx.env.PLATFORM_DB.prepare(
              "SELECT actor_key FROM jobs WHERE id = ? AND install_id = ? AND kind = 'create'",
            )
              .bind(st.signup_id, job.install_id)
              .first<{ actor_key: string }>(),
          )
        )?.actor_key ?? null)
      : null;
  const activeMember =
    job.actor_kind === "oidc" && job.actor_key.endsWith(TEST_MEMBER.actorSuffix)
      ? !!(await ctx.env.PLATFORM_DB.prepare(`SELECT 1 FROM install_status st
        WHERE st.install_id=?1 AND ${ACTIVE_MEMBER}`)
          .bind(job.install_id)
          .first())
      : undefined;
  checkOidcScope(job, env, {
    ...out,
    id: out.installId,
    createdBy,
    activeMember,
  });
  if (job.actor_key === FIXTURE_ACTOR && !expiry) {
    if (
      env !== "staging" ||
      job.actor_kind !== "system" ||
      kind !== "upgrade" ||
      args.nonAdditive !== undefined ||
      !stable(args.from) ||
      !stable(args.to) ||
      !stable(args.target) ||
      compareVersions(args.from, args.to) >= 0 ||
      compareVersions(args.to, args.target) > 0 ||
      typeof args.generation !== "number" ||
      typeof args.rowVersion !== "number" ||
      job.request_id !==
        hopId(job.install_id, args.generation, args.from, args.to)
    )
      throw refused("invalid staging fixture job");
    const registration =
      await ctx.env.PLATFORM_DB.prepare(`SELECT f.*,(SELECT body_hash FROM jobs WHERE id=?5) AS job_hash
      FROM ${FIXTURES} WHERE f.install_id=?2
        AND f.generation=?3 AND f.role_state='retained' AND f.topology='dedicated' AND f.expires_at<=?1
        AND i.row_version=?4 AND i.version=?7 AND st.state='active' AND f.signup_id IS ?8 AND f.operator_hold=0 AND f.migration_held=0 AND f.repair IS NULL
        AND st.active_job_id=?5 AND ${PROVEN} AND ${IDLE} AND ${ENABLED}
        AND EXISTS(SELECT 1 FROM staging_fixture_sets WHERE target=?6 AND ${VERIFIED})`)
        .bind(
          ctx.io.now(),
          job.install_id,
          args.generation,
          args.rowVersion,
          job.id,
          args.target,
          args.from,
          job.signup_id,
        )
        .first<Fixture & { job_hash: string }>();
    if (
      !registration ||
      registration.job_hash !==
        (await fixtureUpgradeHash(registration, args.from, args.to))
    )
      throw refused("stale or unauthorized staging fixture upgrade");
  }
  const now = ctx.io.now();
  switch (kind) {
    case "upgrade":
    case "rollback": {
      if (!STRING(args.from, 20) || !STRING(args.to, 20))
        throw refused("the job has no from and to");
      if (!row) throw refused("no installs row");
      out.args = {
        from: args.from,
        to: args.to,
        ...(kind === "upgrade" &&
        job.actor_kind === "system" &&
        job.request_id.startsWith("fleet-")
          ? { reviewedFleetMigration: true }
          : {}),
        ...(kind === "upgrade" && args.nonAdditive === true
          ? { nonAdditive: true }
          : {}),
      };
      const seam =
        kind !== "upgrade"
          ? null
          : job.request_id.startsWith(TEST_FAIL_HEALTH_PREFIX)
            ? "health"
            : job.request_id.startsWith(TEST_KILL_AFTER_WRITE_PREFIX)
              ? "kill_after_write"
              : job.request_id.startsWith(TEST_KILL_UPGRADE_PREFIX)
                ? "kill"
                : null;
      if (seam !== null) {
        // #1106, #1501: the seams only on a staging rl-f- test-hooks install.
        if (
          env !== "staging" ||
          !out.testHooks ||
          !(
            out.slug?.startsWith("rl-f-") ||
            /^rl-n-f-(?:k-)?[0-9]+-[0-9]+$/.test(out.slug ?? "")
          )
        )
          throw refused(
            "the failhealth test seam is for staging rl-f- test installs",
          );
        out.args.testFailCheck = seam;
      }
      if (
        kind === "rollback" &&
        row.previous_version !== args.to &&
        row.version !== args.to
      )
        throw refused("to is not the previous version");
      if (row.version === args.to && row.state === "active") out.already = true;
      else if (
        row.version !== args.from &&
        !(kind === "upgrade" && killedOnTarget(row, jobId, args.from, args.to))
      )
        throw refused("the version moved");
      break;
    }
    case "suspend":
      if (!STRING(args.reason, 200)) throw refused("no reason");
      out.args = { reason: args.reason };
      break;
    case "restore":
      if (st.purge_at === null || now >= st.purge_at)
        throw refused("the grace period is over");
      if (await purgeSince(ctx, job.install_id, st.deleted_at ?? 0))
        throw refused("a purge started");
      break;
    case "purge":
      if (expiry) {
        // A failed create that never had a route has no directory endpoint.
        // Never infer that exemption from an interrupted unmap.
        if (
          expiry.failedCreate &&
          row?.state === "creating" &&
          (await liveMode(ctx, row)) === "unmapped"
        )
          out.skipDirectoryRevoke = NEVER_ROUTED;
        break;
      }
      out.skipDirectoryRevoke = await purgePreconditions(
        ctx,
        job,
        st,
        args,
        now,
      );
      break;
    case "discard":
      if (row) throw refused("discard needs a create with no installs row");
      break;
    case "release_lease":
      // 4.4: OIDC never releases a lease.
      if (job.actor_kind === "oidc") throw refused("OIDC has no release_lease");
      if (args.force !== undefined && typeof args.force !== "boolean")
        throw refused("force is not a boolean");
      out.args = { force: args.force === true };
      if (!row) throw refused("no installs row");
      break;
    case "redline_creds": {
      // R26 is O only (3.4); TRANSITIONS reads OIDC as A.
      if (job.actor_kind !== "oidc") throw refused("redline_creds is OIDC's");
      if (env !== "staging") throw refused("redline_creds is staging only");
      const fixtureScope = parseTestInstallActorKey(job.actor_key);
      const isFixture = fixtureScope !== null;
      if (
        !row ||
        row.test_hooks !== 1 ||
        (!isFixture && !row.slug.startsWith("rl-")) ||
        (isFixture &&
          (fixtureScope.mode !== "create" ||
            !row.slug.startsWith(TEST_INSTALL.slugPrefix)))
      )
        throw refused(
          isFixture
            ? "not a disposable test install"
            : "not a red-line test install",
        );
      if (row.state !== "active") throw refused("the install is not active");
      const parsed = redlineArgs(job);
      const denied = checkRedlineCreds(
        parsed,
        isFixture ? "test-install" : undefined,
        fixtureScope?.mode,
      );
      if (denied) throw refused(`${denied.field}: ${denied.code}`);
      out.args = redlineCredsJobArgs(parsed);
      break;
    }
    case "update": {
      if (migration) {
        out.migration = {
          kind: args.action as MigrationAction,
          allowDirectoryReset: args.allowDirectoryReset === true,
        };
        break;
      }
      if (selftestRevoke && selftestTargets) {
        out.selftestRevoke = {
          approvalRef: (args.approvalRef as string).trim(),
          tokens: selftestTargets,
        };
        break;
      }
      if (customDomain) {
        out.customDomain = {
          customHost: args.customHost as string | null,
          ...(args.attachOnly === true ? { attachOnly: true } : {}),
        };
        break;
      }
      if (backfillByokKey) {
        out.backfillByokKey = { dryRun: args.dryRun === true };
        break;
      }
      // #2520: an instance's login change is the platform's own job, with
      // exactly { login: true } and vars that still pass the login schema.
      if (job.actor_kind === "system" && isLoginJob(args)) {
        await checkLoginJob(ctx, job, job.install_id, st.source, out.testHooks);
        out.login = true;
        break;
      }
      // Admin MCP only (AUTHZ R29, R30): the row's token is an OAuth grant.
      if (!(await oauthGrant(ctx, job)))
        throw refused("update needs an OAuth grant");
      const oauth = parseOAuthOp(args);
      if (!oauth) throw refused("the update args do not parse");
      if (
        out.shared &&
        (oauth.op !== "set" ||
          (oauth.mode !== undefined && oauth.mode !== "d1"))
      )
        throw refused("shared OAuth is always on d1");
      // open-artifacts#2641: DOCS_PREVIEW is staging only, either value.
      if (
        oauth.op === "set" &&
        oauth.docsPreview !== undefined &&
        env !== "staging"
      )
        throw refused("DOCS_PREVIEW is staging only");
      // cloud#435: the stored vars with the new list pass now, and again
      // right before the write (putMode).
      if (oauth.op === "set" && oauth.authProviders !== undefined) {
        if (!row || row.vars === null) throw refused("no installs vars");
        checkAuthProviders(
          storedVars(row.vars),
          oauth.authProviders,
          st.source,
          ctx.env.SELF_SERVE_TIER,
          out.testHooks,
          env,
        );
        out.source = st.source;
      }
      if (oauth.op === "set" && oauth.domainCodes !== undefined)
        out.source = st.source;
      out.oauth = oauth;
      break;
    }
    default:
      break;
  }
  return out;
}

/** The job's token row is an OAuth grant; TRANSITIONS admits only T here. */
const oauthGrant = async (ctx: CreateCtx, job: JobRow) =>
  job.token_id !== null &&
  (
    await transient(
      ctx.env.PLATFORM_DB.prepare("SELECT kind FROM agent_tokens WHERE id = ?")
        .bind(job.token_id)
        .first<{ kind: string }>(),
    )
  )?.kind === "oauth";

/** TRANSITIONS for the job's actor, with the provisioner's own purge. */
async function checkKind(
  ctx: CreateCtx,
  job: JobRow,
  kind: ManageKind,
  st: StatusRow,
): Promise<void> {
  // A prod_dirty create's purge (5.2 x) is the provisioner's own job:
  // system, from failed, compensating that create.
  if (
    kind === "purge" &&
    job.actor_kind === "system" &&
    st.state === "failed" &&
    job.parent_job_id !== null
  ) {
    const parent = await readJob(ctx, job.parent_job_id);
    if (
      parent?.install_id === job.install_id &&
      parent.status === "failed" &&
      parent.error_code === "prod_dirty"
    )
      return;
  }
  // #2520: the platform's own login change is an `update` from active, as the
  // system actor (TRANSITIONS lists T only, and is public).
  if (
    kind === "update" &&
    job.actor_kind === "system" &&
    st.state === "active" &&
    isLoginJob(argsOf(job))
  )
    return;
  checkTransition(st.state, kind, job);
}

const purgeSince = async (ctx: CreateCtx, installId: string, since: number) =>
  (await transient(
    ctx.env.PLATFORM_DB.prepare(
      "SELECT 1 AS x FROM jobs WHERE install_id = ? AND kind = 'purge' AND created_at >= ? LIMIT 1",
    )
      .bind(installId, since)
      .first(),
  )) !== null;

/**
 * R11's skipDirectoryRevoke ({reason}, 3.3), or the flattened reason string;
 * null when absent or malformed.
 */
function skipReason(v: unknown): string | null {
  const r =
    v !== null && typeof v === "object" && !Array.isArray(v)
      ? (v as { reason?: unknown }).reason
      : v;
  return STRING(r, 200) ? r : null;
}

/**
 * 2.5 item 4: a deleting install needs its grace over (purge_at <= now) or
 * an admin purge; a failed create needs installs.state creating (no row is
 * discard's). WfpProvisioner.delete accepts active, so this is the guard.
 * The skip reason: the admin's, or never_routed for a create that never
 * reached HOSTS (no grant is possible before routing).
 */
async function purgePreconditions(
  ctx: CreateCtx,
  job: JobRow,
  st: StatusRow,
  args: Record<string, unknown>,
  now: number,
): Promise<string | undefined> {
  // OIDC purges its own rl- installs as an admin would (4.4), but a
  // skipped directory revoke is an admin's only (5.6, PURGE_FIELD_RULES).
  const admin = job.actor_kind === "admin" || job.actor_kind === "oidc";
  const skip = skipReason(args.skipDirectoryRevoke);
  if (
    args.skipDirectoryRevoke !== undefined &&
    (job.actor_kind !== "admin" || skip === null)
  )
    throw refused("skipDirectoryRevoke is an admin's, with a reason");
  if (st.state === "deleting") {
    // 5.1: S at purge_at unless suspended_at is set.
    if (!admin && st.suspended_at !== null)
      throw refused("a suspended install waits for an admin purge");
    if (
      !admin &&
      !(st.deleted_at !== null && st.purge_at !== null && st.purge_at <= now)
    )
      throw refused("the grace period is not over");
    return skip ?? undefined;
  }
  if (st.state === "failed") {
    const row = await installRow(ctx, job.install_id);
    if (!row || row.state !== "creating")
      throw refused("a failed purge needs a creating installs row");
    if (skip !== null) return skip;
    return (await liveMode(ctx, row)) === "unmapped" ? NEVER_ROUTED : undefined;
  }
  throw refused(`purge is not allowed from ${st.state}`);
}

/**
 * cleanup (3.6, R25 and the sweep): the compensation of a failed or
 * canceled job. The lease is released without force once it has expired
 * (sleeping until then), the job's ss- owner tokens are swept, and the
 * parent is settled with settleFailed. No recheck: it runs on any state.
 */
async function cleanup(
  ctx: CreateCtx,
  jobId: string,
  step: WorkflowStep,
): Promise<void> {
  const s = <T>(
    name: string,
    config: Parameters<typeof jobStep>[4],
    fn: () => Promise<T>,
  ) => jobStep(ctx, step, jobId, name, config, fn);
  const job = await step.do("parent", async () => {
    const j = checkJob(await readJob(ctx, jobId), "manage_install", [
      "cleanup",
    ]);
    const parent = j.parent_job_id ? await readJob(ctx, j.parent_job_id) : null;
    if (
      !parent ||
      parent.install_id !== j.install_id ||
      parent.kind === "cleanup"
    )
      throw refused("a cleanup needs its parent job");
    const row = await installRow(ctx, j.install_id);
    // A copy's run can stop with its key up (R25, a dead run).
    const copyKey =
      parent.kind === "update" && oauthJobOf(parent.args)?.op === "copy";
    // The label the parent minted its owner token under: a create's or
    // retry's signup (workflow.ts), else labelOf (the install's signup,
    // else the parent job's own id).
    const label =
      parent.workflow === "provision_install"
        ? parent.signup_id
          ? `ss-${parent.signup_id}`
          : null
        : labelOf({
            signupId: (await readStatus(ctx, j.install_id))?.signup_id ?? null,
            jobId: parent.id,
          });
    return {
      installId: j.install_id,
      parentId: parent.id,
      label,
      copyKey,
      // When the parent stopped: a cancel's or the sweep's settle.
      stoppedAt:
        (
          await transient(
            ctx.env.PLATFORM_DB.prepare(
              "SELECT COALESCE(finished_at, updated_at) AS t FROM jobs WHERE id = ?",
            )
              .bind(parent.id)
              .first<{ t: number }>(),
          )
        )?.t ?? ctx.io.now(),
      until: row?.lease ? (row.lease_until ?? 0) : null,
    };
  });
  const { parentId, label } = job;
  // The release never blocks the settle: a lease that failed to go still
  // leaves the parent settled and the tokens swept, then fails the cleanup.
  let released: unknown = null;
  try {
    await releaseWhenExpired(
      ctx,
      step,
      jobId,
      label ?? `ss-${jobId}`,
      job.installId,
      job.until,
    );
  } catch (e) {
    released = e;
  }
  // Like the release: a key that wouldn't go never blocks the settle.
  let keyLeft: unknown = null;
  // The parent's run may have had a put_key in flight when it stopped.
  if (job.copyKey)
    await dropCopyKeySettled(
      ctx,
      step,
      jobId,
      job.installId,
      job.stoppedAt,
      "sweep_tokens",
    ).catch((e: unknown) => {
      keyLeft = e;
    });
  await s("sweep_tokens", undefined, async () =>
    label ? sweepTokens(ctx, label, job.installId, jobId) : { revoked: 0 },
  );
  await s("settle", undefined, async () => {
    const p = await readJob(ctx, parentId);
    const code = jobCode(p?.error_code ?? p?.last_error_code ?? "canceled");
    const db = ctx.env.PLATFORM_DB;
    await transient(
      db.batch([
        ...(p ? [failedAuditStatement(ctx, p, code)] : []),
        ...settleFailedStatements(db, parentId, code, ctx.io.now()),
        ...(await reconcile(ctx, job.installId)),
      ]),
    );
    return { settled: parentId };
  });
  // The parent ended in that settle (or before, at a cancel).
  await jobEnded(ctx.env, step, parentId, "parent_end");
  if (released !== null) throw released;
  if (keyLeft !== null) throw keyLeft;
  await s("done", undefined, () =>
    finish(ctx, { jobId, kind: "cleanup", installId: job.installId }),
  );
}

/** How many times cleanup waits again for a lease renewed while it slept. */
export const CLEANUP_LEASE_WAITS = 3;

/**
 * cleanup's lease: sleep until it expires, then release it without force.
 * A lease renewed meanwhile (a step of the canceled run still going) is
 * read again and slept out again, up to CLEANUP_LEASE_WAITS times; then
 * lease_held.
 */
async function releaseWhenExpired(
  ctx: CreateCtx,
  step: WorkflowStep,
  jobId: string,
  label: string,
  installId: string,
  first: number | null,
): Promise<void> {
  let until = first;
  for (let i = 0; ; i++) {
    const n = i === 0 ? "" : `_${i}`;
    if (until !== null && until >= ctx.io.now())
      await step.sleepUntil(`lease_expiry${n}`, new Date(until + 1));
    const r = await jobStep(
      ctx,
      step,
      jobId,
      `release_lease${n}`,
      LEASED_STEP,
      async () => {
        const row = await installRow(ctx, installId);
        if (!row?.lease) return { released: false, until: null };
        const live = row.lease_until ?? 0;
        if (live >= ctx.io.now()) {
          if (i < CLEANUP_LEASE_WAITS) return { released: false, until: live };
          throw new ProvisionRetry(
            "the lease is still held after cleanup waited it out",
            "lease_held",
          );
        }
        const w = await provisionerWith(ctx, label, jobId);
        await w.releaseLease(installId, installId);
        return { released: true, until: null };
      },
      "release_lease",
    );
    if (r.until === null) return;
    until = r.until;
  }
}

/**
 * settleFailed with the stored code and the live serving mode. Returns the
 * lease and its end when an upgrade or rollback left the row upgrading
 * under this job's lease (released by fail_release once it expires, by
 * this stored value: the sleep resumes in a new isolate); a lease another
 * job left is not this one's to release.
 */
async function fail(
  ctx: CreateCtx,
  jobId: string,
  run: RunState,
): Promise<{
  failed: boolean;
  leaseUntil: number | null;
  lease: string | null;
}> {
  const job = await readJob(ctx, jobId);
  if (!job || job.status === "done")
    return { failed: false, leaseUntil: null, lease: null };
  if (
    job.kind === "upgrade" ||
    job.kind === "rollback" ||
    job.kind === "update"
  )
    await finishSelftests(ctx, job.install_id, jobId);
  // A dirty script stays prod_dirty even when its pause failed.
  const code = run.dirty
    ? "prod_dirty"
    : jobCode(job.last_error_code ?? job.error_code ?? "internal");
  const db = ctx.env.PLATFORM_DB;
  await transient(
    db.batch([
      failedAuditStatement(ctx, job, code),
      ...settleFailedStatements(db, jobId, code, ctx.io.now()),
      // Migration compensates under a primary-read fence. A stale KV read
      // here could re-pause a successfully restored workspace.
      ...(run.migration || job.actor_key === FIXTURE_ACTOR
        ? []
        : await reconcile(ctx, job.install_id)),
    ]),
  );
  // update: updateVars claims the same lease.
  if (
    job.kind === "upgrade" ||
    job.kind === "rollback" ||
    job.kind === "update"
  ) {
    const row = await installRow(ctx, job.install_id);
    if (row && ownLease(job, row, run.claimedLease))
      return {
        failed: true,
        leaseUntil: row.lease_until ?? 0,
        lease: row.lease,
      };
  }
  return { failed: true, leaseUntil: null, lease: null };
}

/** WfpProvisioner's lease length (wfp.ts LEASE_MS; not exported). */
export const CLAIM_LEASE_MS = 30 * 60_000;

/**
 * The row is upgrading under the lease this job's operation claimed: the
 * one this run read at its first step report (RunState.claimedLease), or,
 * when the run never read it (it died between its claim and the first
 * report, or a replay lost the isolate), a lease claimed (or renewed) after
 * the job started. recheck saw the row active then, and jobs_one_active keeps any
 * other job off the install, so that claim is this job's.
 */
function ownLease(
  job: JobRow,
  row: { state: string; lease: string | null; lease_until: number | null },
  claimed: string | null | undefined,
): boolean {
  if (row.state !== "upgrading" || row.lease === null) return false;
  if (claimed !== undefined && claimed !== null) return claimed === row.lease;
  return (
    job.started_at !== null &&
    row.lease_until !== null &&
    row.lease_until - CLAIM_LEASE_MS >= job.started_at
  );
}

/**
 * The expired lease of a row still upgrading, released without force: only
 * the lease the fail step stored, never one claimed during the sleep.
 */
async function releaseExpired(
  ctx: CreateCtx,
  jobId: string,
  lease: string | null,
): Promise<{ released: boolean }> {
  const job = await readJob(ctx, jobId);
  if (!job) return { released: false };
  const row = await installRow(ctx, job.install_id);
  if (
    !row ||
    lease === null ||
    row.state !== "upgrading" ||
    row.lease !== lease
  )
    return { released: false };
  const w = await provisionerWith(ctx, `ss-${job.signup_id ?? jobId}`, jobId);
  await w.releaseLease(job.install_id, job.install_id);
  return { released: true };
}
