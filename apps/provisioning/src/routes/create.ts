import { STAGING_TEST_DOMAIN } from "@oa/provision/names";
import {
  CreateInstallSchema,
  type CreatePrincipal,
  canonicalJson,
  checkCreateFields,
  fieldRulesOf,
  type OidcWorkflow,
  parseTestInstallActorKey,
  signupSlugError,
  slugError,
  type Tier,
} from "@oa/provisioning-contract";
import type { z } from "zod";
import {
  freshRunSlug,
  isRetainedRole,
  type RunRole,
  runSlug,
  spec,
} from "../../../../scripts/ci/cloud-fixture-manifest.js";
import { REDLINE_OWNER } from "../../../scheduler/src/provapi/fixture-expiry.js";
import {
  ENABLED,
  fixtureMode,
  STAGING_DB,
  slugFor,
  VERIFIED,
} from "../../../scheduler/src/provapi/fixture-registry.js";
import type { Env } from "../env.js";
import { ApiError } from "../errors.js";
import {
  factsOf,
  isFixtureSlugRefused,
  isTestUser,
  isTokenTestHooksSlug,
  type PrincipalFacts,
  paidMultiWorkspaceEnabled,
  stagingMultiWorkspaceEnabled,
  tokenTestHooksAllowlist,
} from "../facts.js";
import { newInstallId } from "../ids.js";
import type { Principal } from "../principal.js";
import { signedUp } from "../services/analytics.js";
import { platformRelease } from "../services/cache.js";
import { chargeSelfServeCreate } from "../services/counters.js";
import {
  accept,
  guard,
  type Replacement,
  registerFixture,
  registerReplacement,
  replay,
  signedAttempt,
  stagingRequest,
  writeOf,
} from "../services/jobs.js";
import { admission } from "../signup/gate.js";
import {
  everClaimedTrial,
  guardNoActivePaidSlugHold,
  guardNoConsumedTrial,
  hasActivePaidSlugHold,
} from "../signup/paid-intents.js";
import { checkTurnstile } from "../signup/turnstile.js";
import {
  configuredCanaryId,
  dedicatedAdmissionCanaryError,
  guardCanaryNotSharedOrMigrating,
  isCanarySharedOrMigrating,
} from "./canary-guard.js";
import type { HandlerArgs } from "./handlers.js";
import type { RouteResult } from "./invoke.js";
import { releaseDeletedSignupSlug, slugState } from "./reads.js";
import {
  checkInviteClaimable,
  claimInvite,
  releaseInviteClaim,
} from "./referrals.js";
import { claimAccount, resolveRelease } from "./writes.js";

// R4 POST /installs (3.3, 3.6, 4.2, 7). One D1 batch writes the job, the
// signup, its secret, the lifecycle row, the account claim (self-serve) and
// the audit row; then admin, token and OIDC creates start ProvisionInstall,
// and self-serve ones go to the SIGNUPS queue, whose consumer admit()s them
// under the daily cap (7).

type Body = z.infer<typeof CreateInstallSchema>;

/** Writes a signup's ephemeral owner email secret row (erased once ready). */
export function insertSignupSecret(
  db: D1Database,
  signupId: string,
  ownerEmail: string,
): D1PreparedStatement {
  return db
    .prepare(
      "INSERT INTO signup_secret (signup_id, owner_email) VALUES (?1, ?2)",
    )
    .bind(signupId, ownerEmail);
}

/** The canonical signups.vars (0007): never an email. */
export function signupVars(
  auth: {
    providers: readonly string[];
    domains: readonly string[];
    domainCodes?: boolean;
  },
  tier: Tier,
  testHooks: boolean,
): string {
  return canonicalJson({
    AUTH_PROVIDERS: auth.providers.join(","),
    AUTH_DOMAINS: auth.domains.join(","),
    ...(auth.domainCodes === true ? { EMAIL_CODE_DOMAIN: "on" } : {}),
    TIER: tier,
    ...(testHooks ? { TEST_DOMAIN: STAGING_TEST_DOMAIN } : {}),
  });
}

export const liveClaim = async (env: Env, sub: string) =>
  (await env.PLATFORM_DB.prepare(
    "SELECT 1 AS x FROM signup_accounts WHERE owner_sub = ? AND freed_at IS NULL",
  )
    .bind(sub)
    .first()) !== null;

