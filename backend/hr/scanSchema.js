// Phase 4 HR-4b: the QR attendance scan log. Same pattern as hr/cardSchema.js: ONE source for both dialects. The SQLite demo and the tests run tables(pk) + SQLITE_TRIGGERS;
// sql/hr_phase4b.postgres.sql and its rollback are GENERATED:
//   node hr/scanSchema.js            > ../sql/hr_phase4b.postgres.sql
//   node hr/scanSchema.js --rollback > ../sql/hr_phase4b.rollback.postgres.sql
//
// card_scans  ONE append-only table: every PREVIEW (a staff member scanned a card), every CONFIRM (the one tap that records) and every refusal.
//   - It NEVER holds a QR token, a token hash, a photo or any camera data. The confirmation ticket is stored only as a SHA-256 of a random string that is not the card token.
//   - A preview that offers an action ('PREVIEW_ALLOWED') carries the ticket hash, the 60-second expiry and the card / person / shift / action / branch / scanner / session it is
//     BOUND to. The confirmation that records ('RECORDED_IN' / 'RECORDED_OUT') points at it (ticket_ref) and a unique index makes a ticket usable ONCE, even for two requests at the
//     same instant. A database trigger repeats the binding for hand-run SQL: the recording row must match the preview's card, person, shift, action, branch, scanner and session,
//     and must be written before the preview expires.
//   - Rows are never changed or deleted.
// The attendance table is NOT touched: a scan records through the same code as the manual buttons, and the attendance guards stay as they are.
const RESULTS = ['PREVIEW_ALLOWED', 'NOT_VALID_UNKNOWN', 'NOT_VALID_REVOKED', 'NOT_VALID_ENDED', 'NO_ACTION', 'DUPLICATE', 'RECORDED_IN', 'RECORDED_OUT', 'CONFIRM_REFUSED'];
const list = (a) => a.map((x) => `'${x}'`).join(',');

const tables = (pk) => `
CREATE TABLE IF NOT EXISTS card_scans (
  scan_id       ${pk},
  kind          TEXT NOT NULL CHECK (kind IN ('PREVIEW','CONFIRM')),
  result        TEXT NOT NULL CHECK (result IN (${list(RESULTS)})),
  reason        TEXT CHECK (reason IS NULL OR (length(reason) >= 1 AND length(reason) <= 40)),
  scanned_by    INTEGER NOT NULL REFERENCES users(user_id),
  cinema_id     INTEGER NOT NULL REFERENCES cinemas(cinema_id),
  card_id       INTEGER REFERENCES employee_cards(card_id),
  employee_id   INTEGER REFERENCES employees(employee_id),
  shift_id      INTEGER REFERENCES shifts(shift_id),
  action        TEXT CHECK (action IS NULL OR action IN ('IN','OUT')),
  attendance_id INTEGER REFERENCES attendance(attendance_id),
  ticket_hash   TEXT CHECK (ticket_hash IS NULL OR length(ticket_hash) = 64),
  session_ref   TEXT CHECK (session_ref IS NULL OR length(session_ref) = 64),
  expires_at    TEXT,
  ticket_ref    INTEGER REFERENCES card_scans(scan_id),
  created_at    TEXT NOT NULL,
  CHECK ((result = 'PREVIEW_ALLOWED') = (ticket_hash IS NOT NULL)),
  CHECK ((result = 'PREVIEW_ALLOWED') = (expires_at IS NOT NULL)),
  CHECK (result <> 'PREVIEW_ALLOWED' OR (kind = 'PREVIEW' AND card_id IS NOT NULL AND employee_id IS NOT NULL AND shift_id IS NOT NULL AND action IS NOT NULL AND session_ref IS NOT NULL)),
  CHECK (result NOT IN ('RECORDED_IN','RECORDED_OUT') OR (kind = 'CONFIRM' AND ticket_ref IS NOT NULL AND attendance_id IS NOT NULL AND card_id IS NOT NULL AND employee_id IS NOT NULL AND shift_id IS NOT NULL AND action IS NOT NULL AND session_ref IS NOT NULL)),
  CHECK (result <> 'RECORDED_IN' OR action = 'IN'),
  CHECK (result <> 'RECORDED_OUT' OR action = 'OUT'),
  CHECK (ticket_ref IS NULL OR kind = 'CONFIRM')
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_scan_ticket_hash ON card_scans (ticket_hash) WHERE ticket_hash IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS ux_scan_ticket_used ON card_scans (ticket_ref) WHERE result IN ('RECORDED_IN','RECORDED_OUT');
CREATE INDEX IF NOT EXISTS ix_scan_user ON card_scans (scanned_by, created_at);
CREATE INDEX IF NOT EXISTS ix_scan_card ON card_scans (card_id, created_at);
`;

