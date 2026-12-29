import {
  OwnerVarsRefusal,
  withAuthProviders,
  withDomainCodes,
} from "@oa/provision";
import {
  type ApiRouteId,
  type CancelJobSchema,
  canTransition,
  checkPurgeFields,
  checkRedlineCreds,
  type DeleteSchema,
  dualLiveAt,
  fieldRulesOf,
  type JobKind,
  OAUTH_DUAL_SETTLE_MS,
  OAUTH_MODE_LIVE_SQL,
  oauthCopyJobArgs,
  oauthStoreJobArgs,
  type PurgeSchema,
  type RedlineCredsSchema,
  type ReleaseLeaseSchema,
  redlineCredsJobArgs,
  type SetOAuthStoreSchema,
  type SuspendSchema,
  storedOAuthMode,
  TOKEN_DELETING_PURGE,
  type TransitionFrom,
  type UpgradeSchema,
} from "@oa/provisioning-contract";
import type { z } from "zod";
import type { Env } from "../env.js";
import { ApiError } from "../errors.js";
import {
  stagingMultiWorkspaceEnabled,
  TEST_USER_SUB_PREFIX,
} from "../facts.js";
import {
  loadInReach,
  loadJob,
  ownerEmailFor,
  type StatusRow,
} from "../model.js";
import type { Principal } from "../principal.js";
import { platformRelease, releaseOf } from "../services/cache.js";
import { endJob } from "../services/job-wait.js";
import {
  accept,
  activeJobId,
  binding,
  type FixtureMaintenance,
  fixtureActivity,
  guard,
  type NewJob,
  replay,
  sharedRunWrite,
  transitionActor,
  type Write,
  writeOf,
} from "../services/jobs.js";
import {
  findPaidProvisioningIntentForSignup,
  guardNoActivePaidSlugHold,
  hasActivePaidSlugHold,
} from "../signup/paid-intents.js";
import {
  configuredCanaryId,
  dedicatedAdmissionCanaryError,
  guardCanaryNotSharedOrMigrating,
  isCanarySharedOrMigrating,
} from "./canary-guard.js";
import { DOMAIN_CODES_TOOL, type DomainCodesBody } from "./domain-codes.js";
import type { HandlerArgs } from "./handlers.js";
import type { RouteResult } from "./invoke.js";
import { parseVars } from "./login-change.js";
import { releaseDeletedSignupSlug, slugState } from "./reads.js";

// The lifecycle writes R5-R13 and R26 (3.4, 5.4-5.6), R25 cancel (3.6).
// After invokeRoute's authz and schema: reach (404) -> policy (field rules)
// -> business: replay (3.1), confirmSlug, job_in_progress before
// invalid_state (4.2), the kind's own rule -> one batch -> Workflow start.

/** An admin purge of a deleting install needs a sign-in this recent (4.2). */
export const PURGE_REAUTH_MS = 10 * 60_000;

const adminOrigin = (env: Env) => `https://admin.${env.APP_DOMAIN}`;

const refuseUnless = (ok: boolean) => {
  if (!ok) throw new ApiError("invalid_state");
};
const can = (row: StatusRow, kind: JobKind, p: Principal) =>
  canTransition(row.state as TransitionFrom, kind, transitionActor(p));

/** Stable "a.b.c" order; -1, 0 or 1. */
export function compareVersions(a: string, b: string): number {
  const x = a.split(".").map(Number);
  const y = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d !== 0) return d < 0 ? -1 : 1;
  }
  return 0;
}

/**
 * The release a job installs: the given version, else the newest
 * installable one of the variant. A given version is checked for presence
 * only, reading that version alone (3.5, #1029); floor, revocation and
 * variant are release_gate's (release_unverified, P32).
 */
/**
 * The release a create or upgrade runs: the one asked for, or by default the
 * platform's own, as the fleet does, never just the newest published. A
 * release published before its platform deploy reaches no install by default,
 * and an explicit one newer than the platform's is refused (#1176): no
 * install runs ahead of the platform.
 */
