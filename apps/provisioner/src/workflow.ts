// ProvisionInstall (design v7 5.2): one create or retry job becomes one
// hosted install and at most one welcome email. Instance id = job id; params
// are exactly { jobId } (3.6), everything else is read from D1, and every D1
// row is a request, never a fact (2.5). The owner's email is read from
// signup_secret inside the steps that need it and never leaves them: no step
// output, error, log line or param carries it. The owner token label is
// ss-<signupId>, stable across create and retry jobs.
//
// Steps, in order (JOB_STEPS.create): admit, recheck, reserve, release_gate,
// create (provision reports upload, verify_clean, health, route,
// enable_signin and active through onStep), reachable, notify, done; a step
// that fails for good ends in `fail`, which settles the job (settleFailed)
// and, for prod_dirty, snapshots the script and queues its purge.
//
// The class is an exported entrypoint, so any Worker bound to it with this
// entrypoint can call every prototype method (TS `protected` is not enforced
// at runtime). Its prototype is exactly constructor and run (2.6); every
// helper is a module function taking a CreateCtx.
import {
  WorkerEntrypoint,
  WorkflowEntrypoint,
  type WorkflowEvent,
  type WorkflowStep,
} from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import {
  type BundleVariant,
  brokerOrigin,
  bucketVersions,
  canonicalJson,
  releaseGate as gate,
  NAMESPACES,
  names,
  parseBusSlugs,
  type R2CatalogBucket,
  r2BindingReleaseReader,
  settleFailedStatements,
  sha256Hex,
} from "@oa/provision";
import { settledWith } from "@oa/provision/jobs";
import {
  bodyHash,
  parseTestInstallActorKey,
  type WorkflowParams,
  WorkflowParamsSchema,
} from "@oa/provisioning-contract";
import { createWorkflowInstance } from "@oa/provisioning-contract/workflow";
import type {
  SoloStartError,
  SoloStartInstall,
  SoloStartResult,
} from "../../../packages/billing-core/src/solo-start.js";
import {
  FRESH_RUN_ROLE,
  isRetainedRole,
  type RetainedRole,
  type RunWorkspaceRole,
  runWorkspaceSlug,
  runWorkspaceSpec,
  slugFor,
} from "../../../scripts/ci/cloud-fixture-manifest.js";
import { REDLINE_ACTOR } from "../../scheduler/src/provapi/fixture-expiry.js";
import {
  generatedRole,
  spec,
} from "../../scheduler/src/provapi/fixture-registry.js";
import {
  admit as admitSelfServe,
  type ConsumerEnv,
  dailyCap,
  signupsOpen,
} from "./consumer.js";
import { codeOf, StepRefusal } from "./errors.js";
import { type JobWait, jobChanged, jobEnded } from "./job-wait.js";
import {
  appHostOf,
  cfFor,
  installRow,
  modeStatement,
  type OpsEnv,
  reconcile,
  renderOptions,
  sweepTokens,
} from "./ops.js";
import { deployEnv, type ProvisionerIo, transient } from "./provisioner.js";
import {
  checkJob,
  checkOidcScope,
  checkSlug,
  checkTokenLive,
  checkTransition,
  readStatus,
  refused,
  strictVars,
} from "./recheck.js";
import { createShared, REGISTERED_CREATE } from "./shared.js";
import {
  argsOf,
  auditStatement,
  doneAuditStatement,
  doneStatement,
  failedAuditStatement,
  jobCode,
  jobStep,
  readJob,
} from "./steps.js";
import { type Welcome, welcomeEmail } from "./welcome.js";

// What BillingProvisionerRpc.soloStart answers is Billing's contract, imported
// from @oa/billing-core (types only).
export type { SoloStartError, SoloStartInstall, SoloStartResult };

/** The BILLING service binding, entrypoint BillingProvisionerRpc. */
export interface BillingProvisionerRpc {
  /**
   * Starts the install's Solo trial; idempotent per install. `verified`
   * (#845) is the install as read from PLATFORM_DB, so billing need not wait
   * for BROKER_REGISTRY's KV write to show; a billing without it ignores it.
   */
  soloStart(
    install: string,
    verified?: SoloStartInstall,
  ): Promise<SoloStartResult>;
}

export interface WorkflowEnv extends OpsEnv {
  /**
   * {binding: "BILLING", service: "oa-s-billing", entrypoint:
   * "BillingProvisionerRpc"}: staging only, added by Billing's bindings PR.
   * Unbound (prod), solo_start is skipped.
   */
  BILLING?: BillingProvisionerRpc;
  WELCOME_EMAIL: SendEmail;
  /** The tier a self-serve row must carry (2.5 recheck). */
  SELF_SERVE_TIER: string;
  WELCOME_FROM: string;
  /** A prod_dirty create's purge job starts here (5.2 fail). */
  MANAGE_INSTALL: Workflow<WorkflowParams>;
  /**
   * JobWait (cloud #264, job-wait.ts), this Worker's own class: every job's
   * end releases R15's held reads of it. Unbound (a config from before it),
   * no step.
   */
  JOB_WAIT?: DurableObjectNamespace<JobWait>;
  /**
   * oa-<p>-fleet-wake (cloud #264), the scheduler's queue: every
   * ManageInstall job's end posts { jobId } (manage.ts fleet_wake), so the
   * fleet's next step starts on that event. Unbound (a config from before
   * it), no message is sent.
   */
  FLEET_WAKE?: Queue<{ jobId: string }>;
}

/** The rechecked create job (2.5): what the later steps read. */
export type CreateJob = {
  shared?: true;
  /** True when backed by a verified paid_signup_intents row (skips soloStart). */
  paidSignup?: true;
  registeredFixture?: { role: RetainedRole | null; generation: number };
  runFixture?: { role: RunWorkspaceRole; attempt: string };
  jobId: string;
  kind: "create" | "retry";
  signupId: string;
  source: "admin" | "self-serve";
  slug: string;
  /** The install id the API assigned (jobs.install_id); reserve stores it. */
  installId: string;
  /** The strict-schema install vars (5.3). */
  vars: Record<string, string>;
  /** args.version, or null for the latest installable. */
  version: string | null;
  testHooks: boolean;
  sendWelcome: boolean;
};

