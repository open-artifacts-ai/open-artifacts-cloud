import { ipKey, normalizeEmail, pkceChallenge } from "@oa/auth-core";
import { createRemoteJWKSet, type JWTVerifyGetKey, jwtVerify } from "jose";
import { audit } from "../audit.js";
import type { Env } from "../env.js";
import { errorResponse } from "../errors.js";
import { limit } from "../limits.js";
import { refuse } from "../refuse.js";
import { bump, peek, SIGNIN_REFUSALS } from "./counters.js";
import { hmac16, randomToken } from "./crypto.js";
import { FLOW_TTL_MS, readFlow, writeFlow } from "./flow.js";
import { readCookie } from "./session.js";
import {
  clearSignupAppleFlowCookie,
  clearSignupFlowCookie,
  createSignupSession,
  revokeSignupSession,
  SIGNUP_APPLE_FLOW_COOKIE,
  SIGNUP_FLOW_COOKIE,
  signupAppleFlowCookie,
  signupFlowCookie,
  signupOrigin,
  signupSessionCookie,
  signupSessionOf,
} from "./signup-session.js";

// Multi-provider signup support (open-artifacts#5958, DoR dq3Yp4PywsnN2wrB v8).
// Providers render in canonical order: google, microsoft, github, apple.
// Unset SIGNUP_PROVIDERS preserves the legacy default (["google"]).
// Explicitly set SIGNUP_PROVIDERS is enforced strictly on both config and
// routes: excluded providers return 404 and an unusable list returns [] (fail
// closed, never falling back to Google).

export const SIGNUP_PROVIDER_ORDER = [
  "google",
  "microsoft",
  "github",
  "apple",
] as const;

export type SignupProvider = (typeof SIGNUP_PROVIDER_ORDER)[number];
export type ExtraSignupProvider = Exclude<SignupProvider, "google">;

export function isExtraSignupProvider(s: string): s is ExtraSignupProvider {
  return s === "microsoft" || s === "github" || s === "apple";
}

function providerCreds(
  env: Env,
  provider: ExtraSignupProvider,
): { clientId: string; clientSecret: string } | null {
  switch (provider) {
    case "microsoft":
      return env.SIGNUP_MICROSOFT_CLIENT_ID &&
        env.SIGNUP_MICROSOFT_CLIENT_SECRET
        ? {
            clientId: env.SIGNUP_MICROSOFT_CLIENT_ID,
            clientSecret: env.SIGNUP_MICROSOFT_CLIENT_SECRET,
          }
        : null;
    case "github":
      return env.SIGNUP_GITHUB_CLIENT_ID && env.SIGNUP_GITHUB_CLIENT_SECRET
        ? {
            clientId: env.SIGNUP_GITHUB_CLIENT_ID,
            clientSecret: env.SIGNUP_GITHUB_CLIENT_SECRET,
          }
        : null;
    case "apple":
      return env.SIGNUP_APPLE_CLIENT_ID && env.SIGNUP_APPLE_CLIENT_SECRET
        ? {
            clientId: env.SIGNUP_APPLE_CLIENT_ID,
            clientSecret: env.SIGNUP_APPLE_CLIENT_SECRET,
          }
        : null;
  }
}

/**
 * The configured signup providers in canonical DoR order.
 * - `SIGNUP_PROVIDERS === undefined`: legacy default (`["google"]`).
 * - `SIGNUP_PROVIDERS !== undefined`: strict explicit list; each named provider
 *   is included only when configured with its credentials (empty = fail closed).
 */
export function configuredSignupProviders(env: Env): SignupProvider[] {
  if (env.SIGNUP_PROVIDERS === undefined) return ["google"];
  const requested = new Set(
    env.SIGNUP_PROVIDERS.split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
  );
  const out: SignupProvider[] = [];
  for (const p of SIGNUP_PROVIDER_ORDER) {
    if (!requested.has(p)) continue;
    if (p === "google") {
      if (env.SIGNUP_BROKER_KEY) out.push("google");
    } else if (providerCreds(env, p)) {
      out.push(p);
    }
  }
  return out;
}

