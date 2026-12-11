// /oauth/authorize and /oauth/callback (cloud #849 Slice 2): the consent
// screen (Design's DoR qx2JMwnNCHWDU9sC v1) and the upstream OAuth handoff to
// a custom / self-hosted Open Artifacts workspace.
//
//   GET  /oauth/authorize  validates the caller's request (Slice 1's parser),
//                          sets a CSRF cookie and renders the consent page.
//   POST /oauth/authorize  checks Sec-Fetch-Site / Origin and the CSRF token
//                          (an HMAC bound to the cookie and to the request),
//                          then deny: back to the caller with access_denied;
//                          approve: SSRF-validates the workspace URL, verifies
//                          it is an MCP protected resource, discovers its
//                          authorization server, registers (or reuses) the
//                          gateway as its client, stores the pending consent
//                          and sends the browser to the upstream sign-in.
//   GET  /oauth/callback   spends the pending consent (single use, expiring,
//                          bound to the approving browser), exchanges the
//                          upstream code (PKCE), seals the upstream tokens
//                          into a grant and returns the gateway's own code to
//                          the caller's registered redirect_uri.
//
// No token, code, verifier or URL with either is ever logged.

import {
  busyScriptHash,
  type ClientView,
  pageHeaders,
  renderConsent,
  renderError,
  type UrlProblem,
} from "./consent.js";
import {
  base64url,
  deriveMacKey,
  importTokenKey,
  mac,
  open,
  randomId,
  randomToken,
  safeEqual,
  seal,
  sha256Hex,
} from "./crypto.js";
import type { Env } from "./env.js";
import { allowed, clientIp, readBody } from "./http.js";
import {
  type AuthorizeRequest,
  completeAuthorization,
  origin,
  parseAuthorizeRequest,
} from "./oauth.js";
import {
  type GuardOptions,
  MAX_TIMEOUT_MS,
  SsrfError,
  validatePublicHttpsUrl,
  verifyUpstreamResource,
} from "./ssrf.js";
import { getClient } from "./store.js";
import type { Deps } from "./upstream.js";
import {
  discoverServer,
  exchangeCode,
  storedUpstreamClient,
  UpstreamOAuthError,
  upstreamClient,
} from "./upstream-oauth.js";

export const AUTHORIZE_PATH = "/oauth/authorize";
export const CALLBACK_PATH = "/oauth/callback";

/** HttpOnly, Secure, host-only, SameSite=Lax: sent on the upstream's top-level redirect back. */
export const CSRF_COOKIE = "__Host-oagw_csrf";
export const FLOW_COOKIE = "__Host-oagw_flow";
/** How long a consent page, and a consent in flight, stays usable. */
export const PENDING_TTL_S = 600;

/** The authorize parameters the consent form carries back, in this order. */
const CARRIED = [
  "response_type",
  "client_id",
  "redirect_uri",
  "code_challenge",
  "code_challenge_method",
  "state",
  "resource",
  "scope",
] as const;

const NONCE = /^[A-Za-z0-9_-]{43}$/;

const callbackUrl = (env: Env) => `${origin(env)}${CALLBACK_PATH}`;
const gatewayHost = (env: Env) => new URL(origin(env)).host;

function cookie(name: string, value: string, maxAge: number): string {
  return `${name}=${value}; Path=/; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Lax`;
}

/** One cookie's value from the request, or null. */
export function readCookie(req: Request, name: string): string | null {
  for (const part of (req.headers.get("cookie") ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name)
      return part.slice(i + 1).trim();
  }
  return null;
}

// --- Pages -------------------------------------------------------------------

function errorPage(
  env: Env,
  status: number,
  title: string,
  message: string,
  setCookie: string[] = [],
): Response {
  return new Response(
    renderError({ gatewayHost: gatewayHost(env), title, message }),
    { status, headers: pageHeaders({ setCookie }) },
  );
}

const invalidRequestPage = (env: Env, message: string) =>
  errorPage(env, 400, "This connection request isn't valid", message);