export async function resolveRelease(
  env: Env,
  version: string | undefined,
  variant: "release" | "redline",
): Promise<string> {
  const own = platformRelease(env);
  if (version !== undefined) {
    if (!(await releaseOf(env, version)))
      throw new ApiError("release_not_published");
    if (own === null)
      throw new ApiError(
        "release_not_published",
        "the platform has no release tag",
      );
    if (compareVersions(version, own) > 0)
      throw new ApiError(
        "release_ahead_of_platform",
        `release ${version} is newer than the platform's release ${own}`,
      );
    return version;
  }
  if (own === null)
    throw new ApiError(
      "release_not_published",
      "the platform has no release tag",
    );
  const r = await releaseOf(env, own);
  if (!r?.installable || !r.variants.includes(variant))
    throw new ApiError("release_not_published");
  return own;
}

type Plan = {
  kind: JobKind;
  args: Record<string, unknown>;
  signupId?: string | null;
  /** Atomic D1 guards run in the job's batch before the job row (R12). */
  before?: D1PreparedStatement[];
  /** Rows written in the job's batch after the job row (R12). */
  after?: (jobId: string) => D1PreparedStatement[];
  /** How a constraint error maps besides job_in_progress (R12). */
  conflict?: () => Promise<ApiError>;
};
type Planner = (a: HandlerArgs, row: StatusRow) => Promise<Plan>;

const bodyOf = <S extends z.ZodType>(a: HandlerArgs) =>
  a.input.body as z.infer<S>;

/**
 * Who may cross a migration that can lose data (MIG-2): an admin, in a session
 * or an admin's OAuth grant, and OIDC, which authorize and its reach already
 * limit to red-line on rl- test installs, staging only.
 */
const mayCrossHeld = (p: Principal) =>
  p.kind === "admin" ||
  (p.kind === "token" && p.tokenKind === "oauth") ||
  p.kind === "oidc";

/**
 * R26 variant guard: only the disposable staging fixture workflow may request
 * `hookKeyOnly: true` (and it may request nothing else); every other OIDC
 * workflow refuses `hookKeyOnly` before queueing a job.
 */
export function checkR26HookKeyOnly(
  body: { revoke?: unknown; hookKeyOnly?: unknown },
  workflow?: string,
): { field: "hookKeyOnly" | "revoke"; code: "forbidden" } | null {
  if (workflow === "test-install") {
    if (body.revoke === true) return { field: "revoke", code: "forbidden" };
    if (body.hookKeyOnly !== true)
      return { field: "hookKeyOnly", code: "forbidden" };
    return null;
  }
  if (body.hookKeyOnly !== undefined)
    return { field: "hookKeyOnly", code: "forbidden" };
  return null;
}

function requireDedicated(row: StatusRow) {
  if (row.topology === "shared")
    throw new ApiError(
      "invalid_state",
      "Shared workspaces upgrade together with the App Worker.",
    );
}

