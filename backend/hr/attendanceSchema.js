// Phase 4 HR-3: attendance. Same pattern as hr/shiftSchema.js: ONE source for both dialects. The SQLite demo and the tests run
// tables(pk) + SQLITE_TRIGGERS; sql/hr_phase3.postgres.sql and its rollback are GENERATED:
//   node hr/attendanceSchema.js            > ../sql/hr_phase3.postgres.sql
//   node hr/attendanceSchema.js --rollback > ../sql/hr_phase3.rollback.postgres.sql
//
// One row = what happened on ONE planned WORK shift (HR-2): clock-in, clock-out, or an excused absence. Times are Phnom Penh wall-clock text
// 'YYYY-MM-DDTHH:MM' like shifts, so a night shift's clock-out is simply on the next day and everything compares as text in both dialects.
// ABSENCE IS NOT STORED: no row means nobody checked in; "absent" is derived once the shift has ended. A row is never deleted or silently rewritten:
// the first clock-out is a plain update; any other change of times is a CORRECTION (who, when, why, version + 1, the old and new values go to audit_log);
// a wrong row is VOIDED (kept, marked, final) and the shift can then be recorded again.
//
// The guard trigger is a floor under the application rules, also for hand-run SQL:
//   - insert: active; the shift is a PLANNED WORK shift of the same employee and branch
//   - one live record per shift (partial unique index); a person's records never overlap in time, and a record cannot open while an earlier one is still open
//   - Postgres: the trigger first takes pg_advisory_xact_lock(7001, employee_id), the SAME lock as shifts_guard and the transfer / end routes, so a check-in,
//     a shift edit and a transfer for one person are serialized.
// Two more floors, one on each existing table the routes already protect (the routes keep their friendlier 409s; these catch hand-run SQL and races):
//   - a shift with a live record that has a real check-in cannot be CANCELLED (void the record first; an excused shift has no check-in and can be)
//   - an employee with an open record (checked in, not out) cannot be ENDED (check out or correct first)
// Both fire only on that status change, take the same per-person lock first, and touch nothing else: transfers, overnight check-outs and corrections are unaffected.
const STAMP = (c) => `${c} IS NULL OR (length(${c}) = 16 AND substr(${c}, 5, 1) = '-' AND substr(${c}, 8, 1) = '-' AND substr(${c}, 11, 1) = 'T' AND substr(${c}, 14, 1) = ':' AND substr(${c}, 12, 2) BETWEEN '00' AND '23' AND substr(${c}, 15, 2) BETWEEN '00' AND '59')`;
const REASON = (c, min) => `${c} IS NULL OR (length(trim(${c})) >= ${min} AND length(${c}) <= 300)`;

const tables = (pk) => `
CREATE TABLE IF NOT EXISTS attendance (
  attendance_id     ${pk},
  shift_id          INTEGER NOT NULL REFERENCES shifts(shift_id),
  employee_id       INTEGER NOT NULL REFERENCES employees(employee_id),
  cinema_id         INTEGER NOT NULL REFERENCES cinemas(cinema_id),
  clock_in_at       TEXT CHECK (${STAMP('clock_in_at')}),
  clock_out_at      TEXT CHECK (${STAMP('clock_out_at')}),
  mark              TEXT CHECK (mark IS NULL OR mark = 'EXCUSED'),
  excuse_reason     TEXT CHECK (${REASON('excuse_reason', 3)}),
  status            TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','VOIDED')),
  note              TEXT CHECK (note IS NULL OR length(note) <= 200),
  version           INTEGER NOT NULL DEFAULT 1,
  in_by             INTEGER REFERENCES users(user_id),
  out_by            INTEGER REFERENCES users(user_id),
  corrected_by      INTEGER REFERENCES users(user_id),
  corrected_at      TEXT,
  correction_reason TEXT CHECK (${REASON('correction_reason', 10)}),
  voided_by         INTEGER REFERENCES users(user_id),
  voided_at         TEXT,
  void_reason       TEXT CHECK (${REASON('void_reason', 10)}),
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
`;

