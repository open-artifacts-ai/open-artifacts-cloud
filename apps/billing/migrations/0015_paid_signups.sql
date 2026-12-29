-- Paid multi-workspace signup checkout intents & atomic install binding
-- (open-artifacts-cloud#1175 Slice 2).
-- Additive table in BILLING_DB tracking dedicated Stripe Customers and
-- Checkout Sessions created before an install exists, reconciled via Stripe
-- webhooks or direct retrieval, and atomically bound to an install's `tiers`
-- row once provisioning creates it.

CREATE TABLE paid_signups (
  intent_id TEXT PRIMARY KEY,
  billing_ref TEXT UNIQUE NOT NULL,
  owner_sub TEXT NOT NULL,
  checkout_email TEXT NOT NULL,
  slug TEXT NOT NULL,
  tier TEXT NOT NULL CHECK (tier IN ('solo', 'team')),
  billing_interval TEXT NOT NULL CHECK (billing_interval IN ('month', 'year')),
  seat_count INTEGER NOT NULL CHECK (seat_count >= 1),
  stripe_customer_id TEXT UNIQUE,
  stripe_checkout_session_id TEXT UNIQUE,
  checkout_url TEXT,
  stripe_subscription_id TEXT,
  status TEXT NOT NULL CHECK (status IN ('pending_checkout', 'checkout_open', 'payment_pending', 'paid', 'bound', 'expired', 'cancelled', 'failed')),
  install_id TEXT UNIQUE,
  card_fingerprint_hash TEXT,
  price_id TEXT,
  unit_amount_cents INTEGER,
  currency TEXT,
  current_period_end INTEGER,
  expires_at INTEGER NOT NULL,
  paid_at INTEGER,
  bound_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX idx_paid_signups_status ON paid_signups(status, updated_at);
CREATE INDEX idx_paid_signups_customer ON paid_signups(stripe_customer_id);