const MSG = {
  log: 'card scan: the scan log is append-only',
  bound: 'card scan: a recording must match its preview (card, person, shift, action, branch, scanner, session) and come before it expires',
};
// the recording row must match an unexpired PREVIEW_ALLOWED row, field by field (all of these are NOT NULL on a recording row, so plain = is exact)
const MATCH = `EXISTS (SELECT 1 FROM card_scans p WHERE p.scan_id = NEW.ticket_ref AND p.result = 'PREVIEW_ALLOWED' AND p.card_id = NEW.card_id AND p.employee_id = NEW.employee_id AND p.shift_id = NEW.shift_id
  AND p.action = NEW.action AND p.cinema_id = NEW.cinema_id AND p.scanned_by = NEW.scanned_by AND p.session_ref = NEW.session_ref AND NEW.created_at <= p.expires_at)`;
const RECORDING = "NEW.result IN ('RECORDED_IN','RECORDED_OUT')";

const SQLITE_TRIGGERS = `
CREATE TRIGGER IF NOT EXISTS card_scan_guard_insert BEFORE INSERT ON card_scans WHEN ${RECORDING}
BEGIN
  SELECT RAISE(ABORT, '${MSG.bound}') WHERE NOT ${MATCH};
END;
CREATE TRIGGER IF NOT EXISTS card_scan_guard_update BEFORE UPDATE ON card_scans
BEGIN
  SELECT RAISE(ABORT, '${MSG.log}');
END;
CREATE TRIGGER IF NOT EXISTS card_scan_guard_delete BEFORE DELETE ON card_scans
BEGIN
  SELECT RAISE(ABORT, '${MSG.log}');
END;
`;

const POSTGRES_TRIGGERS = `
CREATE OR REPLACE FUNCTION card_scan_guard() RETURNS trigger AS $$
BEGIN
  IF TG_OP <> 'INSERT' THEN RAISE EXCEPTION '${MSG.log}'; END IF;
  IF ${RECORDING} AND NOT ${MATCH} THEN RAISE EXCEPTION '${MSG.bound}'; END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS card_scan_guard_trg ON card_scans;
CREATE TRIGGER card_scan_guard_trg BEFORE INSERT OR UPDATE OR DELETE ON card_scans FOR EACH ROW EXECUTE FUNCTION card_scan_guard();
`;

const postgresSql = () =>
  `-- Phase 4 HR-4b: the QR attendance scan log (Postgres). GENERATED from backend/hr/scanSchema.js.\n` +
  `-- Written only. NOT run on any database. Run by hand, on an isolated test branch, after a backup; TEST and production each need their own approval.\n` +
  `-- Needs the HR-1 to HR-4a tables first (users, cinemas, employees, shifts, attendance, employee_cards). It adds ONE table, four indexes, one function and one trigger.\n` +
  `-- It changes no existing table, column, constraint or row. Safe to re-run. Rollback: sql/hr_phase4b.rollback.postgres.sql (refuses while any scan row exists).\n` +
  `BEGIN;\n${tables('SERIAL PRIMARY KEY')}${POSTGRES_TRIGGERS}COMMIT;\n`;

const rollbackSql = () => `-- Undo sql/hr_phase4b.postgres.sql. GENERATED from backend/hr/scanSchema.js.
--
-- It REFUSES while any scan row exists: the scan log is the record of who was admitted by which card. Export it and decide with the owner first.
-- Do not roll the BACKEND back to a version before HR-4b while such rows exist.
BEGIN;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM card_scans) THEN
    RAISE EXCEPTION 'Scan records exist: this rollback refuses to run. Export them and decide with the owner first.';
  END IF;
END $$;

DROP TRIGGER IF EXISTS card_scan_guard_trg ON card_scans;
DROP TABLE IF EXISTS card_scans;
DROP FUNCTION IF EXISTS card_scan_guard();

COMMIT;
`;

module.exports = { RESULTS, tables, SQLITE_TRIGGERS, POSTGRES_TRIGGERS, postgresSql, rollbackSql };

if (require.main === module) {
  process.stdout.write(process.argv.includes('--rollback') ? rollbackSql() : postgresSql());
}
