-- Kiosk branch binding (Postgres). NOT YET APPLIED ANYWHERE.
-- Needs sql/kiosk_phase2.postgres.sql first. Take a snapshot before running.
-- Apply together with the backend that understands NEEDS_BRANCH: the current backend only lets
-- ACTIVE devices sign in, so every kiosk moved to NEEDS_BRANCH stops working on this statement.
-- Safe to run twice. Rollback: sql/kiosk_branch_binding.rollback.postgres.sql
--
-- Not created here:
--   * locked_until, failed_count: already on kiosk_devices (locked_until is ISO-8601 text, like
--     every other time column in the kiosk tables).
--   * an audit table: audit_log already exists and is append-only. Kiosk security events go there as
--     entity = 'kiosk_device', entity_id = device_id, action = event, actor_type/actor_id = actor.
BEGIN;

ALTER TABLE kiosk_devices ADD COLUMN IF NOT EXISTS cinema_id INTEGER REFERENCES cinemas(cinema_id);
ALTER TABLE kiosk_devices ADD COLUMN IF NOT EXISTS last_failed_at TEXT;
-- how many times in a row the device has been locked; lets each lock last longer than the one before
ALTER TABLE kiosk_devices ADD COLUMN IF NOT EXISTS lock_count INTEGER NOT NULL DEFAULT 0;

-- allow the new status (the old check is found by its content, not by an assumed name)
DO $$
DECLARE c text;
BEGIN
  FOR c IN SELECT conname FROM pg_constraint
           WHERE conrelid = 'kiosk_devices'::regclass AND contype = 'c' AND pg_get_constraintdef(oid) LIKE '%status%'
  LOOP
    EXECUTE format('ALTER TABLE kiosk_devices DROP CONSTRAINT %I', c);
  END LOOP;
END $$;
ALTER TABLE kiosk_devices ADD CONSTRAINT kiosk_devices_status_check
  CHECK (status IN ('PENDING', 'NEEDS_BRANCH', 'ACTIVE', 'REVOKED'));

-- Working kiosks with no cinema wait for a manager. No cinema is chosen for them.
-- REVOKED stays REVOKED (assigning a cinema must never bring a revoked kiosk back).
-- PENDING (never enrolled, no key) stays PENDING.
INSERT INTO audit_log (actor_type, action, entity, entity_id, severity, detail_json, created_at)
  SELECT 'SYSTEM', 'NEEDS_BRANCH', 'kiosk_device', device_id, 'WARN', '{"reason":"branch binding migration"}',
         to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
  FROM kiosk_devices WHERE status = 'ACTIVE' AND cinema_id IS NULL;
UPDATE kiosk_devices SET status = 'NEEDS_BRANCH' WHERE status = 'ACTIVE' AND cinema_id IS NULL;

COMMIT;
