-- Phase 2 production paid multi-workspace signup intents (open-artifacts-cloud#1175).
-- Holds short-lived slug reservations while a user completes Stripe Checkout for a
-- paid workspace, and tracks payment -> provisioning handoff.
-- Additive only. Re-runnable (IF NOT EXISTS). Gated behind Quonfig flag
-- `signup.multi_workspace_paid`.

CREATE TABLE IF NOT EXISTS paid_signup_intents (
  intent_id TEXT PRIMARY KEY,
  owner_sub TEXT NOT NULL,
  owner_email TEXT NOT NULL,
  owner_hd TEXT,
  slug TEXT NOT NULL,
  tier TEXT NOT NULL CHECK (tier IN ('solo', 'team')),
  billing_interval TEXT NOT NULL CHECK (billing_interval IN ('month', 'year')),
  seat_count INTEGER NOT NULL CHECK (seat_count >= 1),
  stripe_checkout_session_id TEXT,
  status TEXT NOT NULL CHECK (
    status IN (
      'pending_checkout',
      'checkout_open',
      'paid',
      'provisioning',
      'ready',
      'expired',
      'cancelled',
      'failed'
    )
  ),
  expires_at INTEGER NOT NULL,
  install_id TEXT,
  job_id TEXT,
  card_fingerprint_hash TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_paid_signup_intents_active_slug
  ON paid_signup_intents(slug)
  WHERE status IN ('pending_checkout', 'checkout_open', 'paid', 'provisioning');

CREATE UNIQUE INDEX IF NOT EXISTS idx_paid_signup_intents_checkout_session
  ON paid_signup_intents(stripe_checkout_session_id)
  WHERE stripe_checkout_session_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_paid_signup_intents_owner
  ON paid_signup_intents(owner_sub, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_paid_signup_intents_expiry
  ON paid_signup_intents(status, expires_at)
  WHERE status IN ('pending_checkout', 'checkout_open');
