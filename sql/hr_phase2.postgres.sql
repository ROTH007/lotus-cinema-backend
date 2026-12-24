-- Phase 4 HR-2: shifts and days off (Postgres). GENERATED from backend/hr/shiftSchema.js.
-- Written only. NOT run on any database. Run by hand, on an isolated test branch, after a backup; TEST and production each need their own approval.
-- Needs the HR-1 tables first (sql/hr_phase1.postgres.sql: employees, employee_assignments) and cinemas, users. It adds ONE table, its two indexes,
-- one function and one trigger. It changes no existing table, column, constraint or row. Safe to re-run.
-- Rollback: sql/hr_phase2.rollback.postgres.sql (refuses while any shift row exists).
BEGIN;

CREATE TABLE IF NOT EXISTS shifts (
  shift_id      SERIAL PRIMARY KEY,
  employee_id   INTEGER NOT NULL REFERENCES employees(employee_id),
  cinema_id     INTEGER NOT NULL REFERENCES cinemas(cinema_id),
  kind          TEXT NOT NULL CHECK (kind IN ('WORK','OFF')),
  shift_date    TEXT NOT NULL CHECK (length(shift_date) = 10 AND substr(shift_date, 5, 1) = '-' AND substr(shift_date, 8, 1) = '-'),
  start_time    TEXT NOT NULL CHECK (length(start_time) = 5 AND substr(start_time, 3, 1) = ':' AND substr(start_time, 1, 2) BETWEEN '00' AND '23' AND substr(start_time, 4, 2) BETWEEN '00' AND '59'),
  end_date      TEXT NOT NULL CHECK (length(end_date) = 10 AND substr(end_date, 5, 1) = '-' AND substr(end_date, 8, 1) = '-'),
  end_time      TEXT NOT NULL CHECK (length(end_time) = 5 AND substr(end_time, 3, 1) = ':' AND substr(end_time, 1, 2) BETWEEN '00' AND '23' AND substr(end_time, 4, 2) BETWEEN '00' AND '59'),
  note          TEXT CHECK (note IS NULL OR length(note) <= 200),
  status        TEXT NOT NULL DEFAULT 'PLANNED' CHECK (status IN ('PLANNED','CANCELLED')),
  version       INTEGER NOT NULL DEFAULT 1,
  copied_from   INTEGER REFERENCES shifts(shift_id),
  created_by    INTEGER NOT NULL REFERENCES users(user_id),
  created_at    TEXT NOT NULL,
  updated_by    INTEGER REFERENCES users(user_id),
  updated_at    TEXT,
  cancelled_by  INTEGER REFERENCES users(user_id),
  cancelled_at  TEXT,
  cancel_reason TEXT CHECK (cancel_reason IS NULL OR (length(trim(cancel_reason)) >= 3 AND length(cancel_reason) <= 300)),
  CHECK (shift_date || 'T' || start_time < end_date || 'T' || end_time),
  CHECK (end_date >= shift_date),
  CHECK (kind <> 'OFF' OR (start_time = '00:00' AND end_time = '00:00' AND end_date > shift_date)),
  CHECK ((status = 'CANCELLED') = (cancelled_at IS NOT NULL) AND (cancelled_at IS NULL) = (cancelled_by IS NULL) AND (cancelled_at IS NULL) = (cancel_reason IS NULL))
);
CREATE INDEX IF NOT EXISTS ix_shifts_branch_week ON shifts (cinema_id, shift_date) WHERE status = 'PLANNED';
CREATE INDEX IF NOT EXISTS ix_shifts_employee ON shifts (employee_id, shift_date);

CREATE OR REPLACE FUNCTION shifts_guard() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'shift: a shift is never deleted, cancel it'; END IF;
  PERFORM pg_advisory_xact_lock(7001, NEW.employee_id);
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'PLANNED' OR NEW.cancelled_at IS NOT NULL THEN RAISE EXCEPTION 'shift: a new shift is entered planned'; END IF;
  ELSE
    IF NEW.shift_id <> OLD.shift_id OR NEW.employee_id <> OLD.employee_id OR NEW.cinema_id <> OLD.cinema_id OR NEW.kind <> OLD.kind
       OR NEW.created_by <> OLD.created_by OR NEW.created_at <> OLD.created_at OR NEW.copied_from IS DISTINCT FROM OLD.copied_from THEN
      RAISE EXCEPTION 'shift: history is never rewritten';
    END IF;
    IF OLD.status = 'CANCELLED' THEN RAISE EXCEPTION 'shift: a cancelled shift never changes again'; END IF;
    IF NEW.status = 'CANCELLED' THEN
      IF NEW.shift_date <> OLD.shift_date OR NEW.start_time <> OLD.start_time OR NEW.end_date <> OLD.end_date OR NEW.end_time <> OLD.end_time THEN
        RAISE EXCEPTION 'shift: cancelling does not change the times';
      END IF;
      RETURN NEW;
    END IF;
    IF NEW.version <> OLD.version + 1 THEN RAISE EXCEPTION 'shift: every edit raises the version by one'; END IF;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM employees e WHERE e.employee_id = NEW.employee_id AND e.status <> 'ENDED' AND e.hire_date <= NEW.shift_date) THEN
    RAISE EXCEPTION 'shift: the employee is ended or not yet hired on that day';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM employee_assignments a WHERE a.employee_id = NEW.employee_id AND a.cinema_id = NEW.cinema_id AND a.voided_at IS NULL
                 AND a.start_date <= NEW.shift_date AND COALESCE(a.end_date, '9999-12-31') >= NEW.shift_date) THEN
    RAISE EXCEPTION 'shift: the employee is not assigned to that branch on that day';
  END IF;
  IF EXISTS (SELECT 1 FROM shifts o WHERE o.employee_id = NEW.employee_id AND o.status = 'PLANNED' AND o.shift_id <> NEW.shift_id
             AND o.shift_date || 'T' || o.start_time < NEW.end_date || 'T' || NEW.end_time AND NEW.shift_date || 'T' || NEW.start_time < o.end_date || 'T' || o.end_time) THEN
    RAISE EXCEPTION 'shift: it overlaps another planned shift or day off of this employee';
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS shifts_guard_trg ON shifts;
CREATE TRIGGER shifts_guard_trg BEFORE INSERT OR UPDATE OR DELETE ON shifts FOR EACH ROW EXECUTE FUNCTION shifts_guard();
COMMIT;
