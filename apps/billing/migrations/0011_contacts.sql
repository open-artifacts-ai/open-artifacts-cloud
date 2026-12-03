-- The hosted billing contact (cloud #721, open-artifacts#3118): with several
-- instance owners, the instance hands billing to another owner with a signed
-- POST /contact. contacts holds each install's current contact (lowercased).
-- The scheduler seeds it from the platform's installs.owner_email (seq 0); a
-- handover compares against it and moves it to a new seq, the change feed the
-- scheduler reads back (GET /contacts?after=<seq>). An install with no row is
-- not seeded yet and can't hand over. contact_requests keeps every handover
-- by its requestId, so a repeat answers its first result.
-- Additive: two new tables, no existing row changes.
CREATE TABLE IF NOT EXISTS contacts (
  install_id TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  from_email TEXT NOT NULL,
  request_id TEXT NOT NULL,
  changed_at INTEGER NOT NULL,
  seq INTEGER NOT NULL DEFAULT 0,
  -- Stripe's customer email: stripe_seq is the contact seq it was last
  -- confirmed to hold (-1: dirty, a write may have left it behind);
  -- stripe_gen counts writers and dirty marks, so a confirmation only stands
  -- if none came after it; stripe_tried_at orders settle (least recent
  -- first); stripe_verify_at is a read-back due later; stripe_customer is
  -- the customer the confirmation was for (NULL: none mapped then), so a
  -- customer mapped after a handover makes the install due again.
  stripe_seq INTEGER NOT NULL DEFAULT 0,
  stripe_gen INTEGER NOT NULL DEFAULT 0,
  stripe_tried_at INTEGER,
  stripe_verify_at INTEGER,
  stripe_customer TEXT
);

CREATE INDEX IF NOT EXISTS contacts_seq ON contacts (seq);
CREATE INDEX IF NOT EXISTS contacts_stripe_due ON contacts (stripe_tried_at)
  WHERE stripe_seq < seq OR stripe_verify_at IS NOT NULL;

CREATE TABLE IF NOT EXISTS contact_requests (
  install_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  from_email TEXT NOT NULL,
  to_email TEXT NOT NULL,
  at INTEGER NOT NULL,
  PRIMARY KEY (install_id, request_id)
);
