import { ipKey, normalizeEmail, pkceChallenge } from "@oa/auth-core";
import { createRemoteJWKSet, jwtVerify } from "jose";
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
  clearSignupFlowCookie,
  createSignupSession,
  revokeSignupSession,
  SIGNUP_FLOW_COOKIE,
  signupFlowCookie,
  signupOrigin,
  signupSessionCookie,
  signupSessionOf,
} from "./signup-session.js";

// Multi-provider signup support (open-artifacts#5958, DoR dq3Yp4PywsnN2wrB v8).
// Providers render in canonical order: google, microsoft, github, apple.
// Every extra provider fails closed (404) unless explicitly enabled in
// SIGNUP_PROVIDERS AND backed by its client ID + secret on env.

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
 * Unset SIGNUP_PROVIDERS keeps today's single Google provider; extra providers
 * are included only when explicitly listed AND configured with credentials.
 */
export function configuredSignupProviders(env: Env): SignupProvider[] {
  const raw = (env.SIGNUP_PROVIDERS ?? "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  if (raw.length === 0) return ["google"];
  const requested = new Set(raw);
  const out: SignupProvider[] = [];
  for (const p of SIGNUP_PROVIDER_ORDER) {
    if (!requested.has(p)) continue;
    if (p === "google") {
      if (env.SIGNUP_BROKER_KEY) out.push("google");
    } else if (providerCreds(env, p)) {
      out.push(p);
    }
  }
  return out.length > 0 ? out : ["google"];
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
  fetch?: typeof fetch;
};

const MICROSOFT_AUTH =
  "https://login.microsoftonline.com/common/oauth2/v2.0/authorize";
const MICROSOFT_TOKEN =
  "https://login.microsoftonline.com/common/oauth2/v2.0/token";
const MICROSOFT_JWKS = new URL(
  "https://login.microsoftonline.com/common/discovery/v2.0/keys",
);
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

const failed = (env: Env, why: "expired" | "denied" | "rate_limited") =>
  redirect(
    `${signupOrigin(env)}/?${new URLSearchParams({ error: why })}`,
    303,
    [clearSignupFlowCookie()],
  );

async function limited(req: Request, env: Env): Promise<Response | null> {
  const r = await limit(env, "signin_ip", ipKey(req));
  if (!r) return null;
  if (r.code !== "rate_limited") return errorResponse(r.code);
  await refuse(env, "signin", r.code, req);
  return failed(env, "rate_limited");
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
  const lim = await limited(req, env);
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
  return redirect(target.toString(), 302, [signupFlowCookie(flow)]);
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
  doFetch: typeof fetch,
): Promise<VerifiedProviderIdentity | null> {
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
    const { payload } = await jwtVerify(
      data.id_token,
      createRemoteJWKSet(MICROSOFT_JWKS),
      { audience: args.clientId },
    );
    if (payload.nonce !== args.nonce || typeof payload.sub !== "string")
      return null;
    const rawEmail =
      typeof payload.email === "string"
        ? payload.email
        : typeof payload.preferred_username === "string"
          ? payload.preferred_username
          : null;
    const email = rawEmail ? normalizeEmail(rawEmail) : null;
    if (!email) return null;
    return {
      sub: `ms:${payload.sub}`,
      email,
      hd: null,
      authAt: typeof payload.iat === "number" ? payload.iat : 0,
    };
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
    return { sub: `gh:${u.id}`, email, hd: null, authAt: 0 };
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
  const { payload } = await jwtVerify(
    data.id_token,
    createRemoteJWKSet(APPLE_JWKS),
    { issuer: "https://appleid.apple.com", audience: args.clientId },
  );
  if (payload.nonce !== args.nonce || typeof payload.sub !== "string")
    return null;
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
  };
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
  const lim = await limited(req, env);
  if (lim) return lim;

  const now = d.now();
  let params: URLSearchParams;
  if (provider === "apple" && req.method === "POST") {
    const ct = req.headers.get("content-type") ?? "";
    if (!/^application\/x-www-form-urlencoded(\s*;|$)/i.test(ct))
      return failed(env, "expired");
    params = new URLSearchParams(await req.text());
  } else {
    params = new URL(req.url).searchParams;
  }

  const flow = await readFlow(env, readCookie(req, SIGNUP_FLOW_COOKIE), now);
  if (
    !flow ||
    flow.provider !== provider ||
    params.get("state") !== flow.state
  ) {
    await refuse(env, "signin", "unauthenticated", req);
    return failed(env, "expired");
  }
  const code = params.get("code");
  const err = params.get("error");
  if (err || !code)
    return failed(env, err === "access_denied" ? "denied" : "expired");

  const ip = ipKey(req);
  const db = env.PLATFORM_DB;
  const ipCounter = `signin_refused:ip:${await hmac16(env.ADMIN_SESSION_KEY, ip)}`;
  const byIp = SIGNIN_REFUSALS.ip;
  if ((await peek(db, ipCounter, byIp.windowMs, now)) >= byIp.limit) {
    await refuse(env, "signin", "rate_limited", req);
    return failed(env, "rate_limited");
  }

  let identity: VerifiedProviderIdentity | null = null;
  try {
    const fn =
      d.exchange ??
      ((p, a) => exchangeProvider(p, a, d.fetch ?? globalThis.fetch));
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
    return failed(env, "denied");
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
    clearSignupFlowCookie(),
  ]);
}
