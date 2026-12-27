// The multi-tenant grant and token store (GATEWAY_DB, migrations/). Tokens are
// opaque and high-entropy; only their SHA-256 is stored. Every token is bound
// to one grant: (grantId, userId, authorized workspaces, default workspace).

import {
  deriveMacKey,
  importTokenKey,
  mac,
  open,
  randomId,
  randomToken,
  seal,
  sha256Hex,
} from "./crypto.js";

export const ACCESS_TTL_S = 3600;
export const REFRESH_TTL_S = 30 * 24 * 3600;
export const CODE_TTL_S = 60;

export const ACCESS_PREFIX = "oagw_at_";
export const REFRESH_PREFIX = "oagw_rt_";
export const CODE_PREFIX = "oagw_ac_";
export const SECRET_PREFIX = "oagw_cs_";

export type AuthMethod = "none" | "client_secret_post" | "client_secret_basic";
export type GrantType = "authorization_code" | "refresh_token";
export const DEFAULT_GRANT_TYPES: GrantType[] = [
  "authorization_code",
  "refresh_token",
];

export interface Client {
  clientId: string;
  secretHash: string | null;
  authMethod: AuthMethod;
  redirectUris: string[];
  /** RFC 7591 grant_types as registered; the token endpoint enforces them. */
  grantTypes: string[];
  clientName: string | null;
}

export interface Workspace {
  id: string;
  kind: "hosted" | "custom";
  slug: string;
  /** https origin, no trailing slash. */
  origin: string;
  installId: string | null;
}

export interface WorkspaceInput extends Workspace {
  /** Custom only: the user-authorized upstream tokens, sealed before storage. */
  upstreamAccessToken?: string;
  upstreamRefreshToken?: string;
  upstreamExpiresAt?: number;
}

export interface Grant {
  id: string;
  clientId: string;
  /** Registered OAuth client_name (from oauth_clients), if any. */
  clientName?: string | null;
  userId: string;
  defaultWorkspaceId: string;
  workspaces: Workspace[];
  /** grants.created_at (ms): the issuedAt a hosted install is told. */
  createdAt: number;
}

/** How a hosted user proved the address; stored per grant, sent to the install on each call. */
export interface HostedProof {
  method: "google" | "email";
  /** Google subject; non-null iff method is google. */
  sub: string | null;
  hd: string | null;
}

const now = () => Date.now();
const aad = (grantId: string, workspaceId: string) =>
  `oagw:${grantId}:${workspaceId}`;

// --- Clients -----------------------------------------------------------------

export async function createClient(
  db: D1Database,
  c: {
    redirectUris: string[];
    grantTypes?: string[];
    authMethod: AuthMethod;
    clientName?: string;
  },
): Promise<{
  clientId: string;
  clientSecret?: string;
  grantTypes: string[];
  createdAt: number;
}> {
  const grantTypes = c.grantTypes ?? DEFAULT_GRANT_TYPES;
  const clientId = randomId("oagw_c_");
  const clientSecret =
    c.authMethod === "none" ? undefined : randomToken(SECRET_PREFIX);
  const createdAt = now();
  await db
    .prepare(
      "INSERT INTO oauth_clients (client_id, secret_hash, token_endpoint_auth_method, redirect_uris, grant_types, client_name, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(
      clientId,
      clientSecret ? await sha256Hex(clientSecret) : null,
      c.authMethod,
      JSON.stringify(c.redirectUris),
      JSON.stringify(grantTypes),
      c.clientName ?? null,
      createdAt,
    )
    .run();
  return { clientId, clientSecret, grantTypes, createdAt };
}

export async function getClient(
  db: D1Database,
  clientId: string,
): Promise<Client | null> {
  const r = await db
    .prepare(
      "SELECT client_id, secret_hash, token_endpoint_auth_method, redirect_uris, grant_types, client_name FROM oauth_clients WHERE client_id = ?",
    )
    .bind(clientId)
    .first<{
      client_id: string;
      secret_hash: string | null;
      token_endpoint_auth_method: AuthMethod;
      redirect_uris: string;
      grant_types: string;
      client_name: string | null;
    }>();
  if (!r) return null;
  return {
    clientId: r.client_id,
    secretHash: r.secret_hash,
    authMethod: r.token_endpoint_auth_method,
    redirectUris: JSON.parse(r.redirect_uris),
    grantTypes: JSON.parse(r.grant_types),
    clientName: r.client_name,
  };
}

// --- Grants ------------------------------------------------------------------

/**
 * Records a user's consent (Slice 2's /oauth/authorize calls this). Custom
 * workspaces' upstream tokens are sealed with `key`, bound to the row.
 */
