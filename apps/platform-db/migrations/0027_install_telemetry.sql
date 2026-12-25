-- Hourly/daily metadata-only observability rollups per install (cloud #1132).
-- Holds ONLY counts, bytes, booleans, enums, versions, timestamps, and error
-- codes. Never stores customer content, artifact titles or bodies, comments,
-- Memory text, emails, or tokens.
CREATE TABLE IF NOT EXISTS install_telemetry (
  install_id TEXT PRIMARY KEY,
  collected_at INTEGER NOT NULL,
  source_version TEXT,
  status TEXT NOT NULL CHECK (status IN ('ok', 'unavailable', 'error')),
  error_code TEXT,
  last_active_at INTEGER,
  creators_30d INTEGER,
  storage_bytes INTEGER,
  members_total INTEGER,
  artifacts_total INTEGER,
  errors_24h INTEGER,
  ai_credits_used_pct INTEGER,
  snapshot_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS install_telemetry_collected_at
  ON install_telemetry (collected_at);
