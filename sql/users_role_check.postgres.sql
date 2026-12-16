-- users.role must be one of the official roles (config/roles.js).
--
-- Written only. NOT run on any database yet. Test needs its own approval,
-- production needs a separate approval.
-- Test check (read-only, done): roles present are CUSTOMER (4) and MANAGER (2).
--
-- Safe to re-run: the constraint is added only when missing.
-- NOT VALID then VALIDATE: existing rows are checked without a long lock.
-- A NULL role passes this CHECK (SQL CHECK semantics); the column default is CUSTOMER.

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'users'::regclass AND conname = 'users_role_check'
  ) THEN
    ALTER TABLE users
      ADD CONSTRAINT users_role_check
      CHECK (role IN ('CUSTOMER', 'MANAGER', 'TICKET_STAFF', 'SUPERADMIN')) NOT VALID;
  END IF;
END $$;

ALTER TABLE users VALIDATE CONSTRAINT users_role_check;