export async function createGrant(
  db: D1Database,
  g: {
    clientId: string;
    userId: string;
    workspaces: WorkspaceInput[];
    defaultWorkspaceId: string;
    /** Set for a grant whose user signed in through the hosted flow. */
    hosted?: HostedProof | null;
  },
  key?: CryptoKey,
): Promise<string> {
  if (g.workspaces.length === 0) throw new Error("a grant needs a workspace");
  const ids = new Set(g.workspaces.map((w) => w.id));
  if (ids.size !== g.workspaces.length) throw new Error("duplicate workspace");
  if (!ids.has(g.defaultWorkspaceId))
    throw new Error("default workspace is not authorized");
  const id = randomId("oagw_g_");
  const createdAt = now();
  const stmts = [
    db
      .prepare(
        "INSERT INTO grants (id, client_id, user_id, default_workspace_id, created_at) VALUES (?, ?, ?, ?, ?)",
      )
      .bind(id, g.clientId, g.userId, g.defaultWorkspaceId, createdAt),
  ];
  if (g.hosted)
    stmts.push(
      db
        .prepare(
          "INSERT INTO hosted_grants (grant_id, method, google_sub, google_hd, created_at) VALUES (?, ?, ?, ?, ?)",
        )
        .bind(id, g.hosted.method, g.hosted.sub, g.hosted.hd, createdAt),
    );
  for (const w of g.workspaces) {
    if ((w.kind === "hosted") !== (w.installId !== null))
      throw new Error("hosted workspaces, and only they, have an install id");
    let access: string | null = null;
    let refresh: string | null = null;
    if (
      w.kind === "custom" &&
      (w.upstreamAccessToken || w.upstreamRefreshToken)
    ) {
      if (!key)
        throw new Error("sealing upstream tokens needs GATEWAY_TOKEN_KEY");
      if (w.upstreamAccessToken)
        access = await seal(key, w.upstreamAccessToken, aad(id, w.id));
      if (w.upstreamRefreshToken)
        refresh = await seal(key, w.upstreamRefreshToken, aad(id, w.id));
    }
    stmts.push(
      db
        .prepare(
          "INSERT INTO grant_workspaces (grant_id, workspace_id, kind, slug, origin, install_id, upstream_access_sealed, upstream_refresh_sealed, upstream_expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(
          id,
          w.id,
          w.kind,
          w.slug,
          w.origin,
          w.installId,
          access,
          refresh,
          w.upstreamExpiresAt ?? null,
        ),
    );
  }
  await db.batch(stmts);
  return id;
}

export async function revokeGrant(db: D1Database, grantId: string) {
  const t = now();
  await db.batch([
    db
      .prepare(
        "UPDATE grants SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL",
      )
      .bind(t, grantId),
    db
      .prepare(
        "UPDATE tokens SET revoked_at = ? WHERE grant_id = ? AND revoked_at IS NULL",
      )
      .bind(t, grantId),
  ]);
}

async function loadGrant(
  db: D1Database,
  grantId: string,
): Promise<Grant | null> {
  const g = await db
    .prepare(
      "SELECT g.id, g.client_id, g.user_id, g.default_workspace_id, g.created_at, c.client_name FROM grants g LEFT JOIN oauth_clients c ON c.client_id = g.client_id WHERE g.id = ? AND g.revoked_at IS NULL",
    )
    .bind(grantId)
    .first<{
      id: string;
      client_id: string;
      user_id: string;
      default_workspace_id: string;
      created_at: number;
      client_name: string | null;
    }>();
  if (!g) return null;
  const ws = await db
    .prepare(
      "SELECT workspace_id, kind, slug, origin, install_id FROM grant_workspaces WHERE grant_id = ? ORDER BY rowid",
    )
    .bind(grantId)
    .all<{
      workspace_id: string;
      kind: "hosted" | "custom";
      slug: string;
      origin: string;
      install_id: string | null;
    }>();
  return {
    id: g.id,
    clientId: g.client_id,
    clientName: g.client_name ?? null,
    userId: g.user_id,
    defaultWorkspaceId: g.default_workspace_id,
    createdAt: g.created_at,
    workspaces: ws.results.map((w) => ({
      id: w.workspace_id,
      kind: w.kind,
      slug: w.slug,
      origin: w.origin,
      installId: w.install_id,
    })),
  };
}