/** release_gate's output: the release create runs (5.2 step 4). */
export type ReleaseGate = { version: string; bundle: BundleVariant };

/**
 * 4 retries, 1 minute, exponential (5.2's Retries column; 3.6 says "4
 * attempts"); an attempt may not pass 45 minutes.
 */
export const CREATE_STEP = {
  retries: { limit: 4, delay: "1 minute", backoff: "exponential" },
  timeout: "45 minutes",
} as const;

/** 3 retries, 30 seconds, exponential (5.2 step 4). */
export const RELEASE_GATE_STEP = {
  retries: { limit: 3, delay: "30 seconds", backoff: "exponential" },
} as const;

/** 2 retries, 10 seconds, exponential (5.2 step 7). */
export const REACHABLE_STEP = {
  retries: { limit: 2, delay: "10 seconds", backoff: "exponential" },
} as const;

/**
 * 6 retries, 30 seconds, exponential (waits 30, 60, 120, 240, 480, 960 s):
 * a retryable soloStart answer or a transport error. #845: the call carries
 * the install as PLATFORM_DB has it (strongly consistent), so a billing that
 * reads it never answers unknown_install for a fresh create; the span still
 * covers an older billing, where unknown_install lasts as long as
 * BROKER_REGISTRY's KV write takes to propagate plus its 60 s negative cache
 * (>= 2 minutes after the registry write: the 4th retry starts ~450 s after
 * the first attempt), and Stripe's retryable answers.
 */
export const SOLO_START_STEP = {
  retries: { limit: 6, delay: "30 seconds", backoff: "exponential" },
} as const;

/** reachable polls the public /healthz this long (HOSTS is cached 60 s). */
export const REACHABLE_MS = 180_000;
const REACHABLE_POLL_MS = 5_000;

const SECRET_EMAIL =
  "SELECT owner_email AS email FROM signup_secret WHERE signup_id = ?";

/** What every step function reads: the env and the network and clock. */
export type CreateCtx = { env: WorkflowEnv; io: ProvisionerIo };

/** The runtime's network and clock; the tests run on fake-cf's. */
export const RUNTIME_IO: ProvisionerIo = {
  fetch: (input, init) => fetch(input, init),
  now: () => Date.now(),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
};

// This entrypoint accepts only the committed job id. Never accept a raw
// config, actor, tier, cap, hostname, or owner from an RPC caller.
export class SharedSignups extends WorkerEntrypoint<WorkflowEnv & ConsumerEnv> {
  async start(jobId: string): Promise<void> {
    try {
      await startShared({ env: this.env, io: RUNTIME_IO }, jobId, (p) =>
        this.ctx.waitUntil(p),
      );
    } catch {
      // The scheduler recovers the open job. Never propagate binding errors.
      throw new Error("Shared signup pending");
    }
  }
}

export async function startShared(
  ctx: CreateCtx & { env: ConsumerEnv },
  jobId: string,
  background: (p: Promise<unknown>) => void,
) {
  const { env } = ctx;
  const signup = await signupOf(ctx, jobId);
  if (
    (env.OA_ENV !== "staging" && env.OA_ENV !== "prod") ||
    signup?.topology !== "shared" ||
    signup.job_id !== jobId
  )
    throw refused("invalid shared signup");
  if (signup.status === "ready") return;
  if (signup.source === "self-serve") {
    const verifiedPaid =
      signup.admitted_at !== null &&
      (signup.status === "queued" || signup.status === "creating") &&
      (await transient(
        env.PLATFORM_DB.prepare(
          `SELECT 1 AS x FROM paid_signup_intents
           WHERE job_id = ?1 AND status = 'provisioning' AND billing_ref IS NOT NULL
           LIMIT 1`,
        )
          .bind(jobId)
          .first<{ x: number }>(),
      )) !== null;
    if (!verifiedPaid) {
      const cap = dailyCap(env.SIGNUP_DAILY_CAP);
      if (!signupsOpen(env) || cap === null) throw refused("signups closed");
      const result = await admitSelfServe(
        env.PLATFORM_DB,
        jobId,
        cap,
        ctx.io.now(),
      );
      if (result === "waiting_cap") return;
      if (result !== "queued" && result !== "running")
        throw refused("signup not admitted");
    }
  }
  const job = await recheck(ctx, jobId);
  if (!job.shared) throw refused("invalid shared signup");
  await reserve(ctx, job);
  await completeShared(ctx, job, background);
  background(jobChanged(env, jobId));
}

async function completeShared(
  ctx: CreateCtx,
  job: CreateJob,
  background?: (p: Promise<unknown>) => void,
) {
  // A workflow retry can replay this step after the activation batch
  // committed (and erased the signup secret) but before its checkpoint.
  const signup = await signupOf(ctx, job.signupId);
  if (signup?.job_id !== job.jobId || signup.install_id !== job.installId)
    throw refused("signup changed");
  if (signup.status === "ready") return { ready: true } as const;
  const owner = await ownerEmail(ctx, job.signupId);
  if (!owner) throw refused("missing signup");
  const host = await createShared(ctx, job, owner);
  if (job.source === "self-serve" && !job.paidSignup)
    await soloStart(ctx, job, job.installId);
  const ready = await done(ctx, job, job.installId);
  const welcome = notify(ctx, job, host, owner).catch(() =>
    console.warn("shared welcome failed"),
  );
  if (background) background(welcome);
  else await welcome;
  return ready;
}

