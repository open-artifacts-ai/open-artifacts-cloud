-- Serialized lease locks for shared external platform resources (e.g. per-env
-- Turnstile widget domain updates, cloud #1090). Holds no customer data.
CREATE TABLE IF NOT EXISTS platform_locks (
  lock_key TEXT PRIMARY KEY,
  owner TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