export function isGoogleSignupEnabled(env: Env): boolean {
  return configuredSignupProviders(env).includes("google");
}

export function isExtraProviderEnabled(
  env: Env,
  provider: ExtraSignupProvider,
): boolean {
  return configuredSignupProviders(env).includes(provider);
}

export interface VerifiedProviderIdentity {
  sub: string;
  email: string;
  hd: string | null;
  authAt: number;
  provider: ExtraSignupProvider;
  emailVerified: boolean;
}

export type ExtraProviderDeps = {
  now: () => number;
  /** Test seam for token exchange + identity verification. */
  exchange?: (
    provider: ExtraSignupProvider,
    args: {
      code: string;
      verifier: string;
      nonce: string;
      redirectUri: string;
      clientId: string;
      clientSecret: string;
    },
  ) => Promise<VerifiedProviderIdentity | null>;
  /** Optional JWKS overrides so tests exercise the real ID-token verifier. */
  microsoftJwks?: JWTVerifyGetKey;
  appleJwks?: JWTVerifyGetKey;
  fetch?: typeof fetch;
};

const MICROSOFT_AUTH =
  "https://login.microsoftonline.com/common/oauth2/v2.0/authorize";
const MICROSOFT_TOKEN =
  "https://login.microsoftonline.com/common/oauth2/v2.0/token";
const MICROSOFT_JWKS = new URL(
  "https://login.microsoftonline.com/common/discovery/v2.0/keys",
);
/** Microsoft consumer (MSA) tenant ID; its `email` claim is MSA-verified. */
export const MSA_TENANT_ID = "9188040d-6c67-4c5b-b112-36a304b66dad";
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const GITHUB_AUTH = "https://github.com/login/oauth/authorize";
const GITHUB_TOKEN = "https://github.com/login/oauth/access_token";
const GITHUB_USER = "https://api.github.com/user";
const GITHUB_EMAILS = "https://api.github.com/user/emails";
const APPLE_AUTH = "https://appleid.apple.com/auth/authorize";
const APPLE_TOKEN = "https://appleid.apple.com/auth/token";
const APPLE_JWKS = new URL("https://appleid.apple.com/auth/keys");

function redirect(
  location: string,
  status: 302 | 303,
  cookies: string[] = [],
): Response {
  const h = new Headers({ location, "cache-control": "no-store" });
  for (const c of cookies) h.append("set-cookie", c);
  return new Response(null, { status, headers: h });
}

const clearFlowFor = (provider: ExtraSignupProvider) =>
  provider === "apple" ? clearSignupAppleFlowCookie() : clearSignupFlowCookie();

const failed = (
  env: Env,
  provider: ExtraSignupProvider,
  why: "expired" | "denied" | "rate_limited",
) =>
  redirect(
    `${signupOrigin(env)}/?${new URLSearchParams({ error: why })}`,
    303,
    [clearFlowFor(provider)],
  );

async function limited(
  req: Request,
  env: Env,
  provider: ExtraSignupProvider,
): Promise<Response | null> {
  const r = await limit(env, "signin_ip", ipKey(req));
  if (!r) return null;
  if (r.code !== "rate_limited") return errorResponse(r.code);
  await refuse(env, "signin", r.code, req);
  return failed(env, provider, "rate_limited");
}

function callbackUrl(env: Env, provider: ExtraSignupProvider): string {
  return `${signupOrigin(env)}/auth/callback/${provider}`;
}

