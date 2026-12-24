// Phase 4 HR-1: employee profiles and branch assignments. One source for both dialects, like pos/voidSchema.js:
// the SQLite demo and the tests run tables(pk) + SQLITE_TRIGGERS; sql/hr_phase1.postgres.sql and its rollback are GENERATED:
//   node hr/schema.js            > ../sql/hr_phase1.postgres.sql
//   node hr/schema.js --rollback > ../sql/hr_phase1.rollback.postgres.sql
//
// An employee is an HR record. A login account is optional (employees.user_id, unique) and stays in `users`: nothing here writes to
// users, and no authorization decision reads these tables. The employee number is not stored: it is 'LC-' + employee_id padded to 4.
//
// Branch assignments are append-only history. end_date is the LAST day at that place (NULL = current); cinema_id NULL = head office.
//   - a row is never deleted and never rewritten: the only change a row can ever get is ONE of
//       closing  (end_date, closed_by, closed_at set: a transfer, or the end of employment)
//       voiding  (voided_by, voided_at, void_reason set, only while it is still open: a same-day correction)
//   - a correction voids the wrong open row and inserts its replacement (same start date, corrects_assignment_id set); both stay visible
//   - two live (not voided) assignments of one employee can never overlap, and only one can be open (unique index)
//   - an ended employee never gets another assignment, and employment cannot end while an assignment is still open
const tables = (pk) => `
CREATE TABLE IF NOT EXISTS employees (
  employee_id     ${pk},
  user_id         INTEGER UNIQUE REFERENCES users(user_id),
  full_name       TEXT NOT NULL CHECK (length(trim(full_name)) >= 2 AND length(full_name) <= 120),
  full_name_km    TEXT CHECK (full_name_km IS NULL OR length(full_name_km) <= 120),
  position        TEXT NOT NULL CHECK (length(trim(position)) >= 2 AND length(position) <= 80),
  department      TEXT NOT NULL CHECK (department IN ('FRONT_OF_HOUSE','CONCESSIONS','PROJECTION','CLEANING','SECURITY','MANAGEMENT','HEAD_OFFICE')),
  employment_type TEXT NOT NULL DEFAULT 'FULL_TIME' CHECK (employment_type IN ('FULL_TIME','PART_TIME','CONTRACT')),
  status          TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','ON_LEAVE','ENDED')),
  hire_date       TEXT NOT NULL CHECK (length(hire_date) = 10 AND hire_date >= '2000-01-01' AND hire_date <= '2100-12-31'),
  end_date        TEXT CHECK (end_date IS NULL OR length(end_date) = 10),
  phone           TEXT CHECK (phone IS NULL OR length(phone) <= 30),
  emergency_name  TEXT CHECK (emergency_name IS NULL OR length(emergency_name) <= 120),
  emergency_phone TEXT CHECK (emergency_phone IS NULL OR length(emergency_phone) <= 30),
  created_by      INTEGER NOT NULL REFERENCES users(user_id),
  created_at      TEXT NOT NULL,
  updated_by      INTEGER REFERENCES users(user_id),
  updated_at      TEXT,
  CHECK ((status = 'ENDED') = (end_date IS NOT NULL)),
  CHECK (end_date IS NULL OR end_date >= hire_date)
);
CREATE INDEX IF NOT EXISTS ix_emp_status ON employees (status);

CREATE TABLE IF NOT EXISTS employee_assignments (
  assignment_id  ${pk},
  employee_id    INTEGER NOT NULL REFERENCES employees(employee_id),
  cinema_id      INTEGER REFERENCES cinemas(cinema_id),
  start_date     TEXT NOT NULL CHECK (length(start_date) = 10),
  end_date       TEXT CHECK (end_date IS NULL OR length(end_date) = 10),
  reason         TEXT NOT NULL CHECK (length(trim(reason)) >= 3 AND length(reason) <= 300),
  created_by     INTEGER NOT NULL REFERENCES users(user_id),
  created_at     TEXT NOT NULL,
  closed_by      INTEGER REFERENCES users(user_id),
  closed_at      TEXT,
  voided_by      INTEGER REFERENCES users(user_id),
  voided_at      TEXT,
  void_reason    TEXT CHECK (void_reason IS NULL OR (length(trim(void_reason)) >= 10 AND length(void_reason) <= 300)),
  corrects_assignment_id INTEGER REFERENCES employee_assignments(assignment_id),
  CHECK (end_date IS NULL OR end_date >= start_date),
  CHECK ((end_date IS NULL) = (closed_at IS NULL) AND (closed_at IS NULL) = (closed_by IS NULL)),
  CHECK ((voided_at IS NULL) = (voided_by IS NULL) AND (voided_at IS NULL) = (void_reason IS NULL)),
  CHECK (voided_at IS NULL OR end_date IS NULL)
);
CREATE UNIQUE INDEX IF NOT EXISTS one_open_assignment ON employee_assignments (employee_id) WHERE end_date IS NULL AND voided_at IS NULL;
CREATE INDEX IF NOT EXISTS ix_asg_cinema_open ON employee_assignments (cinema_id) WHERE end_date IS NULL AND voided_at IS NULL;
CREATE INDEX IF NOT EXISTS ix_asg_employee ON employee_assignments (employee_id, start_date);
`;

