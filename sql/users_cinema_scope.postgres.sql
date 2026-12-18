-- users.cinema_id: which cinema a MANAGER is limited to (Phase 2, branch-scoped managers).
--
-- Written only. NOT run on any database. Test needs its own approval, production a separate one.
-- Rollback: sql/users_cinema_scope.rollback.postgres.sql
--
-- Meaning (enforced by the server, see the managerScope helper):
--   MANAGER with cinema_id NULL      head manager, sees everything (exactly as today)
--   MANAGER with a cinema_id         branch manager, sees only that cinema
--   any other role                   the value is ignored; only a SUPERADMIN can set it, and only on a MANAGER
-- The key is the cinema, not the branch: halls, showtimes, bookings and kiosk_devices all key on cinema_id,
-- and one cinema can have several branches.
--
-- Schema only: the column is nullable and no row is changed, so every existing user keeps today's access.
-- The foreign key has no ON DELETE action on purpose: deleting a cinema that still has a branch manager is
-- refused. ON DELETE SET NULL would quietly turn that manager into a head manager.
--
-- Safe to re-run: the column, the constraint and the index are added only when missing.
-- The constraint is added NOT VALID and then validated, so existing rows are checked without a long lock.

-- 1. Column
ALTER TABLE users ADD COLUMN IF NOT EXISTS cinema_id INTEGER;

-- 2. Foreign key to cinemas: add only if missing, then validate it
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'users'::regclass AND conname = 'users_cinema_id_fkey'
  ) THEN
    ALTER TABLE users
      ADD CONSTRAINT users_cinema_id_fkey
      FOREIGN KEY (cinema_id) REFERENCES cinemas(cinema_id) NOT VALID;
  END IF;
END $$;

ALTER TABLE users VALIDATE CONSTRAINT users_cinema_id_fkey;

-- 3. Index (only the scoped users are indexed; most rows stay NULL)
CREATE INDEX IF NOT EXISTS users_cinema_id_idx ON users (cinema_id) WHERE cinema_id IS NOT NULL;