export class ProvisionInstall extends WorkflowEntrypoint<
  WorkflowEnv,
  WorkflowParams
> {
  async run(
    event: Readonly<WorkflowEvent<WorkflowParams>>,
    step: WorkflowStep,
  ): Promise<void> {
    return runCreate({ env: this.env, io: RUNTIME_IO }, event, step);
  }
}

/** ProvisionInstall.run, on any CreateCtx. */
export async function runCreate(
  ctx: CreateCtx,
  event: Readonly<WorkflowEvent<WorkflowParams>>,
  step: WorkflowStep,
): Promise<void> {
  const params = WorkflowParamsSchema.safeParse(event.payload);
  if (!params.success) throw new NonRetryableError("internal");
  const { jobId } = params.data;
  const s = <T>(
    name: string,
    config: Parameters<typeof jobStep>[4],
    fn: () => Promise<T>,
  ) => jobStep(ctx, step, jobId, name, config, fn);
  try {
    await s("admit", undefined, () => admit(ctx, jobId));
    const job = await s("recheck", undefined, () => recheck(ctx, jobId));
    const { installId } = await s("reserve", undefined, () =>
      reserve(ctx, job),
    );
    // A cap-delayed signup, lost RPC or retry follows the pinned topology.
    if (job.shared) {
      await s("create", CREATE_STEP, () => completeShared(ctx, job));
      await jobEnded(ctx.env, step, jobId);
      return;
    }
    const g = await s("release_gate", RELEASE_GATE_STEP, () =>
      releaseGate(ctx, job),
    );
    const { appHost } = await jobStep(
      ctx,
      step,
      jobId,
      "create",
      CREATE_STEP,
      () => create(ctx, job, installId, g),
      // jobs.step holds JOB_STEPS values only; onStep reports the rest.
      "upload",
    );
    // solo_start: self-serve only, after create's registry write and before
    // the install is marked ready (done) and the welcome goes out (notify).
    // #845: reachable needs nothing from it (nor it from reachable), so the
    // two steps run at once; both settle before anything after them (or
    // fail) runs, and a failure is solo_start's first (afterBoth). They
    // share the jobs row by StepRole: solo_start is the side step (never
    // writes jobs.step, which reachable moves on; owns attempt and
    // retry_at), reachable runs beside it (its error never replaces a final
    // solo_start failure), so fail stores what afterBoth throws.
    const solo = job.source === "self-serve" && !job.paidSignup;
    const health = await afterBoth(
      solo
        ? jobStep(
            ctx,
            step,
            jobId,
            "solo_start",
            SOLO_START_STEP,
            () => soloStart(ctx, job, installId),
            "active",
            "side",
          )
        : Promise.resolve(),
      jobStep(
        ctx,
        step,
        jobId,
        "reachable",
        REACHABLE_STEP,
        () => reachable(ctx, installId, appHost),
        "reachable",
        solo ? "beside" : "alone",
      ),
    );
    // A replay can still return a pre-#901 step result without running the
    // new probe. Only an affirmative result releases the welcome and redirect.
    if (health?.ok !== true) throw new Error("public health check failed");
    await s("notify", undefined, () => notify(ctx, job, appHost));
    await s("done", undefined, () => done(ctx, job, installId));
  } catch (e) {
    // e is the engine's error (a NonRetryableError may arrive without its
    // message): the code is the one the failing attempt stored on the job.
    await step.do("fail", async () => {
      try {
        return await fail(ctx, jobId);
      } catch (f) {
        // Retried; never overwrites the stored code.
        throw new Error(codeOf(f));
      }
    });
    await jobEnded(ctx.env, step, jobId);
    throw e;
  }
  await jobEnded(ctx.env, step, jobId);
}

/**
 * #845: waits for both steps to settle (neither is left running behind the
 * other's failure, so fail never races a step), then throws the first
 * failure in argument order or returns the second step's result.
 */
export async function afterBoth<T>(
  first: Promise<unknown>,
  second: Promise<T>,
): Promise<T> {
  const [a, b] = await Promise.allSettled([first, second]);
  if (a.status === "rejected") throw a.reason;
  if (b.status === "rejected") throw b.reason;
  return b.value;
}

/** The owner's email (the API wrote it); null once done has deleted it. */
export async function ownerEmail(
  ctx: { env: { PLATFORM_DB: D1Database } },
  signupId: string,
): Promise<string | null> {
  const r = await transient(
    ctx.env.PLATFORM_DB.prepare(SECRET_EMAIL)
      .bind(signupId)
      .first<{ email: string }>(),
  );
  return r?.email ?? null;
}

type SignupRow = {
  topology: "shared" | "dedicated";
  signup_id: string;
  source: "admin" | "self-serve";
  owner_sub: string | null;
  slug: string;
  install_id: string | null;
  job_id: string;
  vars: string;
  version: string | null;
  test_hooks: number;
  send_welcome: number;
  status: string;
  admitted_at: number | null;
};

const signupOf = (ctx: CreateCtx, signupId: string) =>
  transient(
    ctx.env.PLATFORM_DB.prepare(
      "SELECT signup_id, source, owner_sub, slug, install_id, job_id, vars, version, test_hooks, send_welcome, status, admitted_at, topology FROM signups WHERE signup_id = ?",
    )
      .bind(signupId)
      .first<SignupRow>(),
  );

/** Admin and OIDC: a no-op; self-serve: the consumer's admit() ran. */
async function admit(
  ctx: CreateCtx,
  jobId: string,
): Promise<{ admitted: true }> {
  const job = checkJob(await readJob(ctx, jobId), "provision_install", [
    "create",
    "retry",
  ]);
  if (!job.signup_id) throw refused("the job has no signup");
  const s = await signupOf(ctx, job.signup_id);
  if (!s) throw refused("no signup");
  if (
    s.source === "self-serve" &&
    (s.admitted_at === null || !["queued", "creating"].includes(s.status))
  )
    throw refused("the signup was not admitted");
  return { admitted: true };
}