const PLANS: Partial<Record<ApiRouteId, Planner>> = {
  R5: async (a, row) => {
    refuseUnless(can(row, "upgrade", a.principal));
    requireDedicated(row);
    const body = bodyOf<typeof UpgradeSchema>(a);
    if (body.nonAdditive && !mayCrossHeld(a.principal))
      throw new ApiError("forbidden");
    if (row.version === null) throw new ApiError("invalid_state");
    const to = await resolveRelease(
      a.env,
      body.version,
      row.test_hooks === 1 ? "redline" : "release",
    );
    if (compareVersions(to, row.version) <= 0)
      throw new ApiError("downgrade_refused");
    return {
      kind: "upgrade",
      args: {
        from: row.version,
        to,
        ...(body.nonAdditive ? { nonAdditive: true } : {}),
      },
    };
  },
  R6: async (a, row) => {
    refuseUnless(can(row, "rollback", a.principal));
    requireDedicated(row);
    if (row.version === null || row.previous_version === null)
      throw new ApiError("invalid_state", "no previous version");
    return {
      kind: "rollback",
      args: { from: row.version, to: row.previous_version },
    };
  },
  R7: async (a, row) => {
    refuseUnless(can(row, "suspend", a.principal));
    return {
      kind: "suspend",
      args: { reason: bodyOf<typeof SuspendSchema>(a).reason },
    };
  },
  R8: async (a, row) => {
    refuseUnless(can(row, "resume", a.principal));
    return { kind: "resume", args: {} };
  },
  R9: async (a, row) => {
    // U on a suspended install: TRANSITIONS has no U row there (5.1).
    refuseUnless(can(row, "delete", a.principal));
    return { kind: "delete", args: {} };
  },
  R10: async (a, row) => {
    refuseUnless(can(row, "restore", a.principal));
    const purgeStarted = await a.env.PLATFORM_DB.prepare(
      "SELECT 1 AS x FROM jobs WHERE install_id = ? AND kind = 'purge' AND created_at >= ? LIMIT 1",
    )
      .bind(row.install_id, row.deleted_at ?? 0)
      .first();
    if (row.purge_at === null || Date.now() >= row.purge_at || purgeStarted)
      throw new ApiError("grace_expired");
    return { kind: "restore", args: {} };
  },
  R11: async (a, row) => {
    const p = a.principal;
    const skip = bodyOf<typeof PurgeSchema>(a).skipDirectoryRevoke;
    const args = skip ? { skipDirectoryRevoke: skip.reason } : {};
    if (row.state === "failed") {
      // A create that failed before reserve wrote an installs row (3.2).
      const kind = row.install_state === null ? "discard" : "purge";
      refuseUnless(can(row, kind, p));
      return { kind, args };
    }
    if (row.state === "deleting") {
      // purgePolicy ran the token and reauth rules before business.
      refuseUnless(can(row, "purge", p));
      return { kind: "purge", args };
    }
    throw new ApiError("invalid_state");
  },
  R12: async (a, row) => {
    refuseUnless(can(row, "retry", a.principal));
    const sid = row.signup_id;
    if (sid === null) throw new ApiError("invalid_state");
    const { env } = a;
    const db = env.PLATFORM_DB;
    const sub = row.source === "self-serve" ? row.owner_sub : null;
    const multiWorkspace =
      sub !== null &&
      stagingMultiWorkspaceEnabled(env) &&
      !sub.startsWith(TEST_USER_SUB_PREFIX);
    const except = { installId: row.install_id, signupId: sid };
    // Paid multi-workspace signup recovery: if this failed signup is backed by
    // an active 'provisioning' paid_signup_intents row (matched by stable
    // signup_id), exclude its own exclusive hold while still blocking any OTHER
    // intent's hold, and never touch signup_accounts free-trial claims.
    const foundPaidIntent =
      sub !== null
        ? await findPaidProvisioningIntentForSignup(env, {
            signupId: sid,
            installId: row.install_id,
            slug: row.slug,
          })
        : null;
    const ownPaidIntent =
      foundPaidIntent && foundPaidIntent.ownerSub === sub
        ? foundPaidIntent
        : null;
    // #1118: Retrying a failed dedicated non-test signup must enforce the same
    // shared-canary topology guard (including in-flight migrate_to_shared) as
    // initial admission so it cannot introduce a dedicated install under a
    // shared canary.
    const canaryId = configuredCanaryId(env);
    const checkCanaryGuard =
      row.topology !== "shared" &&
      row.test_hooks === 0 &&
      canaryId !== null &&
      row.install_id !== canaryId;
    const canaryError = () =>
      a.principal.kind === "user"
        ? new ApiError("unavailable")
        : dedicatedAdmissionCanaryError(canaryId as string, "retry");
    if (checkCanaryGuard && (await isCanarySharedOrMigrating(env, canaryId)))
      throw canaryError();
    // A failed signup freed its slug and account (3.6 settleFailed); the
    // retry holds them again or is refused like a create.
    const conflict = async () => {
      if (checkCanaryGuard && (await isCanarySharedOrMigrating(env, canaryId)))
        return canaryError();
      return !ownPaidIntent &&
        sub &&
        !multiWorkspace &&
        (await claimedByOther(env, sub, sid))
        ? new ApiError("signup_limit")
        : new ApiError("slug_taken");
    };
    // The create's rule (slugState, owner included): a purged install's
    // address is the same account's at once and others' after 30 days.
    const now = Date.now();
    const held = await slugState(env, row.slug, sub, except, now);
    if (held === "cooling") throw new ApiError("slug_taken", "slug_cooling");
    if (held === "taken") throw new ApiError("slug_taken");
    if (
      await hasActivePaidSlugHold(env, row.slug, now, ownPaidIntent?.intentId)
    )
      throw new ApiError("slug_taken");
    if (
      !ownPaidIntent &&
      sub &&
      !multiWorkspace &&
      (await claimedByOther(env, sub, sid))
    )
      throw new ApiError("signup_limit");
    return {
      kind: "retry",
      args: {},
      signupId: sid,
      before: [
        ...(checkCanaryGuard
          ? [guardCanaryNotSharedOrMigrating(env, canaryId)]
          : []),
        guardNoActivePaidSlugHold(env, row.slug, now, ownPaidIntent?.intentId),
      ],
      conflict,
      // signups.job_id is the current create or retry job (8.2); a live
      // status puts the slug back under signups_live_slug.
      after: (jobId) => [
        releaseDeletedSignupSlug(env, row.slug, Date.now()),
        db
          .prepare(
            "UPDATE signups SET job_id = ?2, status = 'queued', error = NULL, updated_at = ?3 WHERE signup_id = ?1 AND status = 'failed'",
          )
          .bind(sid, jobId, Date.now()),
        guard(
          env,
          "SELECT 1 FROM signups WHERE signup_id = ? AND job_id = ?",
          sid,
          jobId,
        ),
        guard(
          env,
          "SELECT 1 WHERE NOT EXISTS (SELECT 1 FROM installs WHERE slug = ? AND id <> ? AND state <> 'deleted')",
          row.slug,
          row.install_id,
        ),
        ...(ownPaidIntent
          ? [
              guard(
                env,
                `SELECT 1 FROM paid_signup_intents
                 WHERE intent_id = ?1
                   AND status = 'provisioning'
                   AND install_id = ?2
                   AND job_id = ?3
                   AND slug = ?4
                   AND billing_ref IS NOT NULL`,
                ownPaidIntent.intentId,
                row.install_id,
                sid,
                row.slug,
              ),
            ]
          : sub
            ? claimAccount(env, sub, sid, Date.now(), {
                allowExisting: multiWorkspace,
              })
            : []),
      ],
    };
  },
  R13: async (a, row) => {
    refuseUnless(can(row, "release_lease", a.principal));
    requireDedicated(row);
    const force = bodyOf<typeof ReleaseLeaseSchema>(a).force === true;
    if (force && !(row.lease_until !== null && row.lease_until > Date.now()))
      throw new ApiError("invalid_state", "force needs a live lease");
    return { kind: "release_lease", args: force ? { force: true } : {} };
  },
  R26: async (a, row) => {
    refuseUnless(can(row, "redline_creds", a.principal));
    const body = bodyOf<typeof RedlineCredsSchema>(a);
    const f = checkRedlineCreds(
      body,
      a.principal.kind === "oidc" ? a.principal.oidcWorkflow : undefined,
      a.principal.kind === "oidc" ? a.principal.testInstallMode : undefined,
    );
    if (f) throw new ApiError(f.code, `${f.field}: ${f.code}`);
    // Mint, hookKeyOnly, or revoke (C6): the shared helper owns the args shape.
    return {
      kind: "redline_creds",
      args: redlineCredsJobArgs(body),
    };
  },
  // #1008. The job re-reads all of this against /healthz; these are the
  // refusals D1 can answer now. An open job, a second copy included, is
  // job_in_progress already.
  R29: async (a, row) => {
    refuseUnless(can(row, "update", a.principal));
    if (a.surface.kind === "mcp" && a.surface.tool === DOMAIN_CODES_TOOL) {
      const { domainCodes } = bodyOf<typeof DomainCodesBody>(a);
      const stored = parseVars(row.install_vars);
      if (!stored)
        throw new ApiError("invalid_state", "the install has no vars");
      try {
        withDomainCodes(stored, domainCodes, await ownerEmailFor(a.env, row), {
          source: row.source,
          selfServeTier: a.env.SELF_SERVE_TIER,
          testHooks: row.test_hooks === 1,
          env: a.env.OA_ENV,
        });
      } catch (e) {
        if (e instanceof OwnerVarsRefusal)
          throw new ApiError("invalid_state", e.why);
        throw e;
      }
      return { kind: "update", args: { domainCodes } };
    }
    const body = bodyOf<typeof SetOAuthStoreSchema>(a);
    // open-artifacts#2641: DOCS_PREVIEW is staging only, either value. The
    // job's recheck and provision's metadata guard refuse it on prod too.
    // A narrow cast: the pinned contract may not name DOCS_PREVIEW yet.
    const sent = body.vars as {
      OAUTH_STORE?: string;
      DOCS_PREVIEW?: string;
      AUTH_PROVIDERS?: string;
    };
    // cloud#435: email codes on or off, Google kept; what a create would
    // refuse is refused now. The job checks the stored vars again.
    if (sent.AUTH_PROVIDERS !== undefined) {
      const stored = parseVars(row.install_vars);
      if (!stored)
        throw new ApiError("invalid_state", "the install has no vars");
      try {
        withAuthProviders(stored, sent.AUTH_PROVIDERS, {
          source: row.source,
          selfServeTier: a.env.SELF_SERVE_TIER,
          testHooks: row.test_hooks === 1,
          env: a.env.OA_ENV,
        });
      } catch (e) {
        if (e instanceof OwnerVarsRefusal)
          throw new ApiError("invalid_state", e.why);
        throw e;
      }
    }
    if (sent.DOCS_PREVIEW !== undefined && a.env.OA_ENV !== "staging")
      throw new ApiError(
        "invalid_input",
        "DOCS_PREVIEW is staging only; prod refuses it",
      );
    if (
      sent.OAUTH_STORE !== undefined &&
      storedOAuthMode(row.install_vars) === "d1" &&
      sent.OAUTH_STORE !== "d1"
    )
      throw new ApiError("invalid_state", "an install on d1 stays on d1");
    return { kind: "update", args: oauthStoreJobArgs(body) };
  },
  R30: async (a, row) => {
    refuseUnless(can(row, "update", a.principal));
    if (storedOAuthMode(row.install_vars) !== "dual")
      throw new ApiError("invalid_state", "the install is not in dual");
    const live = dualLiveAt(
      await a.env.PLATFORM_DB.prepare(OAUTH_MODE_LIVE_SQL)
        .bind(row.install_id)
        .first<{ at: number; detail: string | null }>(),
    );
    if (live === null || Date.now() - live < OAUTH_DUAL_SETTLE_MS)
      throw new ApiError(
        "invalid_state",
        "dual must have been live for 60 seconds",
      );
    return { kind: "update", args: oauthCopyJobArgs() };
  },
};

