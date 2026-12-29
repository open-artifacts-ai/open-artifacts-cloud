import {
  type ApiRouteId,
  type BrowserRouteId,
  isApiRoute,
  PROTOCOL_ROUTES,
  ROUTES,
} from "@oa/provisioning-contract";
import { authenticate } from "./auth/authenticate.js";
import { checkCsrf, checkOrigin } from "./auth/csrf.js";
import {
  handleOAuth,
  isOAuthPath,
  oauthPrincipal,
} from "./auth/oauth/index.js";
import { STAGING_API_HOST } from "./auth/oidc.js";
import { browserRoute, type SigninDeps } from "./auth/signin.js";
import { isExtraProviderEnabled } from "./auth/signup-providers.js";
import { signupPrincipal } from "./auth/signup-session.js";
import {
  type SignupSigninDeps,
  signupAuthRoute,
} from "./auth/signup-signin.js";
import { LazyBody, readJsonBody } from "./body.js";
import type { Env } from "./env.js";
import {
  ApiError,
  errorResponse,
  methodNotAllowed,
  NotImplemented,
  notImplemented,
} from "./errors.js";
import { paidMultiWorkspaceEnabled } from "./facts.js";
import { browserHeaders } from "./headers.js";
import { type HostKind, hostKind } from "./hosts.js";
import { limit, limitRoute } from "./limits.js";
import { handleMcp } from "./mcp/index.js";
import { isRefusal } from "./principal.js";
import { refuse } from "./refuse.js";
import { BETA_PATH_RE, betaApi } from "./routes/beta.js";
import { BUSINESS_PATH_RE, businessApi } from "./routes/business.js";
import { CLAIM_FREE_PATH, freeClaim } from "./routes/claim-free.js";
import {
  CUSTOM_DOMAIN_API_PATH_RE,
  CUSTOM_DOMAIN_PATH_RE,
  setCustomDomain,
} from "./routes/custom-domain.js";
import { bodyKeys, invokeRoute } from "./routes/invoke.js";
import {
  MIGRATE_TOPOLOGY_PATH_RE,
  migrateTopology,
} from "./routes/migrate-topology.js";
import {
  OBSERVABILITY_PATH_RE,
  observabilityApi,
} from "./routes/observability.js";
import { UNSUBSCRIBE_PATH, unsubscribe } from "./routes/optouts.js";
import { REFERRAL_PATH_RE, referralApi } from "./routes/referrals.js";
import {
  REVOKE_SELFTEST_TOKENS_PATH_RE,
  revokeSelftestTokens,
} from "./routes/revoke-selftest-tokens.js";
import { SET_TIER_PATH_RE, setTier } from "./routes/set-tier.js";
import { sharingHome, stores } from "./routes/sharing-home.js";
import { fixtureRoute } from "./routes/staging-fixtures.js";
import { monitorExpiry } from "./routes/staging-install-ttl.js";
import {
  mintStagingTestSignup,
  redeemStagingTestHandoff,
  STAGING_TEST_HANDOFF_PATH,
  STAGING_TEST_SIGNUP_PATH,
} from "./routes/staging-test-signup.js";
import { matchRoute } from "./routes/table.js";
import { ipKeyOf } from "./services/counters.js";
import { submitContact } from "./signup/contact.js";
import {
  PAID_CHECKOUT_PATH,
  PAID_INTENT_PATH_RE,
  paidCheckoutRoute,
  paidIntentStatusRoute,
  SIGNUP_CSP,
  signupConfig,
  signupStatic,
  signupStatus,
} from "./signup/index.js";
import {
  INVITE_PATH_RE,
  inviteLanding,
  validateInvitePublic,
} from "./signup/invite-landing.js";
import { sharingAsset } from "./signup/sharing.js";
import { joinWaitlist } from "./signup/waitlist.js";
import { signupWorkspacesResponse } from "./signup/workspaces.js";

// The HTTP adapter (design v7 4.2 check order): host policy -> pre-authn IP
// limit -> Origin (browser writes) -> authn -> CSRF -> invokeRoute.

// The raw address (Cloudflare sets it on every edge request); rate keys use
// ipKeyOf (IPv6 by /64, 4.7). A request without a parseable one is refused,
// so no two callers ever share an "unknown" bucket.
const clientIp = (req: Request) => req.headers.get("cf-connecting-ip") ?? "";

const notFound = () => errorResponse("not_found");