/** The 2.5 rechecks: state, transition, strict vars, self-serve tier. */
async function recheck(ctx: CreateCtx, jobId: string): Promise<CreateJob> {
  const env = deployEnv(ctx.env.OA_ENV);
  const job = checkJob(await readJob(ctx, jobId), "provision_install", [
    "create",
    "retry",
  ]);
  await checkTokenLive(ctx, job);
  const kind = job.kind as "create" | "retry";
  if (!job.signup_id) throw refused("the job has no signup");
  const s = await signupOf(ctx, job.signup_id);
  if (!s || s.job_id !== jobId) throw refused("the signup is not this job's");
  if (s.topology !== "shared" && !ctx.env.DISPATCHER)
    throw refused("Dedicated hosting is disabled");
  if (s.install_id !== null && s.install_id !== job.install_id)
    throw refused("the signup holds another install");
  const st = await readStatus(ctx, job.install_id);
  if (!st || st.state !== "provisioning")
    throw refused(`the install is ${st?.state ?? "missing"}`);
  if (st.source !== s.source) throw refused("the sources disagree");
  // The API checked the kind against the state before its write: none for
  // a create, failed for a retry.
  checkTransition(kind === "create" ? "none" : "failed", kind, job);
  if (
    kind === "create" &&
    (job.actor_kind === "user") !== (s.source === "self-serve")
  )
    throw refused("only a self-serve owner creates a self-serve install");
  const slug = checkSlug(s.slug);
  const testHooks = s.test_hooks === 1;
  // Test hooks belong to staging admin-created installs (OIDC, admin, and
  // token creates for test-install slugs: t-*, bus test fixtures such as
  // bus1299-b, or exact staging entries in STAGING_BUS_SLUGS such as m2-walk;
  // rl-* stays reserved, and separately submitted token retries and ordinary
  // staging slugs stay refused, cloud #84).
  const tokenTestHookSlugs =
    env === "staging" ? parseBusSlugs(ctx.env.STAGING_BUS_SLUGS) : [];
  if (
    testHooks &&
    (env !== "staging" ||
      s.source === "self-serve" ||
      job.actor_kind === "user" ||
      (job.actor_kind === "token" &&
        (kind !== "create" ||
          slug.startsWith("rl-") ||
          (!/^(?:t-|bus(?:-|\d))/.test(slug) &&
            !tokenTestHookSlugs.includes(slug)))))
  )
    throw refused("test hooks are not allowed for this principal");
  checkOidcScope(job, env, { id: job.install_id, slug, testHooks });
  if (testHooks && s.send_welcome === 1)
    throw refused("a test-hooks install gets no welcome");
  let paidSignup = false;
  let selfServeTier = ctx.env.SELF_SERVE_TIER;
  if (s.source === "self-serve" && s.owner_sub) {
    const paidIntent = await transient(
      ctx.env.PLATFORM_DB.prepare(
        `SELECT intent_id, tier FROM paid_signup_intents
         WHERE job_id = ?1
           AND install_id = ?2
           AND slug = ?3
           AND owner_sub = ?4
           AND status = 'provisioning'
           AND billing_ref IS NOT NULL
         LIMIT 1`,
      )
        .bind(s.signup_id, job.install_id, slug, s.owner_sub)
        .first<{ intent_id: string; tier: string }>(),
    );
    if (
      paidIntent &&
      (paidIntent.tier === "solo" || paidIntent.tier === "team")
    ) {
      paidSignup = true;
      selfServeTier = paidIntent.tier === "team" ? "team" : "trial";
    }
  }
  const vars = strictVars(s.vars, {
    source: s.source,
    selfServeTier,
    testHooks,
    env,
  });
  if (
    job.actor_kind === "oidc" &&
    parseTestInstallActorKey(job.actor_key) !== null
  ) {
    const domainCodesFixture =
      vars.AUTH_PROVIDERS === "email" &&
      vars.EMAIL_CODE_DOMAIN === "on" &&
      vars.AUTH_DOMAINS === vars.TEST_DOMAIN;
    const inviteOnlyFixture =
      vars.AUTH_PROVIDERS === "email" &&
      vars.EMAIL_CODE_DOMAIN === undefined &&
      (vars.AUTH_DOMAINS ?? "") === "";
    if (!domainCodesFixture && !inviteOnlyFixture)
      throw refused(
        "fixture installs need domain codes in the staging test domain or invite-only email codes",
      );
  }
  // R4 never accepts a caller-selected TEST_DOMAIN. Only a registered,
  // server-generated replacement can inherit its role's guest domain.
  if (
    testHooks &&
    env === "staging" &&
    /^rl-(?:a|b|busa|busb|agents)-g\d+$/.test(slug)
  ) {
    const role = await generatedRole(
      ctx.env.PLATFORM_DB,
      job.install_id,
      slug,
      s.topology,
    );
    if (!role || job.actor_kind !== "oidc")
      throw refused("unregistered fixture generation");
    vars.TEST_DOMAIN = spec(role).testDomain;
  }
  const args = argsOf(job);
  const v = args.version ?? s.version ?? null;
  if (v !== null && typeof v !== "string") throw refused("bad version");
  if (
    args.version !== undefined &&
    s.version !== null &&
    args.version !== s.version
  )
    throw refused("the job and signup versions disagree");
  let registeredFixture: CreateJob["registeredFixture"];
  let runFixture: CreateJob["runFixture"];
  if (
    s.topology === "shared" &&
    (testHooks || v !== null || job.actor_kind === "oidc")
  ) {
    if (
      env !== "staging" ||
      !testHooks ||
      !v ||
      v !== s.version ||
      args.version !== v ||
      kind !== "create" ||
      job.actor_kind !== "oidc" ||
      jobId !== s.signup_id ||
      s.source !== "admin" ||
      !ctx.env.REDLINE_CONTROL
    )
      throw refused("invalid shared signup");
    if (!slug.startsWith("rl-n-")) {
      const row = await ctx.env.PLATFORM_DB.prepare(REGISTERED_CREATE)
        .bind(jobId, job.install_id, slug, ctx.io.now(), v)
        .first<{
          role: string | null;
          generation: number;
          run_id: string | null;
        }>();
      if (!row) throw refused("missing fixture registration");
      const { role, generation } = row;
      if (role === null) {
        const actor = parseTestInstallActorKey(job.actor_key);
        if (
          !slug.startsWith("t-") ||
          actor?.mode !== "create" ||
          "oidc:" + actor.repositoryId !== REDLINE_ACTOR ||
          actor.runId !== row.run_id
        )
          throw refused("invalid interactive fixture");
        registeredFixture = { role, generation };
      } else {
        if (
          !isRetainedRole(role) ||
          job.actor_key !== REDLINE_ACTOR ||
          slugFor(role, generation) !== slug ||
          !["trial", "team", "business"].includes(vars.TIER) ||
          (spec(role).tier !== "inherit" && vars.TIER !== spec(role).tier) ||
          vars.TEST_DOMAIN !== spec(role).testDomain ||
          (vars.AUTH_DOMAINS && vars.AUTH_DOMAINS !== vars.TEST_DOMAIN) ||
          (vars.AUTH_DOMAIN_JOIN ?? "invite") !== "invite" ||
          vars.AUTH_DOMAIN_JOIN_SOURCE
        )
          throw refused("invalid retained fixture");
        registeredFixture = { role, generation };
      }
    } else {
      if (job.actor_key !== REDLINE_ACTOR) throw refused("invalid shared run");
      const lease =
        await ctx.env.PLATFORM_DB.prepare(`SELECT run_id FROM staging_fixtures
      WHERE environment='staging' AND provenance='create' AND topology='shared'
      AND purpose='run' AND role_state='disposable' AND role IS NULL
      AND signup_id=?1 AND install_id=?2 AND slug=?3 AND created_by=?4
      AND lease_id='create-'||signup_id AND expiry_started_at IS NULL AND expires_at>?5`)
          .bind(jobId, job.install_id, slug, REDLINE_ACTOR, ctx.io.now())
          .first<{ run_id: string }>();
      const role: RunWorkspaceRole = slug.startsWith("rl-n-a-")
        ? "rl-a"
        : slug.startsWith("rl-n-b-")
          ? "rl-b"
          : FRESH_RUN_ROLE;
      if (!lease) throw refused("invalid shared run");
      let expected: string;
      try {
        expected = runWorkspaceSlug(role, lease.run_id);
      } catch {
        throw refused("invalid shared run");
      }
      const policy = runWorkspaceSpec(role);
      const wantProviders = role === FRESH_RUN_ROLE ? "email" : "google,email";
      if (
        slug !== expected ||
        vars.TIER !== policy.tier ||
        (vars.AUTH_DOMAINS ?? "") !== policy.tenant ||
        vars.AUTH_PROVIDERS !== wantProviders ||
        vars.EMAIL_CODE_DOMAIN !== undefined
      )
        throw refused("invalid shared run");
      runFixture = { role, attempt: lease.run_id };
    }
  }
  return {
    ...(registeredFixture ? { registeredFixture } : {}),
    ...(runFixture ? { runFixture } : {}),
    ...(s.topology === "shared" ? { shared: true } : {}),
    ...(paidSignup ? { paidSignup: true } : {}),
    jobId,
    kind,
    signupId: s.signup_id,
    source: s.source,
    slug,
    installId: job.install_id,
    vars,
    version: v,
    testHooks,
    sendWelcome: s.send_welcome === 1,
  };
}

