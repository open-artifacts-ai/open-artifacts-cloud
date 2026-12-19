-- Hosted AI prepaid credit top-up grants and auto-reload preferences (open-artifacts#5212).
-- Confirmed grants are recorded idempotently from verified Stripe Checkout payment webhooks
-- and pulled by the tenant Worker over BillingGate (GET /ai/topups).

CREATE TABLE IF NOT EXISTS ai_topups (
  grant_id TEXT PRIMARY KEY,
  install_id TEXT NOT NULL,
  stripe_session_id TEXT NOT NULL UNIQUE,
  stripe_event_id TEXT NOT NULL,
  stripe_payment_intent_id TEXT,
  pack_usd INTEGER NOT NULL CHECK (pack_usd IN (5, 20)),
  credit_micro_usd INTEGER NOT NULL CHECK (credit_micro_usd > 0),
  kind TEXT NOT NULL DEFAULT 'prepaid_topup' CHECK (kind IN ('prepaid_topup', 'auto_reload')),
  user_id TEXT,
  scope_id TEXT NOT NULL DEFAULT 'workspace',
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS ai_topups_install_created
  ON ai_topups (install_id, created_at DESC, grant_id DESC);

CREATE UNIQUE INDEX IF NOT EXISTS ai_topups_payment_intent
  ON ai_topups (stripe_payment_intent_id)
  WHERE stripe_payment_intent_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS ai_auto_reload (
  install_id TEXT PRIMARY KEY,
  enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
  threshold_micro_usd INTEGER NOT NULL,
  pack_usd INTEGER NOT NULL CHECK (pack_usd IN (5, 20)),
  monthly_cap_micro_usd INTEGER NOT NULL,
  scope_id TEXT NOT NULL DEFAULT 'workspace',
  user_id TEXT,
  updated_at INTEGER NOT NULL
);
