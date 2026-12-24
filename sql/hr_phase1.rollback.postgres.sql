-- Undo sql/hr_phase1.postgres.sql. GENERATED from backend/hr/schema.js.
--
-- It REFUSES while any employee, assignment or HR account exists: those rows are people's records and history, and are never dropped
-- silently. Export them and decide with the owner first. Do not roll the BACKEND back to a version before HR while such rows exist.
BEGIN;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM employees) OR EXISTS (SELECT 1 FROM employee_assignments) THEN
    RAISE EXCEPTION 'Employees or assignments exist: this rollback refuses to run. Export them and decide with the owner first.';
  END IF;
  IF EXISTS (SELECT 1 FROM users WHERE role = 'HR') THEN
    RAISE EXCEPTION 'HR accounts exist: move or deactivate them first; this rollback refuses to run.';
  END IF;
END $$;

DROP TRIGGER IF EXISTS asg_guard_trg ON employee_assignments;
DROP TRIGGER IF EXISTS employees_guard_trg ON employees;
DROP TRIGGER IF EXISTS employees_guard_del ON employees;
DROP TABLE IF EXISTS employee_assignments;
DROP TABLE IF EXISTS employees;
DROP FUNCTION IF EXISTS asg_guard();
DROP FUNCTION IF EXISTS employees_guard();

ALTER TABLE users DROP CONSTRAINT IF EXISTS users_hr_scope_check;
ALTER TABLE users DROP CONSTRAINT IF EXISTS users_role_check;
ALTER TABLE users ADD CONSTRAINT users_role_check
  CHECK (role IN ('CUSTOMER', 'MANAGER', 'TICKET_STAFF', 'POS_STAFF', 'SUPERADMIN')) NOT VALID;
ALTER TABLE users VALIDATE CONSTRAINT users_role_check;

COMMIT;