/** Mirrors apps/provisioning/src/routes/reads.ts (a provisioning test pins both). */
export const SLUG_UNMAP_SETTLE_MS = 2 * 60 * 1000;
export const SLUG_REUSE_COOLDOWN_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * Cloud #108: a purged install's row keeps its unique slug, app_host and
 * content_host (installs.slug, app_host, content_host, 0001_installs.sql),
 * which would refuse this create (findRow, holdersOf in wfp.ts). Past the
 * 2 minute HOSTS settle, the same Google account (owner_sub) takes the
 * address at once and anyone else after 30 days; the dead row then keeps
 * its id, state and times and its three keys gain `~<id>`. The API already
 * answered the slug check by the same rule; this repeats it, so a create
 * the API let through but the rule refuses fails as slug_taken in wfp.
 */
const RELEASE_PURGED_SLUG = `UPDATE installs SET slug = slug || '~' || id, app_host = app_host || '~' || id, content_host = content_host || '~' || id
WHERE slug = ?1 AND state = 'deleted' AND id <> ?2 AND updated_at <= ?3
  AND (updated_at <= ?4
    OR (SELECT owner_sub FROM signups WHERE signup_id = ?5) = COALESCE(
      (SELECT l.owner_sub FROM install_lifecycle l WHERE l.install_id = installs.id),
      (SELECT s.owner_sub FROM signups s WHERE s.install_id = installs.id)))`;

/** install_id = COALESCE(install_id, ?), signups.status creating. */
async function reserve(
  ctx: CreateCtx,
  job: CreateJob,
): Promise<{ installId: string }> {
  const now = ctx.io.now();
  await transient(
    ctx.env.PLATFORM_DB.prepare(RELEASE_PURGED_SLUG)
      .bind(
        job.slug,
        job.installId,
        now - SLUG_UNMAP_SETTLE_MS,
        now - SLUG_REUSE_COOLDOWN_MS,
        job.signupId,
      )
      .run(),
  );
  const r = await transient(
    ctx.env.PLATFORM_DB.prepare(
      `UPDATE signups SET install_id = COALESCE(install_id, ?2),
   status = CASE status WHEN 'ready' THEN 'ready' ELSE 'creating' END,
   error = NULL, updated_at = ?3
 WHERE signup_id = ?1 AND job_id = ?4 AND status IN ('queued', 'creating', 'ready')
 RETURNING install_id`,
    )
      .bind(job.signupId, job.installId, ctx.io.now(), job.jobId)
      .first<{ install_id: string }>(),
  );
  if (!r || r.install_id !== job.installId)
    throw refused("the signup could not be reserved");
  return { installId: r.install_id };
}

