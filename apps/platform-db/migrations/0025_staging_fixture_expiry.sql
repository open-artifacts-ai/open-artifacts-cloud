-- The provisioner wins the race against renewal by freezing the exact
-- generation. The install, directory revoke and managed purge keep their
-- normal checkpoints. Only a verified teardown writes the receipt.
ALTER TABLE staging_fixtures ADD COLUMN expiry_started_at INTEGER;
ALTER TABLE staging_fixtures ADD COLUMN expiry_cleanup_job TEXT;
ALTER TABLE staging_fixtures ADD COLUMN expiry_verified_at INTEGER;

CREATE TRIGGER IF NOT EXISTS staging_fixture_expiry_fence
BEFORE UPDATE ON staging_fixtures
WHEN ((OLD.expiry_started_at IS NOT NULL OR OLD.role_state='retired') AND (
        NEW.expiry_started_at IS NOT OLD.expiry_started_at
        OR NEW.lease_id <> OLD.lease_id OR NEW.expires_at <> OLD.expires_at
        OR NEW.last_activity_at IS NOT OLD.last_activity_at))
  OR (OLD.role_state = 'retired' AND NEW.role_state <> 'retired')
  OR (OLD.lease_id = 'released-' || OLD.signup_id AND (
        NEW.lease_id <> OLD.lease_id OR NEW.expires_at <> OLD.expires_at))
  OR (OLD.expiry_verified_at IS NOT NULL AND (
        NEW.expiry_verified_at IS NOT OLD.expiry_verified_at
        OR NEW.expiry_cleanup_job IS NOT OLD.expiry_cleanup_job))
  OR (NEW.role_state = 'retired' AND NEW.expiry_verified_at IS NULL)
BEGIN
  SELECT RAISE(ABORT, 'staging fixture retirement is irreversible');
END;

CREATE TRIGGER IF NOT EXISTS staging_fixture_no_new_lease
BEFORE INSERT ON staging_fixture_leases
WHEN EXISTS (SELECT 1 FROM staging_fixtures f WHERE f.install_id = NEW.install_id
  AND (f.generation <> NEW.generation OR f.role_state IN ('retiring','retired')
    OR f.expiry_started_at IS NOT NULL))
BEGIN
  SELECT RAISE(ABORT, 'cannot lease a retired staging fixture');
END;

CREATE TRIGGER IF NOT EXISTS staging_fixture_no_renewal
BEFORE UPDATE OF lease_id,install_id,generation,expires_at,released_at ON staging_fixture_leases
WHEN NEW.released_at IS NULL AND EXISTS (
  SELECT 1 FROM staging_fixtures f WHERE f.install_id=NEW.install_id
    AND (f.generation<>NEW.generation OR f.role_state IN ('retiring','retired')
      OR f.expiry_started_at IS NOT NULL))
BEGIN
  SELECT RAISE(ABORT, 'cannot renew a retired staging fixture');
END;

-- A verified resource readback precedes the final managed state change.
-- Commit its receipt with that change, even if the workflow disappears
-- immediately after releasing the WFP lease or erasing the shared seal.
CREATE TRIGGER IF NOT EXISTS staging_fixture_deleted
AFTER UPDATE OF state ON installs
WHEN NEW.state='deleted' AND OLD.state<>'deleted' AND EXISTS (
  SELECT 1 FROM staging_fixtures WHERE install_id=NEW.id AND expiry_started_at IS NOT NULL)
BEGIN
  SELECT RAISE(ABORT, 'incomplete staging fixture cleanup')
    WHERE OLD.state<>'deleting' OR NOT EXISTS (
      SELECT 1 FROM staging_fixtures f JOIN jobs j ON j.id=f.expiry_cleanup_job
      JOIN install_lifecycle l ON l.install_id=f.install_id
      WHERE f.install_id=NEW.id AND f.slug=NEW.slug AND f.topology=NEW.topology
        AND f.role_state IN ('disposable','retiring') AND f.expiry_verified_at IS NULL
        AND f.operator_hold=0 AND f.migration_held=0 AND l.suspended_at IS NULL
        AND j.install_id=NEW.id AND j.signup_id IS f.signup_id AND j.status='running'
        AND j.actor_key='system:staging-fixtures' AND j.actor_kind='system' AND j.kind='purge')
       OR EXISTS (SELECT 1 FROM hosts WHERE install_id=NEW.id)
       OR EXISTS (SELECT 1 FROM shared_workspaces WHERE install_id=NEW.id);
  UPDATE install_lifecycle SET serving_mode='unmapped',updated_at=NEW.updated_at,
    deleted_at=coalesce(deleted_at,NEW.updated_at),purge_at=coalesce(purge_at,NEW.updated_at)
    WHERE install_id=NEW.id;
  DELETE FROM member_index WHERE install_id=NEW.id;
  DELETE FROM member_index_installs WHERE install_id=NEW.id;
  DELETE FROM signup_secret WHERE signup_id=(SELECT signup_id FROM staging_fixtures WHERE install_id=NEW.id);
  UPDATE staging_fixtures SET role_state='retired',expiry_verified_at=NEW.updated_at,updated_at=NEW.updated_at
    WHERE install_id=NEW.id;
END;