/**
 * The slug rule, in the caller's own context. A self-serve signup also gets
 * SIGNUP_RESERVED_SLUGS (open-artifacts-cloud#677: brand and internal
 * look-alikes such as `hq` or `blog` are ours to claim), while admin, token and
 * OIDC creates keep using slugError and may still take those names. `rl-`
 * stays refused for everyone but the red-line gate.
 */
function slugRule(
  slug: string,
  p: Principal & PrincipalFacts,
  env: Env,
  selfServe: boolean,
) {
  const e = selfServe ? signupSlugError(slug) : slugError(slug);
  if (e) throw new ApiError(e);
  if (isFixtureSlugRefused(p, env, slug)) throw new ApiError("slug_reserved");
}
const GMAIL_DOMAINS = ["gmail.com", "googlemail.com"];
const isGmailAddress = (email: string): boolean =>
  GMAIL_DOMAINS.includes(email.slice(email.lastIndexOf("@") + 1).toLowerCase());

/** 4.2 self-serve policy, in order, after the forbidden fields. */
async function selfServePolicy(
  a: HandlerArgs,
  p: Principal & PrincipalFacts,
  body: Body,
  paidMultiWorkspace: boolean,
): Promise<{
  hd: string | null;
  email: string;
  inviteCode: string | null;
  admittedByInvite: boolean;
}> {
  const { env, surface } = a;
  const testUser = isTestUser(p, env);
  const admitted = await admission(env, p);
  if (admitted === "closed") throw new ApiError("signups_closed");
  // Self-serve is HTTP only: /mcp answers a user 401 before this (4.2).
  if (surface.kind !== "http") throw new ApiError("forbidden");
  // `invite` mode (#2096): not on the allow list. With a valid referral
  // invite code (#862), check claimability read-only here; the atomic claim
  // happens in createInstall only after Turnstile, rate limit, email,
  // liveClaim, and slug checks all pass so failed attempts never burn a code.
  const rawInviteCode =
    env.REFERRAL_INVITES === "1"
      ? (surface.client.inviteCode ?? "").trim()
      : "";
  let inviteCode: string | null = null;
  let admittedByInvite = false;
  if (admitted === "not_invited") {
    if (rawInviteCode && p.sub && p.email) {
      const check = await checkInviteClaimable(env.PLATFORM_DB, {
        code: rawInviteCode,
        inviteeSub: p.sub,
        inviteeEmail: p.email,
      });
      if (!check.ok)
        throw new ApiError(
          "forbidden",
          "Open Artifacts is in private beta. Join the waitlist.",
          { reason: "not_invited" },
        );
      inviteCode = rawInviteCode;
      admittedByInvite = true;
    } else {
      throw new ApiError(
        "forbidden",
        "Open Artifacts is in private beta. Join the waitlist.",
        { reason: "not_invited" },
      );
    }
  } else if (rawInviteCode && p.sub && p.email) {
    // Open signup / already allowlisted user who arrived via a referral link:
    // record the referral if claimable without blocking signup if not.
    const check = await checkInviteClaimable(env.PLATFORM_DB, {
      code: rawInviteCode,
      inviteeSub: p.sub,
      inviteeEmail: p.email,
    });
    if (check.ok) inviteCode = rawInviteCode;
  }
  if (body.turnstile === undefined) throw new ApiError("turnstile_failed");
  await checkTurnstile(env, {
    token: body.turnstile,
    remoteIp: surface.client.ip,
    action: "signup",
    hostname: surface.client.host,
    testUser,
  });
  if (!(await chargeSelfServeCreate(env, surface.client.ip)))
    throw new ApiError("rate_limited");
  if (!p.email || !p.sub) throw new ApiError("forbidden");
  // Require verified mailbox proof before creating a workspace or assigning
  // owner_email in every signup mode (open, invite, and referrals). Google,
  // GitHub, and Apple prove mailbox ownership at callback time; Microsoft
  // (xms_edov / MSA) carries emailVerified: false (#5958).
  if (p.emailVerified === false)
    throw new ApiError(
      "forbidden",
      "Verify your email address before creating a workspace.",
    );
  // Mirrors the public rule for Google: with no hd (no Workspace domain) only a
  // Gmail address may sign up; any other Google email without hd is refused.
  const verifiedNonGoogle =
    p.authProvider !== undefined &&
    p.authProvider !== "google" &&
    p.emailVerified === true;
  if (!verifiedNonGoogle && !p.hd && !isGmailAddress(p.email))
    throw new ApiError(
      "forbidden",
      "Sign up with a Gmail address or a Google Workspace account.",
    );
  const multiWorkspace = stagingMultiWorkspaceEnabled(env) && !testUser;
  if (paidMultiWorkspace && !testUser && !multiWorkspace) {
    if (await everClaimedTrial(env, p.sub))
      throw new ApiError("payment_required", "free_trial_used");
  } else if (!multiWorkspace && (await liveClaim(env, p.sub)))
    throw new ApiError("signup_limit");
  return { hd: p.hd ?? null, email: p.email, inviteCode, admittedByInvite };
}

