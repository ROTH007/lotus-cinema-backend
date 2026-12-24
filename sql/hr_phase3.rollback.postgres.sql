-- Undo sql/hr_phase3.postgres.sql. GENERATED from backend/hr/attendanceSchema.js.
--
-- It REFUSES while any attendance row exists: those rows are the record of who worked and are never dropped silently. Export them and decide
-- with the owner first. Do not roll the BACKEND back to a version before HR-3 while such rows exist.
BEGIN;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM attendance) THEN
    RAISE EXCEPTION 'Attendance records exist: this rollback refuses to run. Export them and decide with the owner first.';
  END IF;
END $$;

DROP TRIGGER IF EXISTS attendance_shift_guard_trg ON shifts;
DROP TRIGGER IF EXISTS attendance_employee_guard_trg ON employees;
DROP TRIGGER IF EXISTS attendance_guard_trg ON attendance;
DROP TABLE IF EXISTS attendance;
DROP FUNCTION IF EXISTS attendance_guard();
DROP FUNCTION IF EXISTS attendance_shift_guard();
DROP FUNCTION IF EXISTS attendance_employee_guard();

COMMIT;
