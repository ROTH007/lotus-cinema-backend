-- Undo sql/hr_phase2.postgres.sql. GENERATED from backend/hr/shiftSchema.js.
--
-- It REFUSES while any shift or day-off row exists: those rows are the roster history and are never dropped silently. Export them and decide
-- with the owner first. Do not roll the BACKEND back to a version before HR-2 while such rows exist.
BEGIN;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM shifts) THEN
    RAISE EXCEPTION 'Shifts exist: this rollback refuses to run. Export them and decide with the owner first.';
  END IF;
END $$;

DROP TRIGGER IF EXISTS shifts_guard_trg ON shifts;
DROP TABLE IF EXISTS shifts;
DROP FUNCTION IF EXISTS shifts_guard();

COMMIT;
