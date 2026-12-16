-- branches.status: ACTIVE | TEMPORARILY_CLOSED | INACTIVE
--
-- Documents the column that already exists on the test database (phase2-test).
-- Written only. NOT run on any database yet. Production needs its own check first.
--
-- Safe to re-run: the column and the constraint are added only when missing.
-- The constraint is added NOT VALID and then validated, so existing rows are
-- checked without blocking a long lock on a busy table.

-- 1. Column (matches the test database: TEXT, NOT NULL, default ACTIVE).
--    Schema only: no row is read or changed to infer status from is_active.
ALTER TABLE branches ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'ACTIVE';
ALTER TABLE branches ALTER COLUMN status SET DEFAULT 'ACTIVE';
ALTER TABLE branches ALTER COLUMN status SET NOT NULL;

-- 2. Constraint: add only if missing, then validate it
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'branches'::regclass AND conname = 'branches_status_check'
  ) THEN
    ALTER TABLE branches
      ADD CONSTRAINT branches_status_check
      CHECK (status IN ('ACTIVE', 'TEMPORARILY_CLOSED', 'INACTIVE')) NOT VALID;
  END IF;
END $$;

ALTER TABLE branches VALIDATE CONSTRAINT branches_status_check;

