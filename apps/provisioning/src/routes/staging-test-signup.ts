import { z } from "zod";
import { audit, auditStatement, hmac16 } from "../audit.js";
import { randomToken, sha256Hex } from "../auth/crypto.js";
import {
  createSignupSession,
  revokeSignupSession,
  signupOrigin,
  signupSessionCookie,
  signupSessionOf,
} from "../auth/signup-session.js";
import type { Env } from "../env.js";
import { ApiError, errorResponse } from "../errors.js";
import type { Principal } from "../principal.js";

// Staging-only QA helper (open-artifacts-cloud#1176, Phase 1): lets a signed-in
// staging admin operator mint a short-lived, single-use handoff URL that
// establishes a `__Host-oa-signup` session on `signup.open-artifacts-staging.app`
// for a throwaway `@test.open-artifacts-staging.app` address without touching
// `__Host-oa-admin`'s strict host-only boundary.
//
// Strictly staging-only (`env.OA_ENV === "staging"`): both routes fail closed
// with 404 in production and on any wrong host. Zero new DB migrations: stores
// only `sha256(token)` in `sessions` under `id_hash = "staging_test_handoff:" + hash`
// with `host = "staging_test_handoff"` (distinct from both `admin.<app>` and
// `signup.<app>`, so liveSession / liveSignupSession can never accept it), and
// consumes it atomically via `DELETE ... RETURNING`.

export const STAGING_TEST_SIGNUP_PATH = "/api/v1/staging/test-signup-session";
export const STAGING_TEST_HANDOFF_PATH = "/auth/staging-test-handoff";
export const STAGING_TEST_SIGNUP_DOMAIN = "test.open-artifacts-staging.app";
export const HANDOFF_TTL_MS = 60_000;
export const HANDOFF_KEY_PREFIX = "staging_test_handoff:";
export const HANDOFF_SESSION_HOST = "staging_test_handoff";

export const STAGING_TEST_SIGNUP_MINT_ACTION = "staging_test_signup.mint";
export const STAGING_TEST_SIGNUP_REDEEM_ACTION = "staging_test_signup.redeem";

/**
 * Strict throwaway staging QA mailbox pattern: 1–41 local chars, lowercase
 * alphanumeric / `.` / `_` / `-`, no leading/trailing dot or `..`, strictly
 * under `@test.open-artifacts-staging.app`.
 */
const STAGING_TEST_EMAIL_RE =
  /^[a-z0-9][a-z0-9._-]{0,40}@test\.open-artifacts-staging\.app$/;

/** 32 random bytes base64url (exact output shape of `randomToken(32)`). */
const HANDOFF_TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;

export const StagingTestSignupSchema = z
  .object({
    email: z.string(),
  })
  .strict();

/** Normalizes and validates a throwaway staging QA email, or returns null. */
export function normalizeStagingTestEmail(raw: string): string | null {
  const normalized = raw.trim().toLowerCase();
  if (!STAGING_TEST_EMAIL_RE.test(normalized)) return null;
  const local = normalized.slice(0, normalized.indexOf("@"));
  if (local.includes("..") || local.endsWith(".")) return null;
  return normalized;
}

/**
 * Deterministic throwaway subject (`rl-test:<24-hex>`).
 * Uses `:` rather than `-` so it never collides with OIDC `isTestUser`
 * (`rl-test-a|b|c`, `TEST_USER_SUB_PREFIX = "rl-test-"`) and never inherits
 * `rl-*` fixture slug privileges or Turnstile bypasses.
 */
export async function stagingTestSignupSub(email: string): Promise<string> {
  return `rl-test:${(await sha256Hex(email)).slice(0, 24)}`;
}

/**
 * True only for a staging QA throwaway signup principal minted by a real
 * staging admin handoff (`OA_ENV === "staging"`, `kind === "user"`, valid
 * `@test.open-artifacts-staging.app` email with matching `hd`, and the exact
 * deterministic `rl-test:<24-hex-sha256(email)>` subject). Never matches in
 * production or for an OAuth session from Google/GitHub/Microsoft/Apple.
 */
export async function isStagingTestSignupPrincipal(
  env: Pick<Env, "OA_ENV">,
  p: Principal,
): Promise<boolean> {
  if (env.OA_ENV !== "staging" || p.kind !== "user") return false;
  if (!p.email || !p.sub || p.hd !== STAGING_TEST_SIGNUP_DOMAIN) return false;
  const email = normalizeStagingTestEmail(p.email);
  if (!email) return false;
  return p.sub === (await stagingTestSignupSub(email));
}

const NO_REFERRER = { "referrer-policy": "no-referrer" } as const;

/**
 * Admin mint handler (`POST /api/v1/staging/test-signup-session`).
 * Caller has already passed host policy, pre_ip rate limit, admin session
 * authn, POST method, admin Origin/CSRF checks, and write rate limit in `app.ts`.
 */