export function createInstall(a: HandlerArgs, replacement?: Replacement) {
  return admitInstall(a, replacement);
}

// Only the private fixture endpoint can create an isolated run pair.
// Reconstruct every R4 field from the signed attempt and the role manifest.
export function createRunWorkspace(
  a: Pick<HandlerArgs, "env" | "ctx" | "surface" | "principal">,
  role: RunRole,
  target: string,
  // Only the release gate runs before the retained-role rehearsal.
  candidate: boolean,
) {
  const attempt = signedAttempt(a.principal);
  if (
    !attempt ||
    a.env.OA_ENV !== "staging" ||
    a.env.REDLINE_SHARED_RUNS !== "1" ||
    !a.env.SHARED_SIGNUPS
  )
    throw new ApiError("forbidden");
  const slug = runSlug(role, attempt);
  const policy = spec(role);
  const body = CreateInstallSchema.parse({
    requestId: "fixture-" + slug,
    slug,
    ownerEmail: REDLINE_OWNER,
    tier: policy.tier,
    auth: { providers: ["google", "email"], domains: [policy.tenant] },
    testHooks: true,
    version: target,
  });
  return admitInstall(
    { ...a, route: "R4", reach: "own", input: { body } },
    undefined,
    { target, gate: candidate ? STAGING_DB : ENABLED },
  );
}

