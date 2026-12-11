// What /oauth/authorize (authorize.ts) and the hosted sign-in (signin.ts)
// share: the cookies, the carried request and its CSRF token, error pages and
// redirects. No markup here; every page is built by consent.ts.

import { type ClientView, pageHeaders, renderError } from "./consent.js";
import { deriveMacKey, mac } from "./crypto.js";
import type { Env } from "./env.js";
import { type AuthorizeRequest, origin } from "./oauth.js";

export const AUTHORIZE_PATH = "/oauth/authorize";
export const CALLBACK_PATH = "/oauth/callback";

/** HttpOnly, Secure, host-only, SameSite=Lax: sent on the upstream's top-level redirect back. */
export const CSRF_COOKIE = "__Host-oagw_csrf";
export const FLOW_COOKIE = "__Host-oagw_flow";
/** The hosted sign-in's own cookie: <flow id>.<secret>. Never FLOW_COOKIE. */
export const SIGNIN_COOKIE = "__Host-oagw_signin";
/** How long a consent page, and a consent in flight, stays usable. */
export const PENDING_TTL_S = 600;

/** The authorize parameters the consent form carries back, in this order. */
export const CARRIED = [
  "response_type",
  "client_id",
  "redirect_uri",
  "code_challenge",
  "code_challenge_method",
  "state",
  "resource",
  "scope",
] as const;

export const NONCE = /^[A-Za-z0-9_-]{43}$/;

export const callbackUrl = (env: Env) => `${origin(env)}${CALLBACK_PATH}`;
export const gatewayHost = (env: Env) => new URL(origin(env)).host;

export function cookie(name: string, value: string, maxAge: number): string {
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

export function errorPage(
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

export const invalidRequestPage = (env: Env, message: string) =>
  errorPage(env, 400, "This connection request isn't valid", message);

export const redirect = (
  to: string,
  status: 302 | 303,
  setCookie: string[] = [],
) => {
  const h = new Headers({
    location: to,
    "cache-control": "no-store",
    "referrer-policy": "no-referrer",
  });
  for (const c of setCookie) h.append("set-cookie", c);
  return new Response(null, { status, headers: h });
};

/** RFC 6749 4.1.2.1 error back to the caller's (validated) redirect_uri. */
export function errorRedirect(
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

// --- CSRF and the carried request ----------------------------------------------

/** The request the CSRF token is bound to: every carried parameter. */
export const binding = (params: URLSearchParams) =>
  JSON.stringify(CARRIED.map((k) => params.get(k)));

export async function csrfToken(
  env: Env,
  nonce: string,
  params: URLSearchParams,
): Promise<string> {
  const key = await deriveMacKey(env.GATEWAY_TOKEN_KEY, "csrf");
  return mac(key, `${nonce}\n${binding(params)}`);
}

export function clientView(r: AuthorizeRequest): ClientView {
  return {
    name: r.client.clientName,
    redirectHost: new URL(r.redirectUri).host,
  };
}

/** The validated request's own parameters, to carry through the form. */
export function carried(params: URLSearchParams): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of CARRIED) {
    const v = params.get(k);
    if (v !== null) out[k] = v;
  }
  return out;
}

/** The carried parameters of a stored binding(), as a query. */
export function paramsFromBinding(stored: string): URLSearchParams | null {
  try {
    const list = JSON.parse(stored) as unknown;
    if (!Array.isArray(list) || list.length !== CARRIED.length) return null;
    const p = new URLSearchParams();
    CARRIED.forEach((k, i) => {
      const v = list[i];
      if (typeof v === "string") p.set(k, v);
    });
    return p;
  } catch {
    return null;
  }
}

/** form-action: this page, the caller's redirect_uri origin, the upstream sign-in (https). */
export function formAction(r: AuthorizeRequest): string[] {
  const o = new URL(r.redirectUri).origin;
  const src = ["'self'", "https:"];
  if (!o.startsWith("https:")) src.push(o);
  return src;
}