/** The decrypted upstream access token of a custom workspace, or null. */
export async function upstreamAccessToken(
  db: D1Database,
  key: CryptoKey,
  grantId: string,
  workspaceId: string,
): Promise<string | null> {
  const r = await db
    .prepare(
      "SELECT upstream_access_sealed FROM grant_workspaces WHERE grant_id = ? AND workspace_id = ? AND kind = 'custom'",
    )
    .bind(grantId, workspaceId)
    .first<{ upstream_access_sealed: string | null }>();
  if (!r?.upstream_access_sealed) return null;
  return open(key, r.upstream_access_sealed, aad(grantId, workspaceId));
}

// --- Codes -------------------------------------------------------------------

export async function issueCode(
  db: D1Database,
  c: {
    grantId: string;
    clientId: string;
    redirectUri: string;
    codeChallenge: string;
    resource?: string | null;
  },
): Promise<string> {
  const code = randomToken(CODE_PREFIX);
  await db
    .prepare(
      "INSERT INTO auth_codes (code_hash, grant_id, client_id, redirect_uri, code_challenge, resource, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(
      await sha256Hex(code),
      c.grantId,
      c.clientId,
      c.redirectUri,
      c.codeChallenge,
      c.resource ?? null,
      now() + CODE_TTL_S * 1000,
    )
    .run();
  return code;
}

export interface RedeemedCode {
  grantId: string;
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  resource: string | null;
}

/**
 * Marks a code used, once. A second redemption of the same code is an attack
 * signal (RFC 6749 4.1.2): the grant and every token from it are revoked.
 */
export async function redeemCode(
  db: D1Database,
  code: string,
): Promise<RedeemedCode | null> {
  const hash = await sha256Hex(code);
  const t = now();
  const r = await db
    .prepare(
      "UPDATE auth_codes SET used_at = ? WHERE code_hash = ? AND used_at IS NULL AND expires_at > ? RETURNING grant_id, client_id, redirect_uri, code_challenge, resource",
    )
    .bind(t, hash, t)
    .first<{
      grant_id: string;
      client_id: string;
      redirect_uri: string;
      code_challenge: string;
      resource: string | null;
    }>();
  if (!r) {
    const used = await db
      .prepare(
        "SELECT grant_id FROM auth_codes WHERE code_hash = ? AND used_at IS NOT NULL",
      )
      .bind(hash)
      .first<{ grant_id: string }>();
    if (used) await revokeGrant(db, used.grant_id);
    return null;
  }
  return {
    grantId: r.grant_id,
    clientId: r.client_id,
    redirectUri: r.redirect_uri,
    codeChallenge: r.code_challenge,
    resource: r.resource,
  };
}

// --- Tokens ------------------------------------------------------------------

export interface TokenPair {
  accessToken: string;
  /** Absent for a client not registered for the refresh_token grant. */
  refreshToken?: string;
  expiresIn: number;
}

export async function issueTokens(
  db: D1Database,
  grantId: string,
  clientId: string,
  opts: { refresh?: boolean } = {},
): Promise<TokenPair> {
  const accessToken = randomToken(ACCESS_PREFIX);
  const refreshToken =
    opts.refresh === false ? undefined : randomToken(REFRESH_PREFIX);
  const t = now();
  const ins = db.prepare(
    "INSERT INTO tokens (token_hash, kind, grant_id, client_id, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?)",
  );
  const rows = [
    ins.bind(
      await sha256Hex(accessToken),
      "access",
      grantId,
      clientId,
      t + ACCESS_TTL_S * 1000,
      t,
    ),
  ];
  if (refreshToken)
    rows.push(
      ins.bind(
        await sha256Hex(refreshToken),
        "refresh",
        grantId,
        clientId,
        t + REFRESH_TTL_S * 1000,
        t,
      ),
    );
  await db.batch(rows);
  return { accessToken, refreshToken, expiresIn: ACCESS_TTL_S };
}

/**
 * Rotates a refresh token: the presented one is spent, a new pair is issued.
 * Presenting an already-rotated token revokes the grant (replay detection).
 * Returns null for anything not a live refresh token of this client.
 */
export async function rotateRefresh(
  db: D1Database,
  refreshToken: string,
  clientId: string,
): Promise<{ grantId: string; tokens: TokenPair } | null> {
  const hash = await sha256Hex(refreshToken);
  const t = now();
  const r = await db
    .prepare(
      "UPDATE tokens SET rotated_at = ? WHERE token_hash = ? AND kind = 'refresh' AND client_id = ? AND rotated_at IS NULL AND revoked_at IS NULL AND expires_at > ? AND grant_id IN (SELECT id FROM grants WHERE revoked_at IS NULL) RETURNING grant_id",
    )
    .bind(t, hash, clientId, t)
    .first<{ grant_id: string }>();
  if (!r) {
    const spent = await db
      .prepare(
        "SELECT grant_id FROM tokens WHERE token_hash = ? AND kind = 'refresh' AND client_id = ? AND rotated_at IS NOT NULL",
      )
      .bind(hash, clientId)
      .first<{ grant_id: string }>();
    if (spent) await revokeGrant(db, spent.grant_id);
    return null;
  }
  return {
    grantId: r.grant_id,
    tokens: await issueTokens(db, r.grant_id, clientId),
  };
}

