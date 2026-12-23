-- Undo sql/account_lifecycle.postgres.sql. Run it only if that migration was applied and must be withdrawn.
--
-- It REFUSES while any account is suspended or deactivated (the old code has no status, so they would silently become active
-- again) or still has a temporary password. Reactivate or finish those first. It never edits or deletes a user row.
--
-- READ THIS FIRST: after the columns are gone the server code that checks the session version must be rolled back too, and
-- the old code cannot revoke anything. Every token issued before the rollback becomes valid again until it expires (7 days),
-- including ones that were revoked. If any session was revoked on purpose, change JWT_SECRET on the host at the same time
-- (that signs everybody out) and say so to the staff.
BEGIN;

DO $$
DECLARE n INTEGER;
BEGIN
  -- already rolled back (the columns are gone): nothing to check, nothing to undo
  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'users' AND column_name = 'status') THEN
    EXECUTE 'SELECT COUNT(*) FROM users WHERE status <> ''ACTIVE'' OR must_change_password <> 0' INTO n;
    IF n > 0 THEN
      RAISE EXCEPTION 'rollback refused: % account(s) are suspended, deactivated or on a temporary password', n;
    END IF;
  END IF;
END $$;

DROP TRIGGER IF EXISTS users_account_guard ON users;
DROP FUNCTION IF EXISTS users_account_guard();
DROP INDEX IF EXISTS users_not_active_idx;
ALTER TABLE users DROP CONSTRAINT IF EXISTS users_status_changed_by_fkey;
ALTER TABLE users DROP CONSTRAINT IF EXISTS users_status_reason_check;
ALTER TABLE users DROP CONSTRAINT IF EXISTS users_must_change_check;
ALTER TABLE users DROP CONSTRAINT IF EXISTS users_status_check;
ALTER TABLE users DROP COLUMN IF EXISTS status_changed_by;
ALTER TABLE users DROP COLUMN IF EXISTS status_changed_at;
ALTER TABLE users DROP COLUMN IF EXISTS status_reason;
ALTER TABLE users DROP COLUMN IF EXISTS password_changed_at;
ALTER TABLE users DROP COLUMN IF EXISTS password_expires_at;
ALTER TABLE users DROP COLUMN IF EXISTS must_change_password;
ALTER TABLE users DROP COLUMN IF EXISTS token_version;
ALTER TABLE users DROP COLUMN IF EXISTS status;

COMMIT;