// the two overlap rules, once, as SQL fragments over NEW (insert: no id to exclude; update: exclude itself)
const OPEN_CLASH = (self) => `EXISTS (SELECT 1 FROM attendance o WHERE o.employee_id = NEW.employee_id AND o.status = 'ACTIVE'${self} AND o.clock_in_at IS NOT NULL AND o.clock_out_at IS NULL AND o.clock_in_at < COALESCE(NEW.clock_out_at, '9999-12-31T23:59'))`;
const SPAN_CLASH = (self) => `EXISTS (SELECT 1 FROM attendance o WHERE o.employee_id = NEW.employee_id AND o.status = 'ACTIVE'${self} AND o.clock_out_at IS NOT NULL AND o.clock_in_at < COALESCE(NEW.clock_out_at, '9999-12-31T23:59') AND NEW.clock_in_at < o.clock_out_at)`;
const SELF = ' AND o.attendance_id <> NEW.attendance_id';
const SHIFT_OK = `EXISTS (SELECT 1 FROM shifts s WHERE s.shift_id = NEW.shift_id AND s.kind = 'WORK' AND s.status = 'PLANNED' AND s.employee_id = NEW.employee_id AND s.cinema_id = NEW.cinema_id)`;
const TIMES_SAME = `NEW.clock_in_at IS OLD.clock_in_at AND NEW.clock_out_at IS OLD.clock_out_at`;
const FIRST_OUT = `OLD.clock_in_at IS NOT NULL AND OLD.clock_out_at IS NULL AND NEW.clock_out_at IS NOT NULL AND NEW.clock_in_at = OLD.clock_in_at AND NEW.corrected_at IS OLD.corrected_at`;

const LIVE_CHECK_IN = `EXISTS (SELECT 1 FROM attendance a WHERE a.shift_id = OLD.shift_id AND a.status = 'ACTIVE' AND a.clock_in_at IS NOT NULL)`;
const OPEN_RECORD = `EXISTS (SELECT 1 FROM attendance a WHERE a.employee_id = OLD.employee_id AND a.status = 'ACTIVE' AND a.clock_in_at IS NOT NULL AND a.clock_out_at IS NULL)`;
const MSG_CANCEL = 'shift: a shift with a recorded check-in cannot be cancelled, void the attendance record first';
const MSG_END = 'employee: employment cannot end while the person is still checked in, check them out or correct the record first';

const SQLITE_TRIGGERS = `
CREATE TRIGGER IF NOT EXISTS attendance_guard_insert BEFORE INSERT ON attendance
BEGIN
  SELECT RAISE(ABORT, 'attendance: a new record is entered active') WHERE NEW.status <> 'ACTIVE' OR NEW.voided_at IS NOT NULL;
  SELECT RAISE(ABORT, 'attendance: the record must belong to a planned work shift of the same employee and branch') WHERE NOT ${SHIFT_OK};
  SELECT RAISE(ABORT, 'attendance: an earlier record of this employee is still open') WHERE NEW.clock_in_at IS NOT NULL AND ${OPEN_CLASH('')};
  SELECT RAISE(ABORT, 'attendance: it overlaps another attendance record of this employee') WHERE NEW.clock_in_at IS NOT NULL AND ${SPAN_CLASH('')};
END;
CREATE TRIGGER IF NOT EXISTS attendance_guard_update BEFORE UPDATE ON attendance
BEGIN
  SELECT RAISE(ABORT, 'attendance: history is never rewritten') WHERE NEW.attendance_id <> OLD.attendance_id OR NEW.shift_id <> OLD.shift_id OR NEW.employee_id <> OLD.employee_id OR NEW.cinema_id <> OLD.cinema_id OR NEW.created_by <> OLD.created_by OR NEW.created_at <> OLD.created_at;
  SELECT RAISE(ABORT, 'attendance: a voided record never changes again') WHERE OLD.status = 'VOIDED';
  SELECT RAISE(ABORT, 'attendance: every change raises the version by one') WHERE NEW.version <> OLD.version + 1;
  SELECT RAISE(ABORT, 'attendance: voiding does not change the times') WHERE NEW.status = 'VOIDED' AND (NOT (${TIMES_SAME}) OR NEW.mark IS NOT OLD.mark OR NEW.excuse_reason IS NOT OLD.excuse_reason);
  SELECT RAISE(ABORT, 'attendance: an excuse is voided, not edited') WHERE NEW.status = 'ACTIVE' AND (NEW.mark IS NOT OLD.mark OR NEW.excuse_reason IS NOT OLD.excuse_reason);
  SELECT RAISE(ABORT, 'attendance: a change of times needs a correction with a reason') WHERE NEW.status = 'ACTIVE' AND NOT (${TIMES_SAME}) AND NOT (${FIRST_OUT}) AND (NEW.corrected_at IS NULL OR NEW.corrected_at IS OLD.corrected_at);
  SELECT RAISE(ABORT, 'attendance: an earlier record of this employee is still open') WHERE NEW.status = 'ACTIVE' AND NEW.clock_in_at IS NOT NULL AND ${OPEN_CLASH(SELF)};
  SELECT RAISE(ABORT, 'attendance: it overlaps another attendance record of this employee') WHERE NEW.status = 'ACTIVE' AND NEW.clock_in_at IS NOT NULL AND ${SPAN_CLASH(SELF)};
END;
CREATE TRIGGER IF NOT EXISTS attendance_guard_delete BEFORE DELETE ON attendance
BEGIN
  SELECT RAISE(ABORT, 'attendance: a record is never deleted, void it');
END;
CREATE TRIGGER IF NOT EXISTS attendance_shift_guard BEFORE UPDATE OF status ON shifts WHEN NEW.status = 'CANCELLED' AND OLD.status <> 'CANCELLED'
BEGIN
  SELECT RAISE(ABORT, '${MSG_CANCEL}') WHERE ${LIVE_CHECK_IN};
END;
CREATE TRIGGER IF NOT EXISTS attendance_employee_guard BEFORE UPDATE OF status ON employees WHEN NEW.status = 'ENDED' AND OLD.status <> 'ENDED'
BEGIN
  SELECT RAISE(ABORT, '${MSG_END}') WHERE ${OPEN_RECORD};
END;
`;

