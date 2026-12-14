-- Unmarked installs and in-flight signups retain their original WfP path.
ALTER TABLE installs ADD COLUMN topology TEXT NOT NULL DEFAULT 'dedicated'
  CHECK (topology IN ('dedicated', 'shared'));
ALTER TABLE signups ADD COLUMN topology TEXT NOT NULL DEFAULT 'dedicated'
  CHECK (topology IN ('dedicated', 'shared'));

-- Only the provisioner holds the sealing key. Do not copy secrets into
-- installs.vars, job arguments, workflow results, logs or KV.
CREATE TABLE IF NOT EXISTS shared_workspaces (
  install_id TEXT PRIMARY KEY NOT NULL REFERENCES installs(id),
  sealed TEXT NOT NULL,
  -- The most recent approved domain change, keyed to one system job. The
  -- workflow can replay it after a failed KV publish without carrying
  -- domains or workspace secrets in job arguments or checkpoints.
  login_change TEXT,
  maintenance_at INTEGER NOT NULL DEFAULT 0,
  daily_at INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS shared_maintenance ON shared_workspaces(maintenance_at, install_id);
