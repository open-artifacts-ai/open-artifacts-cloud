// OAuth 2.1 authorization server for the gateway (cloud #849): discovery
// (RFC 8414, RFC 9728), dynamic client registration (RFC 7591), the token
// endpoint (authorization_code with PKCE S256 only, refresh_token rotation)
// and revocation (RFC 7009). /oauth/authorize is a typed contract here; its
// consent UI is Slice 2 (Design's DoR) and answers 501 until then.

import {
  importTokenKey,
  S256_CHALLENGE,
  safeEqual,
  sha256Hex,
  verifyPkceS256,
} from "./crypto.js";
import type { Env } from "./env.js";
import {
  allowed,
  clientIp,
  json,
  oauthError,
  readBody,
  tooMany,
} from "./http.js";
import {
  type AuthMethod,
  type Client,
  createClient,
  createGrant,
  getClient,
  issueCode,
  issueTokens,
  redeemCode,
  revokeToken,
  rotateRefresh,
  type TokenPair,
  type WorkspaceInput,
} from "./store.js";

export const MCP_PATH = "/mcp";
export const PRM_PATH = "/.well-known/oauth-protected-resource";
export const ASM_PATH = "/.well-known/oauth-authorization-server";

/** GATEWAY_ORIGIN, normalized (no trailing slash). */
export const origin = (env: Env) => env.GATEWAY_ORIGIN.replace(/\/+$/, "");
/** The protected resource's identifier (RFC 8707 / RFC 9728). */
export const resourceUrl = (env: Env) => `${origin(env)}${MCP_PATH}`;
/** Where the 401's WWW-Authenticate points (RFC 9728 section 3.1 path form). */
export const resourceMetadataUrl = (env: Env) =>
  `${origin(env)}${PRM_PATH}${MCP_PATH}`;

// --- Discovery ---------------------------------------------------------------

export function protectedResourceMetadata(env: Env): Response {
  return json(
    {
      resource: resourceUrl(env),
      authorization_servers: [origin(env)],
      bearer_methods_supported: ["header"],
      resource_name: "Open Artifacts",
    },
    200,
    { "access-control-allow-origin": "*" },
  );
}