const releaseReader = (ctx: CreateCtx) =>
  r2BindingReleaseReader(
    ctx.env.RELEASES as unknown as R2CatalogBucket,
    deployEnv(ctx.env.OA_ENV),
  );

/**
 * The release record, floor and variant; no Cloudflare writes. Stores
 * args.resolvedVersion (5.2 step 4) while the job is open.
 */
async function releaseGate(
  ctx: CreateCtx,
  job: CreateJob,
): Promise<ReleaseGate> {
  const g = await gate({
    release: releaseReader(ctx),
    env: deployEnv(ctx.env.OA_ENV),
    version: job.version,
    testHooks: job.testHooks,
    versions: () =>
      bucketVersions(ctx.env.RELEASES as unknown as R2CatalogBucket),
  });
  await transient(
    ctx.env.PLATFORM_DB.prepare(
      "UPDATE jobs SET args = json_set(args, '$.resolvedVersion', ?2), updated_at = ?3 WHERE id = ?1 AND status IN ('queued', 'running')",
    )
      .bind(job.jobId, g.version, ctx.io.now())
      .run(),
  );
  return g;
}

/** Sweep, then WfpProvisioner.create with the 5.3 inputs. */
async function create(
  ctx: CreateCtx,
  job: CreateJob,
  installId: string,
  g: ReleaseGate,
): Promise<{ appHost: string }> {
  const label = `ss-${job.signupId}`;
  // A crashed attempt's token goes first, even if this attempt then fails
  // for good.
  await sweepTokens(ctx, label, installId, job.jobId);
  const appHost = appHostOf(ctx.env, job.slug);
  // A rerun after create finished: the install is already this job's.
  const have = await installRow(ctx, installId);
  if (have && have.slug === job.slug && have.state === "active") {
    await transient(modeStatement(ctx, installId, "serving").run());
    return { appHost: have.app_host };
  }
  const email = await ownerEmail(ctx, job.signupId);
  if (email === null) throw new NonRetryableError("internal");
  const p = await renderOptions(ctx, {
    jobId: job.jobId,
    label,
    installId,
    slug: job.slug,
    appHost,
    vars: job.vars,
    testHooks: job.testHooks,
  });
  const inst = await p.create({
    slug: job.slug,
    ownerEmail: email,
    plan: "paid",
    vars: job.vars,
    testHooks: job.testHooks,
    bundle: g.bundle,
    version: g.version,
    installId,
    googleWithoutDomains: true,
  });
  await transient(modeStatement(ctx, installId, "serving").run());
  return { appHost: inst.appHost };
}

/**
 * Billing starts the install's Solo trial. No BILLING binding: skipped and
 * recorded (solo_skipped_at), so the scheduler's solo_start_missing alert
 * stays quiet where billing is not deployed. ok: solo_started_at. A
 * retryable answer or a thrown transport error retries the step; any other
 * refusal is terminal, so fail runs and frees the address. Billing's error
 * string goes to the log only, never the job row.
 */
async function soloStart(
  ctx: CreateCtx,
  job: CreateJob,
  installId: string,
): Promise<{ skipped: "no_billing" } | { started: true }> {
  const billing = ctx.env.BILLING;
  const mark = (col: "solo_started_at" | "solo_skipped_at") =>
    transient(
      ctx.env.PLATFORM_DB.prepare(
        `UPDATE signups SET ${col} = COALESCE(${col}, ?2) WHERE signup_id = ?1`,
      )
        .bind(job.signupId, ctx.io.now())
        .run(),
    );
  if (!billing) {
    console.log(
      JSON.stringify({
        evt: "solo_start_skipped",
        reason: "no_billing",
        installId,
      }),
    );
    await mark("solo_skipped_at");
    return { skipped: "no_billing" };
  }
  // #845: the install as PLATFORM_DB has it now (strongly consistent): an
  // active row is the install create just finished, at its app host, the
  // registry entry's origin. Anything else: no record, and billing reads the
  // registry as before.
  const row = await installRow(ctx, installId);
  const email = await ownerEmail(ctx, job.signupId);
  let verified: SoloStartInstall | undefined;
  if (
    row?.id === installId &&
    (row.state === "active" ||
      (job.shared && row.topology === "shared" && row.state === "creating"))
  )
    try {
      verified = {
        installId,
        origin: brokerOrigin(row.app_host),
        ...(email ? { email } : {}),
      };
    } catch {
      // Not a plain lowercase host: no record.
    }
  // A throw is transport: the step retries it.
  const r = (await (verified
    ? billing.soloStart(installId, verified)
    : billing.soloStart(installId))) as SoloStartResult | undefined;
  if (r?.ok === true) {
    await mark("solo_started_at");
    return { started: true };
  }
  if (r?.ok !== false) {
    // Malformed answer: never mark started; retry like a transport error.
    console.warn(JSON.stringify({ evt: "solo_start_malformed", installId }));
    throw new Error("internal");
  }
  const detail = String(r.error)
    .replace(/[^A-Za-z0-9_.:-]/g, "")
    .slice(0, 60);
  console.warn(
    JSON.stringify({
      evt: "solo_start_refused",
      installId,
      retryable: r.retryable,
      error: detail,
    }),
  );
  if (r.retryable === true) throw new Error("internal");
  throw new StepRefusal("internal", `solo_start refused: ${detail}`);
}

