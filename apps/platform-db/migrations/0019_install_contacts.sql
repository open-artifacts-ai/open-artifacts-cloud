-- Cloud #721 (several owners, open-artifacts#3118): installs.owner_email
-- follows the hosted billing contact. seq is the billing contact change
-- (billing's contacts.seq) last applied to the install, so a scheduler tick
-- that read an older change can never write it over a newer one. Holds no
-- address. No foreign key. Additive.
CREATE TABLE IF NOT EXISTS install_contacts (
  install_id TEXT PRIMARY KEY,
  seq INTEGER NOT NULL,
  applied_at INTEGER NOT NULL
);