const SQLITE_TRIGGERS = `
CREATE TRIGGER IF NOT EXISTS employees_guard_insert BEFORE INSERT ON employees
BEGIN
  SELECT RAISE(ABORT, 'employee: a new employee starts ACTIVE') WHERE NEW.status <> 'ACTIVE';
  SELECT RAISE(ABORT, 'employee: a customer account cannot be linked') WHERE NEW.user_id IS NOT NULL AND EXISTS (SELECT 1 FROM users u WHERE u.user_id = NEW.user_id AND u.role = 'CUSTOMER');
END;
CREATE TRIGGER IF NOT EXISTS employees_guard_update BEFORE UPDATE ON employees
BEGIN
  SELECT RAISE(ABORT, 'employee: an ended employment is final') WHERE OLD.status = 'ENDED';
  SELECT RAISE(ABORT, 'employee: the hire date does not change') WHERE NEW.hire_date <> OLD.hire_date;
  SELECT RAISE(ABORT, 'employee: a customer account cannot be linked') WHERE NEW.user_id IS NOT NULL AND NEW.user_id IS NOT OLD.user_id AND EXISTS (SELECT 1 FROM users u WHERE u.user_id = NEW.user_id AND u.role = 'CUSTOMER');
  SELECT RAISE(ABORT, 'employee: employment cannot end while an assignment is open') WHERE NEW.status = 'ENDED' AND EXISTS (SELECT 1 FROM employee_assignments a WHERE a.employee_id = OLD.employee_id AND a.end_date IS NULL AND a.voided_at IS NULL);
END;
CREATE TRIGGER IF NOT EXISTS employees_guard_delete BEFORE DELETE ON employees
BEGIN
  SELECT RAISE(ABORT, 'employee: an employee record is never deleted');
END;
CREATE TRIGGER IF NOT EXISTS asg_guard_insert BEFORE INSERT ON employee_assignments
BEGIN
  SELECT RAISE(ABORT, 'assignment: a new assignment is entered open and not voided') WHERE NEW.end_date IS NOT NULL OR NEW.closed_at IS NOT NULL OR NEW.voided_at IS NOT NULL;
  SELECT RAISE(ABORT, 'assignment: an ended employee has no new assignment') WHERE EXISTS (SELECT 1 FROM employees e WHERE e.employee_id = NEW.employee_id AND e.status = 'ENDED');
  SELECT RAISE(ABORT, 'assignment: it overlaps another assignment of this employee') WHERE EXISTS (SELECT 1 FROM employee_assignments o WHERE o.employee_id = NEW.employee_id AND o.voided_at IS NULL AND COALESCE(o.end_date, '9999-12-31') >= NEW.start_date);
  SELECT RAISE(ABORT, 'assignment: a correction replaces a voided assignment of the same employee') WHERE NEW.corrects_assignment_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM employee_assignments o WHERE o.assignment_id = NEW.corrects_assignment_id AND o.employee_id = NEW.employee_id AND o.voided_at IS NOT NULL);
END;
CREATE TRIGGER IF NOT EXISTS asg_guard_update BEFORE UPDATE ON employee_assignments
BEGIN
  SELECT RAISE(ABORT, 'assignment: history is never rewritten') WHERE NEW.assignment_id <> OLD.assignment_id OR NEW.employee_id <> OLD.employee_id OR NEW.cinema_id IS NOT OLD.cinema_id OR NEW.start_date <> OLD.start_date OR NEW.reason <> OLD.reason OR NEW.created_by <> OLD.created_by OR NEW.created_at <> OLD.created_at OR NEW.corrects_assignment_id IS NOT OLD.corrects_assignment_id;
  SELECT RAISE(ABORT, 'assignment: a closed or voided assignment never changes again') WHERE OLD.end_date IS NOT NULL OR OLD.voided_at IS NOT NULL;
  SELECT RAISE(ABORT, 'assignment: an open assignment is either closed or voided') WHERE (NEW.end_date IS NOT NULL) = (NEW.voided_at IS NOT NULL);
END;
CREATE TRIGGER IF NOT EXISTS asg_guard_delete BEFORE DELETE ON employee_assignments
BEGIN
  SELECT RAISE(ABORT, 'assignment: history is never deleted');
END;
`;