/**
 * Poll public /healthz through dispatch. Persist each window's outcome for
 * unreachable_after_route before retrying. Exhaustion follows the ordinary
 * failed-job path and leaves the welcome unclaimed.
 */
async function reachable(
  ctx: CreateCtx,
  installId: string,
  appHost: string,
): Promise<{ ok: boolean }> {
  const until = ctx.io.now() + REACHABLE_MS;
  let ok = false;
  for (;;) {
    try {
      const res = await ctx.io.fetch(`https://${appHost}/healthz`, {
        redirect: "manual",
      });
      const b = (await res.json().catch(() => null)) as {
        ok?: unknown;
        installId?: unknown;
      } | null;
      ok = res.status === 200 && b?.ok === true && b.installId === installId;
    } catch {
      ok = false;
    }
    if (ok || ctx.io.now() >= until) break;
    await ctx.io.sleep(REACHABLE_POLL_MS);
  }
  const now = ctx.io.now();
  await transient(
    ctx.env.PLATFORM_DB.prepare(
      "UPDATE install_lifecycle SET health = ?2, health_at = ?3, updated_at = ?3 WHERE install_id = ?1",
    )
      .bind(installId, ok ? "ok" : "failing", now)
      .run(),
  );
  // Throw inside the step so REACHABLE_STEP retries only the public probe.
  if (!ok) throw new Error("public health check failed");
  return { ok };
}

/** At most one welcome, only when send_welcome = 1 (claim before send). */
async function notify(
  ctx: CreateCtx,
  job: CreateJob,
  appHost: string,
  recipient?: string,
): Promise<{ sent: boolean }> {
  if (!job.sendWelcome) return { sent: false };
  const db = ctx.env.PLATFORM_DB;
  const to = recipient ?? (await ownerEmail(ctx, job.signupId));
  if (to === null) throw new NonRetryableError("internal");
  // Build before claiming: a throw here leaves the claim free. The install is
  // fine, so the job still finishes; the row stays send_welcome = 1 with no
  // welcome_sent_at, and the scheduler's welcome_unsent alert (owed and not
  // sent once ready) surfaces it. A later notify can still send.
  let message: Welcome;
  try {
    message = welcomeEmail({
      from: ctx.env.WELCOME_FROM,
      to,
      appHost,
      selfServe: job.source === "self-serve",
      billing: !!ctx.env.BILLING,
    });
  } catch (e) {
    console.error("welcome email not built", {
      signupId: job.signupId,
      error: e instanceof Error ? e.name : "unknown",
    });
    return { sent: false };
  }
  const claim = await transient(
    db
      .prepare(
        "UPDATE signups SET welcome_claimed_at = ? WHERE signup_id = ? AND send_welcome = 1 AND welcome_claimed_at IS NULL",
      )
      .bind(ctx.io.now(), job.signupId)
      .run(),
  );
  if (claim.meta.changes !== 1) return { sent: false };
  // Claimed, never sent: the scheduler's welcome_unsent alert says so.
  await ctx.env.WELCOME_EMAIL.send(message);
  await transient(
    db
      .prepare(
        "UPDATE signups SET welcome_sent_at = ?1, updated_at = ?1 WHERE signup_id = ?2",
      )
      .bind(ctx.io.now(), job.signupId)
      .run(),
  );
  return { sent: true };
}

/** Sweep, delete signup_secret, signups ready, job done, audit. */
async function done(
  ctx: CreateCtx,
  job: CreateJob,
  installId: string,
): Promise<{ ready: true }> {
  if (!job.shared)
    await sweepTokens(ctx, `ss-${job.signupId}`, installId, job.jobId);
  const db = ctx.env.PLATFORM_DB;
  const now = ctx.io.now();
  // The job first: the rest only follow a job this run finished.
  const mine = "EXISTS (SELECT 1 FROM jobs WHERE id = ?2 AND status = 'done')";
  await transient(
    db.batch([
      // An abandoned start must never send a welcome or reopen a workspace.
      // Abort the whole batch on a lost job, signup or install claim.
      ...(job.shared
        ? [
            db
              .prepare(`INSERT INTO jobs (id) SELECT NULL WHERE NOT EXISTS (
          SELECT 1 FROM jobs j JOIN signups s ON s.job_id=j.id JOIN installs i ON i.id=s.install_id
          JOIN install_lifecycle l ON l.install_id=i.id
          WHERE j.id=?1 AND j.install_id=?2 AND j.status IN ('queued','running')
            AND s.signup_id=?3 AND s.topology='shared' AND s.status='creating'
            AND i.id=?2 AND i.topology='shared' AND i.inputs_hash=?3 AND i.state='creating'
            AND l.suspended_at IS NULL AND l.deleted_at IS NULL
        )`)
              .bind(job.jobId, installId, job.signupId),
          ]
        : []),
      // Audited only by the batch that marks it done (4.9).
      doneAuditStatement(ctx, { ...job, installId }),
      doneStatement(ctx, job.jobId),
      ...(job.shared
        ? [
            db
              .prepare(
                `UPDATE installs SET state='active',updated_at=?3 WHERE id=?1 AND topology='shared' AND state='creating' AND ${mine}`,
              )
              .bind(installId, job.jobId, now),
            db
              .prepare(
                `UPDATE install_lifecycle SET serving_mode='serving',updated_at=?3 WHERE install_id=?1 AND ${mine}`,
              )
              .bind(installId, job.jobId, now),
          ]
        : []),
      db
        .prepare(`DELETE FROM signup_secret WHERE signup_id = ?1 AND ${mine}`)
        .bind(job.signupId, job.jobId),
      db
        .prepare(
          `UPDATE signups SET status = 'ready', error = NULL, updated_at = ?3 WHERE signup_id = ?1 AND job_id = ?2 AND ${mine}`,
        )
        .bind(job.signupId, job.jobId, now),
      ...(job.paidSignup
        ? [
            db
              .prepare(
                `UPDATE paid_signup_intents SET status = 'ready', updated_at = ?3 WHERE install_id = ?1 AND job_id = ?4 AND status = 'provisioning' AND ${mine}`,
              )
              .bind(installId, job.jobId, now, job.signupId),
          ]
        : []),
    ]),
  );
  return { ready: true };
}

