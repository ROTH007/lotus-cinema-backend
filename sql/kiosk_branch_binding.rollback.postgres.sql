-- Rollback of sql/kiosk_branch_binding.postgres.sql. NOT YET APPLIED ANYWHERE.
-- Put the previous backend back FIRST, then run this. Take a snapshot before running.
-- Kiosks waiting for a cinema become ACTIVE again with their existing keys; revoked ones stay revoked.
-- The cinema assignments and lock counters are lost. audit_log rows stay (it is append-only).
BEGIN;

UPDATE kiosk_devices SET status = 'ACTIVE' WHERE status = 'NEEDS_BRANCH';

ALTER TABLE kiosk_devices DROP CONSTRAINT IF EXISTS kiosk_devices_status_check;
ALTER TABLE kiosk_devices ADD CONSTRAINT kiosk_devices_status_check
  CHECK (status IN ('PENDING', 'ACTIVE', 'REVOKED'));

ALTER TABLE kiosk_devices DROP COLUMN IF EXISTS cinema_id;
ALTER TABLE kiosk_devices DROP COLUMN IF EXISTS last_failed_at;
ALTER TABLE kiosk_devices DROP COLUMN IF EXISTS lock_count;

COMMIT;
