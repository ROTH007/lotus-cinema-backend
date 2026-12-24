// Phase 4 HR-2: shifts and days off. Same pattern as hr/schema.js: ONE source for both dialects. The SQLite demo and the tests run
// tables(pk) + SQLITE_TRIGGERS; sql/hr_phase2.postgres.sql and its rollback are GENERATED:
//   node hr/shiftSchema.js            > ../sql/hr_phase2.postgres.sql
//   node hr/shiftSchema.js --rollback > ../sql/hr_phase2.rollback.postgres.sql
//
// A shift is a PLAN, not attendance (HR-3). One table holds both kinds: WORK (start and end times) and OFF (a whole day: 00:00 to 00:00 next day),
// so one overlap rule, one permission model and one audit cover both. Times are Phnom Penh wall-clock text like showtimes (no daylight saving).
// A shift STARTS on shift_date and ENDS on end_date (the same day or the next: a night shift). "YYYY-MM-DDTHH:MM" strings compare correctly as text
// in both dialects, which is how overlap is decided. A row is never deleted or rewritten: it is edited (times, note) or cancelled once.
//
// The guard trigger is a floor under the application rules, also for hand-run SQL:
//   - insert: planned, employee not ended and already hired, assigned to that branch on that day (non-voided assignment history)
//   - no overlap with another PLANNED row (work or off) of the same employee; back-to-back (end = next start) is allowed
//   - Postgres: the trigger first takes pg_advisory_xact_lock(7001, employee_id), so two simultaneous saves for one employee are serialized and the
//     second sees the first. The same lock is taken by the transfer / end routes before they cancel future shifts.
const TIME = (c) => `length(${c}) = 5 AND substr(${c}, 3, 1) = ':' AND substr(${c}, 1, 2) BETWEEN '00' AND '23' AND substr(${c}, 4, 2) BETWEEN '00' AND '59'`;
const DAY = (c) => `length(${c}) = 10 AND substr(${c}, 5, 1) = '-' AND substr(${c}, 8, 1) = '-'`;

const tables = (pk) => `
CREATE TABLE IF NOT EXISTS shifts (
  shift_id      ${pk},
  employee_id   INTEGER NOT NULL REFERENCES employees(employee_id),
  cinema_id     INTEGER NOT NULL REFERENCES cinemas(cinema_id),
  kind          TEXT NOT NULL CHECK (kind IN ('WORK','OFF')),
  shift_date    TEXT NOT NULL CHECK (${DAY('shift_date')}),
  start_time    TEXT NOT NULL CHECK (${TIME('start_time')}),
  end_date      TEXT NOT NULL CHECK (${DAY('end_date')}),
  end_time      TEXT NOT NULL CHECK (${TIME('end_time')}),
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
`;

