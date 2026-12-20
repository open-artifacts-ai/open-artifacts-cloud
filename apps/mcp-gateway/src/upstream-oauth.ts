// The gateway as an OAuth client of a custom / self-hosted Open Artifacts
// workspace (cloud #849 Slice 2): authorization server discovery (RFC 8414),
// the gateway's own dynamic registration there (RFC 7591, reused per issuer),
// and the PKCE S256 code exchange. Every server-side hop goes through the SSRF
// guard; the browser alone visits the upstream authorization endpoint.

import { open, seal } from "./crypto.js";
import {
  type GuardOptions,
  guardedFetch,
  readCapped,
  SsrfError,
  validatePublicHttpsUrl,
} from "./ssrf.js";
import type { AuthMethod } from "./store.js";

const MAX_META = 64 * 1024;

/** Thrown for an upstream that is reachable but not a usable OAuth server. */
export class UpstreamOAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UpstreamOAuthError";
  }
}

export interface UpstreamServer {
  issuer: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  registrationEndpoint: string | null;
}

const trim = (s: string) => s.replace(/\/+$/, "");

/** A public https URL from metadata, or an UpstreamOAuthError. */
function publicUrl(v: unknown, what: string, opts: GuardOptions): string {
  if (typeof v !== "string") throw new UpstreamOAuthError(`${what} is missing`);
  try {
    return validatePublicHttpsUrl(v, opts.platform).toString();
  } catch {
    throw new UpstreamOAuthError(`${what} is not a public https URL`);
  }
}

async function readJson(res: Response, what: string): Promise<unknown> {
  try {
    return JSON.parse(await readCapped(res, MAX_META));
  } catch (e) {
    if (e instanceof SsrfError) throw e;
    throw new UpstreamOAuthError(`${what} is not JSON`);
  }
}

/**
 * RFC 8414 discovery: <origin>/.well-known/oauth-authorization-server[/path].
 * The metadata must name the same issuer, public https endpoints, the code
 * flow and PKCE S256 (MCP clients must refuse a server without it).
 */
export async function discoverServer(
  issuerUrl: string,
  opts: GuardOptions,
): Promise<UpstreamServer> {
  const iss = validatePublicHttpsUrl(issuerUrl, opts.platform);
  const path = trim(iss.pathname);
  const res = await guardedFetch(
    `${iss.origin}/.well-known/oauth-authorization-server${path}`,
    { headers: { accept: "application/json" } },
    opts,
  );
  if (!res.ok) {
    await res.body?.cancel();
    throw new UpstreamOAuthError(
      `authorization server metadata: HTTP ${res.status}`,
    );
  }
  const m = (await readJson(res, "authorization server metadata")) as Record<
    string,
    unknown
  >;
  if (!m || typeof m !== "object")
    throw new UpstreamOAuthError("authorization server metadata is not JSON");
  if (typeof m.issuer !== "string" || trim(m.issuer) !== trim(iss.toString()))
    throw new UpstreamOAuthError("authorization server issuer does not match");
  const methods = m.code_challenge_methods_supported;
  if (!Array.isArray(methods) || !methods.includes("S256"))
    throw new UpstreamOAuthError("authorization server lacks PKCE S256");
  const types = m.response_types_supported;
  if (types !== undefined && !(Array.isArray(types) && types.includes("code")))
    throw new UpstreamOAuthError("authorization server lacks the code flow");
  return {
    issuer: trim(m.issuer),
    authorizationEndpoint: publicUrl(
      m.authorization_endpoint,
      "authorization_endpoint",
      opts,
    ),
    tokenEndpoint: publicUrl(m.token_endpoint, "token_endpoint", opts),
    registrationEndpoint:
      m.registration_endpoint === undefined
        ? null
        : publicUrl(m.registration_endpoint, "registration_endpoint", opts),
  };
}

// --- The gateway's registration at an upstream --------------------------------

export interface UpstreamClient {
  clientId: string;
  clientSecret: string | null;
  authMethod: AuthMethod;
}

const clientAad = (issuer: string, redirectUri: string) =>
  `oagw-upstream-client:${issuer}|${redirectUri}`;

const AUTH_METHODS = new Set<AuthMethod>([
  "none",
  "client_secret_post",
  "client_secret_basic",
]);

/**
 * The gateway's client at `server`: the stored one, else a fresh RFC 7591
 * registration (public client, PKCE), stored with any secret sealed.
 */
