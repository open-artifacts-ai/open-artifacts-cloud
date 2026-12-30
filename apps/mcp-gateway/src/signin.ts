// The hosted sign-in (cloud #849 Slice 3, contract section 4): who the person
// is (Google through the auth broker, or an emailed code), which of their
// workspaces Claude may reach (the membership index, through provisioning's
// MemberLookup), and the grant that records the choice.
//
// A sign-in is one row in hosted_flows, bound to the browser by its own
// cookie (never the custom-URL flow's). The index is a pointer, not authority:
// it is read again at approve, and every call re-checks at the install.
//
// Nothing here logs an address, a code, a token or a URL carrying one.

import {
  brokerNonce,
  brokerRedeemRequest,
  GoogleTokenError,
  normalizeEmail,
  pkceChallenge,
  signBrokerTicket,
  verifyGoogleIdTokenAnyDomain,
} from "@oa/auth-core";
import { SCENE_SCRIPT } from "@oa/provision/auth-ui";
import { isInstallId } from "@oa/provision/names";
import {
  CSRF_COOKIE,
  carried,
  binding as carriedBinding,
  clientView,
  cookie,
  csrfToken,
  errorPage,
  formAction,
  gatewayHost,
  PENDING_TTL_S,
  paramsFromBinding,
  readCookie,
  redirect,
  SIGNIN_COOKIE,
} from "./authz-common.js";
import {
  type EmailCodeView,
  type PickerRefusal,
  type PickerWorkspace,
  pageHeaders,
  pickerScriptHash,
  renderEmailCode,
  renderPicker,
  renderSignin,
  sceneScriptHash,
  type UrlProblem,
} from "./consent.js";
import {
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
import type { Env, MemberHit } from "./env.js";
import { allowed, clientIp } from "./http.js";
import { memberHash1 } from "./member-hash.js";
import {
  type AuthorizeRequest,
  completeAuthorization,
  origin,
  parseAuthorizeRequest,
} from "./oauth.js";
import { type PreflightResult, preflightWorkspaces } from "./preflight.js";
import { randomCode, sendSigninCode } from "./signin-email.js";
import {
  emailKey,
  type HostedProof,
  upsertGatewayUser,
  type WorkspaceInput,
} from "./store.js";
import type { Deps } from "./upstream.js";

/**
 * The gateway's principal at the auth broker. Appended after i00000signup in
 * auth-core's PLATFORM_PRINCIPAL_IDS by the Slice 3 public PR; local until the
 * pin that carries it (contract D4).
 */
export const GATEWAY_PRINCIPAL_ID = "i0000gateway";

/**
 * The broker's Google client per env: the ID token's aud. Public values, the
 * same as provisioning's auth/google.ts (a node test pins the two equal).
 */
export const BROKER_GOOGLE_CLIENT_ID = Object.freeze({
  staging:
    "1032390278908-nmf0n63n51u57dtvanu7bphes1lpi6pk.apps.googleusercontent.com",
  prod: "206295999771-ntbp6nlf5ospa45ovc73aur4f05fpp5s.apps.googleusercontent.com",
} as const);

export const GOOGLE_CALLBACK_PATH = "/auth/callback/google";

const FLOW_TTL_MS = PENDING_TTL_S * 1000;
const CODE_TTL_MS = 10 * 60_000;
const RESEND_MS = 60_000;
const MAX_ATTEMPTS = 5;
const TICKET_LIFETIME_MS = 5 * 60_000;
const HOUR = 3600_000;
const DAY = 86_400_000;
/** Caps on code emails: per address per hour and per day, and one pool a day. */
const CODE_PER_HOUR = 3;
const CODE_PER_DAY = 5;
const CODE_POOL_PER_DAY = 2000;
/** Failed code or Google checks per client address per hour. */
const VERIFY_FAILS_PER_HOUR = 30;
const MAX_WS = 50;
const WS_ID = /^hosted:i[a-z0-9]{11}$/;
const FLOW_ID = /^[A-Za-z0-9_-]{8,64}$/;
const NONCE_RE = /^[A-Za-z0-9_-]{43}$/;
/** Compared against when a flow has no code, so a miss costs the same as a wrong code. */
const DUMMY_HASH = "A".repeat(43);

// --- What is configured ----------------------------------------------------------

export function offered(env: Env): { google: boolean; email: boolean } {
  return {
    google: !!(env.GATEWAY_BROKER_KEY && env.AUTH_BROKER && env.APP_DOMAIN),
    email: !!(env.WELCOME_EMAIL && env.WELCOME_FROM),
  };
}

/** Hosted sign-in is on: the index, the address hasher and at least one method. */
export function hostedEnabled(env: Env): boolean {
  const o = offered(env);
  return (
    !!env.MEMBERS &&
    !!(env.MEMBER_HASH || env.MEMBER_HASH_KEY) &&
    !!env.GATEWAY_TOKEN_KEY &&
    (o.google || o.email)
  );
}

const signupUrl = (env: Env) => `https://signup.${env.APP_DOMAIN ?? ""}/`;
const brokerBase = (env: Env) => `https://auth.${env.APP_DOMAIN}`;
const nowOf = (deps: Deps) => (deps.now ?? Date.now)();

/** Everything one hosted step needs, built once per request by authorizeSubmit. */
export interface Ctx {
  req: Request;
  env: Env;
  deps: Deps;
  form: URLSearchParams;
  /** The carried, validated authorize parameters. */
  params: URLSearchParams;
  r: AuthorizeRequest;
}

// --- Pages ---------------------------------------------------------------------------

async function htmlPage(
  r: AuthorizeRequest,
  html: string,
  o: { status?: number; setCookie?: string[]; script?: boolean } = {},
): Promise<Response> {
  return new Response(html, {
    status: o.status ?? 200,
    headers: pageHeaders({
      // One script per page: the picker's, or the split pages' picture button.
      scriptHash: o.script
        ? await pickerScriptHash()
        : html.includes(SCENE_SCRIPT)
          ? await sceneScriptHash()
          : undefined,
      formAction: formAction(r),
      setCookie: o.setCookie,
    }),
  });
}

/** A fresh CSRF nonce for the page about to be sent, and the cookie that holds it. */
async function freshCsrf(env: Env, params: URLSearchParams) {
  const nonce = randomToken("");
  return {
    csrf: await csrfToken(env, nonce, params),
    cookie: cookie(CSRF_COOKIE, nonce, PENDING_TTL_S),
  };
}

const dead = (env: Env, setCookie: string[] = []) =>
  errorPage(
    env,
    400,
    "This sign-in has expired",
    "This sign-in expired, was already used or was opened in another browser. Start connecting again from Claude.",
    setCookie,
  );

/** The sign-in choice (GET /oauth/authorize, and a custom-domain error). */
export async function signinResponse(
  env: Env,
  r: AuthorizeRequest,
  params: URLSearchParams,
  nonce: string,
  o: {
    status?: number;
    setCookie?: string[];
    emailValue?: string;
    emailProblem?: string;
    workspaceUrl?: string;
    problem?: UrlProblem;
  } = {},
): Promise<Response> {
  const m = offered(env);
  return htmlPage(
    r,
    renderSignin({
      gatewayHost: gatewayHost(env),
      client: clientView(r),
      hidden: carried(params),
      csrf: await csrfToken(env, nonce, params),
      google: m.google,
      email: m.email,
      emailValue: o.emailValue,
      emailProblem: o.emailProblem,
      workspaceUrl: o.workspaceUrl,
      problem: o.problem,
    }),
    { status: o.status, setCookie: o.setCookie },
  );
}

// --- Flows -------------------------------------------------------------------------

export interface FlowRow {
  id: string;
  browser_hash: string;
  params: string;
  client_name: string | null;
  redirect_host: string | null;
  method: "google" | "email" | null;
  broker_state: string | null;
  nonce: string | null;
  verifier: string | null;
  email_key: string | null;
  email_sealed: string | null;
  google_sub: string | null;
  google_hd: string | null;
  code_hash: string | null;
  code_attempts: number;
  code_sent_at: number | null;
  verified_at: number | null;
  user_id: string | null;
  expires_at: number;
  created_at: number;
}

const flowAad = (id: string) => `oagw:flow:${id}`;
const verifierAad = (id: string) => `oagw:flow-verifier:${id}`;
const signinCookie = (id: string, secret: string) =>
  cookie(SIGNIN_COOKIE, `${id}.${secret}`, PENDING_TTL_S);
const clearSignin = () => cookie(SIGNIN_COOKIE, "", 0);

function readSigninCookie(req: Request): { id: string; secret: string } | null {
  const v = readCookie(req, SIGNIN_COOKIE);
  if (!v) return null;
  const dot = v.indexOf(".");
  if (dot < 0) return null;
  const id = v.slice(0, dot);
  const secret = v.slice(dot + 1);
  return FLOW_ID.test(id) && NONCE_RE.test(secret) ? { id, secret } : null;
}

/** The live flow this browser holds, or null: no cookie, a wrong secret, expired or gone. */
export async function loadFlow(
  env: Env,
  req: Request,
  now: number,
): Promise<FlowRow | null> {
  const c = readSigninCookie(req);
  if (!c) return null;
  const row = await env.GATEWAY_DB.prepare(
    "SELECT * FROM hosted_flows WHERE id = ? AND expires_at > ?",
  )
    .bind(c.id, now)
    .first<FlowRow>();
  if (!row) return null;
  return safeEqual(await sha256Hex(c.secret), row.browser_hash) ? row : null;
}

/** Removes this browser's flow, if it has one (deny, restart). */
export async function dropFlow(env: Env, req: Request): Promise<void> {
  const c = readSigninCookie(req);
  if (!c) return;
  await env.GATEWAY_DB.prepare(
    "DELETE FROM hosted_flows WHERE id = ? AND browser_hash = ?",
  )
    .bind(c.id, await sha256Hex(c.secret))
    .run();
}

interface FlowInit {
  method: "google" | "email";
  /** Normalized; kept only as email_key and sealed. */
  email?: string;
  brokerState?: string;
  nonce?: string;
  verifier?: string;
}

/**
 * Starts (or restarts) this browser's sign-in. A flow the browser already
 * holds is overwritten in place with every identity column reset in the same
 * statement, so nothing verified earlier survives; otherwise a new one is
 * created. Returns the Set-Cookie for it.
 */
async function startFlow(
  c: Ctx,
  init: FlowInit,
  now: number,
): Promise<{ id: string; cookie: string }> {
  const { env } = c;
  const tokenKey = env.GATEWAY_TOKEN_KEY;
  const key = await importTokenKey(tokenKey);
  const existing = readSigninCookie(c.req);
  const live = existing ? await loadFlow(env, c.req, now) : null;
  const id = live?.id ?? randomId("f_");
  const secret = live && existing ? existing.secret : randomToken("");
  const row = {
    params: carriedBinding(c.params),
    clientName: c.r.client.clientName,
    redirectHost: new URL(c.r.redirectUri).host,
    emailKey: init.email ? await emailKey(tokenKey, init.email) : null,
    emailSealed: init.email ? await seal(key, init.email, flowAad(id)) : null,
    verifier: init.verifier
      ? await seal(key, init.verifier, verifierAad(id))
      : null,
    expires: now + FLOW_TTL_MS,
  };
  const db = env.GATEWAY_DB;
  const sweep = (t: string) =>
    db
      .prepare(
        `DELETE FROM ${t} WHERE rowid IN (SELECT rowid FROM ${t} WHERE expires_at < ? LIMIT 100)`,
      )
      .bind(now);
  const write = live
    ? db
        .prepare(
          "UPDATE hosted_flows SET params = ?1, client_name = ?2, redirect_host = ?3, method = ?4, broker_state = ?5, nonce = ?6, verifier = ?7, google_sub = NULL, google_hd = NULL, code_hash = CASE WHEN email_key = ?8 THEN code_hash END, code_attempts = CASE WHEN email_key = ?8 THEN code_attempts ELSE 0 END, code_sent_at = CASE WHEN email_key = ?8 THEN code_sent_at END, email_key = ?8, email_sealed = ?9, verified_at = NULL, user_id = NULL, expires_at = ?10 WHERE id = ?11",
        )
        .bind(
          row.params,
          row.clientName,
          row.redirectHost,
          init.method,
          init.brokerState ?? null,
          init.nonce ?? null,
          row.verifier,
          row.emailKey,
          row.emailSealed,
          row.expires,
          id,
        )
    : db
        .prepare(
          "INSERT INTO hosted_flows (id, browser_hash, params, client_name, redirect_host, method, broker_state, nonce, verifier, email_key, email_sealed, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(
          id,
          await sha256Hex(secret),
          row.params,
          row.clientName,
          row.redirectHost,
          init.method,
          init.brokerState ?? null,
          init.nonce ?? null,
          row.verifier,
          row.emailKey,
          row.emailSealed,
          row.expires,
          now,
        );
  await db.batch([sweep("hosted_flows"), sweep("signin_counters"), write]);
  return { id, cookie: signinCookie(id, secret) };
}

// --- Counters ------------------------------------------------------------------------

interface Cap {
  key: string;
  windowMs: number;
  limit: number;
}

async function overCap(
  db: D1Database,
  caps: Cap[],
  now: number,
): Promise<boolean> {
  const res = await db.batch<{ count: number }>(
    caps.map((c) =>
      db
        .prepare(
          "SELECT count FROM signin_counters WHERE key = ? AND window_start = ?",
        )
        .bind(c.key, Math.floor(now / c.windowMs) * c.windowMs),
    ),
  );
  return res.some(
    (r, i) => (r.results[0]?.count ?? 0) >= (caps[i] as Cap).limit,
  );
}

async function bump(db: D1Database, caps: Cap[], now: number): Promise<void> {
  await db.batch(
    caps.map((c) => {
      const start = Math.floor(now / c.windowMs) * c.windowMs;
      return db
        .prepare(
          "INSERT INTO signin_counters (key, window_start, count, expires_at) VALUES (?, ?, 1, ?) ON CONFLICT (key, window_start) DO UPDATE SET count = count + 1",
        )
        .bind(c.key, start, start + c.windowMs);
    }),
  );
}

/**
 * Counts one more use against every cap in a single batch and says whether any
 * is now past its limit. Increment first, then decide from the returned count,
 * so a burst of concurrent requests cannot all pass a check-then-bump.
 */
async function bumpOver(
  db: D1Database,
  caps: Cap[],
  now: number,
): Promise<boolean> {
  const res = await db.batch<{ count: number }>(
    caps.map((c) => {
      const start = Math.floor(now / c.windowMs) * c.windowMs;
      return db
        .prepare(
          "INSERT INTO signin_counters (key, window_start, count, expires_at) VALUES (?, ?, 1, ?) ON CONFLICT (key, window_start) DO UPDATE SET count = count + 1 RETURNING count",
        )
        .bind(c.key, start, start + c.windowMs);
    }),
  );
  const over = res.some(
    (r, i) => (r.results[0]?.count ?? 0) > (caps[i] as Cap).limit,
  );
  if (over)
    // A refused try uses nothing: give the increments back, so a person
    // stopped by the hour cap does not also burn the day's.
    await db.batch(
      caps.map((c) =>
        db
          .prepare(
            "UPDATE signin_counters SET count = count - 1 WHERE key = ? AND window_start = ?",
          )
          .bind(c.key, Math.floor(now / c.windowMs) * c.windowMs),
      ),
    );
  return over;
}

const ipCap = async (req: Request): Promise<Cap> => ({
  key: `vfail:ip:${(await sha256Hex(clientIp(req))).slice(0, 32)}`,
  windowMs: HOUR,
  limit: VERIFY_FAILS_PER_HOUR,
});

// --- Actions ----------------------------------------------------------------------

/** One hosted action of POST /oauth/authorize, after CSRF; hosted_custom is authorize.ts's. */
export async function hostedAction(
  c: Ctx,
  action: string,
): Promise<Response | null> {
  switch (action) {
    case "google":
      return googleStart(c);
    case "email_start":
      return emailStart(c);
    case "email_verify":
      return emailVerify(c);
    case "hosted_approve":
      return hostedApprove(c);
    case "restart":
      return restart(c);
    default:
      return null;
  }
}

async function restart(c: Ctx): Promise<Response> {
  await dropFlow(c.env, c.req);
  const nonce = randomToken("");
  return signinResponse(c.env, c.r, c.params, nonce, {
    setCookie: [cookie(CSRF_COOKIE, nonce, PENDING_TTL_S), clearSignin()],
  });
}

const tooManyPage = (env: Env) =>
  errorPage(
    env,
    429,
    "Too many attempts",
    "Wait a few minutes, then start connecting again from Claude.",
  );

// --- Google ----------------------------------------------------------------------

async function googleStart(c: Ctx): Promise<Response> {
  const { env } = c;
  const key = env.GATEWAY_BROKER_KEY;
  if (!offered(env).google || !key)
    return errorPage(
      env,
      400,
      "Sign-in with Google is unavailable",
      "Choose another way to sign in, or start connecting again from Claude.",
    );
  if (!(await allowed(env.RL_GW_SIGNIN, `signin:${clientIp(c.req)}`)))
    return tooManyPage(env);
  const now = nowOf(c.deps);
  const state = randomToken("");
  const nonce = randomToken("");
  const verifier = randomToken("");
  const challenge = await pkceChallenge(verifier);
  const flow = await startFlow(
    c,
    { method: "google", brokerState: state, nonce, verifier },
    now,
  );
  const ticket = await signBrokerTicket(key, {
    install: GATEWAY_PRINCIPAL_ID,
    state,
    challenge,
    exp: now + TICKET_LIFETIME_MS,
  });
  const u = new URL(`${brokerBase(env)}/google/authorize`);
  u.search = new URLSearchParams({
    install: GATEWAY_PRINCIPAL_ID,
    state,
    nonce,
    code_challenge: challenge,
    ticket,
  }).toString();
  return redirect(u.toString(), 303, [flow.cookie, cookie(CSRF_COOKIE, "", 0)]);
}

async function redeem(
  env: Env,
  a: { code: string; verifier: string; nonce: string; bstate: string },
  now: number,
): Promise<string | null> {
  try {
    const req = await brokerRedeemRequest(
      {
        url: env.AUTH_BROKER_ORIGIN ?? brokerBase(env),
        installId: GATEWAY_PRINCIPAL_ID,
        signingKey: env.GATEWAY_BROKER_KEY as string,
      },
      a,
      now,
    );
    req.headers.set("x-oa-gate-install", GATEWAY_PRINCIPAL_ID);
    const res = await (env.AUTH_BROKER as Fetcher).fetch(req);
    if (!res.ok) {
      await res.body?.cancel();
      return null;
    }
    const out = (await res.json().catch(() => null)) as {
      id_token?: unknown;
    } | null;
    return typeof out?.id_token === "string" ? out.id_token : null;
  } catch {
    return null;
  }
}

/** GET /auth/callback/google: the broker sends the browser back here. */
export async function googleCallback(
  req: Request,
  env: Env,
  deps: Deps = {},
): Promise<Response> {
  if (!hostedEnabled(env) || !offered(env).google)
    return errorPage(env, 404, "Not found", "This page is not available.");
  const q = new URL(req.url).searchParams;
  for (const k of new Set(q.keys()))
    if (q.getAll(k).length > 1) return dead(env);
  const now = nowOf(deps);
  const flow = await loadFlow(env, req, now);
  const state = q.get("state");
  if (
    !flow ||
    flow.method !== "google" ||
    !flow.broker_state ||
    !state ||
    !safeEqual(state, flow.broker_state)
  )
    return dead(env);
  const code = q.get("code");
  if (q.get("error") !== null || !code || code.length > 2048)
    return errorPage(
      env,
      400,
      "Sign-in with Google did not finish",
      "Google sign-in was cancelled or did not complete. Start connecting again from Claude.",
      [clearSignin()],
    );
  const db = env.GATEWAY_DB;
  const cap = await ipCap(req);
  if (await overCap(db, [cap], now)) return tooManyPage(env);
  // The broker's state is spent here: a replayed callback finds nothing.
  const spent = await db
    .prepare(
      "UPDATE hosted_flows SET broker_state = NULL WHERE id = ? AND broker_state = ? RETURNING id",
    )
    .bind(flow.id, flow.broker_state)
    .first();
  if (!spent || !flow.nonce || !flow.verifier) return dead(env);

  const key = await importTokenKey(env.GATEWAY_TOKEN_KEY);
  let verifier: string;
  try {
    verifier = await open(key, flow.verifier, verifierAad(flow.id));
  } catch {
    return dead(env);
  }
  const idToken = await redeem(
    env,
    { code, verifier, nonce: flow.nonce, bstate: q.get("bstate") ?? "" },
    now,
  );
  const fail = async () => {
    await bump(db, [cap], now);
    return errorPage(
      env,
      400,
      "Sign-in with Google did not verify",
      "Google's answer could not be verified. Start connecting again from Claude.",
      [clearSignin()],
    );
  };
  if (!idToken) return fail();
  let id: Awaited<ReturnType<typeof verifyGoogleIdTokenAnyDomain>>;
  try {
    id = await verifyGoogleIdTokenAnyDomain(
      {
        clientId: BROKER_GOOGLE_CLIENT_ID[env.OA_ENV],
        jwks: deps.jwks,
        now,
      },
      idToken,
      await brokerNonce(GATEWAY_PRINCIPAL_ID, flow.nonce),
    );
  } catch (e) {
    if (!(e instanceof GoogleTokenError)) throw e;
    return fail();
  }
  // verifyClaims already required email_verified and a normalizable address.
  const email = normalizeEmail(id.email);
  if (!email) return fail();

  const parsed = await reparse(env, flow);
  if (!parsed) return dead(env, [clearSignin()]);
  const set = await db
    .prepare(
      "UPDATE hosted_flows SET email_key = ?, email_sealed = ?, google_sub = ?, google_hd = ?, code_hash = NULL, user_id = NULL, verified_at = ? WHERE id = ? AND method = 'google' AND verified_at IS NULL AND broker_state IS NULL AND nonce = ? RETURNING id",
    )
    .bind(
      await emailKey(env.GATEWAY_TOKEN_KEY, email),
      await seal(key, email, flowAad(flow.id)),
      id.sub,
      id.hd,
      now,
      flow.id,
      flow.nonce,
    )
    .first();
  if (!set) return dead(env);
  return pickerResponse(
    {
      req,
      env,
      deps,
      form: new URLSearchParams(),
      params: parsed.params,
      r: parsed.r,
    },
    {
      ...flow,
      method: "google",
      google_sub: id.sub,
      google_hd: id.hd,
      verified_at: now,
    },
    email,
  );
}

/** The authorize request a stored flow carries, parsed again from its parameters. */
async function reparse(
  env: Env,
  flow: FlowRow,
): Promise<{ r: AuthorizeRequest; params: URLSearchParams } | null> {
  const params = paramsFromBinding(flow.params);
  if (!params) return null;
  const u = new URL(`${origin(env)}/oauth/authorize`);
  u.search = params.toString();
  const parsed = await parseAuthorizeRequest(u, env);
  return parsed.ok ? { r: parsed.request, params } : null;
}

// --- Email code ----------------------------------------------------------------

const BAD_ADDRESS = "Enter a valid email address.";

async function codePage(
  c: Ctx,
  email: string,
  o: { problem?: string; status?: number; setCookie?: string[] } = {},
): Promise<Response> {
  const f = await freshCsrf(c.env, c.params);
  const view: EmailCodeView = {
    gatewayHost: gatewayHost(c.env),
    client: clientView(c.r),
    hidden: carried(c.params),
    csrf: f.csrf,
    email,
    problem: o.problem,
  };
  return htmlPage(c.r, renderEmailCode(view), {
    status: o.status,
    setCookie: [f.cookie, ...(o.setCookie ?? [])],
  });
}

/**
 * The same "check your email" page for every address. Nothing below the page
 * depends on whether the address belongs to anyone: no index read, no cap
 * read before the response. The caps, the code and the mail run after it.
 */
async function emailStart(c: Ctx): Promise<Response> {
  const { env, deps } = c;
  if (!offered(env).email)
    return errorPage(
      env,
      400,
      "Sign-in by email is unavailable",
      "Choose another way to sign in, or start connecting again from Claude.",
    );
  const email = normalizeEmail(c.form.get("email") ?? "");
  if (!email) {
    const nonce = randomToken("");
    return signinResponse(env, c.r, c.params, nonce, {
      status: 400,
      setCookie: [cookie(CSRF_COOKIE, nonce, PENDING_TTL_S)],
      emailValue: (c.form.get("email") ?? "").slice(0, 320),
      emailProblem: BAD_ADDRESS,
    });
  }
  if (!(await allowed(env.RL_GW_SIGNIN, `signin:${clientIp(c.req)}`)))
    return tooManyPage(env);
  const now = nowOf(deps);
  // Drop any prior non-email (e.g. verified Google) flow so "Use email code"
  // from a Google picker cleanly replaces the prior flow row in D1 while
  // preserving resend cooldown on an in-flight email code flow.
  const prior = await loadFlow(env, c.req, now);
  if (prior && prior.method !== "email") await dropFlow(env, c.req);
  const flow = await startFlow(c, { method: "email", email }, now);
  const job = sendCode(env, {
    flowId: flow.id,
    email,
    clientName: c.r.client.clientName,
    redirectHost: new URL(c.r.redirectUri).host,
    now,
  });
  (deps.waitUntil ?? ((p) => void p.catch(() => {})))(job);
  return codePage(c, email, { setCookie: [flow.cookie] });
}

/** Applies the caps, then generates, stores and mails a code. Never throws. */
async function sendCode(
  env: Env,
  a: {
    flowId: string;
    email: string;
    clientName: string | null;
    redirectHost: string;
    now: number;
  },
): Promise<void> {
  try {
    const db = env.GATEWAY_DB;
    const ek = await emailKey(env.GATEWAY_TOKEN_KEY, a.email);
    const row = await db
      .prepare(
        "SELECT code_sent_at FROM hosted_flows WHERE id = ? AND email_key = ? AND expires_at > ?",
      )
      .bind(a.flowId, ek, a.now)
      .first<{ code_sent_at: number | null }>();
    if (!row) return;
    if (row.code_sent_at !== null && a.now - row.code_sent_at < RESEND_MS)
      return;
    const caps: Cap[] = [
      { key: `code:h:${ek}`, windowMs: HOUR, limit: CODE_PER_HOUR },
      { key: `code:d:${ek}`, windowMs: DAY, limit: CODE_PER_DAY },
      { key: "code:pool", windowMs: DAY, limit: CODE_POOL_PER_DAY },
    ];
    if (await bumpOver(db, caps, a.now)) return;
    const code = randomCode();
    const hash = await codeHash(env, a.flowId, code);
    const set = await db
      .prepare(
        "UPDATE hosted_flows SET code_hash = ?, code_attempts = 0, code_sent_at = ? WHERE id = ? AND email_key = ? RETURNING id",
      )
      .bind(hash, a.now, a.flowId, ek)
      .first();
    if (!set) return;
    await sendSigninCode(env, {
      to: a.email,
      code,
      clientName: a.clientName,
      redirectHost: a.redirectHost,
    });
  } catch {
    console.warn("sign-in code failed");
  }
}

async function codeHash(env: Env, flowId: string, code: string) {
  return mac(
    await deriveMacKey(env.GATEWAY_TOKEN_KEY, "signin-code"),
    `${flowId}:${code}`,
  );
}

async function emailVerify(c: Ctx): Promise<Response> {
  const { env, deps } = c;
  const now = nowOf(deps);
  const flow = await loadFlow(env, c.req, now);
  if (
    !flow ||
    flow.method !== "email" ||
    !flow.email_key ||
    !flow.email_sealed ||
    !safeEqual(carriedBinding(c.params), flow.params)
  )
    return dead(env);
  let email: string;
  try {
    email = await open(
      await importTokenKey(env.GATEWAY_TOKEN_KEY),
      flow.email_sealed,
      flowAad(flow.id),
    );
  } catch {
    return dead(env);
  }
  const db = env.GATEWAY_DB;
  const cap = await ipCap(c.req);
  if (await overCap(db, [cap], now)) return tooManyPage(env);

  const wrong = async (problem: string) => {
    await bump(db, [cap], now);
    return codePage(c, email, { problem, status: 400 });
  };
  const code = (c.form.get("code") ?? "").replace(/[\s-]/g, "");
  if (!/^\d{8}$/.test(code))
    return wrong("Enter the 8-digit code from the email.");
  const row = await db
    .prepare(
      "UPDATE hosted_flows SET code_attempts = code_attempts + 1 WHERE id = ? AND code_attempts < ? AND expires_at > ? AND code_hash IS NOT NULL AND code_sent_at > ? RETURNING code_hash",
    )
    .bind(flow.id, MAX_ATTEMPTS, now, now - CODE_TTL_MS)
    .first<{ code_hash: string }>();
  const given = await codeHash(env, flow.id, code);
  const same = safeEqual(row?.code_hash ?? DUMMY_HASH, given);
  if (!row || !same)
    return wrong(
      "That code did not match or has expired. Check it, or send a new code.",
    );
  // Single use: the code is spent as the flow becomes verified.
  const ok = await db
    .prepare(
      "UPDATE hosted_flows SET verified_at = ?, code_hash = NULL WHERE id = ? AND code_hash = ? RETURNING id",
    )
    .bind(now, flow.id, row.code_hash)
    .first();
  if (!ok) return wrong("That code did not match or has expired.");
  return pickerResponse(c, flow, email);
}

// --- The membership index ---------------------------------------------------------

interface DiscoveredWorkspace {
  workspace: WorkspaceInput;
  /** Sign-in methods the membership index reports for this install. */
  methods: ("google" | "email")[];
}

function toWorkspace(h: MemberHit): WorkspaceInput | null {
  if (
    !isInstallId(h.installId) ||
    typeof h.slug !== "string" ||
    !h.slug ||
    typeof h.appHost !== "string" ||
    !/^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$/i.test(h.appHost)
  )
    return null;
  return {
    id: `hosted:${h.installId}`,
    kind: "hosted",
    slug: h.slug,
    origin: `https://${h.appHost}`,
    installId: h.installId,
  };
}

/**
 * All active workspaces the membership index lists for this address, regardless
 * of sign-in method (preflight checks admission per workspace so mismatched
 * methods render with a clear reason and recovery CTA rather than disappearing).
 * Null when the index cannot be read.
 */
async function lookupWorkspaces(
  env: Env,
  email: string,
): Promise<DiscoveredWorkspace[] | null> {
  try {
    const hash = env.MEMBER_HASH
      ? await env.MEMBER_HASH.hashEmail(email)
      : env.MEMBER_HASH_KEY
        ? await memberHash1(env.MEMBER_HASH_KEY, email)
        : null;
    if (!hash) return null;
    const hits = await (env.MEMBERS as NonNullable<Env["MEMBERS"]>).lookup(
      hash,
    );
    if (!Array.isArray(hits)) return null;
    const seen = new Set<string>();
    const out: DiscoveredWorkspace[] = [];
    for (const h of hits) {
      if (!h) continue;
      const w = toWorkspace(h);
      if (!w || seen.has(w.id)) continue;
      seen.add(w.id);
      const methods = Array.isArray(h.methods)
        ? h.methods.filter(
            (m): m is "google" | "email" => m === "google" || m === "email",
          )
        : [];
      out.push({ workspace: w, methods });
    }
    return out
      .sort((a, b) => a.workspace.slug.localeCompare(b.workspace.slug))
      .slice(0, MAX_WS);
  } catch {
    return null;
  }
}

function mapPreflightRefusal(
  pf: Extract<PreflightResult, { status: "refused" }>,
  method: "google" | "email",
  hitMethods: readonly ("google" | "email")[],
): PickerRefusal {
  const wsMethods = pf.authProviders.length > 0 ? pf.authProviders : hitMethods;
  switch (pf.reason) {
    case "policy:tenant":
      return { kind: "tenant", domains: pf.authDomains };
    case "policy:identity_conflict":
      return { kind: "identity_conflict" };
    case "policy:needs_code":
      return { kind: "needs_code" };
    case "policy:method_not_offered":
      if (method === "google" && wsMethods.includes("email"))
        return { kind: "needs_code" };
      if (method === "email" && wsMethods.includes("google"))
        return { kind: "google_required" };
      return { kind: "no_access" };
    case "unavailable":
      return { kind: "unavailable" };
    case "cannot_connect":
      return { kind: "cannot_connect" };
    case "policy:invite_expired":
      return { kind: "invite_expired" };
    case "policy:outsider_off":
      return { kind: "outsider_off" };
    // Covers policy:no_access and any unrecognized refusal reasons.
    default:
      return { kind: "no_access" };
  }
}

const unreadable = (env: Env) =>
  errorPage(
    env,
    503,
    "We could not find your workspaces",
    "Looking up your workspaces failed. Start connecting again from Claude in a moment.",
  );

/** The picker for a verified flow (and a custom-domain error shown inside it). */
export async function pickerResponse(
  c: Ctx,
  flow: FlowRow,
  email: string,
  o: { status?: number; workspaceUrl?: string; problem?: UrlProblem } = {},
): Promise<Response> {
  const { env } = c;
  const found = await lookupWorkspaces(env, email);
  if (!found) return unreadable(env);
  const method = flow.method as "google" | "email";
  const preflight = await preflightWorkspaces(
    env,
    found.map((d) => d.workspace.installId as string),
    {
      email,
      method,
      sub: method === "google" ? flow.google_sub : null,
      hd: method === "google" ? flow.google_hd : null,
    },
    c.deps,
  );
  const eligible: PickerWorkspace[] = [];
  const ineligible: PickerWorkspace[] = [];
  for (const d of found) {
    const w = d.workspace;
    const pf = preflight.get(w.installId as string);
    if (pf?.status === "ok") {
      eligible.push({
        id: w.id,
        name: w.slug,
        host: new URL(w.origin).host,
        origin: w.origin,
      });
      continue;
    }
    if (pf?.status === "refused" && pf.reason === "not_member") {
      // Stale membership index row: omit completely so removed workspaces never appear.
      continue;
    }
    const refusal: PickerRefusal =
      pf?.status === "refused"
        ? mapPreflightRefusal(pf, method, d.methods)
        : { kind: "unavailable" };
    ineligible.push({
      id: w.id,
      name: w.slug,
      host: new URL(w.origin).host,
      origin: w.origin,
      refusal,
    });
  }
  const f = await freshCsrf(env, c.params);
  const multi =
    eligible.length >= 2 || (eligible.length === 1 && ineligible.length >= 1);
  return htmlPage(
    c.r,
    renderPicker({
      gatewayHost: gatewayHost(env),
      client: clientView(c.r),
      hidden: carried(c.params),
      csrf: f.csrf,
      email,
      method,
      emailOffered: offered(env).email,
      workspaces: [...eligible, ...ineligible],
      signupUrl: signupUrl(env),
      workspaceUrl: o.workspaceUrl,
      problem: o.problem,
    }),
    { status: o.status, setCookie: [f.cookie], script: multi },
  );
}

// --- Approve ---------------------------------------------------------------------

export interface HostedChoice {
  flow: FlowRow;
  email: string;
  workspaces: WorkspaceInput[];
  defaultWorkspaceId: string | null;
  proof: HostedProof;
}

/**
 * What the person picked, checked again: a verified flow of this browser for
 * this exact request, and every submitted workspace id verified against the
 * index as it reads now AND re-checked via admission preflight (an id from the
 * form is never trusted on its own, and missing/stale ids reject with a fresh
 * picker rather than silently narrowing the grant). `needSelection` is approve;
 * the custom-domain step allows none when zero ids are submitted.
 */
export async function verifiedChoice(
  c: Ctx,
  needSelection: boolean,
): Promise<
  { ok: true; choice: HostedChoice } | { ok: false; response: Response }
> {
  const { env } = c;
  const now = nowOf(c.deps);
  const flow = await loadFlow(env, c.req, now);
  if (
    !flow ||
    !flow.verified_at ||
    !flow.method ||
    !flow.email_sealed ||
    !safeEqual(carriedBinding(c.params), flow.params)
  )
    return { ok: false, response: dead(env) };
  let email: string;
  try {
    email = await open(
      await importTokenKey(env.GATEWAY_TOKEN_KEY),
      flow.email_sealed,
      flowAad(flow.id),
    );
  } catch {
    return { ok: false, response: dead(env) };
  }
  const found = await lookupWorkspaces(env, email);
  if (!found) return { ok: false, response: unreadable(env) };
  const sent = c.form.getAll("ws");
  if (sent.length > MAX_WS || sent.some((v) => !WS_ID.test(v)))
    return { ok: false, response: dead(env) };
  const pick = new Set(sent);
  const workspaces = found
    .filter((d) => pick.has(d.workspace.id))
    .map((d) => d.workspace);
  if (pick.size > 0 && workspaces.length !== pick.size) {
    return {
      ok: false,
      response: await pickerResponse(c, flow, email, { status: 400 }),
    };
  }
  const fail = (message: string) => ({
    ok: false as const,
    response: errorPage(env, 400, "Choose a workspace", message),
  });
  if (needSelection && workspaces.length === 0)
    return fail("Select at least one workspace, then try again.");
  let defaultWorkspaceId: string | null = null;
  if (workspaces.length > 0) {
    const d = c.form.get("default");
    defaultWorkspaceId =
      d ??
      (workspaces.length === 1 ? (workspaces[0] as WorkspaceInput).id : null);
    if (
      !defaultWorkspaceId ||
      !workspaces.some((w) => w.id === defaultWorkspaceId)
    )
      return fail(
        "Choose one of the selected workspaces as the default, then try again.",
      );
  }
  const proof: HostedProof = {
    method: flow.method,
    sub: flow.method === "google" ? flow.google_sub : null,
    hd: flow.method === "google" ? flow.google_hd : null,
  };
  if (workspaces.length > 0) {
    const pf = await preflightWorkspaces(
      env,
      workspaces.map((w) => w.installId as string),
      { email, ...proof },
      c.deps,
    );
    const allOk = workspaces.every(
      (w) => pf.get(w.installId as string)?.status === "ok",
    );
    if (!allOk) {
      return {
        ok: false,
        response: await pickerResponse(c, flow, email, { status: 400 }),
      };
    }
  }
  return {
    ok: true,
    choice: {
      flow,
      email,
      workspaces,
      defaultWorkspaceId,
      proof,
    },
  };
}

/** Spends the flow: true for exactly one caller. */
export async function consumeFlow(env: Env, id: string): Promise<boolean> {
  const row = await env.GATEWAY_DB.prepare(
    "DELETE FROM hosted_flows WHERE id = ? AND verified_at IS NOT NULL RETURNING id",
  )
    .bind(id)
    .first();
  return row !== null;
}

async function hostedApprove(c: Ctx): Promise<Response> {
  const { env } = c;
  const v = await verifiedChoice(c, true);
  if (!v.ok) return v.response;
  const ch = v.choice;
  if (!(await consumeFlow(env, ch.flow.id))) return dead(env);
  const userId = await upsertGatewayUser(
    env.GATEWAY_DB,
    env.GATEWAY_TOKEN_KEY,
    ch.email,
    nowOf(c.deps),
  );
  const to = await completeAuthorization(env, c.r, {
    userId,
    workspaces: ch.workspaces,
    defaultWorkspaceId: ch.defaultWorkspaceId as string,
    hosted: ch.proof,
  });
  return redirect(to, 303, [cookie(CSRF_COOKIE, "", 0), clearSignin()]);
}
