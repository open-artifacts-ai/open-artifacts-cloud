-- Additive. Never infer a fixture or a deletion right from a slug. All times
-- are epoch ms. No key material, test payloads or customer data.
ALTER TABLE jobs ADD COLUMN intermediate_version TEXT;

-- The typed step is a hint, never permission to install. Every use reopens
-- the signed redline record, current floor and template.
CREATE TABLE IF NOT EXISTS staging_fixture_class_steps (
  class_name TEXT NOT NULL,
  version TEXT NOT NULL,
  tag TEXT NOT NULL,
  PRIMARY KEY (class_name, version)
);

-- A generation identifies a physical install. A failed create reserves its
-- ID before installs exists. Only pre-signup hosted-ops records lack signup_id.
-- lease_id and expires_at are the last reservation (the TTL for disposables).
CREATE TABLE IF NOT EXISTS staging_fixtures (
  environment TEXT NOT NULL CHECK (environment = 'staging'),
  install_id TEXT NOT NULL PRIMARY KEY,
  signup_id TEXT UNIQUE,
  slug TEXT NOT NULL,
  created_by TEXT NOT NULL,
  provenance TEXT NOT NULL CHECK (provenance IN ('create', 'hosted-ops')),
  purpose TEXT NOT NULL,
  topology TEXT NOT NULL CHECK (topology IN ('dedicated', 'shared')),
  role_state TEXT NOT NULL CHECK (role_state IN ('preparing', 'retained', 'retiring', 'disposable', 'retired')),
  role TEXT,
  run_id TEXT,
  generation INTEGER NOT NULL CHECK (generation > 0),
  lease_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  last_activity_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  operator_hold INTEGER NOT NULL DEFAULT 0 CHECK (operator_hold IN (0, 1)),
  migration_held INTEGER NOT NULL DEFAULT 0 CHECK (migration_held IN (0, 1)),
  replaces_id TEXT,
  prepared_for TEXT,
  retire_at INTEGER,
  unreferenced_at INTEGER,
  last_scan_at INTEGER,
  -- The scheduler records a proof only after reading the live install.
  verified_version TEXT,
  progress_at INTEGER,
  verified_at INTEGER,
  verified_row_version INTEGER,
  verified_predecessor_row INTEGER,
  repair TEXT,
  CHECK (signup_id IS NOT NULL OR (provenance = 'hosted-ops' AND role IS NOT NULL)),
  CHECK ((role IS NOT NULL AND run_id IS NULL AND role_state <> 'disposable')
      OR (role IS NULL AND run_id IS NOT NULL AND role_state IN ('disposable', 'retired'))),
  UNIQUE (role, generation)
);
CREATE UNIQUE INDEX IF NOT EXISTS staging_fixture_retained ON staging_fixtures(role) WHERE role_state = 'retained';
CREATE UNIQUE INDEX IF NOT EXISTS staging_fixture_preparing ON staging_fixtures(role) WHERE role_state = 'preparing';
CREATE INDEX IF NOT EXISTS staging_fixture_due ON staging_fixtures(role_state, expires_at, install_id);
CREATE TRIGGER IF NOT EXISTS staging_fixture_identity
BEFORE UPDATE OF environment, install_id, signup_id, slug, created_by, provenance, purpose, topology, role, run_id, generation, replaces_id, prepared_for ON staging_fixtures
BEGIN
  SELECT RAISE(ABORT, 'immutable staging fixture identity');
END;

-- One pointer for the complete role set, including both bus endpoints.
-- Only the redline concurrency group may publish a prepared revision.
CREATE TABLE IF NOT EXISTS staging_fixture_sets (
  environment TEXT NOT NULL PRIMARY KEY CHECK (environment = 'staging'),
  target TEXT NOT NULL,
  published_target TEXT,
  revision INTEGER NOT NULL DEFAULT 0,
  bindings TEXT NOT NULL DEFAULT '{}',
  prepared TEXT,
  prepared_at INTEGER,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS staging_fixture_leases (
  lease_id TEXT NOT NULL,
  install_id TEXT NOT NULL REFERENCES staging_fixtures(install_id),
  generation INTEGER NOT NULL,
  run_id TEXT NOT NULL,
  purpose TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  released_at INTEGER,
  PRIMARY KEY (lease_id, install_id)
);
CREATE INDEX IF NOT EXISTS staging_fixture_busy ON staging_fixture_leases(install_id, generation, expires_at) WHERE released_at IS NULL;

-- Only pre-test setup may enter pending. Once tests start a lost runner
-- cannot turn a product verdict into an automatic retry.
CREATE TABLE IF NOT EXISTS staging_fixture_coverage (
  tag TEXT NOT NULL,
  suite TEXT NOT NULL CHECK (suite IN ('nightly', 'candidate')),
  state TEXT NOT NULL CHECK (state IN ('pending', 'running', 'passed', 'failed')),
  revision INTEGER NOT NULL,
  run_id TEXT NOT NULL,
  pending_since INTEGER,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (tag, suite)
);
CREATE TABLE IF NOT EXISTS staging_fixture_recoveries (
  tag TEXT NOT NULL,
  revision INTEGER NOT NULL,
  run_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (tag, revision)
);