/** Any throw becomes the 3.5 envelope, never an uncaught Worker 500. */
async function guard(f: () => Promise<Response>): Promise<Response> {
  try {
    return await f();
  } catch (e) {
    if (e instanceof ApiError)
      return errorResponse(e.code, e.message, e.details);
    if (e instanceof NotImplemented) return notImplemented();
    return errorResponse("internal");
  }
}

/** `signin`: the sign-in routes' clock and seams (tests only). */
export async function handle(
  req: Request,
  env: Env,
  ctx: ExecutionContext,
  signin: Partial<SigninDeps & SignupSigninDeps> = {},
): Promise<Response> {
  const url = new URL(req.url);
  const host = hostKind(url.hostname, env);
  if (!host) return notFound();
  if (host === "api") return route(req, env, ctx, "api", url, signin);
  if (host === "signup")
    return browserHeaders(await route(req, env, ctx, "signup", url, signin), {
      csp: SIGNUP_CSP,
      // The unsubscribe and invite landing pages carry their own CSP.
      ownCsp:
        url.pathname === UNSUBSCRIBE_PATH ||
        (req.method === "GET" && INVITE_PATH_RE.test(url.pathname)),
    });
  // Every admin-host response, SPA and errors alike, carries the 4.5
  // browser-host headers; the consent page keeps its own CSP (9A.3.2).
  return browserHeaders(await route(req, env, ctx, "admin", url, signin), {
    ownCsp: url.pathname === "/oauth/authorize",
  });
}