/** Another live signup holds the account's one-install claim (7). */
export async function claimedByOther(
  env: Env,
  sub: string,
  signupId: string,
): Promise<boolean> {
  return (
    (await env.PLATFORM_DB.prepare(
      "SELECT 1 AS x FROM signup_accounts WHERE owner_sub = ? AND freed_at IS NULL AND signup_id <> ?",
    )
      .bind(sub, signupId)
      .first()) !== null
  );
}

/**
 * Claims the account for `signupId` (7): a new row, a freed one, or the
 * signup's own; the guard aborts the batch when another signup holds it.
 *
 * When `opts.allowExisting` is true AND `stagingMultiWorkspaceEnabled(env)`
 * holds for a non-test user (`!sub.startsWith(TEST_USER_SUB_PREFIX)`), the
 * upsert still records a 1st claim or reclaims a freed row, but omits the
 * single-claim guard so an existing live claim does not abort 2nd+ workspaces
 * on staging (cloud #1176). Production and test users always enforce the guard.
 */
export function claimAccount(
  env: Env,
  sub: string,
  signupId: string,
  now: number,
  opts?: { allowExisting?: boolean },
): D1PreparedStatement[] {
  const multi =
    opts?.allowExisting === true &&
    stagingMultiWorkspaceEnabled(env) &&
    !sub.startsWith(TEST_USER_SUB_PREFIX);
  const upsert = env.PLATFORM_DB.prepare(
    `INSERT INTO signup_accounts (owner_sub, signup_id, created_at) VALUES (?1, ?2, ?3)
ON CONFLICT (owner_sub) DO UPDATE SET signup_id = excluded.signup_id, created_at = excluded.created_at, freed_at = NULL
WHERE signup_accounts.freed_at IS NOT NULL`,
  ).bind(sub, signupId, now);
  if (multi) return [upsert];
  return [
    upsert,
    guard(
      env,
      "SELECT 1 FROM signup_accounts WHERE owner_sub = ? AND signup_id = ? AND freed_at IS NULL",
      sub,
      signupId,
    ),
  ];
}

