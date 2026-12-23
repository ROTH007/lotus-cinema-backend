-- Undo sql/account_lifecycle.postgres.sql. Run it only if that migration was applied and must be withdrawn.
--
-- It REFUSES while any account is suspended or deactivated (the old code has no status, so they would silently become active
-- again) or still has a temporary password. Reactivate or finish those first. It never edits or deletes a user row.
--
-- READ THIS FIRST: the server code that checks the session version must be rolled back too, and the old code cannot revoke
-- anything: it ignores the version in a token. So every token issued before the rollback, including ones that were revoked
-- on purpose, works again until it expires (7 days), unless JWT_SECRET is changed on the host (that signs everybody out).
-- Therefore, if any session was ever revoked (any token_version above 0), this script refuses unless you confirm in the same
-- session, after changing JWT_SECRET:   SET lotus.jwt_secret_rotated = 'yes';
-- The users.token_version column is KEPT on purpose (it is harmless to old code): dropping it would restart the count at 0 when
-- the migration is applied again, and a token revoked at version 0 would work again.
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
    EXECUTE 'SELECT COUNT(*) FROM users WHERE token_version > 0' INTO n;
    IF n > 0 AND COALESCE(current_setting('lotus.jwt_secret_rotated', true), '') <> 'yes' THEN
      RAISE EXCEPTION 'rollback refused: % account(s) had sessions revoked, and the old code would honour those tokens again. Change JWT_SECRET, then SET lotus.jwt_secret_rotated = ''yes''; and run this again', n;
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
-- token_version is kept (see above)
ALTER TABLE users DROP COLUMN IF EXISTS status;

COMMIT;