async function route(
  req: Request,
  env: Env,
  ctx: ExecutionContext,
  host: HostKind,
  url: URL,
  signin: Partial<SigninDeps & SignupSigninDeps>,
): Promise<Response> {
  // Host policy first: browser hosts refuse Authorization; api.<app> ignores
  // Cookie (4.5).
  if (host !== "api" && req.headers.has("authorization"))
    return refuse(env, "auth", "unauthenticated", req);

  const ipKey = ipKeyOf(clientIp(req));
  if (ipKey === "unknown") return refuse(env, "pre", "forbidden", req);
  const pre = await limit(env, "pre_ip", ipKey);
  if (pre) return refuse(env, "pre", pre.code, req);

  // Protocol routes: method, path and host from PROTOCOL_ROUTES (9A.3.1).
  // Their own checks (the consent POST's Sec-Fetch-Site, 4.5) replace Origin.
  const path = url.pathname;
  if (path === "/v1/staging-install-ttl")
    return guard(() => monitorExpiry(req, env));
  if (path === "/v1/staging-fixtures") {
    if (
      env.OA_ENV !== "staging" ||
      host !== "api" ||
      url.origin !== "https://" + STAGING_API_HOST
    )
      return notFound();
    if (req.method !== "POST") return methodNotAllowed("POST");
    return guard(async () => {
      const p = await authenticate(req, env, host);
      if (isRefusal(p)) return refuse(env, "auth", p.code, req);
      if (p.kind !== "oidc" || p.oidcWorkflow !== "redline" || !p.fixtureRun)
        return refuse(env, "auth", "forbidden", req);
      const r = await limitRoute(env, "write", p, "staging-fixtures");
      if (r) throw new ApiError(r.code);
      const body = await fixtureRoute(
        {
          env,
          ctx,
          principal: p,
          surface: {
            kind: "http",
            client: {
              ip: clientIp(req),
              host: url.hostname,
              origin: url.origin,
            },
          },
        },
        await readJsonBody(req),
      );
      return Response.json(body, { headers: { "cache-control": "no-store" } });
    });
  }
  const proto = PROTOCOL_ROUTES.filter((r) => r.path === path);
  if (proto.length > 0) {
    const here = proto.filter((r) => r.host === host);
    if (here.length === 0) return notFound();
    if (!here.some((r) => r.method === req.method))
      return methodNotAllowed(here.map((r) => r.method).join(", "));
    return guard(() =>
      path === "/mcp"
        ? handleMcp(req, env, ctx, { oauthPrincipal })
        : handleOAuth(req, env, ctx),
    );
  }
  if (isOAuthPath(path)) return notFound();

  // The public unsubscribe page (#2652): a mail client's one-click POST has no
  // Origin to check, and the page sets no cookie and reads none.
  if (host === "signup" && path === UNSUBSCRIBE_PATH)
    return unsubscribe(req, env, ipKey);

  if (host === "signup" && path === "/sharing/home")
    return guard(() => sharingHome(req, env, Date.now()));

  // Apple form_post OAuth callback arrives cross-site from appleid.apple.com;
  // it is protected by the signed SameSite flow cookie + state check and fails
  // closed (404) unless Apple signup is explicitly enabled and configured.
  if (
    host === "signup" &&
    req.method === "POST" &&
    path === "/auth/callback/apple"
  ) {
    if (!isExtraProviderEnabled(env, "apple")) return notFound();
    const auth = signupAuthRoute(req, env, path, signin);
    return auth ? guard(() => auth) : notFound();
  }

  // Staging-only single-use signup handoff (#1176): strictly staging + signup
  // host; hard fail-closed (404) in prod and on any other host.
  if (path === STAGING_TEST_HANDOFF_PATH) {
    if (env.OA_ENV !== "staging" || host !== "signup") return notFound();
    if (req.method !== "GET") return methodNotAllowed("GET");
    return guard(() =>
      redeemStagingTestHandoff(req, env, clientIp(req), signin.now?.()),
    );
  }

  // Staging-only QA helper (#1176): mint a single-use signup handoff URL.
  // Evaluated before generic Origin so wrong env, wrong host, and missing/
  // expired/revoked/non-admin sessions fail closed with 404 while retaining
  // pre_ip limit, real admin Origin/CSRF checks, and the write limit.
  if (path === STAGING_TEST_SIGNUP_PATH) {
    if (env.OA_ENV !== "staging" || host !== "admin") return notFound();
    return stagingTestSignupRoute(req, env, clientIp(req), signin.now?.());
  }

  // Browser writes: Origin before authn (4.2).
  if (host === "admin" || host === "signup") {
    const o = checkOrigin(req, env, host);
    if (o) return refuse(env, "csrf", o.code, req);
  }

  // The sign-up host: its page, its sign-in and two small reads, then the
  // three contract routes in SIGNUP_ROUTES (no admin SPA, no other route).
  if (host === "signup") {
    // Invite landing (/i/:code or /invite/:code, #862 slice 2): a public
    // server-rendered page, before signupStatic so its own CSP applies.
    if (req.method === "GET") {
      const inv = INVITE_PATH_RE.exec(path);
      if (inv) return guard(() => inviteLanding(env, inv[1] as string));
    }
    // Public invite validation (#862 slice 2): pre_ip already charged above.
    const VALIDATE_RE =
      /^\/api\/v1\/referrals\/validate\/([A-Za-z0-9][A-Za-z0-9_-]{1,80})$/;
    if (req.method === "GET") {
      const vm = VALIDATE_RE.exec(path);
      if (vm) return guard(() => validateInvitePublic(env, vm[1] as string));
    }
    if (
      ["/sharing", "/sharing.js", "/sharing.css"].includes(path) &&
      (req.method === "GET" || req.method === "HEAD")
    ) {
      return guard(async () =>
        (await stores(env, [])) ? sharingAsset(path) : notFound(),
      );
    }
    const page = signupStatic(req, path);
    if (page) return page;
    if (req.method === "GET" && path === "/api/v1/config")
      return guard(() => signupConfig(env));
    const auth = signupAuthRoute(req, env, path, signin);
    if (auth) return guard(() => auth);
    if (req.method === "GET" && path === "/api/v1/signup") {
      const p = await signupPrincipal(req, env, Date.now());
      if (isRefusal(p)) return refuse(env, "auth", p.code, req);
      const r = await limitRoute(env, "read", p, "signup");
      if (r) return refuse(env, "auth", r.code, req);
      return guard(() =>
        signupStatus(env, p, url.searchParams.get("installId")),
      );
    }
    if (req.method === "GET" && path === "/api/v1/signup/workspaces") {
      if (env.SIGNUP_WORKSPACE_CHOOSER !== "1") return notFound();
      const p = await signupPrincipal(req, env, Date.now());
      if (isRefusal(p)) return refuse(env, "auth", p.code, req);
      const r = await limitRoute(env, "read", p, "signup_workspaces");
      if (r) return refuse(env, "auth", r.code, req);
      return guard(() =>
        signupWorkspacesResponse(env, p, req.headers.get("x-oa-invite-code")),
      );
    }
    if (path === PAID_CHECKOUT_PATH) {
      if (
        env.SIGNUP_WORKSPACE_CHOOSER !== "1" ||
        !(await paidMultiWorkspaceEnabled(env))
      )
        return notFound();
      if (req.method !== "POST") return methodNotAllowed("POST");
      return guard(() =>
        paidCheckoutRoute(req, env, clientIp(req), url.hostname, Date.now()),
      );
    }
    const paidIntentMatch = PAID_INTENT_PATH_RE.exec(path);
    if (paidIntentMatch) {
      if (req.method !== "GET") return methodNotAllowed("GET");
      return guard(() =>
        paidIntentStatusRoute(
          req,
          env,
          paidIntentMatch[1] as string,
          Date.now(),
        ),
      );
    }
    if (path === "/api/v1/contact") {
      if (req.method !== "POST") return methodNotAllowed("POST");
      return guard(() => submitContact(req, env, clientIp(req), Date.now()));
    }
    if (path === "/api/v1/signup/waitlist") {
      if (req.method !== "POST") return methodNotAllowed("POST");
      return guard(() => joinWaitlist(req, env, Date.now()));
    }
  }

  if (host === "admin" && path === CLAIM_FREE_PATH) {
    if (req.method !== "POST") return methodNotAllowed("POST");
    return claimFreeRoute(req, env, clientIp(req));
  }

  const refPath = host === "admin" ? REFERRAL_PATH_RE.exec(path) : null;
  if (refPath) return referralRoute(req, env, clientIp(req), refPath[1] ?? "");

  const betaPath = host === "admin" ? BETA_PATH_RE.exec(path) : null;
  if (betaPath)
    return betaRoute(req, env, clientIp(req), betaPath[1] ?? "", url);
  const bizPath = host === "admin" ? BUSINESS_PATH_RE.exec(path) : null;
  if (bizPath)
    return betaRoute(
      req,
      env,
      clientIp(req),
      bizPath[1] ?? "",
      url,
      businessApi,
    );

  const obsPath = host === "admin" ? OBSERVABILITY_PATH_RE.exec(path) : null;
  if (obsPath) {
    const sub = obsPath[2] ?? "";
    const wantMethod = sub === "telemetry" ? "GET" : "POST";
    if (req.method !== wantMethod) return methodNotAllowed(wantMethod);
    return observabilityRoute(req, env, clientIp(req), obsPath[1] ?? "", sub);
  }

  const tierPath = host === "admin" ? SET_TIER_PATH_RE.exec(path) : null;
  const topologyPath =
    host === "admin" ? MIGRATE_TOPOLOGY_PATH_RE.exec(path) : null;
  const revokeSelftestPath =
    host === "admin" ? REVOKE_SELFTEST_TOKENS_PATH_RE.exec(path) : null;
  const customDomainPath =
    host === "admin"
      ? CUSTOM_DOMAIN_PATH_RE.exec(path)
      : host === "api"
        ? CUSTOM_DOMAIN_API_PATH_RE.exec(path)
        : null;
  if (tierPath || topologyPath || revokeSelftestPath || customDomainPath) {
    if (customDomainPath && env.CUSTOM_DOMAINS_DEPLOY !== "on")
      return notFound();
    if (req.method !== "POST") return methodNotAllowed("POST");
    return operatorRoute(
      req,
      env,
      clientIp(req),
      tierPath?.[1] ??
        topologyPath?.[1] ??
        revokeSelftestPath?.[1] ??
        customDomainPath?.[1],
      topologyPath
        ? "topology"
        : revokeSelftestPath
          ? "revoke_selftest"
          : customDomainPath
            ? "custom_domain"
            : "tier",
      host,
    );
  }

  const m = matchRoute(host, req.method, path);
  if (m)
    return isApiRoute(m.route)
      ? apiRoute(req, env, ctx, host, m.route, m.params, url)
      : guard(() => browserRoute(req, env, m.route as BrowserRouteId, signin));
  if (
    host === "admin" &&
    !path.startsWith("/api/") &&
    !path.startsWith("/v1/") &&
    !path.startsWith("/auth/")
  )
    return guard(() => env.ASSETS.fetch(req));
  return notFound();
}