async function admitInstall(
  a: HandlerArgs,
  replacement?: Replacement,
  runTarget?: { target: string; gate: string },
): Promise<RouteResult> {
  const { env } = a;
  const p = factsOf(a.principal);
  const body = a.input.body as Body;
  if (!runTarget && /^rl-n-[ab]-[0-9]+-[0-9]+$/.test(body.slug))
    throw new ApiError("slug_reserved");
  if (replacement) {
    if (
      env.OA_ENV !== "staging" ||
      p.kind !== "oidc" ||
      p.oidcWorkflow !== "redline" ||
      body.slug !== slugFor(replacement.role, replacement.generation) ||
      !body.testHooks ||
      body.version !== replacement.target ||
      (replacement.shared &&
        (!isRetainedRole(replacement.role) ||
          env.REDLINE_SHARED_ROLES !== "1" ||
          env.REDLINE_SHARED_RUNS !== "1" ||
          !signedAttempt(a.principal) ||
          !stagingRequest(a) ||
          body.ownerEmail !== REDLINE_OWNER ||
          body.sendWelcome === true)) ||
      replacement.generation < 2
    )
      throw new ApiError("forbidden");
  } else if (/^rl-(?:a|b|busa|busb|agents)-g[0-9]+$/.test(body.slug)) {
    throw new ApiError("slug_reserved");
  }
  const rules = fieldRulesOf(p.kind);
  if (!rules) throw new ApiError("forbidden");
  if (
    p.kind === "oidc" &&
    p.oidcWorkflow === "test-install" &&
    (p.testInstallMode === "delete" ||
      parseTestInstallActorKey(p.actorKey)?.mode !== "create")
  )
    throw new ApiError(
      "forbidden",
      "fixture cleanup credentials cannot create an install",
    );
  const tokenTestHookSlugs = tokenTestHooksAllowlist(env);
  const checkFields: (
    body: Body,
    principal: CreatePrincipal,
    env: Env["OA_ENV"],
    stagingTestDomain: string,
    workflow?: OidcWorkflow,
    tokenTestHookSlugs?: readonly string[],
  ) => ReturnType<typeof checkCreateFields> = checkCreateFields;
  const f = checkFields(
    body,
    rules,
    env.OA_ENV,
    STAGING_TEST_DOMAIN,
    p.kind === "oidc" ? p.oidcWorkflow : undefined,
    tokenTestHookSlugs,
  );
  if (f) throw new ApiError(f.code, `${f.field}: ${f.code}`);
  // Cloud #84: staging admin tokens may enable test hooks only for test-install
  // slugs (t-*, bus test fixtures such as bus1299-b, or exact staging entries
  // in STAGING_BUS_SLUGS such as m2-walk), never on prod or ordinary slugs.
  if (
    p.kind === "token" &&
    body.testHooks === true &&
    (env.OA_ENV !== "staging" ||
      !isTokenTestHooksSlug(body.slug, tokenTestHookSlugs))
  )
    throw new ApiError("forbidden", "slug: forbidden");
  // Google with no auth.domains is allowed (#2520): the install admits the
  // owner and invited people only. Email codes still need a domain.

  const w = await writeOf(env, p, a.surface, "R4", null, body);
  const prior = await replay(w);
  if (prior) return prior;

  const user = p.kind === "user";
  const paidMultiWorkspace = await paidMultiWorkspaceEnabled(env);
  const ss = user
    ? await selfServePolicy(a, p, body, paidMultiWorkspace)
    : null;
  slugRule(body.slug, p, env, ss !== null);
  const testHooks = body.testHooks === true;
  // Choose the hosting path before inspecting the requested release. A
  // different version must never opt a signed fixture out of isolation.
  const interactive =
    env.REDLINE_SHARED_INTERACTIVE === "1" &&
    env.OA_ENV === "staging" &&
    p.kind === "oidc" &&
    p.oidcWorkflow === "test-install" &&
    testHooks &&
    body.slug.startsWith("t-");
  if (interactive) {
    if (!stagingRequest(w)) throw new ApiError("forbidden");
    const currentVersion = platformRelease(env);
    if (!currentVersion) throw new ApiError("release_not_published");
    if (body.version !== undefined && body.version !== currentVersion)
      throw new ApiError(
        "invalid_state",
        `Staging test installs require the current release ${currentVersion}`,
        { reason: "current_release_only", currentVersion },
      );
  }
  // Recognize the numeric fresh-smoke namespace before topology selection so a
  // mismatched or unsigned attempt can never fall through to dedicated hosting.
  const freshNamespace = /^rl-n-[0-9]+-[0-9]+$/.test(body.slug);
  const freshRun =
    !runTarget &&
    !replacement &&
    env.REDLINE_SHARED_RUNS === "1" &&
    env.OA_ENV === "staging" &&
    freshNamespace;
  if (freshRun) {
    const attempt = signedAttempt(a.principal);
    let expectedSlug: string | null = null;
    if (attempt !== null) {
      try {
        expectedSlug = freshRunSlug(attempt);
      } catch {
        expectedSlug = null;
      }
    }
    if (
      p.kind !== "oidc" ||
      p.oidcWorkflow !== "redline" ||
      !testHooks ||
      expectedSlug === null ||
      body.slug !== expectedSlug ||
      !stagingRequest(w) ||
      body.ownerEmail !== REDLINE_OWNER ||
      body.sendWelcome === true ||
      body.tier !== "team" ||
      body.auth?.providers.join(",") !== "email" ||
      (body.auth?.domains.length ?? 0) !== 0 ||
      body.auth?.domainCodes === true
    )
      throw new ApiError("forbidden");
    const currentVersion = platformRelease(env);
    if (!currentVersion) throw new ApiError("release_not_published");
    if (body.version !== undefined && body.version !== currentVersion)
      throw new ApiError(
        "invalid_state",
        `Staging fresh smoke installs require the current release ${currentVersion}`,
        { reason: "current_release_only", currentVersion },
      );
  }
  // Pin the topology alongside the admission. A retry or a flag change
  // must never turn an existing signup into a different kind of install.
  const shared =
    interactive ||
    freshRun ||
    !!runTarget ||
    replacement?.shared === true ||
    ((env.OA_ENV === "staging" || env.OA_ENV === "prod") &&
      !testHooks &&
      !body.version &&
      p.kind !== "oidc" &&
      (env.SHARED_NEW_SIGNUPS === "1" ||
        (env.SHARED_NEW_SIGNUPS === "admin" &&
          (p.kind === "admin" || p.kind === "token"))));
  if (!shared && env.SHARED_ONLY === "1")
    throw new ApiError("invalid_state", "Dedicated hosting is disabled");
  // #1118: A shared FLEET_CANARY cannot verify dedicated upgrades once any
  // non-deleted dedicated non-test install exists. Refuse dedicated non-test
  // admission while the configured canary is shared or migrating to shared.
  // Never leak internal canary/env details to external self-serve users.
  const canaryId = configuredCanaryId(env);
  const canaryMismatchError = () =>
    ss !== null
      ? new ApiError("unavailable")
      : dedicatedAdmissionCanaryError(canaryId as string, "create");
  const checkCanaryGuard = !shared && !testHooks && canaryId !== null;
  if (checkCanaryGuard && (await isCanarySharedOrMigrating(env, canaryId)))
    throw canaryMismatchError();
  if (shared && !env.SHARED_SIGNUPS)
    throw new ApiError(interactive || freshRun ? "unavailable" : "internal");
  const version =
    shared && !interactive && !freshRun && !runTarget && !replacement
      ? null
      : await resolveRelease(
          env,
          body.version,
          testHooks ? "redline" : "release",
        );
  if (interactive || freshRun) {
    const live = await env.REDLINE_TASKS?.version().catch(() => null);
    if (!version || live !== version) throw new ApiError("unavailable");
  }
  const now = Date.now();
  const held = await slugState(
    env,
    body.slug,
    ss ? (p.sub as string) : null,
    null,
    now,
  );
  // "cooling" is a purged address inside its 30 days (cloud #108); the
  // code stays slug_taken (the contract is public) and the message says why.
  if (held === "cooling") throw new ApiError("slug_taken", "slug_cooling");
  if (held === "taken") throw new ApiError("slug_taken");
  if (await hasActivePaidSlugHold(env, body.slug, now))
    throw new ApiError("slug_taken");

  // checkCreateFields required these for every principal but U.
  const tier: Tier = ss ? env.SELF_SERVE_TIER : (body.tier as Tier);
  const auth = ss
    ? { providers: ["google", "email"], domains: ss.hd ? [ss.hd] : [] }
    : (body.auth as NonNullable<Body["auth"]>);
  const ownerEmail = ss ? ss.email : (body.ownerEmail as string);
  const sendWelcome = ss ? true : body.sendWelcome === true;
  const ownerSub = ss ? (p.sub as string) : null;
  const testUser = isTestUser(p, env);
  const multiWorkspace =
    ss !== null && stagingMultiWorkspaceEnabled(env) && !testUser;
  const enforceOneTrialLifetime =
    ss !== null && paidMultiWorkspace && !testUser && !multiWorkspace;

  const installId = newInstallId();
  const db = env.PLATFORM_DB;

  // Claim the referral invite only after all policy, Turnstile, and slug checks
  // have passed, and release it if the install batch hits a concurrent conflict.
  let claimedCode: string | null = null;
  if (ss?.inviteCode && ownerSub) {
    const claim = await claimInvite(
      db,
      { code: ss.inviteCode, inviteeSub: ownerSub, inviteeEmail: ownerEmail },
      now,
    );
    if (!claim.ok) {
      if (ss.admittedByInvite)
        throw new ApiError(
          "forbidden",
          "Open Artifacts is in private beta. Join the waitlist.",
          { reason: "not_invited" },
        );
    } else {
      claimedCode = ss.inviteCode;
    }
  }

  // The signup's id is its first create job's id (0007).
  const after = (jobId: string): D1PreparedStatement[] => [
    ...(replacement
      ? registerReplacement(
          env,
          replacement,
          jobId,
          installId,
          body.slug,
          p.actorKey,
          now,
        )
      : []),
    releaseDeletedSignupSlug(env, body.slug, now),
    db
      .prepare(
        `INSERT INTO signups (signup_id, source, owner_sub, slug, job_id, vars, version, test_hooks, send_welcome, status, admitted_at, created_at, updated_at, topology)
VALUES (?1, ?2, ?3, ?4, ?1, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?11, ?12)`,
      )
      .bind(
        jobId,
        ss ? "self-serve" : "admin",
        ownerSub,
        body.slug,
        signupVars(auth, tier, testHooks),
        version ?? null,
        testHooks ? 1 : 0,
        sendWelcome ? 1 : 0,
        // Admin, token and OIDC creates are admitted here; self-serve ones
        // by the consumer's admit() (5.2 step 1).
        ss ? "pending" : "queued",
        ss ? null : now,
        now,
        shared ? "shared" : "dedicated",
      ),
    insertSignupSecret(db, jobId, ownerEmail),
    db
      .prepare(
        "INSERT INTO install_lifecycle (install_id, source, owner_sub, tier, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?5)",
      )
      .bind(installId, ss ? "self-serve" : "admin", ownerSub, tier, now),
    ...(!ss && !replacement
      ? registerFixture(
          w,
          jobId,
          installId,
          { slug: body.slug, ownerEmail, testHooks, shared, sendWelcome },
          now,
        )
      : []),
    // One live install per account (7): claim, or reclaim a freed row.
    // On staging with STAGING_MULTI_WORKSPACE=1 (non-test users only), keep an
    // existing live claim without aborting so 2nd+ workspaces succeed (#1176).
    ...(ownerSub
      ? claimAccount(env, ownerSub, jobId, now, {
          allowExisting: multiWorkspace,
        })
      : []),
  ];
  const before = [];
  if (checkCanaryGuard)
    before.push(guardCanaryNotSharedOrMigrating(env, canaryId));
  before.push(guardNoActivePaidSlugHold(env, body.slug, now));
  if (enforceOneTrialLifetime && ownerSub)
    before.push(guardNoConsumedTrial(env, ownerSub));
  if (interactive || freshRun)
    before.push(
      guard(
        env,
        `SELECT 1 FROM platform_state WHERE key='platform_verified:'||?1 AND ${STAGING_DB}`,
        version,
      ),
    );
  if (runTarget)
    before.push(
      guard(
        env,
        `SELECT 1 FROM staging_fixture_sets
       WHERE target=?1 AND ${VERIFIED} AND ${runTarget.gate}`,
        runTarget.target,
      ),
    );
  return accept(w, {
    before,
    job: {
      kind: "create",
      installId,
      signupId: "self",
      args: version ? { version } : {},
    },
    after,
    onConflict: async () => {
      if (
        (interactive || freshRun) &&
        version &&
        (await fixtureMode(
          db,
          version,
          interactive ? "interactive" : "runs",
        )) !== "active"
      )
        throw new ApiError("unavailable");
      if (claimedCode && ownerSub)
        await releaseInviteClaim(db, claimedCode, ownerSub, now);
      if (checkCanaryGuard && (await isCanarySharedOrMigrating(env, canaryId)))
        throw canaryMismatchError();
      if (
        enforceOneTrialLifetime &&
        ownerSub &&
        (await everClaimedTrial(env, ownerSub))
      )
        throw new ApiError("payment_required", "free_trial_used");
      if (ownerSub && !multiWorkspace && (await liveClaim(env, ownerSub)))
        throw new ApiError("signup_limit");
      throw new ApiError("slug_taken");
    },
    start:
      ss || shared
        ? async (jobId) => {
            // #2479: the batch has committed (the install id, signup and claim
            // exist), and a replay or lost race never reaches start, so this
            // fires once per self-serve install. Off the response path.
            if (ss) signedUp(env, a.ctx, installId, tier);
            if (shared) return env.SHARED_SIGNUPS?.start(jobId);
            // W1's parseSignup takes exactly { signupId }; the signup id is the
            // job id (0007).
            await env.SIGNUPS.send({ signupId: jobId });
          }
        : undefined,
  });
}