const POSTGRES_TRIGGERS = `
CREATE OR REPLACE FUNCTION employees_guard() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'employee: an employee record is never deleted'; END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'ACTIVE' THEN RAISE EXCEPTION 'employee: a new employee starts ACTIVE'; END IF;
    IF NEW.user_id IS NOT NULL AND EXISTS (SELECT 1 FROM users u WHERE u.user_id = NEW.user_id AND u.role = 'CUSTOMER') THEN
      RAISE EXCEPTION 'employee: a customer account cannot be linked';
    END IF;
  ELSE
    IF OLD.status = 'ENDED' THEN RAISE EXCEPTION 'employee: an ended employment is final'; END IF;
    IF NEW.hire_date <> OLD.hire_date THEN RAISE EXCEPTION 'employee: the hire date does not change'; END IF;
    IF NEW.status = 'ENDED' AND EXISTS (SELECT 1 FROM employee_assignments a WHERE a.employee_id = OLD.employee_id AND a.end_date IS NULL AND a.voided_at IS NULL) THEN
      RAISE EXCEPTION 'employee: employment cannot end while an assignment is open';
    END IF;
    IF NEW.user_id IS NOT NULL AND NEW.user_id IS DISTINCT FROM OLD.user_id AND EXISTS (SELECT 1 FROM users u WHERE u.user_id = NEW.user_id AND u.role = 'CUSTOMER') THEN
      RAISE EXCEPTION 'employee: a customer account cannot be linked';
    END IF;
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS employees_guard_trg ON employees;
CREATE TRIGGER employees_guard_trg BEFORE INSERT OR UPDATE ON employees FOR EACH ROW EXECUTE FUNCTION employees_guard();
DROP TRIGGER IF EXISTS employees_guard_del ON employees;
CREATE TRIGGER employees_guard_del BEFORE DELETE ON employees FOR EACH ROW EXECUTE FUNCTION employees_guard();

CREATE OR REPLACE FUNCTION asg_guard() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'assignment: history is never deleted'; END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.end_date IS NOT NULL OR NEW.closed_at IS NOT NULL OR NEW.voided_at IS NOT NULL THEN RAISE EXCEPTION 'assignment: a new assignment is entered open and not voided'; END IF;
    IF EXISTS (SELECT 1 FROM employees e WHERE e.employee_id = NEW.employee_id AND e.status = 'ENDED') THEN RAISE EXCEPTION 'assignment: an ended employee has no new assignment'; END IF;
    IF EXISTS (SELECT 1 FROM employee_assignments o WHERE o.employee_id = NEW.employee_id AND o.voided_at IS NULL AND COALESCE(o.end_date, '9999-12-31') >= NEW.start_date) THEN
      RAISE EXCEPTION 'assignment: it overlaps another assignment of this employee';
    END IF;
    IF NEW.corrects_assignment_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM employee_assignments o WHERE o.assignment_id = NEW.corrects_assignment_id AND o.employee_id = NEW.employee_id AND o.voided_at IS NOT NULL) THEN
      RAISE EXCEPTION 'assignment: a correction replaces a voided assignment of the same employee';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.assignment_id <> OLD.assignment_id OR NEW.employee_id <> OLD.employee_id OR NEW.cinema_id IS DISTINCT FROM OLD.cinema_id OR NEW.start_date <> OLD.start_date
     OR NEW.reason <> OLD.reason OR NEW.created_by <> OLD.created_by OR NEW.created_at <> OLD.created_at OR NEW.corrects_assignment_id IS DISTINCT FROM OLD.corrects_assignment_id THEN
    RAISE EXCEPTION 'assignment: history is never rewritten';
  END IF;
  IF OLD.end_date IS NOT NULL OR OLD.voided_at IS NOT NULL THEN RAISE EXCEPTION 'assignment: a closed or voided assignment never changes again'; END IF;
  IF (NEW.end_date IS NOT NULL) = (NEW.voided_at IS NOT NULL) THEN RAISE EXCEPTION 'assignment: an open assignment is either closed or voided'; END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS asg_guard_trg ON employee_assignments;
CREATE TRIGGER asg_guard_trg BEFORE INSERT OR UPDATE OR DELETE ON employee_assignments FOR EACH ROW EXECUTE FUNCTION asg_guard();
`;