export async function upstreamClient(
  db: D1Database,
  key: CryptoKey,
  server: UpstreamServer,
  redirectUri: string,
  opts: GuardOptions & { clientName?: string },
): Promise<UpstreamClient> {
  const stored = await storedUpstreamClient(
    db,
    key,
    server.issuer,
    redirectUri,
  );
  if (stored) return stored;
  if (!server.registrationEndpoint)
    throw new UpstreamOAuthError(
      "authorization server has no registration endpoint",
    );
  const res = await guardedFetch(
    server.registrationEndpoint,
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify({
        client_name: opts.clientName ?? "Open Artifacts MCP Gateway",
        redirect_uris: [redirectUri],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      }),
    },
    opts,
  );
  if (res.status !== 201 && res.status !== 200) {
    await res.body?.cancel();
    throw new UpstreamOAuthError(`registration: HTTP ${res.status}`);
  }
  const r = (await readJson(res, "registration response")) as Record<
    string,
    unknown
  >;
  if (
    !r ||
    typeof r.client_id !== "string" ||
    r.client_id.length === 0 ||
    r.client_id.length > 256
  )
    throw new UpstreamOAuthError("registration returned no client_id");
  const secret =
    typeof r.client_secret === "string" && r.client_secret
      ? r.client_secret
      : null;
  // RFC 7591 section 2: the default method is client_secret_basic.
  const method = (r.token_endpoint_auth_method ??
    (secret ? "client_secret_basic" : "none")) as AuthMethod;
  if (!AUTH_METHODS.has(method) || (method !== "none" && !secret))
    throw new UpstreamOAuthError("registration returned an unusable client");
  const client: UpstreamClient = {
    clientId: r.client_id,
    clientSecret: method === "none" ? null : secret,
    authMethod: method,
  };
  await db
    .prepare(
      "INSERT INTO upstream_clients (issuer, redirect_uri, client_id, client_secret_sealed, token_endpoint_auth_method, created_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (issuer, redirect_uri) DO NOTHING",
    )
    .bind(
      server.issuer,
      redirectUri,
      client.clientId,
      client.clientSecret
        ? await seal(
            key,
            client.clientSecret,
            clientAad(server.issuer, redirectUri),
          )
        : null,
      client.authMethod,
      Date.now(),
    )
    .run();
  return client;
}

/** Loads the stored client the pending authorization was started with. */
export async function storedUpstreamClient(
  db: D1Database,
  key: CryptoKey,
  issuer: string,
  redirectUri: string,
): Promise<UpstreamClient | null> {
  const row = await db
    .prepare(
      "SELECT client_id, client_secret_sealed, token_endpoint_auth_method FROM upstream_clients WHERE issuer = ? AND redirect_uri = ?",
    )
    .bind(issuer, redirectUri)
    .first<{
      client_id: string;
      client_secret_sealed: string | null;
      token_endpoint_auth_method: AuthMethod;
    }>();
  if (!row) return null;
  return {
    clientId: row.client_id,
    clientSecret: row.client_secret_sealed
      ? await open(
          key,
          row.client_secret_sealed,
          clientAad(issuer, redirectUri),
        )
      : null,
    authMethod: row.token_endpoint_auth_method,
  };
}

// --- The code exchange --------------------------------------------------------

export interface UpstreamTokens {
  accessToken: string;
  refreshToken: string | null;
  /** Epoch ms, or null when the upstream gave no expires_in. */
  expiresAt: number | null;
}

/** RFC 6749 4.1.3 with PKCE and RFC 8707 resource, through the SSRF guard. */
export async function exchangeCode(
  tokenEndpoint: string,
  client: UpstreamClient,
  p: {
    code: string;
    redirectUri: string;
    verifier: string;
    resource: string;
  },
  opts: GuardOptions,
): Promise<UpstreamTokens> {
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    code: p.code,
    redirect_uri: p.redirectUri,
    code_verifier: p.verifier,
    resource: p.resource,
  });
  const headers: Record<string, string> = {
    "content-type": "application/x-www-form-urlencoded",
    accept: "application/json",
  };
  if (client.authMethod === "client_secret_basic" && client.clientSecret) {
    const enc = (s: string) => encodeURIComponent(s);
    headers.authorization = `Basic ${btoa(`${enc(client.clientId)}:${enc(client.clientSecret)}`)}`;
  } else {
    body.set("client_id", client.clientId);
    if (client.authMethod === "client_secret_post" && client.clientSecret)
      body.set("client_secret", client.clientSecret);
  }
  const res = await guardedFetch(
    tokenEndpoint,
    { method: "POST", headers, body: body.toString() },
    opts,
  );
  if (!res.ok) {
    await res.body?.cancel();
    throw new UpstreamOAuthError(`token endpoint: HTTP ${res.status}`);
  }
  const t = (await readJson(res, "token response")) as Record<string, unknown>;
  if (
    !t ||
    typeof t.access_token !== "string" ||
    t.access_token.length === 0 ||
    t.access_token.length > 4096
  )
    throw new UpstreamOAuthError("token response has no access_token");
  if (
    t.token_type !== undefined &&
    (typeof t.token_type !== "string" ||
      t.token_type.toLowerCase() !== "bearer")
  )
    throw new UpstreamOAuthError("token response is not a bearer token");
  const refresh =
    typeof t.refresh_token === "string" &&
    t.refresh_token.length > 0 &&
    t.refresh_token.length <= 4096
      ? t.refresh_token
      : null;
  const expiresIn =
    typeof t.expires_in === "number" &&
    Number.isFinite(t.expires_in) &&
    t.expires_in > 0
      ? t.expires_in
      : null;
  return {
    accessToken: t.access_token,
    refreshToken: refresh,
    expiresAt: expiresIn === null ? null : Date.now() + expiresIn * 1000,
  };
}
