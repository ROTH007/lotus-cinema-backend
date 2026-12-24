-- Phase 4 HR-3: attendance (Postgres). GENERATED from backend/hr/attendanceSchema.js.
-- Written only. NOT run on any database. Run by hand, on an isolated test branch, after a backup; TEST and production each need their own approval.
-- Needs the HR-1 and HR-2 tables first (sql/hr_phase1.postgres.sql, sql/hr_phase2.postgres.sql: employees, employee_assignments, shifts) and cinemas, users.
-- It adds ONE table, its four indexes, three functions and three triggers (one on attendance, one on shifts that refuses cancelling a checked-in shift,
-- one on employees that refuses ending someone still checked in). It changes no existing table, column, constraint, trigger or row. Safe to re-run.
-- Rollback: sql/hr_phase3.rollback.postgres.sql (refuses while any attendance row exists).
BEGIN;

CREATE TABLE IF NOT EXISTS attendance (
  attendance_id     SERIAL PRIMARY KEY,
  shift_id          INTEGER NOT NULL REFERENCES shifts(shift_id),
  employee_id       INTEGER NOT NULL REFERENCES employees(employee_id),
  cinema_id         INTEGER NOT NULL REFERENCES cinemas(cinema_id),
  clock_in_at       TEXT CHECK (clock_in_at IS NULL OR (length(clock_in_at) = 16 AND substr(clock_in_at, 5, 1) = '-' AND substr(clock_in_at, 8, 1) = '-' AND substr(clock_in_at, 11, 1) = 'T' AND substr(clock_in_at, 14, 1) = ':' AND substr(clock_in_at, 12, 2) BETWEEN '00' AND '23' AND substr(clock_in_at, 15, 2) BETWEEN '00' AND '59')),
  clock_out_at      TEXT CHECK (clock_out_at IS NULL OR (length(clock_out_at) = 16 AND substr(clock_out_at, 5, 1) = '-' AND substr(clock_out_at, 8, 1) = '-' AND substr(clock_out_at, 11, 1) = 'T' AND substr(clock_out_at, 14, 1) = ':' AND substr(clock_out_at, 12, 2) BETWEEN '00' AND '23' AND substr(clock_out_at, 15, 2) BETWEEN '00' AND '59')),
  mark              TEXT CHECK (mark IS NULL OR mark = 'EXCUSED'),
  excuse_reason     TEXT CHECK (excuse_reason IS NULL OR (length(trim(excuse_reason)) >= 3 AND length(excuse_reason) <= 300)),
  status            TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','VOIDED')),
  note              TEXT CHECK (note IS NULL OR length(note) <= 200),
  version           INTEGER NOT NULL DEFAULT 1,
  in_by             INTEGER REFERENCES users(user_id),
  out_by            INTEGER REFERENCES users(user_id),
  corrected_by      INTEGER REFERENCES users(user_id),
  corrected_at      TEXT,
  correction_reason TEXT CHECK (correction_reason IS NULL OR (length(trim(correction_reason)) >= 10 AND length(correction_reason) <= 300)),
  voided_by         INTEGER REFERENCES users(user_id),
  voided_at         TEXT,
  void_reason       TEXT CHECK (void_reason IS NULL OR (length(trim(void_reason)) >= 10 AND length(void_reason) <= 300)),
  created_by        INTEGER NOT NULL REFERENCES users(user_id),
  created_at        TEXT NOT NULL,
  CHECK (clock_out_at IS NULL OR (clock_in_at IS NOT NULL AND clock_in_at < clock_out_at)),
  CHECK (clock_in_at IS NOT NULL OR mark IS NOT NULL),
  CHECK ((mark IS NOT NULL) = (excuse_reason IS NOT NULL)),
  CHECK (mark IS NULL OR (clock_in_at IS NULL AND clock_out_at IS NULL)),
  CHECK ((corrected_at IS NULL) = (corrected_by IS NULL) AND (corrected_at IS NULL) = (correction_reason IS NULL)),
  CHECK ((status = 'VOIDED') = (voided_at IS NOT NULL) AND (voided_at IS NULL) = (voided_by IS NULL) AND (voided_at IS NULL) = (void_reason IS NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_attendance_shift ON attendance (shift_id) WHERE status = 'ACTIVE';
CREATE INDEX IF NOT EXISTS ix_attendance_branch ON attendance (cinema_id, clock_in_at);
CREATE INDEX IF NOT EXISTS ix_attendance_employee ON attendance (employee_id, clock_in_at);
CREATE INDEX IF NOT EXISTS ix_attendance_open ON attendance (cinema_id) WHERE status = 'ACTIVE' AND clock_in_at IS NOT NULL AND clock_out_at IS NULL;

CREATE OR REPLACE FUNCTION attendance_guard() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'attendance: a record is never deleted, void it'; END IF;
  PERFORM pg_advisory_xact_lock(7001, NEW.employee_id);
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'ACTIVE' OR NEW.voided_at IS NOT NULL THEN RAISE EXCEPTION 'attendance: a new record is entered active'; END IF;
    IF NOT EXISTS (SELECT 1 FROM shifts s WHERE s.shift_id = NEW.shift_id AND s.kind = 'WORK' AND s.status = 'PLANNED' AND s.employee_id = NEW.employee_id AND s.cinema_id = NEW.cinema_id) THEN RAISE EXCEPTION 'attendance: the record must belong to a planned work shift of the same employee and branch'; END IF;
  ELSE
    IF NEW.attendance_id <> OLD.attendance_id OR NEW.shift_id <> OLD.shift_id OR NEW.employee_id <> OLD.employee_id OR NEW.cinema_id <> OLD.cinema_id
       OR NEW.created_by <> OLD.created_by OR NEW.created_at <> OLD.created_at THEN
      RAISE EXCEPTION 'attendance: history is never rewritten';
    END IF;
    IF OLD.status = 'VOIDED' THEN RAISE EXCEPTION 'attendance: a voided record never changes again'; END IF;
    IF NEW.version <> OLD.version + 1 THEN RAISE EXCEPTION 'attendance: every change raises the version by one'; END IF;
    IF NEW.status = 'VOIDED' THEN
      IF NEW.clock_in_at IS DISTINCT FROM OLD.clock_in_at OR NEW.clock_out_at IS DISTINCT FROM OLD.clock_out_at OR NEW.mark IS DISTINCT FROM OLD.mark OR NEW.excuse_reason IS DISTINCT FROM OLD.excuse_reason THEN
        RAISE EXCEPTION 'attendance: voiding does not change the times';
      END IF;
      RETURN NEW;
    END IF;
    IF NEW.mark IS DISTINCT FROM OLD.mark OR NEW.excuse_reason IS DISTINCT FROM OLD.excuse_reason THEN RAISE EXCEPTION 'attendance: an excuse is voided, not edited'; END IF;
    IF (NEW.clock_in_at IS DISTINCT FROM OLD.clock_in_at OR NEW.clock_out_at IS DISTINCT FROM OLD.clock_out_at)
       AND NOT (OLD.clock_in_at IS NOT NULL AND OLD.clock_out_at IS NULL AND NEW.clock_out_at IS NOT NULL AND NEW.clock_in_at = OLD.clock_in_at AND NEW.corrected_at IS NOT DISTINCT FROM OLD.corrected_at)
       AND (NEW.corrected_at IS NULL OR NEW.corrected_at IS NOT DISTINCT FROM OLD.corrected_at) THEN
      RAISE EXCEPTION 'attendance: a change of times needs a correction with a reason';
    END IF;
  END IF;
  IF NEW.clock_in_at IS NOT NULL THEN
    IF EXISTS (SELECT 1 FROM attendance o WHERE o.employee_id = NEW.employee_id AND o.status = 'ACTIVE' AND o.attendance_id <> NEW.attendance_id AND o.clock_in_at IS NOT NULL AND o.clock_out_at IS NULL AND o.clock_in_at < COALESCE(NEW.clock_out_at, '9999-12-31T23:59')) THEN RAISE EXCEPTION 'attendance: an earlier record of this employee is still open'; END IF;
    IF EXISTS (SELECT 1 FROM attendance o WHERE o.employee_id = NEW.employee_id AND o.status = 'ACTIVE' AND o.attendance_id <> NEW.attendance_id AND o.clock_out_at IS NOT NULL AND o.clock_in_at < COALESCE(NEW.clock_out_at, '9999-12-31T23:59') AND NEW.clock_in_at < o.clock_out_at) THEN RAISE EXCEPTION 'attendance: it overlaps another attendance record of this employee'; END IF;
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS attendance_guard_trg ON attendance;
CREATE TRIGGER attendance_guard_trg BEFORE INSERT OR UPDATE OR DELETE ON attendance FOR EACH ROW EXECUTE FUNCTION attendance_guard();

-- Floors on the two existing tables. Trigger names sort before shifts_guard_trg / employees_guard_trg, so each takes the per-person lock itself (re-entrant).
CREATE OR REPLACE FUNCTION attendance_shift_guard() RETURNS trigger AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(7001, OLD.employee_id);
  IF EXISTS (SELECT 1 FROM attendance a WHERE a.shift_id = OLD.shift_id AND a.status = 'ACTIVE' AND a.clock_in_at IS NOT NULL) THEN RAISE EXCEPTION 'shift: a shift with a recorded check-in cannot be cancelled, void the attendance record first'; END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS attendance_shift_guard_trg ON shifts;
CREATE TRIGGER attendance_shift_guard_trg BEFORE UPDATE ON shifts FOR EACH ROW WHEN (NEW.status = 'CANCELLED' AND OLD.status <> 'CANCELLED') EXECUTE FUNCTION attendance_shift_guard();
CREATE OR REPLACE FUNCTION attendance_employee_guard() RETURNS trigger AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(7001, OLD.employee_id);
  IF EXISTS (SELECT 1 FROM attendance a WHERE a.employee_id = OLD.employee_id AND a.status = 'ACTIVE' AND a.clock_in_at IS NOT NULL AND a.clock_out_at IS NULL) THEN RAISE EXCEPTION 'employee: employment cannot end while the person is still checked in, check them out or correct the record first'; END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS attendance_employee_guard_trg ON employees;
CREATE TRIGGER attendance_employee_guard_trg BEFORE UPDATE ON employees FOR EACH ROW WHEN (NEW.status = 'ENDED' AND OLD.status <> 'ENDED') EXECUTE FUNCTION attendance_employee_guard();
COMMIT;
