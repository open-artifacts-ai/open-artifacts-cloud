-- MCP gateway D1 (cloud #849): OAuth clients, grants, codes and tokens for
-- mcp.<app domain>. Its own database (oa-s-mcp-gateway / oa-p-mcp-gateway),
-- separate from the platform D1. Additive only: never drop or rename.
-- No token is stored in the clear: codes, access and refresh tokens and client
-- secrets are SHA-256 hex; custom-domain upstream tokens are AES-256-GCM
-- sealed under GATEWAY_TOKEN_KEY.

-- RFC 7591 dynamically registered clients.
CREATE TABLE IF NOT EXISTS oauth_clients (
  client_id TEXT PRIMARY KEY,
  -- SHA-256 hex of the client secret; NULL for a public client ("none").
  secret_hash TEXT,
  token_endpoint_auth_method TEXT NOT NULL
    CHECK (token_endpoint_auth_method IN ('none', 'client_secret_post', 'client_secret_basic')),
  -- JSON array of exact redirect URIs.
  redirect_uris TEXT NOT NULL,
  -- JSON array of RFC 7591 grant_types: authorization_code, optionally
  -- refresh_token. The token endpoint refuses a grant the client lacks.
  grant_types TEXT NOT NULL DEFAULT '["authorization_code","refresh_token"]',
  client_name TEXT,
  created_at INTEGER NOT NULL
);

-- One user's authorization of one client to one or more workspaces.
CREATE TABLE IF NOT EXISTS grants (
  id TEXT PRIMARY KEY,
  client_id TEXT NOT NULL REFERENCES oauth_clients (client_id),
  user_id TEXT NOT NULL,
  default_workspace_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  revoked_at INTEGER
);
CREATE INDEX IF NOT EXISTS grants_user ON grants (user_id);

-- The workspaces a grant may reach. kind 'hosted': an install on this env's
-- dispatch namespace (install_id); kind 'custom': a self-hosted origin
-- reached through the SSRF guard with a sealed upstream token.
CREATE TABLE IF NOT EXISTS grant_workspaces (
  grant_id TEXT NOT NULL REFERENCES grants (id),
  workspace_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('hosted', 'custom')),
  slug TEXT NOT NULL,
  origin TEXT NOT NULL,
  install_id TEXT,
  upstream_access_sealed TEXT,
  upstream_refresh_sealed TEXT,
  upstream_expires_at INTEGER,
  PRIMARY KEY (grant_id, workspace_id),
  CHECK ((kind = 'hosted') = (install_id IS NOT NULL))
);

-- Authorization codes: single use, short-lived, PKCE S256 only.
CREATE TABLE IF NOT EXISTS auth_codes (
  code_hash TEXT PRIMARY KEY,
  grant_id TEXT NOT NULL REFERENCES grants (id),
  client_id TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  resource TEXT,
  expires_at INTEGER NOT NULL,
  used_at INTEGER
);

-- Access and refresh tokens. A refresh token is single use: rotation sets
-- rotated_at, and presenting a rotated one revokes the whole grant.
CREATE TABLE IF NOT EXISTS tokens (
  token_hash TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('access', 'refresh')),
  grant_id TEXT NOT NULL REFERENCES grants (id),
  client_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  rotated_at INTEGER,
  revoked_at INTEGER
);
CREATE INDEX IF NOT EXISTS tokens_grant ON tokens (grant_id);
