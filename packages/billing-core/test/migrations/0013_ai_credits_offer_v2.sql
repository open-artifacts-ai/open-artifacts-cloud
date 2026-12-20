-- Offer v2 (open-artifacts-cloud#1014): widen pack_usd CHECK constraints on
-- ai_topups and ai_auto_reload to allow the repriced prepaid rollover packs
-- ($10 / 1,500 cr and $24 / 4,000 cr) while keeping legacy ($5 / $20) rows and
-- in-flight webhooks valid. SQLite cannot alter a CHECK constraint in place,
-- so each table is rebuilt with identical columns and indexes (as 0002_solo_tier.sql).

CREATE TABLE ai_topups_new (
  grant_id TEXT PRIMARY KEY,
  install_id TEXT NOT NULL,
  stripe_session_id TEXT NOT NULL UNIQUE,
  stripe_event_id TEXT NOT NULL,
  stripe_payment_intent_id TEXT,
  pack_usd INTEGER NOT NULL CHECK (pack_usd IN (5, 10, 20, 24)),
  credit_micro_usd INTEGER NOT NULL CHECK (credit_micro_usd > 0),
  kind TEXT NOT NULL DEFAULT 'prepaid_topup' CHECK (kind IN ('prepaid_topup', 'auto_reload')),
  user_id TEXT,
  scope_id TEXT NOT NULL DEFAULT 'workspace',
  created_at INTEGER NOT NULL
);

INSERT INTO ai_topups_new (
  grant_id, install_id, stripe_session_id, stripe_event_id,
  stripe_payment_intent_id, pack_usd, credit_micro_usd, kind,
  user_id, scope_id, created_at
) SELECT
  grant_id, install_id, stripe_session_id, stripe_event_id,
  stripe_payment_intent_id, pack_usd, credit_micro_usd, kind,
  user_id, scope_id, created_at
FROM ai_topups;

DROP TABLE ai_topups;
ALTER TABLE ai_topups_new RENAME TO ai_topups;

CREATE INDEX IF NOT EXISTS ai_topups_install_created
  ON ai_topups (install_id, created_at DESC, grant_id DESC);

CREATE UNIQUE INDEX IF NOT EXISTS ai_topups_payment_intent
  ON ai_topups (stripe_payment_intent_id)
  WHERE stripe_payment_intent_id IS NOT NULL;

CREATE TABLE ai_auto_reload_new (
  install_id TEXT PRIMARY KEY,
  enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
  threshold_micro_usd INTEGER NOT NULL,
  pack_usd INTEGER NOT NULL CHECK (pack_usd IN (5, 10, 20, 24)),
  monthly_cap_micro_usd INTEGER NOT NULL,
  scope_id TEXT NOT NULL DEFAULT 'workspace',
  user_id TEXT,
  updated_at INTEGER NOT NULL
);

INSERT INTO ai_auto_reload_new (
  install_id, enabled, threshold_micro_usd, pack_usd,
  monthly_cap_micro_usd, scope_id, user_id, updated_at
) SELECT
  install_id, enabled, threshold_micro_usd, pack_usd,
  monthly_cap_micro_usd, scope_id, user_id, updated_at
FROM ai_auto_reload;

DROP TABLE ai_auto_reload;
ALTER TABLE ai_auto_reload_new RENAME TO ai_auto_reload;
