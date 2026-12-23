-- Staff account lifecycle (Postgres): account status, session version, forced password change.
--
-- Written only. NOT run on phase2-test or production. Needs its own approval for each. Rollback: sql/account_lifecycle.rollback.postgres.sql
-- Run by hand, on a test branch, after a snapshot. Safe to re-run: every step checks first. One transaction: all or nothing.
--
-- What it adds to users (no row is rewritten: the defaults are constants, so every existing account becomes ACTIVE with
-- session version 0, and tokens issued before this migration carry no version and are read as 0, so nobody is signed out):
--   status                ACTIVE | SUSPENDED | DEACTIVATED. Only ACTIVE accounts may sign in or use any API.
--   token_version         bumped to end every session of the account. It never goes down, so a reactivated account cannot get
--                         an old session back.
--   must_change_password  1 while the password is a temporary one: the session may only replace it.
--   password_expires_at   when a temporary password stops working (NULL for a normal password).
--   password_changed_at, status_reason, status_changed_at, status_changed_by   the current state; the history is in audit_log.
-- Plus one trigger on users (a floor under the application rules, also covering hand-run SQL):
--   * the last ACTIVE SUPERADMIN cannot be suspended, deactivated or demoted (the active SUPERADMIN rows are locked first, so two
--     simultaneous removals cannot both succeed);
--   * token_version cannot go down;
--   * a staff account (any role but CUSTOMER) cannot be deleted: history must stay.
-- Needs the Google sign-in and branch-scope migrations first (users.google_id, users.cinema_id are not touched here).

BEGIN;

ALTER TABLE users ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'ACTIVE';
ALTER TABLE users ADD COLUMN IF NOT EXISTS token_version INTEGER NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN IF NOT EXISTS must_change_password INTEGER NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN IF NOT EXISTS password_expires_at TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS password_changed_at TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS status_reason TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS status_changed_at TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS status_changed_by INTEGER;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'users'::regclass AND conname = 'users_status_check') THEN
    ALTER TABLE users ADD CONSTRAINT users_status_check CHECK (status IN ('ACTIVE','SUSPENDED','DEACTIVATED'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'users'::regclass AND conname = 'users_must_change_check') THEN
    ALTER TABLE users ADD CONSTRAINT users_must_change_check CHECK (must_change_password IN (0,1));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'users'::regclass AND conname = 'users_status_reason_check') THEN
    ALTER TABLE users ADD CONSTRAINT users_status_reason_check CHECK (status_reason IS NULL OR length(status_reason) <= 500);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'users'::regclass AND conname = 'users_status_changed_by_fkey') THEN
    ALTER TABLE users ADD CONSTRAINT users_status_changed_by_fkey FOREIGN KEY (status_changed_by) REFERENCES users(user_id);
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS users_not_active_idx ON users (status) WHERE status <> 'ACTIVE';

CREATE OR REPLACE FUNCTION users_account_guard() RETURNS trigger AS $$
DECLARE others INTEGER;
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.role <> 'CUSTOMER' THEN
      RAISE EXCEPTION 'account: a staff account is never deleted (suspend or deactivate it instead)';
    END IF;
    RETURN OLD;
  END IF;
  IF NEW.token_version < OLD.token_version THEN
    RAISE EXCEPTION 'account: the session version never goes down';
  END IF;
  IF OLD.role = 'SUPERADMIN' AND OLD.status = 'ACTIVE' AND (NEW.role <> 'SUPERADMIN' OR NEW.status <> 'ACTIVE') THEN
    PERFORM 1 FROM users WHERE role = 'SUPERADMIN' AND status = 'ACTIVE' ORDER BY user_id FOR UPDATE;
    SELECT COUNT(*) INTO others FROM users WHERE role = 'SUPERADMIN' AND status = 'ACTIVE' AND user_id <> OLD.user_id;
    IF others = 0 THEN
      RAISE EXCEPTION 'account: the last active SUPERADMIN cannot be suspended, deactivated or demoted';
    END IF;
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS users_account_guard ON users;
CREATE TRIGGER users_account_guard BEFORE UPDATE OR DELETE ON users FOR EACH ROW EXECUTE FUNCTION users_account_guard();

COMMIT;
