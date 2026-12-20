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
  AUTHORIZE_PATH,
  CALLBACK_PATH,
  CARRIED,
  CSRF_COOKIE,
  callbackUrl,
  carried,
  clientView,
  cookie,
  csrfToken,
  errorPage,
  errorRedirect,
  FLOW_COOKIE,
  formAction,
  gatewayHost,
  invalidRequestPage,
  NONCE,
  PENDING_TTL_S,
  readCookie,
  redirect,
  SIGNIN_COOKIE,
} from "./authz-common.js";
import {
  busyScriptHash,
  pageHeaders,
  renderConsent,
  type UrlProblem,
} from "./consent.js";
import {
  base64url,
  importTokenKey,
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
  consumeFlow,
  dropFlow,
  hostedAction,
  hostedEnabled,
  pickerResponse,
  signinResponse,
  verifiedChoice,
} from "./signin.js";
import {
  type GuardOptions,
  MAX_TIMEOUT_MS,
  SsrfError,
  validatePublicHttpsUrl,
  verifyUpstreamResource,
} from "./ssrf.js";
import type { WorkspaceInput } from "./store.js";
import { getClient, upsertGatewayUser } from "./store.js";
import type { Deps } from "./upstream.js";
import {
  discoverServer,
  exchangeCode,
  storedUpstreamClient,
  UpstreamOAuthError,
  upstreamClient,
} from "./upstream-oauth.js";

export {
  AUTHORIZE_PATH,
  CALLBACK_PATH,
  CSRF_COOKIE,
  FLOW_COOKIE,
  PENDING_TTL_S,
  readCookie,
};

/** HttpOnly, Secure, host-only, SameSite=Lax: sent on the upstream's top-level redirect back. */
// --- Pages -------------------------------------------------------------------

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
  // With hosted sign-in on, the page that starts a connection is the sign-in
  // choice; the custom-domain box lives inside it. Otherwise (no hosted
  // config) the consent is the custom-domain page it always was.
  if (hostedEnabled(env))
    return signinResponse(env, r, params, nonce, {
      status: opts.status,
      setCookie: opts.setCookie,
      workspaceUrl: opts.workspaceUrl,
      problem: opts.problem,
    });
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
  // Only "ws" (the picker's checkboxes) may repeat, at most MAX_WS times.
  for (const k of new Set(form.keys()))
    if (k !== "ws" && form.getAll(k).length > 1)
      return invalidRequestPage(env, `The form repeats ${k}.`);
  if (form.getAll("ws").length > MAX_WS)
    return invalidRequestPage(env, "The form lists too many workspaces.");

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

  // Hosted sign-in steps are chosen by `action`; without one the original
  // decision path below runs unchanged.
  const action = form.get("action");
  const ctx = { req, env, deps, form, params, r };
  if (action !== null) {
    if (!hostedEnabled(env))
      return invalidRequestPage(env, "Choose Continue or Cancel.");
    if (action !== "hosted_custom") {
      const res = await hostedAction(ctx, action);
      if (res) return res;
      return invalidRequestPage(env, "Choose Continue or Cancel.");
    }
  }

  const decision =
    action === "hosted_custom" ? "approve" : form.get("decision");
  if (decision === "deny") {
    if (hostedEnabled(env)) await dropFlow(env, req);
    return errorRedirect(
      env,
      r.redirectUri,
      r.state,
      "access_denied",
      "the user denied the request",
      303,
      [cookie(CSRF_COOKIE, "", 0), cookie(SIGNIN_COOKIE, "", 0)],
    );
  }
  if (decision !== "approve")
    return invalidRequestPage(env, "Choose Continue or Cancel.");

  const typed = form.get("workspace_url") ?? "";
  // A custom domain added from the picker carries the verified hosted choice
  // (re-checked now) through the upstream sign-in.
  let hosted: PendingHosted | null = null;
  let hostedFlowId: string | null = null;
  let pickerAgain:
    | ((problem: UrlProblem, status: number) => Promise<Response>)
    | null = null;
  if (action === "hosted_custom") {
    const v = await verifiedChoice(ctx, false);
    if (!v.ok) return v.response;
    const ch = v.choice;
    hostedFlowId = ch.flow.id;
    if (ch.workspaces.length > 0)
      hosted = {
        userId: await upsertGatewayUser(
          env.GATEWAY_DB,
          env.GATEWAY_TOKEN_KEY,
          ch.email,
          Date.now(),
        ),
        ws: ch.workspaces.map((w) => ({
          id: w.id,
          slug: w.slug,
          origin: w.origin,
          installId: w.installId as string,
        })),
        default: ch.defaultWorkspaceId as string,
        method: ch.proof.method,
        sub: ch.proof.sub,
        hd: ch.proof.hd,
      };
    pickerAgain = (problem, status) =>
      pickerResponse(ctx, ch.flow, ch.email, {
        status,
        workspaceUrl: typed.slice(0, 2048),
        problem,
      });
  }
  const again = (problem: UrlProblem, status = 400) =>
    pickerAgain
      ? pickerAgain(problem, status)
      : consentPage(env, r, params, nonce, {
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
      env,
    ).origin;
  } catch (e) {
    return again(e instanceof SsrfError ? SSRF_PROBLEM[e.reason] : "invalid");
  }

  // 2-4 share one budget: protected-resource metadata, the authorization
  // server's metadata, and (first time only) the gateway's registration.
  const budget = AbortSignal.timeout(MAX_TIMEOUT_MS);
  const hop: GuardOptions = {
    ...deps,
    platform: env,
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
      "INSERT INTO pending_authorizations (state_hash, browser_hash, client_id, redirect_uri, code_challenge, client_state, resource, scope, workspace_origin, upstream_resource, upstream_issuer, upstream_token_endpoint, upstream_client_id, upstream_verifier_sealed, hosted, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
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
      hosted ? JSON.stringify(hosted) : null,
      t,
      t + PENDING_TTL_S * 1000,
    ),
  ]);

  // The hosted choice now lives in the pending row; its flow is spent.
  if (hostedFlowId) await consumeFlow(env, hostedFlowId);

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
  hosted: string | null;
  expires_at: number;
}