export function authorizationServerMetadata(env: Env): Response {
  const o = origin(env);
  return json(
    {
      issuer: o,
      authorization_endpoint: `${o}/oauth/authorize`,
      token_endpoint: `${o}/oauth/token`,
      registration_endpoint: `${o}/oauth/register`,
      revocation_endpoint: `${o}/oauth/revoke`,
      response_types_supported: ["code"],
      response_modes_supported: ["query"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: AUTH_METHODS,
      revocation_endpoint_auth_methods_supported: AUTH_METHODS,
    },
    200,
    { "access-control-allow-origin": "*" },
  );
}

// --- Dynamic client registration (RFC 7591) ----------------------------------

const AUTH_METHODS: AuthMethod[] = [
  "none",
  "client_secret_post",
  "client_secret_basic",
];
const GRANT_TYPES = ["authorization_code", "refresh_token"];
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * A redirect URI a client may register: an absolute https URL, or http on a
 * loopback host (RFC 8252 native apps); never a fragment, userinfo, wildcard,
 * control character or any other scheme. Returns the reason it is refused.
 */
export function redirectUriProblem(uri: unknown): string | null {
  if (typeof uri !== "string" || uri.length === 0 || uri.length > 2048)
    return "must be a string of at most 2048 characters";
  // biome-ignore lint/suspicious/noControlCharactersInRegex: the point is to refuse them
  if (/[\u0000- \u007f\\*]/.test(uri))
    return "holds a space, control character, backslash or wildcard";
  let u: URL;
  try {
    u = new URL(uri);
  } catch {
    return "is not an absolute URL";
  }
  if (u.hash || uri.includes("#")) return "must not have a fragment";
  if (u.username || u.password) return "must not carry credentials";
  if (u.protocol === "https:") return u.hostname ? null : "has no host";
  if (u.protocol === "http:" && LOOPBACK.has(u.hostname)) return null;
  return "must be https, or http on a loopback host";
}

export async function register(req: Request, env: Env): Promise<Response> {
  if (!(await allowed(env.RL_GW_REGISTER, `register:${clientIp(req)}`)))
    return tooMany();
  if (!/^application\/json\b/i.test(req.headers.get("content-type") ?? ""))
    return oauthError(
      "invalid_client_metadata",
      "body must be application/json",
    );
  const raw = await readBody(req, 16 * 1024);
  if (raw === null)
    return oauthError("invalid_client_metadata", "body too large", 413);
  let m: Record<string, unknown>;
  try {
    m = JSON.parse(raw);
  } catch {
    return oauthError("invalid_client_metadata", "body is not JSON");
  }
  if (!m || typeof m !== "object" || Array.isArray(m))
    return oauthError("invalid_client_metadata", "body must be a JSON object");

  const uris = m.redirect_uris;
  if (!Array.isArray(uris) || uris.length === 0 || uris.length > 10)
    return oauthError(
      "invalid_redirect_uri",
      "redirect_uris must list 1 to 10 URIs",
    );
  for (const u of uris) {
    const p = redirectUriProblem(u);
    if (p) return oauthError("invalid_redirect_uri", `redirect_uri ${p}`);
  }

  const grantTypes = m.grant_types ?? ["authorization_code", "refresh_token"];
  if (
    !Array.isArray(grantTypes) ||
    !grantTypes.includes("authorization_code") ||
    !grantTypes.every((g) => typeof g === "string" && GRANT_TYPES.includes(g))
  )
    return oauthError(
      "invalid_client_metadata",
      "grant_types must include authorization_code and may add refresh_token only",
    );
  const responseTypes = m.response_types ?? ["code"];
  if (
    !Array.isArray(responseTypes) ||
    responseTypes.length !== 1 ||
    responseTypes[0] !== "code"
  )
    return oauthError(
      "invalid_client_metadata",
      'response_types must be ["code"]',
    );
  const authMethod = (m.token_endpoint_auth_method ??
    "client_secret_basic") as AuthMethod;
  if (!AUTH_METHODS.includes(authMethod))
    return oauthError(
      "invalid_client_metadata",
      `token_endpoint_auth_method must be one of ${AUTH_METHODS.join(", ")}`,
    );
  // PKCE is mandatory and S256 only; a client asking for anything else is refused.
  if (
    m.code_challenge_method !== undefined &&
    m.code_challenge_method !== "S256"
  )
    return oauthError("invalid_client_metadata", "only S256 PKCE is supported");
  const name = m.client_name;
  if (name !== undefined && (typeof name !== "string" || name.length > 200))
    return oauthError(
      "invalid_client_metadata",
      "client_name must be a string of at most 200 characters",
    );

  const c = await createClient(env.GATEWAY_DB, {
    redirectUris: uris as string[],
    grantTypes: [...new Set(grantTypes as string[])],
    authMethod,
    clientName: name as string | undefined,
  });
  return json(
    {
      client_id: c.clientId,
      client_id_issued_at: Math.floor(c.createdAt / 1000),
      ...(c.clientSecret
        ? { client_secret: c.clientSecret, client_secret_expires_at: 0 }
        : {}),
      redirect_uris: uris,
      grant_types: c.grantTypes,
      response_types: ["code"],
      token_endpoint_auth_method: authMethod,
      ...(name ? { client_name: name } : {}),
    },
    201,
  );
}

// --- Client authentication at /oauth/token and /oauth/revoke ------------------

type ClientAuth = { client: Client } | { error: Response };

const invalidClient = () =>
  oauthError("invalid_client", "client authentication failed", 401, {
    "www-authenticate": 'Basic realm="oauth"',
  });

async function authenticateClient(
  req: Request,
  form: URLSearchParams,
  env: Env,
): Promise<ClientAuth> {
  let id = form.get("client_id");
  let secret = form.get("client_secret");
  let method: AuthMethod = secret ? "client_secret_post" : "none";
  const basic = /^Basic\s+(.+)$/i.exec(req.headers.get("authorization") ?? "");
  if (basic) {
    if (secret)
      return {
        error: oauthError(
          "invalid_request",
          "one client authentication method only",
        ),
      };
    let decoded: string;
    try {
      decoded = atob(basic[1].trim());
    } catch {
      return { error: invalidClient() };
    }
    const i = decoded.indexOf(":");
    if (i < 0) return { error: invalidClient() };
    let bid: string;
    try {
      // RFC 6749 section 2.3.1: both halves are form-urlencoded.
      bid = decodeURIComponent(decoded.slice(0, i));
      secret = decodeURIComponent(decoded.slice(i + 1));
    } catch {
      return { error: invalidClient() }; // malformed percent-encoding
    }
    if (id && id !== bid) return { error: invalidClient() };
    id = bid;
    method = "client_secret_basic";
  }
  if (!id || id.length > 64) return { error: invalidClient() };
  const client = await getClient(env.GATEWAY_DB, id);
  if (!client || client.authMethod !== method)
    return { error: invalidClient() };
  if (method !== "none") {
    if (!secret || !client.secretHash) return { error: invalidClient() };
    if (!safeEqual(await sha256Hex(secret), client.secretHash))
      return { error: invalidClient() };
  }
  return { client };
}

async function readForm(req: Request): Promise<URLSearchParams | Response> {
  if (
    !/^application\/x-www-form-urlencoded\b/i.test(
      req.headers.get("content-type") ?? "",
    )
  )
    return oauthError(
      "invalid_request",
      "body must be application/x-www-form-urlencoded",
    );
  const raw = await readBody(req, 8 * 1024);
  if (raw === null) return oauthError("invalid_request", "body too large", 413);
  const form = new URLSearchParams(raw);
  // RFC 6749 section 3.2: parameters must not repeat.
  for (const k of new Set(form.keys()))
    if (form.getAll(k).length > 1)
      return oauthError("invalid_request", `${k} repeats`);
  return form;
}

/**
 * Rate limits /oauth/token and /oauth/revoke: first by caller IP, before any
 * client is authenticated (a form client_id is untrusted, so keying on it
 * would let a caller dodge the limit or spend another client's quota), then
 * by the authenticated client.
 */
const limitByIp = async (req: Request, env: Env) =>
  allowed(env.RL_GW_TOKEN, `token:ip:${clientIp(req)}`);
const limitByClient = async (client: Client, env: Env) =>
  allowed(env.RL_GW_TOKEN, `token:client:${client.clientId}`);

/** True when a client-supplied resource names this gateway's /mcp. */
const sameResource = (env: Env, r: string) =>
  r.replace(/\/+$/, "") === resourceUrl(env);

// --- Token endpoint ----------------------------------------------------------

export async function token(req: Request, env: Env): Promise<Response> {
  const form = await readForm(req);
  if (form instanceof Response) return form;
  if (!(await limitByIp(req, env))) return tooMany();
  const auth = await authenticateClient(req, form, env);
  if ("error" in auth) return auth.error;
  const { client } = auth;
  if (!(await limitByClient(client, env))) return tooMany();
  const resource = form.get("resource");
  if (resource !== null && !sameResource(env, resource))
    return oauthError("invalid_target", "resource is not this gateway's /mcp");

  const grantType = form.get("grant_type");
  if (
    (grantType === "authorization_code" || grantType === "refresh_token") &&
    !client.grantTypes.includes(grantType)
  )
    return oauthError(
      "unauthorized_client",
      `client is not registered for ${grantType}`,
    );
  if (grantType === "authorization_code") {
    const code = form.get("code");
    const verifier = form.get("code_verifier");
    const redirectUri = form.get("redirect_uri");
    if (!code || !redirectUri)
      return oauthError(
        "invalid_request",
        "code and redirect_uri are required",
      );
    if (!verifier)
      return oauthError("invalid_request", "code_verifier is required (PKCE)");
    // Spent here, before any check: a code that fails a check is gone.
    const c = await redeemCode(env.GATEWAY_DB, code);
    if (!c)
      return oauthError("invalid_grant", "code is invalid, expired or used");
    if (c.clientId !== client.clientId)
      return oauthError("invalid_grant", "code was issued to another client");
    if (c.redirectUri !== redirectUri)
      return oauthError("invalid_grant", "redirect_uri does not match");
    if (!(await verifyPkceS256(verifier, c.codeChallenge)))
      return oauthError("invalid_grant", "PKCE verification failed");
    const t = await issueTokens(env.GATEWAY_DB, c.grantId, client.clientId, {
      refresh: client.grantTypes.includes("refresh_token"),
    });
    return tokenResponse(t);
  }
  if (grantType === "refresh_token") {
    const rt = form.get("refresh_token");
    if (!rt) return oauthError("invalid_request", "refresh_token is required");
    const r = await rotateRefresh(env.GATEWAY_DB, rt, client.clientId);
    if (!r)
      return oauthError(
        "invalid_grant",
        "refresh_token is invalid, expired, revoked or used",
      );
    return tokenResponse(r.tokens);
  }
  return oauthError(
    "unsupported_grant_type",
    "authorization_code or refresh_token only",
  );
}

const tokenResponse = (t: TokenPair) =>
  json({
    access_token: t.accessToken,
    token_type: "Bearer",
    expires_in: t.expiresIn,
    ...(t.refreshToken ? { refresh_token: t.refreshToken } : {}),
  });

// --- Revocation (RFC 7009) ---------------------------------------------------

export async function revoke(req: Request, env: Env): Promise<Response> {
  const form = await readForm(req);
  if (form instanceof Response) return form;
  if (!(await limitByIp(req, env))) return tooMany();
  const auth = await authenticateClient(req, form, env);
  if ("error" in auth) return auth.error;
  if (!(await limitByClient(auth.client, env))) return tooMany();
  const t = form.get("token");
  if (!t) return oauthError("invalid_request", "token is required");
  const hint = form.get("token_type_hint");
  if (hint !== null && hint !== "access_token" && hint !== "refresh_token")
    return oauthError(
      "unsupported_token_type",
      "access_token or refresh_token only",
    );
  if (t.length <= 128)
    await revokeToken(env.GATEWAY_DB, t, auth.client.clientId);
  // 200 for an unknown token too, so revocation leaks nothing.
  return new Response(null, {
    status: 200,
    headers: { "cache-control": "no-store" },
  });
}

// --- Authorization endpoint: the Slice 2 contract ----------------------------

export interface AuthorizeRequest {
  client: Client;
  redirectUri: string;
  codeChallenge: string;
  state: string | null;
  resource: string | null;
  scope: string | null;
}

export type AuthorizeParse =
  | { ok: true; request: AuthorizeRequest }
  /** Never redirect: the client or redirect_uri cannot be trusted. */
  | { ok: false; response: Response };

/**
 * Validates an authorization request. A bad client_id or redirect_uri is a
 * 400 shown here (never a redirect to an unvalidated URI); any other problem
 * is an RFC 6749 error redirect to the registered redirect_uri.
 */
export async function parseAuthorizeRequest(
  url: URL,
  env: Env,
): Promise<AuthorizeParse> {
  const q = url.searchParams;
  for (const k of new Set(q.keys()))
    if (q.getAll(k).length > 1)
      return {
        ok: false,
        response: oauthError("invalid_request", `${k} repeats`),
      };
  const clientId = q.get("client_id");
  const client =
    clientId && clientId.length <= 64
      ? await getClient(env.GATEWAY_DB, clientId)
      : null;
  if (!client)
    return {
      ok: false,
      response: oauthError("invalid_client", "unknown client_id"),
    };
  const redirectUri = q.get("redirect_uri");
  if (!redirectUri || !client.redirectUris.includes(redirectUri))
    return {
      ok: false,
      response: oauthError(
        "invalid_request",
        "redirect_uri is not registered for this client",
      ),
    };
  const state = q.get("state");
  const fail = (error: string, description: string) => {
    const to = new URL(redirectUri);
    to.searchParams.set("error", error);
    to.searchParams.set("error_description", description);
    if (state !== null) to.searchParams.set("state", state);
    to.searchParams.set("iss", origin(env));
    return {
      ok: false as const,
      response: new Response(null, {
        status: 302,
        headers: { location: to.toString(), "cache-control": "no-store" },
      }),
    };
  };
  if (q.get("response_type") !== "code")
    return fail("unsupported_response_type", "response_type must be code");
  const challenge = q.get("code_challenge");
  if (
    q.get("code_challenge_method") !== "S256" ||
    !challenge ||
    !S256_CHALLENGE.test(challenge)
  )
    return fail(
      "invalid_request",
      "PKCE with code_challenge_method=S256 is required",
    );
  const resource = q.get("resource");
  if (resource !== null && !sameResource(env, resource))
    return fail("invalid_target", "resource is not this gateway's /mcp");
  return {
    ok: true,
    request: {
      client,
      redirectUri,
      codeChallenge: challenge,
      state,
      resource,
      scope: q.get("scope"),
    },
  };
}

/** What the Slice 2 consent screen hands back once the user has chosen. */
export interface Consent {
  userId: string;
  workspaces: WorkspaceInput[];
  defaultWorkspaceId: string;
}

/**
 * Records consent as a grant and returns the redirect (code, state, iss) to
 * send the browser to. Slice 2's consent handler calls this; nothing in
 * Slice 1 does outside tests.
 */
export async function completeAuthorization(
  env: Env,
  request: AuthorizeRequest,
  consent: Consent,
): Promise<string> {
  const needsKey = consent.workspaces.some(
    (w) => w.upstreamAccessToken || w.upstreamRefreshToken,
  );
  const key = needsKey
    ? await importTokenKey(env.GATEWAY_TOKEN_KEY)
    : undefined;
  const grantId = await createGrant(
    env.GATEWAY_DB,
    { clientId: request.client.clientId, ...consent },
    key,
  );
  const code = await issueCode(env.GATEWAY_DB, {
    grantId,
    clientId: request.client.clientId,
    redirectUri: request.redirectUri,
    codeChallenge: request.codeChallenge,
    resource: request.resource,
  });
  const to = new URL(request.redirectUri);
  to.searchParams.set("code", code);
  if (request.state !== null) to.searchParams.set("state", request.state);
  to.searchParams.set("iss", origin(env));
  return to.toString();
}

/** GET /oauth/authorize: validates, then 501 until Design's DoR (Slice 2). */
export async function authorize(req: Request, env: Env): Promise<Response> {
  const parsed = await parseAuthorizeRequest(new URL(req.url), env);
  if (!parsed.ok) return parsed.response;
  return json(
    {
      error: "temporarily_unavailable",
      error_description:
        "The consent screen is not live yet (cloud #849 Slice 2, pending Design's DoR).",
    },
    501,
  );
}
