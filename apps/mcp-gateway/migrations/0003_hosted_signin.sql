-- MCP gateway D1, Slice 3 (cloud #849): hosted sign-in and the workspace
-- picker. Additive only. Nothing here holds an address in the clear: the
-- email is kept as email_key (a keyed MAC, to find the same person again) and
-- email_sealed (AES-256-GCM under GATEWAY_TOKEN_KEY, bound to its row).

-- One person, one stable gateway user id, whichever client they connect from.
CREATE TABLE IF NOT EXISTS gateway_users (
  id TEXT PRIMARY KEY,
  email_key TEXT NOT NULL UNIQUE,
  email_sealed TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_signin_at INTEGER NOT NULL
);

-- How a grant's user proved the address, forwarded to the install on each call.
CREATE TABLE IF NOT EXISTS hosted_grants (
  grant_id TEXT PRIMARY KEY,
  method TEXT NOT NULL CHECK (method IN ('google', 'email')),
  google_sub TEXT,
  google_hd TEXT,
  created_at INTEGER NOT NULL
);

-- One sign-in in flight, bound to the browser by the hosted cookie.
CREATE TABLE IF NOT EXISTS hosted_flows (
  id TEXT PRIMARY KEY,
  browser_hash TEXT NOT NULL,
  params TEXT NOT NULL,
  client_name TEXT,
  redirect_host TEXT,
  method TEXT CHECK (method IN ('google', 'email')),
  broker_state TEXT,
  nonce TEXT,
  verifier TEXT,
  email_key TEXT,
  email_sealed TEXT,
  google_sub TEXT,
  google_hd TEXT,
  code_hash TEXT,
  code_attempts INTEGER NOT NULL DEFAULT 0,
  code_sent_at INTEGER,
  verified_at INTEGER,
  user_id TEXT,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS hosted_flows_exp ON hosted_flows (expires_at);

-- Fixed-window counters for the email code caps.
CREATE TABLE IF NOT EXISTS signin_counters (
  key TEXT NOT NULL,
  window_start INTEGER NOT NULL,
  count INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY (key, window_start)
);

-- Carry a verified hosted choice through the custom-URL upstream flow.
ALTER TABLE pending_authorizations ADD COLUMN hosted TEXT;