export async function startExtraProvider(
  provider: ExtraSignupProvider,
  req: Request,
  env: Env,
  d: ExtraProviderDeps,
): Promise<Response> {
  const creds = isExtraProviderEnabled(env, provider)
    ? providerCreds(env, provider)
    : null;
  if (!creds) return errorResponse("not_found");
  const lim = await limited(req, env, provider);
  if (lim) return lim;

  const now = d.now();
  const state = randomToken();
  const nonce = randomToken();
  const verifier = randomToken();
  const challenge = await pkceChallenge(verifier);
  const flow = await writeFlow(env, {
    state,
    nonce,
    verifier,
    return: "/",
    reauth: false,
    exp: now + FLOW_TTL_MS,
    provider,
  });

  const redirectUri = callbackUrl(env, provider);
  let target: URL;
  if (provider === "microsoft") {
    target = new URL(MICROSOFT_AUTH);
    target.search = new URLSearchParams({
      client_id: creds.clientId,
      redirect_uri: redirectUri,
      response_type: "code",
      response_mode: "query",
      scope: "openid email profile",
      state,
      nonce,
      code_challenge: challenge,
      code_challenge_method: "S256",
      prompt: "select_account",
    }).toString();
  } else if (provider === "github") {
    target = new URL(GITHUB_AUTH);
    target.search = new URLSearchParams({
      client_id: creds.clientId,
      redirect_uri: redirectUri,
      scope: "read:user user:email",
      state,
      code_challenge: challenge,
      code_challenge_method: "S256",
    }).toString();
  } else {
    target = new URL(APPLE_AUTH);
    target.search = new URLSearchParams({
      client_id: creds.clientId,
      redirect_uri: redirectUri,
      response_type: "code",
      response_mode: "form_post",
      scope: "name email",
      state,
      nonce,
    }).toString();
  }
  const flowCookieHeader =
    provider === "apple" ? signupAppleFlowCookie(flow) : signupFlowCookie(flow);
  return redirect(target.toString(), 302, [flowCookieHeader]);
}

/**
 * Verifies a Microsoft Entra v2 ID token strictly:
 * - signature + `aud === clientId` + `nonce === flow.nonce`
 * - valid UUID `tid` AND exact `iss === https://login.microsoftonline.com/<tid>/v2.0`
 * - verified mailbox proof only: never falls back to mutable `preferred_username`;
 *   requires `email` AND (`xms_edov === true || xms_edov === 1 || tid === MSA_TENANT_ID`).
 */
export async function verifyMicrosoftSignupIdToken(
  idToken: string,
  opts: {
    clientId: string;
    nonce: string;
    jwks?: JWTVerifyGetKey;
    now?: number;
  },
): Promise<VerifiedProviderIdentity | null> {
  const { payload } = await jwtVerify(
    idToken,
    opts.jwks ?? createRemoteJWKSet(MICROSOFT_JWKS),
    {
      audience: opts.clientId,
      ...(opts.now !== undefined ? { currentDate: new Date(opts.now) } : {}),
    },
  );
  if (payload.nonce !== opts.nonce) return null;
  if (typeof payload.sub !== "string" || payload.sub.length === 0) return null;
  if (typeof payload.tid !== "string" || !UUID_RE.test(payload.tid))
    return null;
  // Exact issuer comparison against the token's tenant ID (never lowercase path).
  const expectedIssuer = `https://login.microsoftonline.com/${payload.tid}/v2.0`;
  if (payload.iss !== expectedIssuer) return null;
  const tid = payload.tid.toLowerCase();
  // Per Entra ID token claims guidance, preferred_username is mutable; accept
  // only an explicit `email` claim. Note: xms_edov is domain-owner verification
  // (not individual mailbox verification) and MSA accounts are not mailbox
  // proof, so Microsoft identities always carry emailVerified: false and never
  // drive email-based allowlist admission or workspace membership lookups.
  if (typeof payload.email !== "string") return null;
  const edov = payload.xms_edov;
  if (edov !== true && edov !== 1 && tid !== MSA_TENANT_ID) return null;
  const email = normalizeEmail(payload.email);
  if (!email) return null;
  return {
    sub: `ms:${tid}:${payload.sub}`,
    email,
    hd: null,
    authAt: typeof payload.iat === "number" ? payload.iat : 0,
    provider: "microsoft",
    emailVerified: false,
  };
}