const SQLITE_TRIGGERS = `
CREATE TRIGGER IF NOT EXISTS shifts_guard_insert BEFORE INSERT ON shifts
BEGIN
  SELECT RAISE(ABORT, 'shift: a new shift is entered planned') WHERE NEW.status <> 'PLANNED' OR NEW.cancelled_at IS NOT NULL;
  SELECT RAISE(ABORT, 'shift: the employee is ended or not yet hired on that day') WHERE NOT EXISTS (SELECT 1 FROM employees e WHERE e.employee_id = NEW.employee_id AND e.status <> 'ENDED' AND e.hire_date <= NEW.shift_date);
  SELECT RAISE(ABORT, 'shift: the employee is not assigned to that branch on that day') WHERE NOT EXISTS (SELECT 1 FROM employee_assignments a WHERE a.employee_id = NEW.employee_id AND a.cinema_id = NEW.cinema_id AND a.voided_at IS NULL AND a.start_date <= NEW.shift_date AND COALESCE(a.end_date, '9999-12-31') >= NEW.shift_date);
  SELECT RAISE(ABORT, 'shift: it overlaps another planned shift or day off of this employee') WHERE EXISTS (SELECT 1 FROM shifts o WHERE o.employee_id = NEW.employee_id AND o.status = 'PLANNED' AND o.shift_date || 'T' || o.start_time < NEW.end_date || 'T' || NEW.end_time AND NEW.shift_date || 'T' || NEW.start_time < o.end_date || 'T' || o.end_time);
END;
CREATE TRIGGER IF NOT EXISTS shifts_guard_update BEFORE UPDATE ON shifts
BEGIN
  SELECT RAISE(ABORT, 'shift: history is never rewritten') WHERE NEW.shift_id <> OLD.shift_id OR NEW.employee_id <> OLD.employee_id OR NEW.cinema_id <> OLD.cinema_id OR NEW.kind <> OLD.kind OR NEW.created_by <> OLD.created_by OR NEW.created_at <> OLD.created_at OR NEW.copied_from IS NOT OLD.copied_from;
  SELECT RAISE(ABORT, 'shift: a cancelled shift never changes again') WHERE OLD.status = 'CANCELLED';
  SELECT RAISE(ABORT, 'shift: cancelling does not change the times') WHERE NEW.status = 'CANCELLED' AND (NEW.shift_date <> OLD.shift_date OR NEW.start_time <> OLD.start_time OR NEW.end_date <> OLD.end_date OR NEW.end_time <> OLD.end_time);
  SELECT RAISE(ABORT, 'shift: every edit raises the version by one') WHERE NEW.status = 'PLANNED' AND NEW.version <> OLD.version + 1;
  SELECT RAISE(ABORT, 'shift: the employee is ended or not yet hired on that day') WHERE NEW.status = 'PLANNED' AND NOT EXISTS (SELECT 1 FROM employees e WHERE e.employee_id = NEW.employee_id AND e.status <> 'ENDED' AND e.hire_date <= NEW.shift_date);
  SELECT RAISE(ABORT, 'shift: the employee is not assigned to that branch on that day') WHERE NEW.status = 'PLANNED' AND NOT EXISTS (SELECT 1 FROM employee_assignments a WHERE a.employee_id = NEW.employee_id AND a.cinema_id = NEW.cinema_id AND a.voided_at IS NULL AND a.start_date <= NEW.shift_date AND COALESCE(a.end_date, '9999-12-31') >= NEW.shift_date);
  SELECT RAISE(ABORT, 'shift: it overlaps another planned shift or day off of this employee') WHERE NEW.status = 'PLANNED' AND EXISTS (SELECT 1 FROM shifts o WHERE o.employee_id = NEW.employee_id AND o.status = 'PLANNED' AND o.shift_id <> NEW.shift_id AND o.shift_date || 'T' || o.start_time < NEW.end_date || 'T' || NEW.end_time AND NEW.shift_date || 'T' || NEW.start_time < o.end_date || 'T' || o.end_time);
END;
CREATE TRIGGER IF NOT EXISTS shifts_guard_delete BEFORE DELETE ON shifts
BEGIN
  SELECT RAISE(ABORT, 'shift: a shift is never deleted, cancel it');
END;
`;

const POSTGRES_TRIGGERS = `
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
`;

const postgresSql = () =>
  `-- Phase 4 HR-2: shifts and days off (Postgres). GENERATED from backend/hr/shiftSchema.js.\n` +
  `-- Written only. NOT run on any database. Run by hand, on an isolated test branch, after a backup; TEST and production each need their own approval.\n` +
  `-- Needs the HR-1 tables first (sql/hr_phase1.postgres.sql: employees, employee_assignments) and cinemas, users. It adds ONE table, its two indexes,\n` +
  `-- one function and one trigger. It changes no existing table, column, constraint or row. Safe to re-run.\n` +
  `-- Rollback: sql/hr_phase2.rollback.postgres.sql (refuses while any shift row exists).\n` +
  `BEGIN;\n${tables('SERIAL PRIMARY KEY')}${POSTGRES_TRIGGERS}COMMIT;\n`;

const rollbackSql = () => `-- Undo sql/hr_phase2.postgres.sql. GENERATED from backend/hr/shiftSchema.js.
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
`;

module.exports = { tables, SQLITE_TRIGGERS, POSTGRES_TRIGGERS, postgresSql, rollbackSql };

if (require.main === module) {
  process.stdout.write(process.argv.includes('--rollback') ? rollbackSql() : postgresSql());
}