/** A parse failure: the 400 (client or redirect_uri untrusted) as a page; a redirect as is. */
async function parseFailure(
  env: Env,
  res: Response,
  status302: 302 | 303,
): Promise<Response> {
  if (res.status !== 302) {
    let description = "The request is malformed.";
    try {
      const j = (await res.json()) as { error_description?: unknown };
      if (typeof j.error_description === "string")
        description = j.error_description;
    } catch {
      // keep the generic description
    }
    return invalidRequestPage(
      env,
      `${description[0].toUpperCase()}${description.slice(1)}.`,
    );
  }
  return redirect(res.headers.get("location") as string, status302);
}

const redirect = (to: string, status: 302 | 303, setCookie: string[] = []) => {
  const h = new Headers({
    location: to,
    "cache-control": "no-store",
    "referrer-policy": "no-referrer",
  });
  for (const c of setCookie) h.append("set-cookie", c);
  return new Response(null, { status, headers: h });
};

/** RFC 6749 4.1.2.1 error back to the caller's (validated) redirect_uri. */
function errorRedirect(
  env: Env,
  redirectUri: string,
  state: string | null,
  error: string,
  description: string,
  status: 302 | 303,
  setCookie: string[] = [],
): Response {
  const to = new URL(redirectUri);
  to.searchParams.set("error", error);
  to.searchParams.set("error_description", description);
  if (state !== null) to.searchParams.set("state", state);
  to.searchParams.set("iss", origin(env));
  return redirect(to.toString(), status, setCookie);
}

// --- CSRF --------------------------------------------------------------------

/** The request the CSRF token is bound to: every carried parameter. */
const binding = (params: URLSearchParams) =>
  JSON.stringify(CARRIED.map((k) => params.get(k)));

async function csrfToken(
  env: Env,
  nonce: string,
  params: URLSearchParams,
): Promise<string> {
  const key = await deriveMacKey(env.GATEWAY_TOKEN_KEY, "csrf");
  return mac(key, `${nonce}\n${binding(params)}`);
}

function clientView(r: AuthorizeRequest): ClientView {
  return {
    name: r.client.clientName,
    redirectHost: new URL(r.redirectUri).host,
  };
}

/** The validated request's own parameters, to carry through the form. */
function carried(params: URLSearchParams): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of CARRIED) {
    const v = params.get(k);
    if (v !== null) out[k] = v;
  }
  return out;
}

/** form-action: this page, the caller's redirect_uri origin, the upstream sign-in (https). */
function formAction(r: AuthorizeRequest): string[] {
  const o = new URL(r.redirectUri).origin;
  const src = ["'self'", "https:"];
  if (!o.startsWith("https:")) src.push(o);
  return src;
}

async function consentPage(
  env: Env,
  r: AuthorizeRequest,
  params: URLSearchParams,
  nonce: string,
  opts: {
    status?: number;
    setCookie?: string[];
    workspaceUrl?: string;
    problem?: UrlProblem;
  } = {},
): Promise<Response> {
  const html = renderConsent({
    gatewayHost: gatewayHost(env),
    client: clientView(r),
    hidden: carried(params),
    csrf: await csrfToken(env, nonce, params),
    workspaceUrl: opts.workspaceUrl,
    problem: opts.problem,
  });
  return new Response(html, {
    status: opts.status ?? 200,
    headers: pageHeaders({
      scriptHash: await busyScriptHash(),
      formAction: formAction(r),
      setCookie: opts.setCookie,
    }),
  });
}

// --- GET /oauth/authorize ------------------------------------------------------

export async function authorizePage(req: Request, env: Env): Promise<Response> {
  const url = new URL(req.url);
  const parsed = await parseAuthorizeRequest(url, env);
  if (!parsed.ok) return parseFailure(env, parsed.response, 302);
  // A fresh nonce per page view; the token is bound to it and to this request.
  const nonce = randomToken("");
  return consentPage(env, parsed.request, url.searchParams, nonce, {
    setCookie: [cookie(CSRF_COOKIE, nonce, PENDING_TTL_S)],
  });
}

