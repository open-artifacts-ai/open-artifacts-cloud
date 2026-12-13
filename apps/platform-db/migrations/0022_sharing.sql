-- #1500. Platform metadata only. Signed notes remain in tenant outboxes.
-- Home records are established by independent platform sign-in. An install
-- may never register an address by syncing an unverified membership.
CREATE TABLE IF NOT EXISTS sharing_home (
  store_hash TEXT PRIMARY KEY NOT NULL,
  install_id TEXT NOT NULL REFERENCES installs(id) ON DELETE CASCADE,
  generation INTEGER NOT NULL CHECK (generation > 0),
  verified_s INTEGER NOT NULL,
  move_to TEXT, confirm_until_s INTEGER
);
CREATE INDEX IF NOT EXISTS sharing_by_install ON sharing_home(install_id);

CREATE TABLE IF NOT EXISTS sharing_key (
  install_id TEXT NOT NULL REFERENCES installs(id) ON DELETE CASCADE,
  kid TEXT NOT NULL, x TEXT NOT NULL,
  start_s INTEGER NOT NULL, end_s INTEGER NOT NULL,
  revoked_s INTEGER, PRIMARY KEY (install_id,kid), CHECK (end_s > start_s)
);
-- The old key may overlap for at most 10 minutes after the trusted write.
CREATE TRIGGER IF NOT EXISTS sharing_rotate_key AFTER UPDATE OF broker_kid ON installs
WHEN OLD.broker_kid IS NOT NEW.broker_kid
BEGIN
  UPDATE sharing_key SET end_s = min(end_s,unixepoch()+600)
    WHERE install_id=OLD.id AND kid=OLD.broker_kid;
END;

CREATE TABLE IF NOT EXISTS sharing_seen (
  install_id TEXT NOT NULL REFERENCES installs(id) ON DELETE CASCADE,
  nonce TEXT NOT NULL, expires_s INTEGER NOT NULL,
  pending_digest TEXT,
  PRIMARY KEY (install_id,nonce)
);
CREATE INDEX IF NOT EXISTS sharing_expiry ON sharing_seen(expires_s);

CREATE TABLE IF NOT EXISTS sharing_route (
  source TEXT NOT NULL REFERENCES installs(id) ON DELETE CASCADE,
  grant_hash TEXT NOT NULL, store_hash TEXT NOT NULL,
  sender_hash TEXT NOT NULL, domain_hash TEXT NOT NULL,
  created_s INTEGER NOT NULL, rev INTEGER NOT NULL CHECK (rev > 0),
  terminal INTEGER NOT NULL CHECK (terminal IN (0,1)),
  expires_s INTEGER NOT NULL,
  PRIMARY KEY (source,grant_hash)
);
CREATE INDEX IF NOT EXISTS sharing_pending ON sharing_route(store_hash,expires_s);
CREATE INDEX IF NOT EXISTS sharing_quota ON sharing_route(source,created_s);
CREATE INDEX IF NOT EXISTS sharing_sender ON sharing_route(sender_hash,created_s);
CREATE INDEX IF NOT EXISTS sharing_route_expiry ON sharing_route(expires_s);
