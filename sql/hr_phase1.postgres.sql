-- Phase 4 HR-1: HR role, employee profiles, branch assignments (Postgres). GENERATED from backend/hr/schema.js.
-- Written only. NOT run on any database. Run by hand, on an isolated test branch, after a snapshot; TEST and production each need their own approval.
-- Needs the users and cinemas tables and the POS (3A) migration (which set the current five-role check) first. It changes no existing row and
-- adds no column to users: one constraint is replaced (the role list gains HR) and one is added (HR has no cinema). Safe to re-run.
-- Rollback: sql/hr_phase1.rollback.postgres.sql (refuses while any HR account or employee exists).
BEGIN;

-- The HR role. HR is company-wide: it is never tied to one cinema.
ALTER TABLE users DROP CONSTRAINT IF EXISTS users_role_check;
ALTER TABLE users ADD CONSTRAINT users_role_check
  CHECK (role IN ('CUSTOMER', 'MANAGER', 'TICKET_STAFF', 'POS_STAFF', 'HR', 'SUPERADMIN')) NOT VALID;
ALTER TABLE users VALIDATE CONSTRAINT users_role_check;
ALTER TABLE users DROP CONSTRAINT IF EXISTS users_hr_scope_check;
ALTER TABLE users ADD CONSTRAINT users_hr_scope_check CHECK (role <> 'HR' OR cinema_id IS NULL) NOT VALID;
ALTER TABLE users VALIDATE CONSTRAINT users_hr_scope_check;

CREATE TABLE IF NOT EXISTS employees (
  employee_id     SERIAL PRIMARY KEY,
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
  assignment_id  SERIAL PRIMARY KEY,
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
COMMIT;