/**
 * R11's policy on a `deleting` install (4.2, 3.5), before business: a token
 * is 403 with details.needs, an admin needs a sign-in within 10 min.
 */
function purgePolicy(a: HandlerArgs, row: StatusRow) {
  if (row.state !== "deleting") return;
  const p = a.principal;
  if (p.kind === "token")
    throw new ApiError(
      TOKEN_DELETING_PURGE.code,
      "purging a soft-deleted install needs an admin session",
      TOKEN_DELETING_PURGE.details(adminOrigin(a.env), row.install_id),
    );
  if (
    p.kind === "admin" &&
    (p.authAt == null || Date.now() - p.authAt > PURGE_REAUTH_MS)
  )
    throw new ApiError("reauth_required", "sign in again to purge", {
      reauthUrl: `${adminOrigin(a.env)}/auth/start?reauth=1&return=${encodeURIComponent(`/installs/${row.install_id}`)}`,
    });
}

// A system caller takes the admin's purge rules.
const createPrincipal = (p: Principal) => fieldRulesOf(p.kind) ?? "admin";

/** R5-R13, R26, R29 and R30: one handler, the route's planner. */
export async function lifecycleWrite(
  a: HandlerArgs,
  maintenance?: FixtureMaintenance,
): Promise<RouteResult> {
  const route = a.route;
  const plan = PLANS[route];
  if (!plan) throw new ApiError("internal");
  const id = (a.input.params as { id: string }).id;
  const body = a.input.body as z.infer<typeof DeleteSchema> & {
    skipDirectoryRevoke?: unknown;
  };
  const row = await loadInReach(a.env, id, a.principal, a.reach);
  const isolated =
    row.topology === "shared" && row.test_hooks === 1
      ? await sharedRunWrite(a, id, row.slug, route, body, maintenance)
      : null;
  if (route === "R11") {
    const f = checkPurgeFields(body, createPrincipal(a.principal));
    if (f) throw new ApiError(f.code, `${f.field} is not allowed`);
    purgePolicy(a, row);
  }
  const w = await writeOf(a.env, a.principal, a.surface, route, id, body);
  const prior = await replay(w);
  if (prior) return prior;
  if (a.env.SHARED_ONLY === "1" && row.topology !== "shared")
    throw new ApiError("invalid_state", "Dedicated hosting is disabled");
  if (body.confirmSlug !== undefined && body.confirmSlug !== row.slug)
    throw new ApiError("confirm_mismatch");
  if (row.active_job_id)
    throw new ApiError("job_in_progress", "a job is running", {
      jobId: row.active_job_id,
    });
  const p = await plan(a, row);
  const job: NewJob = {
    kind: p.kind,
    installId: id,
    signupId: isolated?.signupId ?? p.signupId ?? null,
    args: p.args,
  };
  return accept(w, {
    job,
    before: [
      ...(maintenance && "check" in maintenance ? [maintenance.check] : []),
      ...(isolated ? [isolated.check] : []),
      ...(p.before ?? []),
      ...(a.env.OA_ENV === "staging"
        ? [
            guard(
              a.env,
              `SELECT 1 WHERE NOT EXISTS (SELECT 1 FROM staging_fixtures
          WHERE install_id=?1 AND expiry_started_at IS NOT NULL AND role_state<>'retired')`,
              id,
            ),
          ]
        : []),
      ...(["delete", "purge", "discard"].includes(p.kind)
        ? []
        : fixtureActivity(a, id, row.slug)),
    ],
    after: p.after,
    onConflict: async () => {
      const open = await activeJobId(a.env, id);
      if (open)
        throw new ApiError("job_in_progress", "a job is running", {
          jobId: open,
        });
      throw p.conflict ? await p.conflict() : new ApiError("invalid_state");
    },
  });
}