const ROLE_CHECK = `
-- The HR role. HR is company-wide: it is never tied to one cinema.
ALTER TABLE users DROP CONSTRAINT IF EXISTS users_role_check;
ALTER TABLE users ADD CONSTRAINT users_role_check
  CHECK (role IN ('CUSTOMER', 'MANAGER', 'TICKET_STAFF', 'POS_STAFF', 'HR', 'SUPERADMIN')) NOT VALID;
ALTER TABLE users VALIDATE CONSTRAINT users_role_check;
ALTER TABLE users DROP CONSTRAINT IF EXISTS users_hr_scope_check;
ALTER TABLE users ADD CONSTRAINT users_hr_scope_check CHECK (role <> 'HR' OR cinema_id IS NULL) NOT VALID;
ALTER TABLE users VALIDATE CONSTRAINT users_hr_scope_check;
`;

const postgresSql = () =>
  `-- Phase 4 HR-1: HR role, employee profiles, branch assignments (Postgres). GENERATED from backend/hr/schema.js.\n` +
  `-- Written only. NOT run on any database. Run by hand, on an isolated test branch, after a snapshot; TEST and production each need their own approval.\n` +
  `-- Needs the users and cinemas tables and the POS (3A) migration (which set the current five-role check) first. It changes no existing row and\n` +
  `-- adds no column to users: one constraint is replaced (the role list gains HR) and one is added (HR has no cinema). Safe to re-run.\n` +
  `-- Rollback: sql/hr_phase1.rollback.postgres.sql (refuses while any HR account or employee exists).\n` +
  `BEGIN;\n${ROLE_CHECK}${tables('SERIAL PRIMARY KEY')}${POSTGRES_TRIGGERS}COMMIT;\n`;

const rollbackSql = () => `-- Undo sql/hr_phase1.postgres.sql. GENERATED from backend/hr/schema.js.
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
`;

module.exports = { tables, SQLITE_TRIGGERS, POSTGRES_TRIGGERS, postgresSql, rollbackSql };

if (require.main === module) {
  process.stdout.write(process.argv.includes('--rollback') ? rollbackSql() : postgresSql());
}