export async function verifyAppleSignupIdToken(
  idToken: string,
  opts: {
    clientId: string;
    nonce: string;
    jwks?: JWTVerifyGetKey;
    now?: number;
  },
): Promise<VerifiedProviderIdentity | null> {
  const { payload } = await jwtVerify(
    idToken,
    opts.jwks ?? createRemoteJWKSet(APPLE_JWKS),
    {
      issuer: "https://appleid.apple.com",
      audience: opts.clientId,
      ...(opts.now !== undefined ? { currentDate: new Date(opts.now) } : {}),
    },
  );
  if (payload.nonce !== opts.nonce) return null;
  if (typeof payload.sub !== "string" || payload.sub.length === 0) return null;
  const verified =
    payload.email_verified === true || payload.email_verified === "true";
  const email =
    verified && typeof payload.email === "string"
      ? normalizeEmail(payload.email)
      : null;
  if (!email) return null;
  return {
    sub: `apple:${payload.sub}`,
    email,
    hd: null,
    authAt: typeof payload.iat === "number" ? payload.iat : 0,
    provider: "apple",
    emailVerified: true,
  };
}

async function exchangeProvider(
  provider: ExtraSignupProvider,
  args: {
    code: string;
    verifier: string;
    nonce: string;
    redirectUri: string;
    clientId: string;
    clientSecret: string;
  },
  d: ExtraProviderDeps,
): Promise<VerifiedProviderIdentity | null> {
  const doFetch = d.fetch ?? globalThis.fetch;
  if (provider === "microsoft") {
    const res = await doFetch(MICROSOFT_TOKEN, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: args.clientId,
        client_secret: args.clientSecret,
        code: args.code,
        redirect_uri: args.redirectUri,
        grant_type: "authorization_code",
        code_verifier: args.verifier,
      }),
    });
    if (!res.ok) return null;
    const data = (await res.json().catch(() => null)) as {
      id_token?: unknown;
    } | null;
    if (typeof data?.id_token !== "string") return null;
    return verifyMicrosoftSignupIdToken(data.id_token, {
      clientId: args.clientId,
      nonce: args.nonce,
      jwks: d.microsoftJwks,
      now: d.now(),
    });
  }

  if (provider === "github") {
    const res = await doFetch(GITHUB_TOKEN, {
      method: "POST",
      headers: {
        accept: "application/json",
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        client_id: args.clientId,
        client_secret: args.clientSecret,
        code: args.code,
        redirect_uri: args.redirectUri,
        code_verifier: args.verifier,
      }),
    });
    if (!res.ok) return null;
    const tok = (await res.json().catch(() => null)) as {
      access_token?: unknown;
    } | null;
    if (typeof tok?.access_token !== "string") return null;
    const authHeaders = {
      authorization: `Bearer ${tok.access_token}`,
      accept: "application/vnd.github+json",
      "user-agent": "open-artifacts-signup",
    };
    const [uRes, eRes] = await Promise.all([
      doFetch(GITHUB_USER, { headers: authHeaders }),
      doFetch(GITHUB_EMAILS, { headers: authHeaders }),
    ]);
    if (!uRes.ok || !eRes.ok) return null;
    const u = (await uRes.json().catch(() => null)) as { id?: unknown } | null;
    const emails = (await eRes.json().catch(() => null)) as Array<{
      email?: unknown;
      verified?: unknown;
      primary?: unknown;
    }> | null;
    if (typeof u?.id !== "number" || !Array.isArray(emails)) return null;
    const picked =
      emails.find((e) => e.verified === true && e.primary === true) ??
      emails.find((e) => e.verified === true);
    const email =
      typeof picked?.email === "string" ? normalizeEmail(picked.email) : null;
    if (!email) return null;
    return {
      sub: `gh:${u.id}`,
      email,
      hd: null,
      authAt: 0,
      provider: "github",
      emailVerified: true,
    };
  }

  const res = await doFetch(APPLE_TOKEN, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: args.clientId,
      client_secret: args.clientSecret,
      code: args.code,
      redirect_uri: args.redirectUri,
      grant_type: "authorization_code",
    }),
  });
  if (!res.ok) return null;
  const data = (await res.json().catch(() => null)) as {
    id_token?: unknown;
  } | null;
  if (typeof data?.id_token !== "string") return null;
  return verifyAppleSignupIdToken(data.id_token, {
    clientId: args.clientId,
    nonce: args.nonce,
    jwks: d.appleJwks,
    now: d.now(),
  });
}

