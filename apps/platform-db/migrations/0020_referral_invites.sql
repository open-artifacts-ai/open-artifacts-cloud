-- Cloud #862 (Invites That Earn Free Months, Slice 1): referral invites,
-- claims and credit ledger. Additive. Gated behind REFERRAL_INVITES env var.

-- Each owner gets 6 invite codes (opaque, unguessable). A code is pending
-- until someone signs up with it (claimed) or the owner revokes it (revoked).
CREATE TABLE IF NOT EXISTS referral_invites (
  code TEXT PRIMARY KEY,
  owner_sub TEXT NOT NULL,
  owner_email TEXT NOT NULL,
  invited_email TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_referral_invites_owner
  ON referral_invites (owner_sub);

-- When an invitee signs up with a code, the claim is recorded. One claim per
-- invitee Google sub, ever (anti-abuse: no self-referral, no re-sign-up
-- farming). The qualifying_event fires when they publish or connect an agent.
CREATE TABLE IF NOT EXISTS referral_claims (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  code TEXT NOT NULL REFERENCES referral_invites(code),
  invitee_sub TEXT NOT NULL UNIQUE,
  invitee_email TEXT NOT NULL,
  inviter_sub TEXT NOT NULL,
  inviter_email TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'joined',
  qualifying_event TEXT,
  qualified_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_referral_claims_inviter
  ON referral_claims (inviter_sub);
CREATE INDEX IF NOT EXISTS idx_referral_claims_code
  ON referral_claims (code);

-- Earned free months ledger. Each row is one credit (1 Solo month or $10 off
-- Team). Idempotency: one credit per claim, enforced by UNIQUE on claim_id.
-- stripe_credit_id is set when the Stripe customer balance transaction is
-- created; null while payments aren't open (banked).
CREATE TABLE IF NOT EXISTS referral_credits (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_sub TEXT NOT NULL,
  claim_id INTEGER NOT NULL UNIQUE REFERENCES referral_claims(id),
  amount_cents INTEGER NOT NULL,
  stripe_credit_id TEXT,
  status TEXT NOT NULL DEFAULT 'banked',
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_referral_credits_owner
  ON referral_credits (owner_sub);