async function apiRoute(
  req: Request,
  env: Env,
  ctx: ExecutionContext,
  host: HostKind,
  route: ApiRouteId,
  params: Record<string, string>,
  url: URL,
): Promise<Response> {
  const p = await authenticate(req, env, host);
  if (isRefusal(p)) return refuse(env, "auth", p.code, req);
  if (host === "admin" || host === "signup") {
    const c = checkCsrf(req, env, p);
    if (c) return refuse(env, "csrf", c.code, req);
  }
  return guard(async () => {
    // Writes with a body: application/json, 16 KiB, then JSON (3.1), read
    // by invokeRoute after the rate limit and authz (4.2).
    const def = ROUTES[route];
    const body =
      def.method !== "GET" && bodyKeys(def).size > 0
        ? new LazyBody(() => readJsonBody(req))
        : undefined;
    const r = await invokeRoute(
      env,
      ctx,
      p,
      route,
      { params, query: Object.fromEntries(url.searchParams), body },
      {
        kind: "http",
        client: {
          ip: clientIp(req),
          host: url.hostname,
          origin: url.origin,
          inviteCode: req.headers.get("x-oa-invite-code") || undefined,
        },
      },
    );
    return new Response(r.body === null ? null : JSON.stringify(r.body), {
      status: r.status,
      headers: {
        "content-type": "application/json",
        "cache-control": "no-store",
        ...r.headers,
      },
    });
  });
}