/** A verified hosted choice, held in the pending row through the upstream sign-in. */
interface PendingHosted {
  userId: string;
  ws: { id: string; slug: string; origin: string; installId: string }[];
  default: string;
  method: "google" | "email";
  sub: string | null;
  hd: string | null;
}

const MAX_WS = 50;

/** The pending row's hosted choice, strictly parsed; null for none or anything off. */
function readHosted(raw: string | null): PendingHosted | null {
  if (!raw) return null;
  try {
    const h = JSON.parse(raw) as PendingHosted;
    const okStr = (v: unknown) => typeof v === "string" && v.length > 0;
    if (
      !/^oagw_u_[A-Za-z0-9_-]{8,80}$/.test(h.userId) ||
      !Array.isArray(h.ws) ||
      h.ws.length === 0 ||
      h.ws.length > MAX_WS ||
      !h.ws.every(
        (w) =>
          /^hosted:i[a-z0-9]{11}$/.test(w.id) &&
          w.id === `hosted:${w.installId}` &&
          okStr(w.slug) &&
          okStr(w.origin),
      ) ||
      !h.ws.some((w) => w.id === h.default) ||
      (h.method !== "google" && h.method !== "email") ||
      (h.method === "google") !== (typeof h.sub === "string")
    )
      return null;
    return h;
  } catch {
    return null;
  }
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
      { ...deps, platform: env },
    );
  } catch (e) {
    if (e instanceof SsrfError || e instanceof UpstreamOAuthError)
      return fail("server_error", "the workspace did not issue a token");
    throw e;
  }

  const host = new URL(row.workspace_origin).hostname;
  const workspaceId = `custom:${host}`;
  const hosted = readHosted(row.hosted);
  if (row.hosted && !hosted)
    return fail("server_error", "the sign-in could not be completed");
  const customWorkspace: WorkspaceInput = {
    id: workspaceId,
    kind: "custom",
    slug: host,
    origin: row.workspace_origin,
    installId: null,
    upstreamAccessToken: tokens.accessToken,
    upstreamRefreshToken: tokens.refreshToken ?? undefined,
    upstreamExpiresAt: tokens.expiresAt ?? undefined,
  };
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
    hosted
      ? {
          // The hosted choice, then the custom workspace, in one grant under
          // the person's stable user id.
          userId: hosted.userId,
          workspaces: [
            ...hosted.ws.map(
              (w): WorkspaceInput => ({
                id: w.id,
                kind: "hosted",
                slug: w.slug,
                origin: w.origin,
                installId: w.installId,
              }),
            ),
            customWorkspace,
          ],
          defaultWorkspaceId: hosted.default,
          hosted: { method: hosted.method, sub: hosted.sub, hd: hosted.hd },
        }
      : {
          // No hosted sign-in on this path: the upstream token is the
          // identity, and each connection gets its own opaque user id.
          userId: randomId("oagw_u_"),
          workspaces: [customWorkspace],
          defaultWorkspaceId: workspaceId,
        },
  );
  return redirect(to, 302, clear);
}
