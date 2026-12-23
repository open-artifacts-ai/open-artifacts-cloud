-- Grandfathered billing & verified subscription pricing snapshots
-- (open-artifacts-cloud#1089, open-artifacts#5702).
-- Additive nullable columns on tiers so existing rows remain valid without
-- downtime; populated atomically on subscription/checkout webhooks and via
-- the idempotent backfill script.

ALTER TABLE tiers ADD COLUMN price_id TEXT;
ALTER TABLE tiers ADD COLUMN unit_amount_cents INTEGER;
ALTER TABLE tiers ADD COLUMN currency TEXT;
ALTER TABLE tiers ADD COLUMN price_interval TEXT;
ALTER TABLE tiers ADD COLUMN interval_count INTEGER;
ALTER TABLE tiers ADD COLUMN price_quantity INTEGER;
ALTER TABLE tiers ADD COLUMN pricing_basis TEXT;
ALTER TABLE tiers ADD COLUMN price_source_subscription_id TEXT;
ALTER TABLE tiers ADD COLUMN price_observed_at INTEGER;
ALTER TABLE tiers ADD COLUMN offer_revision TEXT;
ALTER TABLE tiers ADD COLUMN pricing_legacy INTEGER;
ALTER TABLE tiers ADD COLUMN transition_ends_at INTEGER;
ALTER TABLE tiers ADD COLUMN has_payment_method INTEGER;
ALTER TABLE tiers ADD COLUMN sub_has_payment_method INTEGER;
ALTER TABLE tiers ADD COLUMN customer_has_payment_method INTEGER;
ALTER TABLE tiers ADD COLUMN last_customer_event_created INTEGER;
ALTER TABLE tiers ADD COLUMN current_period_end INTEGER;
ALTER TABLE tiers ADD COLUMN next_price_amount_cents INTEGER;
ALTER TABLE tiers ADD COLUMN next_price_currency TEXT;
ALTER TABLE tiers ADD COLUMN next_price_interval TEXT;
ALTER TABLE tiers ADD COLUMN next_price_interval_count INTEGER;
ALTER TABLE tiers ADD COLUMN next_price_effective_at INTEGER;