/**
 * Operator-only: free a kept sign-up claim (#52). Admin host, so Origin was
 * checked; authn, CSRF and the write limit run here like apiRoute, and
 * freeClaim admits an admin session only.
 */
async function claimFreeRoute(
  req: Request,
  env: Env,
  ip: string,
): Promise<Response> {
  const p = await authenticate(req, env, "admin");
  if (isRefusal(p)) return refuse(env, "auth", p.code, req);
  const c = checkCsrf(req, env, p);
  if (c) return refuse(env, "csrf", c.code, req);
  return guard(async () => {
    const rl = await limit(env, "write", p.rateKey);
    if (rl) throw new ApiError(rl.code);
    const r = await freeClaim(env, p, await readJsonBody(req), ip);
    return new Response(JSON.stringify(r.body), {
      status: r.status,
      headers: {
        "content-type": "application/json",
        "cache-control": "no-store",
      },
    });
  });
}

/**
 * Staging-only QA helper (#1176): mint a single-use signup handoff URL on
 * admin.open-artifacts-staging.app. Authenticates first so missing, expired,
 * revoked, or non-admin sessions fail closed with 404, then enforces POST,
 * real admin Origin/CSRF checks, and the write limit.
 */
async function stagingTestSignupRoute(
  req: Request,
  env: Env,
  ip: string,
  now?: number,
): Promise<Response> {
  const p = await authenticate(req, env, "admin", now);
  if (isRefusal(p) || p.kind !== "admin") return notFound();
  if (req.method !== "POST") return methodNotAllowed("POST");
  const o = checkOrigin(req, env, "admin");
  if (o) return refuse(env, "csrf", o.code, req);
  const c = checkCsrf(req, env, p);
  if (c) return refuse(env, "csrf", c.code, req);
  return guard(async () => {
    const rl = await limit(env, "write", p.rateKey);
    if (rl) throw new ApiError(rl.code);
    const r = await mintStagingTestSignup(
      env,
      p,
      await readJsonBody(req),
      ip,
      now,
    );
    return new Response(JSON.stringify(r.body), {
      status: r.status,
      headers: {
        "content-type": "application/json",
        "cache-control": "no-store",
      },
    });
  });
}

/**
 * The private beta's admin API (#2096). Admin host, so Origin was checked;
 * authn, CSRF and the read or write limit run here like claimFreeRoute, and
 * betaApi admits an admin session only.
 */
async function betaRoute(
  req: Request,
  env: Env,
  ip: string,
  sub: string,
  url: URL,
  api: typeof betaApi = betaApi,
): Promise<Response> {
  const p = await authenticate(req, env, "admin");
  if (isRefusal(p)) return refuse(env, "auth", p.code, req);
  const c = checkCsrf(req, env, p);
  if (c) return refuse(env, "csrf", c.code, req);
  return guard(async () => {
    const read = req.method === "GET";
    const rl = await limit(env, read ? "read" : "write", p.rateKey);
    if (rl) throw new ApiError(rl.code);
    const r = await api(
      env,
      p,
      { method: req.method, sub, url, body: () => readJsonBody(req) },
      ip,
    );
    return new Response(JSON.stringify(r.body), {
      status: r.status,
      headers: {
        "content-type": "application/json",
        "cache-control": "no-store",
      },
    });
  });
}