export async function callbackExtraProvider(
  provider: ExtraSignupProvider,
  req: Request,
  env: Env,
  d: ExtraProviderDeps,
): Promise<Response> {
  const creds = isExtraProviderEnabled(env, provider)
    ? providerCreds(env, provider)
    : null;
  if (!creds) return errorResponse("not_found");
  const lim = await limited(req, env, provider);
  if (lim) return lim;

  const now = d.now();
  let params: URLSearchParams;
  if (provider === "apple" && req.method === "POST") {
    const ct = req.headers.get("content-type") ?? "";
    if (!/^application\/x-www-form-urlencoded(\s*;|$)/i.test(ct))
      return failed(env, provider, "expired");
    params = new URLSearchParams(await req.text());
  } else {
    params = new URL(req.url).searchParams;
  }

  const cookieName =
    provider === "apple" ? SIGNUP_APPLE_FLOW_COOKIE : SIGNUP_FLOW_COOKIE;
  const flow = await readFlow(env, readCookie(req, cookieName), now);
  if (
    !flow ||
    flow.provider !== provider ||
    params.get("state") !== flow.state
  ) {
    await refuse(env, "signin", "unauthenticated", req);
    return failed(env, provider, "expired");
  }
  const code = params.get("code");
  const err = params.get("error");
  if (err || !code)
    return failed(
      env,
      provider,
      err === "access_denied" ? "denied" : "expired",
    );

  const ip = ipKey(req);
  const db = env.PLATFORM_DB;
  const ipCounter = `signin_refused:ip:${await hmac16(env.ADMIN_SESSION_KEY, ip)}`;
  const byIp = SIGNIN_REFUSALS.ip;
  if ((await peek(db, ipCounter, byIp.windowMs, now)) >= byIp.limit) {
    await refuse(env, "signin", "rate_limited", req);
    return failed(env, provider, "rate_limited");
  }

  let identity: VerifiedProviderIdentity | null = null;
  try {
    const fn = d.exchange ?? ((p, a) => exchangeProvider(p, a, d));
    identity = await fn(provider, {
      code,
      verifier: flow.verifier,
      nonce: flow.nonce,
      redirectUri: callbackUrl(env, provider),
      clientId: creds.clientId,
      clientSecret: creds.clientSecret,
    });
  } catch {
    identity = null;
  }
  if (!identity) {
    await bump(db, ipCounter, byIp.windowMs, now);
    await audit(env, {
      action: "signin.refused",
      actor: { kind: "signin" },
      outcome: "refused",
      route: "R23",
      code: "token_invalid",
      ip,
      detail: { provider, host: "signup" },
    });
    return failed(env, provider, "denied");
  }

  const prior = await signupSessionOf(req, env, now);
  if (prior) await revokeSignupSession(env, prior.row.id_hash, now);
  await audit(env, {
    action: "signin.ok",
    actor: { kind: "signin", email: identity.email, sub: identity.sub },
    outcome: "ok",
    route: "R23",
    ip,
    detail: { host: "signup", provider },
  });
  const sid = await createSignupSession(env, identity, now);
  return redirect(`${signupOrigin(env)}/`, 303, [
    signupSessionCookie(sid),
    clearFlowFor(provider),
  ]);
}