/**
 * RFC 7009 revocation. A refresh token revokes its whole grant (and so every
 * access token from it); an access token revokes itself. Unknown tokens and
 * other clients' tokens are a silent no-op.
 */
export async function revokeToken(
  db: D1Database,
  token: string,
  clientId: string,
): Promise<void> {
  const r = await db
    .prepare(
      "SELECT kind, grant_id FROM tokens WHERE token_hash = ? AND client_id = ?",
    )
    .bind(await sha256Hex(token), clientId)
    .first<{ kind: "access" | "refresh"; grant_id: string }>();
  if (!r) return;
  if (r.kind === "refresh") return revokeGrant(db, r.grant_id);
  await db
    .prepare(
      "UPDATE tokens SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL",
    )
    .bind(now(), await sha256Hex(token))
    .run();
}

/**
 * The grant behind a live access token, or null: unknown, expired, revoked,
 * or its grant revoked. Read on every /mcp call, so revocation is immediate.
 */
export async function authenticate(
  db: D1Database,
  accessToken: string,
): Promise<Grant | null> {
  if (!accessToken.startsWith(ACCESS_PREFIX) || accessToken.length > 128)
    return null;
  const r = await db
    .prepare(
      "SELECT t.grant_id FROM tokens t JOIN grants g ON g.id = t.grant_id WHERE t.token_hash = ? AND t.kind = 'access' AND t.revoked_at IS NULL AND t.expires_at > ? AND g.revoked_at IS NULL",
    )
    .bind(await sha256Hex(accessToken), now())
    .first<{ grant_id: string }>();
  return r ? loadGrant(db, r.grant_id) : null;
}

// --- Hosted users ------------------------------------------------------------

const userAad = (userId: string) => `oagw:user:${userId}`;

/** The key an address is found by again: a MAC, never the address. */
export async function emailKey(
  tokenKey: string | undefined,
  normalized: string,
): Promise<string> {
  return mac(await deriveMacKey(tokenKey, "user-email"), normalized);
}

/**
 * The stable gateway user id of a verified address (contract D5): minted on
 * the first verified sign-in, the same id for the same address afterwards, on
 * any client. The address is stored sealed, bound to its row.
 */
export async function upsertGatewayUser(
  db: D1Database,
  tokenKey: string | undefined,
  normalized: string,
  at: number,
): Promise<string> {
  const key = await importTokenKey(tokenKey);
  const emailKeyValue = await emailKey(tokenKey, normalized);
  const candidate = randomId("oagw_u_");
  const row = await db
    .prepare(
      "INSERT INTO gateway_users (id, email_key, email_sealed, created_at, last_signin_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (email_key) DO UPDATE SET last_signin_at = excluded.last_signin_at RETURNING id",
    )
    .bind(
      candidate,
      emailKeyValue,
      await seal(key, normalized, userAad(candidate)),
      at,
      at,
    )
    .first<{ id: string }>();
  if (!row) throw new Error("gateway user was not recorded");
  return row.id;
}

export interface HostedIdentity extends HostedProof {
  email: string;
}

/** Who a hosted grant's user is, for the install: null when any part is missing or will not open. */
export async function hostedIdentity(
  db: D1Database,
  tokenKey: string | undefined,
  grant: Pick<Grant, "id" | "userId">,
): Promise<HostedIdentity | null> {
  const u = await db
    .prepare("SELECT email_sealed FROM gateway_users WHERE id = ?")
    .bind(grant.userId)
    .first<{ email_sealed: string }>();
  const h = await db
    .prepare(
      "SELECT method, google_sub, google_hd FROM hosted_grants WHERE grant_id = ?",
    )
    .bind(grant.id)
    .first<{
      method: "google" | "email";
      google_sub: string | null;
      google_hd: string | null;
    }>();
  if (!u || !h) return null;
  try {
    const email = await open(
      await importTokenKey(tokenKey),
      u.email_sealed,
      userAad(grant.userId),
    );
    return { email, method: h.method, sub: h.google_sub, hd: h.google_hd };
  } catch {
    return null;
  }
}