/**
 * Referral invites (#862): the owner's invite management API. Admin host, so
 * Origin was checked; authn, CSRF and the read or write limit run here.
 * REFERRAL_INVITES must be "1"; else referralApi answers 404 (fail closed).
 */
async function referralRoute(
  req: Request,
  env: Env,
  _ip: string,
  sub: string,
): Promise<Response> {
  const p = await authenticate(req, env, "admin");
  if (isRefusal(p)) return refuse(env, "auth", p.code, req);
  const c = checkCsrf(req, env, p);
  if (c) return refuse(env, "csrf", c.code, req);
  return guard(async () => {
    const read = req.method === "GET";
    const rl = await limit(env, read ? "read" : "write", p.rateKey);
    if (rl) throw new ApiError(rl.code);
    const r = await referralApi(env, p, {
      method: req.method,
      sub,
      body: () => readJsonBody(req),
    });
    return new Response(JSON.stringify(r.body), {
      status: r.status,
      headers: {
        "content-type": "application/json",
        "cache-control": "no-store",
      },
    });
  });
}

/**
 * Operator observability, live Refresh, broker check, and consent-based
 * "View as user" routes on the admin host (cloud #1132).
 */
async function observabilityRoute(
  req: Request,
  env: Env,
  ip: string,
  installId: string,
  sub: string,
): Promise<Response> {
  const p = await authenticate(req, env, "admin");
  if (isRefusal(p)) return refuse(env, "auth", p.code, req);
  const c = checkCsrf(req, env, p);
  if (c) return refuse(env, "csrf", c.code, req);
  return guard(async () => {
    const read = req.method === "GET";
    const rl = await limit(env, read ? "read" : "write", p.rateKey);
    if (rl) throw new ApiError(rl.code);
    const r = await observabilityApi(
      env,
      p,
      {
        method: req.method,
        installId,
        sub,
        body: () => readJsonBody(req),
      },
      ip,
    );
    return new Response(JSON.stringify(r.body), {
      status: r.status,
      headers: {
        "content-type": "application/json",
        "cache-control": "no-store",
        ...r.headers,
      },
    });
  });
}

/**
 * Operator-only: set an install's billing tier (#66). Admin host, so Origin
 * was checked; authn, CSRF and the write limit run here like apiRoute, and
 * setTier admits an admin session only on this surface (bearers never
 * authenticate on the admin host).
 */
async function operatorRoute(
  req: Request,
  env: Env,
  ip: string,
  installId: string | undefined,
  kind: "tier" | "topology" | "revoke_selftest" | "custom_domain",
  host: HostKind = "admin",
): Promise<Response> {
  const p = await authenticate(req, env, host);
  if (isRefusal(p)) return refuse(env, "auth", p.code, req);
  if (host === "admin") {
    const c = checkCsrf(req, env, p);
    if (c) return refuse(env, "csrf", c.code, req);
  }
  return guard(async () => {
    if (kind === "custom_domain") {
      const r = await setCustomDomain(
        env,
        p,
        installId,
        () => readJsonBody(req),
        { kind: "http", client: { ip, host: new URL(req.url).hostname } },
      );
      return Response.json(r.body, {
        status: r.status,
        headers: { "cache-control": "no-store", ...r.headers },
      });
    }
    if (kind === "topology") {
      const r = await migrateTopology(
        env,
        p,
        installId,
        () => readJsonBody(req),
        { kind: "http", client: { ip, host: new URL(req.url).hostname } },
      );
      return Response.json(r.body, {
        status: r.status,
        headers: { "cache-control": "no-store", ...r.headers },
      });
    }
    if (kind === "revoke_selftest") {
      const r = await revokeSelftestTokens(
        env,
        p,
        installId,
        () => readJsonBody(req),
        { kind: "http", client: { ip, host: new URL(req.url).hostname } },
      );
      return Response.json(r.body, {
        status: r.status,
        headers: { "cache-control": "no-store", ...r.headers },
      });
    }
    const rl = await limit(env, "write", p.rateKey);
    if (rl) throw new ApiError(rl.code);
    const r = await setTier(env, p, installId, await readJsonBody(req), {
      kind: "http",
      ip,
    });
    return new Response(JSON.stringify(r.body), {
      status: r.status,
      headers: {
        "content-type": "application/json",
        "cache-control": "no-store",
      },
    });
  });
}