/**
 * The end of a failed run (5.2 x): one D1 batch, in order, of the
 * prod_dirty snapshot (secret names, typed bindings, release record and
 * metadata hashes), settleFailed with the stored code, the live serving
 * mode, and for prod_dirty a purge job (system:provisioner); then the purge
 * starts and the ss- tokens are swept.
 */
async function fail(
  ctx: CreateCtx,
  jobId: string,
): Promise<{ failed: boolean }> {
  const job = await readJob(ctx, jobId);
  if (!job || job.status === "done") return { failed: false };
  const code = jobCode(job.last_error_code ?? job.error_code ?? "internal");
  const db = ctx.env.PLATFORM_DB;
  const row = await installRow(ctx, job.install_id);
  const dirty = code === "prod_dirty" && row !== null;
  const snapshot = dirty
    ? [await snapshotStatement(ctx, job.install_id, jobId)]
    : [];
  const purge = dirty ? await purgeJob(ctx, job.install_id, jobId) : null;
  const res = await transient(
    db.batch<{ id: string }>([
      ...snapshot,
      failedAuditStatement(ctx, job, code),
      ...settleFailedStatements(db, jobId, code, ctx.io.now()),
      ...(await reconcile(ctx, job.install_id)),
      ...(purge ? [purge.statement] : []),
    ]),
  );
  // Inserted by this batch (not an earlier attempt's, nor refused by
  // jobs_one_active): start it.
  if (purge && res.at(-1)?.results[0]?.id === purge.id)
    await createWorkflowInstance(ctx.env.MANAGE_INSTALL, {
      id: purge.id,
      params: { jobId: purge.id },
    }).catch(() => {
      // Left queued: the scheduler's sweep starts it (5.8).
    });
  if (job.signup_id && row && row.topology !== "shared")
    await sweepTokens(ctx, `ss-${job.signup_id}`, job.install_id, jobId).catch(
      () => {},
    );
  return { failed: true };
}

/**
 * The prod_dirty snapshot (hosted_audit, append-only): the script's secret
 * names and binding (name, type) pairs as served now, and the hashes of the
 * release record and the stored metadata. No value of any binding.
 */
async function snapshotStatement(
  ctx: CreateCtx,
  installId: string,
  jobId: string,
): Promise<D1PreparedStatement> {
  const e = deployEnv(ctx.env.OA_ENV);
  const row = await installRow(ctx, installId);
  const detail: Record<string, string> = {};
  try {
    const cf = await cfFor(ctx);
    const target = { kind: "namespace" as const, ns: NAMESPACES[e] };
    const script = names(installId, e).script;
    const { bindings } = await cf.scriptSettings(target, script);
    detail.bindings = bindings
      .map((b) => `${b.name}:${b.type}`)
      .sort()
      .join(",");
    detail.secrets = (await cf.secretList(target, script)).sort().join(",");
  } catch {
    detail.settings = "unavailable";
  }
  const v = row?.version
    ? await ctx.env.PLATFORM_DB.prepare(
        "SELECT metadata FROM install_versions WHERE install_id = ? AND version = ?",
      )
        .bind(installId, row.version)
        .first<{ metadata: string }>()
        .catch(() => null)
    : null;
  detail.metadata = v ? sha256Hex(v.metadata) : "";
  if (row?.version) {
    const rec = await releaseReader(ctx)
      .record(row.version, row.test_hooks === 1 ? "redline" : "release")
      .catch(() => null);
    detail.record = rec ? sha256Hex(canonicalJson(rec)) : "";
  }
  // Before settleFailed in the batch: a retry after it committed adds none.
  return auditStatement(ctx, installId, "prod_dirty.snapshot", detail, jobId);
}

/**
 * The purge job a prod_dirty create leaves (actor system:provisioner): a
 * settleFailed extra (C6), so only when this settle left the parent failed
 * with prod_dirty (a canceled parent keeps its code and gets none), and
 * INSERT OR IGNORE, so jobs_one_active and an earlier attempt's row skip it.
 */
async function purgeJob(
  ctx: CreateCtx,
  installId: string,
  parentJobId: string,
): Promise<{ id: string; statement: D1PreparedStatement }> {
  const now = ctx.io.now();
  const id = jobUlid(now);
  const requestId = `prod-dirty-${parentJobId}`;
  const hash = await bodyHash("R11", installId, { requestId });
  return {
    id,
    statement: ctx.env.PLATFORM_DB.prepare(
      `INSERT OR IGNORE INTO jobs (id, kind, workflow, install_id, parent_job_id, actor_kind, actor_key, actor_label, request_id, body_hash, args, status, created_at, updated_at)
SELECT ?1, 'purge', 'manage_install', ?2, ?3, 'system', 'system:provisioner', 'provisioner', ?4, ?5, '{}', 'queued', ?6, ?6
WHERE ${settledWith("?3", "prod_dirty")}
RETURNING id`,
    ).bind(id, installId, parentJobId, requestId, hash, now),
  };
}

const B32 = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
/** A ULID for a job the provisioner inserts. */
export function jobUlid(now: number): string {
  let t = "";
  let n = now;
  for (let i = 0; i < 10; i++) {
    t = B32[n % 32] + t;
    n = Math.floor(n / 32);
  }
  const r = crypto.getRandomValues(new Uint8Array(16));
  let rand = "";
  for (const b of r) rand += B32[b % 32];
  return t + rand;
}
