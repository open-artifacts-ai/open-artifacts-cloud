-- Cloud #862 gap fixes. Additive. Gated behind REFERRAL_INVITES.

-- Extra invites an admin gave one owner, on top of the base 6.
CREATE TABLE IF NOT EXISTS referral_quota_grants (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_sub TEXT NOT NULL,
  amount INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_referral_quota_grants_owner
  ON referral_quota_grants (owner_sub);

-- The invitee's extra free month, one per claim (the inviter's is in
-- referral_credits).
CREATE TABLE IF NOT EXISTS referral_invitee_credits (
  claim_id INTEGER PRIMARY KEY REFERENCES referral_claims(id),
  owner_sub TEXT NOT NULL,
  amount_cents INTEGER NOT NULL,
  stripe_credit_id TEXT,
  status TEXT NOT NULL DEFAULT 'banked',
  created_at INTEGER NOT NULL,
  applied_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_referral_invitee_credits_status
  ON referral_invitee_credits (status, owner_sub);

ALTER TABLE referral_credits ADD COLUMN applied_at INTEGER;