const POSTGRES_TRIGGERS = `
CREATE OR REPLACE FUNCTION attendance_guard() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'attendance: a record is never deleted, void it'; END IF;
  PERFORM pg_advisory_xact_lock(7001, NEW.employee_id);
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'ACTIVE' OR NEW.voided_at IS NOT NULL THEN RAISE EXCEPTION 'attendance: a new record is entered active'; END IF;
    IF NOT ${SHIFT_OK} THEN RAISE EXCEPTION 'attendance: the record must belong to a planned work shift of the same employee and branch'; END IF;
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
    IF ${OPEN_CLASH(SELF)} THEN RAISE EXCEPTION 'attendance: an earlier record of this employee is still open'; END IF;
    IF ${SPAN_CLASH(SELF)} THEN RAISE EXCEPTION 'attendance: it overlaps another attendance record of this employee'; END IF;
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS attendance_guard_trg ON attendance;
CREATE TRIGGER attendance_guard_trg BEFORE INSERT OR UPDATE OR DELETE ON attendance FOR EACH ROW EXECUTE FUNCTION attendance_guard();

-- Floors on the two existing tables. Trigger names sort before shifts_guard_trg / employees_guard_trg, so each takes the per-person lock itself (re-entrant).
CREATE OR REPLACE FUNCTION attendance_shift_guard() RETURNS trigger AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(7001, OLD.employee_id);
  IF ${LIVE_CHECK_IN} THEN RAISE EXCEPTION '${MSG_CANCEL}'; END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS attendance_shift_guard_trg ON shifts;
CREATE TRIGGER attendance_shift_guard_trg BEFORE UPDATE ON shifts FOR EACH ROW WHEN (NEW.status = 'CANCELLED' AND OLD.status <> 'CANCELLED') EXECUTE FUNCTION attendance_shift_guard();
CREATE OR REPLACE FUNCTION attendance_employee_guard() RETURNS trigger AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(7001, OLD.employee_id);
  IF ${OPEN_RECORD} THEN RAISE EXCEPTION '${MSG_END}'; END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS attendance_employee_guard_trg ON employees;
CREATE TRIGGER attendance_employee_guard_trg BEFORE UPDATE ON employees FOR EACH ROW WHEN (NEW.status = 'ENDED' AND OLD.status <> 'ENDED') EXECUTE FUNCTION attendance_employee_guard();
`;

const postgresSql = () =>
  `-- Phase 4 HR-3: attendance (Postgres). GENERATED from backend/hr/attendanceSchema.js.\n` +
  `-- Written only. NOT run on any database. Run by hand, on an isolated test branch, after a backup; TEST and production each need their own approval.\n` +
  `-- Needs the HR-1 and HR-2 tables first (sql/hr_phase1.postgres.sql, sql/hr_phase2.postgres.sql: employees, employee_assignments, shifts) and cinemas, users.\n` +
  `-- It adds ONE table, its four indexes, three functions and three triggers (one on attendance, one on shifts that refuses cancelling a checked-in shift,\n` +
  `-- one on employees that refuses ending someone still checked in). It changes no existing table, column, constraint, trigger or row. Safe to re-run.\n` +
  `-- Rollback: sql/hr_phase3.rollback.postgres.sql (refuses while any attendance row exists).\n` +
  `BEGIN;\n${tables('SERIAL PRIMARY KEY')}${POSTGRES_TRIGGERS}COMMIT;\n`;

const rollbackSql = () => `-- Undo sql/hr_phase3.postgres.sql. GENERATED from backend/hr/attendanceSchema.js.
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
`;

module.exports = { tables, SQLITE_TRIGGERS, POSTGRES_TRIGGERS, postgresSql, rollbackSql };

if (require.main === module) {
  process.stdout.write(process.argv.includes('--rollback') ? rollbackSql() : postgresSql());
}
