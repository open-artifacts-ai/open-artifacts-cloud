-- Membership index for the MCP gateway's hosted sign-in (cloud #849 Slice 3).
-- Stores h2 = HMAC(MEMBER_STORE_KEY, 'member-store:'||h1) only; h1 is the
-- install's HMAC of the normalized address. The platform never sees an address.
-- Written only by provisioning's /members/sync gate route; read only by
-- provisioning's MemberLookup entrypoint. No foreign key. Additive.
CREATE TABLE IF NOT EXISTS member_index (
  store_hash TEXT NOT NULL CHECK (length(store_hash) = 64),
  install_id TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('owner', 'admin', 'member')),
  status TEXT NOT NULL CHECK (status IN ('active', 'suspended', 'restricted')),
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (store_hash, install_id)
);
CREATE INDEX IF NOT EXISTS member_index_install ON member_index (install_id, updated_at);

-- Per install: full-sync progress and the sign-in methods it offers.
CREATE TABLE IF NOT EXISTS member_index_installs (
  install_id TEXT PRIMARY KEY,
  methods TEXT NOT NULL,          -- JSON array subset of ["google","email"]
  gen TEXT, next_page INTEGER, started_at INTEGER, completed_at INTEGER,
  updated_at INTEGER NOT NULL
);