// --- POST /oauth/authorize -----------------------------------------------------

/** Cross-site form posts are refused before the body is read. */
function crossSite(req: Request, env: Env): boolean {
  const site = req.headers.get("sec-fetch-site");
  if (site !== null && site !== "same-origin") return true;
  const o = req.headers.get("origin");
  return o !== null && o !== origin(env);
}

const SSRF_PROBLEM: Record<SsrfError["reason"], UrlProblem> = {
  bad_url: "invalid",
  scheme: "insecure",
  userinfo: "invalid",
  port: "insecure",
  ip_literal: "private",
  internal_name: "private",
  private_address: "private",
  unresolved: "unreachable",
  redirect: "not_open_artifacts",
  timeout: "unreachable",
  too_large: "not_open_artifacts",
  upstream: "not_open_artifacts",
};

/** What the user typed, as a URL: a bare domain means https. */
export function normalizeWorkspaceUrl(raw: string): string {
  const v = raw.trim();
  return /^[a-z][a-z0-9+.-]*:/i.test(v) ? v : `https://${v}`;
}

export async function authorizeSubmit(
  req: Request,
  env: Env,
  deps: Deps = {},
): Promise<Response> {
  if (crossSite(req, env))
    return errorPage(
      env,
      403,
      "This page can't be submitted from another site",
      "For your security, approve the connection from the Open Artifacts page itself.",
    );
  if (
    !/^application\/x-www-form-urlencoded\b/i.test(
      req.headers.get("content-type") ?? "",
    )
  )
    return invalidRequestPage(env, "The form was not sent as a form.");
  const raw = await readBody(req, 8 * 1024);
  if (raw === null) return invalidRequestPage(env, "The form is too large.");
  const form = new URLSearchParams(raw);
  for (const k of new Set(form.keys()))
    if (form.getAll(k).length > 1)
      return invalidRequestPage(env, `The form repeats ${k}.`);

  // Re-validate the carried request exactly as GET did.
  const params = new URLSearchParams();
  for (const k of CARRIED) {
    const v = form.get(k);
    if (v !== null) params.set(k, v);
  }
  const u = new URL(`${origin(env)}${AUTHORIZE_PATH}`);
  u.search = params.toString();
  const parsed = await parseAuthorizeRequest(u, env);
  if (!parsed.ok) return parseFailure(env, parsed.response, 303);
  const r = parsed.request;

  const nonce = readCookie(req, CSRF_COOKIE);
  const sent = form.get("csrf");
  if (
    !nonce ||
    !NONCE.test(nonce) ||
    !sent ||
    !safeEqual(await csrfToken(env, nonce, params), sent)
  )
    return errorPage(
      env,
      403,
      "This page has expired",
      "The consent page expired or was opened in another browser. Start connecting again from Claude.",
    );

  const decision = form.get("decision");
  if (decision === "deny")
    return errorRedirect(
      env,
      r.redirectUri,
      r.state,
      "access_denied",
      "the user denied the request",
      303,
      [cookie(CSRF_COOKIE, "", 0)],
    );
  if (decision !== "approve")
    return invalidRequestPage(env, "Choose Continue or Cancel.");

  const typed = form.get("workspace_url") ?? "";
  const again = (problem: UrlProblem, status = 400) =>
    consentPage(env, r, params, nonce, {
      status,
      workspaceUrl: typed.slice(0, 2048),
      problem,
    });
  if (!typed.trim()) return again("empty");
  // Approve reaches out to a user-typed host (and may register there): cap
  // it per IP with the registration limiter.
  if (!(await allowed(env.RL_GW_REGISTER, `authorize:${clientIp(req)}`)))
    return errorPage(
      env,
      429,
      "Too many attempts",
      "Wait a minute, then start connecting again from Claude.",
    );

  // 1. The SSRF guard on the URL itself, offline.
  let workspaceOrigin: string;
  try {
    workspaceOrigin = validatePublicHttpsUrl(
      normalizeWorkspaceUrl(typed),
    ).origin;
  } catch (e) {
    return again(e instanceof SsrfError ? SSRF_PROBLEM[e.reason] : "invalid");
  }

  // 2-4 share one budget: protected-resource metadata, the authorization
  // server's metadata, and (first time only) the gateway's registration.
  const budget = AbortSignal.timeout(MAX_TIMEOUT_MS);
  const hop: GuardOptions = {
    ...deps,
    signal: deps.signal ? AbortSignal.any([deps.signal, budget]) : budget,
  };
  const key = await importTokenKey(env.GATEWAY_TOKEN_KEY);
  let pending: {
    authorizationEndpoint: string;
    issuer: string;
    tokenEndpoint: string;
    resource: string;
    clientId: string;
  };
  try {
    const resource = await verifyUpstreamResource(workspaceOrigin, hop);
    const server = await discoverServer(resource.authorizationServers[0], hop);
    const client = await upstreamClient(
      env.GATEWAY_DB,
      key,
      server,
      callbackUrl(env),
      hop,
    );
    pending = {
      authorizationEndpoint: server.authorizationEndpoint,
      issuer: server.issuer,
      tokenEndpoint: server.tokenEndpoint,
      resource: resource.resource,
      clientId: client.clientId,
    };
  } catch (e) {
    if (e instanceof SsrfError) return again(SSRF_PROBLEM[e.reason], 400);
    if (e instanceof UpstreamOAuthError) return again("not_open_artifacts");
    throw e;
  }

  // 5. The consent in flight: upstream PKCE + state, bound to this browser.
  const upstreamState = randomToken("");
  const verifier = randomToken("");
  const browser = randomToken("");
  const stateHash = await sha256Hex(upstreamState);
  const challenge = await s256(verifier);
  const t = Date.now();
  await env.GATEWAY_DB.batch([
    env.GATEWAY_DB.prepare(
      "DELETE FROM pending_authorizations WHERE expires_at < ?",
    ).bind(t - 3600_000),
    env.GATEWAY_DB.prepare(
      "INSERT INTO pending_authorizations (state_hash, browser_hash, client_id, redirect_uri, code_challenge, client_state, resource, scope, workspace_origin, upstream_resource, upstream_issuer, upstream_token_endpoint, upstream_client_id, upstream_verifier_sealed, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).bind(
      stateHash,
      await sha256Hex(browser),
      r.client.clientId,
      r.redirectUri,
      r.codeChallenge,
      r.state,
      r.resource,
      r.scope,
      workspaceOrigin,
      pending.resource,
      pending.issuer,
      pending.tokenEndpoint,
      pending.clientId,
      await seal(key, verifier, `oagw-pending:${stateHash}`),
      t,
      t + PENDING_TTL_S * 1000,
    ),
  ]);

  const to = new URL(pending.authorizationEndpoint);
  to.searchParams.set("response_type", "code");
  to.searchParams.set("client_id", pending.clientId);
  to.searchParams.set("redirect_uri", callbackUrl(env));
  to.searchParams.set("code_challenge", challenge);
  to.searchParams.set("code_challenge_method", "S256");
  to.searchParams.set("state", upstreamState);
  to.searchParams.set("resource", pending.resource);
  return redirect(to.toString(), 303, [
    cookie(CSRF_COOKIE, "", 0),
    cookie(FLOW_COOKIE, browser, PENDING_TTL_S),
  ]);
}

