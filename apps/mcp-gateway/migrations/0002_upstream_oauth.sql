-- MCP gateway D1, Slice 2 (cloud #849): the consent screen's upstream OAuth
-- handoff to a custom / self-hosted Open Artifacts workspace. Additive only.
-- Nothing secret is stored in the clear: upstream client secrets and PKCE
-- verifiers are AES-256-GCM sealed under GATEWAY_TOKEN_KEY; the upstream
-- `state` and the browser binding are kept only as SHA-256 hex.

-- The gateway's own client registration (RFC 7591) at each upstream
-- authorization server, reused across users. One per (issuer, redirect_uri),
-- so a GATEWAY_ORIGIN change registers afresh.
CREATE TABLE IF NOT EXISTS upstream_clients (
  issuer TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  client_id TEXT NOT NULL,
  client_secret_sealed TEXT,
  token_endpoint_auth_method TEXT NOT NULL
    CHECK (token_endpoint_auth_method IN ('none', 'client_secret_post', 'client_secret_basic')),
  created_at INTEGER NOT NULL,
  PRIMARY KEY (issuer, redirect_uri)
);

-- One consent in flight: the caller's validated /oauth/authorize request,
-- held while the user signs in at the upstream workspace. Single use (used_at),
-- short-lived (expires_at), and bound to the browser that approved it.
CREATE TABLE IF NOT EXISTS pending_authorizations (
  state_hash TEXT PRIMARY KEY,
  browser_hash TEXT NOT NULL,
  client_id TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  client_state TEXT,
  resource TEXT,
  scope TEXT,
  workspace_origin TEXT NOT NULL,
  upstream_resource TEXT NOT NULL,
  upstream_issuer TEXT NOT NULL,
  upstream_token_endpoint TEXT NOT NULL,
  upstream_client_id TEXT NOT NULL,
  upstream_verifier_sealed TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER
);
CREATE INDEX IF NOT EXISTS pending_authorizations_expiry
  ON pending_authorizations (expires_at);