export async function mintStagingTestSignup(
  env: Env,
  p: Principal,
  body: unknown,
  ip: string,
  now: number = Date.now(),
): Promise<{
  status: number;
  body: { url: string; email: string; expiresAt: number };
}> {
  if (env.OA_ENV !== "staging" || p.kind !== "admin") {
    throw new ApiError("not_found");
  }

  const parsed = StagingTestSignupSchema.safeParse(body);
  if (!parsed.success) {
    throw new ApiError("invalid_input", "invalid input", {
      fields: parsed.error.issues.map((i) => i.path.join(".") || "body"),
    });
  }
  const email = normalizeStagingTestEmail(parsed.data.email);
  if (!email) {
    throw new ApiError(
      "invalid_input",
      `email must be a valid @${STAGING_TEST_SIGNUP_DOMAIN} address`,
      { fields: ["email"] },
    );
  }

  const sub = await stagingTestSignupSub(email);
  const token = randomToken(32);
  const tokenHash = await sha256Hex(token);
  const expiresAt = now + HANDOFF_TTL_MS;
  const emailHmac = await hmac16(env, email);
  const idHash = `${HANDOFF_KEY_PREFIX}${tokenHash}`;

  // One D1 batch: prune expired handoffs, store only sha256(token) in sessions
  // under a dedicated sentinel host, and write an audit row without raw email/token.
  await env.PLATFORM_DB.batch([
    env.PLATFORM_DB.prepare(
      "DELETE FROM sessions WHERE host = ?1 AND expires_at < ?2",
    ).bind(HANDOFF_SESSION_HOST, now),
    env.PLATFORM_DB.prepare(
      `INSERT INTO sessions (id_hash, kind, host, email, sub, auth_at, created_at, expires_at, hd)
       VALUES (?1, 'user', ?2, ?3, ?4, ?5, ?5, ?6, ?7)`,
    ).bind(
      idHash,
      HANDOFF_SESSION_HOST,
      email,
      sub,
      now,
      expiresAt,
      STAGING_TEST_SIGNUP_DOMAIN,
    ),
    await auditStatement(env, {
      action: STAGING_TEST_SIGNUP_MINT_ACTION,
      actor: p,
      outcome: "ok",
      ip,
      email,
      detail: { emailHmac, expiresAt },
    }),
  ]);

  const url = `${signupOrigin(env)}${STAGING_TEST_HANDOFF_PATH}?t=${token}`;
  return {
    status: 201,
    body: { url, email, expiresAt },
  };
}

/**
 * Signup handoff redeem handler (`GET /auth/staging-test-handoff?t=<token>`).
 * Atomically consumes `staging_test_handoff:<sha256(token)>` from D1 so a
 * replayed or concurrent second GET always fails without setting any cookie.
 */
export async function redeemStagingTestHandoff(
  req: Request,
  env: Env,
  ip: string,
  now: number = Date.now(),
): Promise<Response> {
  if (env.OA_ENV !== "staging") return errorResponse("not_found");

  const url = new URL(req.url);
  const token = url.searchParams.get("t");
  if (!token || !HANDOFF_TOKEN_RE.test(token)) {
    return errorResponse(
      "invalid_input",
      "Invalid handoff token",
      undefined,
      NO_REFERRER,
    );
  }

  const tokenHash = await sha256Hex(token);
  const idHash = `${HANDOFF_KEY_PREFIX}${tokenHash}`;
  const [, consumed] = await env.PLATFORM_DB.batch([
    env.PLATFORM_DB.prepare(
      "DELETE FROM sessions WHERE host = ?1 AND expires_at < ?2",
    ).bind(HANDOFF_SESSION_HOST, now),
    env.PLATFORM_DB.prepare(
      `DELETE FROM sessions
       WHERE id_hash = ?1 AND kind = 'user' AND host = ?2 AND revoked_at IS NULL
       RETURNING email, sub, expires_at, hd`,
    ).bind(idHash, HANDOFF_SESSION_HOST),
  ]);

  const row = (consumed?.results?.[0] ?? null) as {
    email?: unknown;
    sub?: unknown;
    expires_at?: unknown;
    hd?: unknown;
  } | null;
  if (!row) {
    return errorResponse(
      "not_found",
      "Handoff token not found, expired, or already used",
      undefined,
      NO_REFERRER,
    );
  }

  const email =
    typeof row.email === "string" ? normalizeStagingTestEmail(row.email) : null;
  const expectedSub = email ? await stagingTestSignupSub(email) : null;
  if (
    !email ||
    !expectedSub ||
    row.sub !== expectedSub ||
    typeof row.expires_at !== "number" ||
    !Number.isFinite(row.expires_at) ||
    now > row.expires_at
  ) {
    return errorResponse(
      "not_found",
      "Handoff token expired or invalid",
      undefined,
      NO_REFERRER,
    );
  }

  // Replace any prior signup session on this browser so at most one is active.
  const prior = await signupSessionOf(req, env, now);
  if (prior) await revokeSignupSession(env, prior.row.id_hash, now);

  // Set hd to the throwaway staging QA domain so self-serve create (R4) and
  // multi-workspace chooser treat the session cleanly as a verified workspace
  // account under `@test.open-artifacts-staging.app`.
  const sid = await createSignupSession(
    env,
    {
      email,
      sub: expectedSub,
      hd: STAGING_TEST_SIGNUP_DOMAIN,
      authAt: now,
    },
    now,
  );
  const emailHmac = await hmac16(env, email);
  await audit(env, {
    action: STAGING_TEST_SIGNUP_REDEEM_ACTION,
    actor: "system:staging-test-signup",
    outcome: "ok",
    ip,
    email,
    detail: { emailHmac },
  });

  const headers = new Headers({
    location: "/",
    "cache-control": "no-store",
    "referrer-policy": "no-referrer",
  });
  headers.append("set-cookie", signupSessionCookie(sid));
  return new Response(null, { status: 303, headers });
}