async function s256(verifier: string): Promise<string> {
  return base64url(
    new Uint8Array(
      await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)),
    ),
  );
}

// --- GET /oauth/callback -------------------------------------------------------

interface PendingRow {
  state_hash: string;
  browser_hash: string;
  client_id: string;
  redirect_uri: string;
  code_challenge: string;
  client_state: string | null;
  resource: string | null;
  scope: string | null;
  workspace_origin: string;
  upstream_resource: string;
  upstream_issuer: string;
  upstream_token_endpoint: string;
  upstream_client_id: string;
  upstream_verifier_sealed: string;
  expires_at: number;
}

export async function callback(
  req: Request,
  env: Env,
  deps: Deps = {},
): Promise<Response> {
  const q = new URL(req.url).searchParams;
  const clear = [cookie(FLOW_COOKIE, "", 0)];
  const dead = () =>
    errorPage(
      env,
      400,
      "This sign-in has expired",
      "This sign-in link expired, was already used or was opened in another browser. Start connecting again from Claude.",
      clear,
    );
  for (const k of new Set(q.keys())) if (q.getAll(k).length > 1) return dead();
  const state = q.get("state");
  if (!state || state.length > 512) return dead();

  // Spent here, before any other check: a pending consent is single use.
  const t = Date.now();
  const row = await env.GATEWAY_DB.prepare(
    "UPDATE pending_authorizations SET used_at = ? WHERE state_hash = ? AND used_at IS NULL RETURNING *",
  )
    .bind(t, await sha256Hex(state))
    .first<PendingRow>();
  if (!row || row.expires_at <= t) return dead();
  const browser = readCookie(req, FLOW_COOKIE);
  if (
    !browser ||
    !NONCE.test(browser) ||
    !safeEqual(await sha256Hex(browser), row.browser_hash)
  )
    return dead();

  // The caller must still be registered with that redirect_uri.
  const client = await getClient(env.GATEWAY_DB, row.client_id);
  if (!client?.redirectUris.includes(row.redirect_uri))
    return invalidRequestPage(env, "The app that started this is gone.");
  const fail = (error: string, description: string) =>
    errorRedirect(
      env,
      row.redirect_uri,
      row.client_state,
      error,
      description,
      302,
      clear,
    );

  if (q.get("error") !== null)
    return fail("access_denied", "the workspace did not authorize the request");
  // RFC 9207: an iss, when sent, must be the server the flow started at.
  const iss = q.get("iss");
  if (iss !== null && iss.replace(/\/+$/, "") !== row.upstream_issuer)
    return fail("access_denied", "the workspace's response did not verify");
  const code = q.get("code");
  if (!code || code.length > 2048)
    return fail("access_denied", "the workspace returned no code");

  const key = await importTokenKey(env.GATEWAY_TOKEN_KEY);
  const upstream = await storedUpstreamClient(
    env.GATEWAY_DB,
    key,
    row.upstream_issuer,
    callbackUrl(env),
  );
  if (!upstream || upstream.clientId !== row.upstream_client_id)
    return fail("server_error", "the workspace connection is unavailable");
  let tokens: Awaited<ReturnType<typeof exchangeCode>>;
  try {
    tokens = await exchangeCode(
      row.upstream_token_endpoint,
      upstream,
      {
        code,
        redirectUri: callbackUrl(env),
        verifier: await open(
          key,
          row.upstream_verifier_sealed,
          `oagw-pending:${row.state_hash}`,
        ),
        resource: row.upstream_resource,
      },
      deps,
    );
  } catch (e) {
    if (e instanceof SsrfError || e instanceof UpstreamOAuthError)
      return fail("server_error", "the workspace did not issue a token");
    throw e;
  }

  const host = new URL(row.workspace_origin).hostname;
  const workspaceId = `custom:${host}`;
  const to = await completeAuthorization(
    env,
    {
      client,
      redirectUri: row.redirect_uri,
      codeChallenge: row.code_challenge,
      state: row.client_state,
      resource: row.resource,
      scope: row.scope,
    },
    {
      // No hosted sign-in on this path yet: the upstream token is the
      // identity, and each connection gets its own opaque user id.
      userId: randomId("oagw_u_"),
      workspaces: [
        {
          id: workspaceId,
          kind: "custom",
          slug: host,
          origin: row.workspace_origin,
          installId: null,
          upstreamAccessToken: tokens.accessToken,
          upstreamRefreshToken: tokens.refreshToken ?? undefined,
          upstreamExpiresAt: tokens.expiresAt ?? undefined,
        },
      ],
      defaultWorkspaceId: workspaceId,
    },
  );
  return redirect(to, 302, clear);
}