/**
 * R25 cancel (3.6): admin only, typed slug, audited job.canceled. One batch
 * marks the job failed `canceled` and inserts its `cleanup` job, which
 * exists only if the cancel took; then the job's Workflow is terminated and
 * the cleanup started.
 */
export async function cancelJob(a: HandlerArgs): Promise<RouteResult> {
  const jobId = (a.input.params as { jobId: string }).jobId;
  const body = a.input.body as z.infer<typeof CancelJobSchema>;
  const target = await loadJob(a.env, jobId);
  if (!target) throw new ApiError("not_found");
  const row = await loadInReach(a.env, target.install_id, a.principal, a.reach);
  // The path id is the job: two cancels of two jobs never share a hash.
  const w: Write = await writeOf(
    a.env,
    a.principal,
    a.surface,
    "R25",
    jobId,
    body,
  );
  const prior = await replay(w);
  if (prior) return prior;
  if (body.confirmSlug !== row.slug) throw new ApiError("confirm_mismatch");
  // A running migration or guarded selftest revocation cannot be canceled
  // mid-RPC without leaving live state ahead of the job row.
  if (
    target.kind === "update" &&
    target.status === "running" &&
    [
      "migrate_to_shared",
      "migrate_to_dedicated",
      "revoke_abandoned_selftest_tokens",
    ].includes(JSON.parse(target.args).action)
  )
    throw new ApiError("invalid_state", "update operation in progress");
  if (target.status !== "queued" && target.status !== "running")
    throw new ApiError("invalid_state", "the job is not running");
  const now = Date.now();
  const db = a.env.PLATFORM_DB;
  return accept(w, {
    action: "job.canceled",
    job: {
      kind: "cleanup",
      installId: target.install_id,
      signupId: target.signup_id,
      parentJobId: target.id,
      args: { canceled: target.id, kind: target.kind },
    },
    before: [
      db
        .prepare(
          `UPDATE jobs SET status = 'failed', error_code = 'canceled', error_message = 'canceled by an admin', finished_at = ?2, updated_at = ?2
WHERE id = ?1 AND (status = 'queued' OR (status = 'running' AND NOT
  (kind='update' AND coalesce(json_extract(args,'$.action'),'') IN ('migrate_to_shared','migrate_to_dedicated','revoke_abandoned_selftest_tokens'))))`,
        )
        .bind(target.id, now),
    ],
    after: () => [
      guard(
        a.env,
        "SELECT 1 FROM jobs WHERE id = ? AND error_code = 'canceled' AND finished_at = ?",
        target.id,
        now,
      ),
    ],
    onConflict: async () => {
      throw new ApiError("invalid_state", "the job is not running");
    },
    start: async (cleanupId) => {
      // The job is failed now: its held reads (R15 ?wait=) answer.
      await endJob(a.env, target.id);
      try {
        await (
          await binding(a.env, target.workflow).get(target.id)
        ).terminate();
      } catch {
        // Not started yet, or already gone: the failed row is the cancel.
      }
      await binding(a.env, "manage_install").create({
        id: cleanupId,
        params: { jobId: cleanupId },
      });
    },
  });
}
