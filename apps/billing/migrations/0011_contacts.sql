-- The hosted billing contact (cloud #721, open-artifacts#3118): with several
-- instance owners, the instance hands billing to another owner with a signed
-- POST /contact. contacts holds each install's current contact (lowercased);
-- an install with no row has never handed over. contact_requests keeps every
-- handover by its requestId, so a repeat answers its first result.
-- Additive: two new tables, no existing row changes.
CREATE TABLE IF NOT EXISTS contacts (
  install_id TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  from_email TEXT NOT NULL,
  request_id TEXT NOT NULL,
  changed_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS contact_requests (
  install_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  from_email TEXT NOT NULL,
  to_email TEXT NOT NULL,
  at INTEGER NOT NULL,
  PRIMARY KEY (install_id, request_id)
);
