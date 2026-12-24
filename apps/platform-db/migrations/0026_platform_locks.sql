-- Serialized lease locks for shared external platform resources (e.g. per-env
-- Turnstile widget domain updates, cloud #1090). Holds no customer data.
CREATE TABLE IF NOT EXISTS platform_locks (
  lock_key TEXT PRIMARY KEY,
  owner TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

-- Durable lifecycle ledger for hosted custom APP_HOST subdomains (cloud #1090).
-- Kept separate from `hosts` (which also holds published `SITE_HOSTS`) so
-- pre-DNS attaching, pending bind/unbind recovery, Turnstile reconciliation,
-- exact CF Custom Hostname scoping (`cf_hostname_id`), and anti-hijack checks
-- never collide with published site hosts or unrelated CF records.
CREATE TABLE IF NOT EXISTS custom_domain_claims (
  install_id TEXT PRIMARY KEY,
  host TEXT NOT NULL UNIQUE,
  state TEXT NOT NULL CHECK (state IN ('attaching', 'binding', 'active', 'unbinding')),
  cf_hostname_id TEXT,
  updated_at INTEGER NOT NULL
);
