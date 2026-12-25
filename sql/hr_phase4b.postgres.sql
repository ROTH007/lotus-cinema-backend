-- Phase 4 HR-4b: the QR attendance scan log (Postgres). GENERATED from backend/hr/scanSchema.js.
-- Written only. NOT run on any database. Run by hand, on an isolated test branch, after a backup; TEST and production each need their own approval.
-- Needs the HR-1 to HR-4a tables first (users, cinemas, employees, shifts, attendance, employee_cards). It adds ONE table, four indexes, one function and one trigger.
-- It changes no existing table, column, constraint or row. Safe to re-run. Rollback: sql/hr_phase4b.rollback.postgres.sql (refuses while any scan row exists).
BEGIN;

CREATE TABLE IF NOT EXISTS card_scans (
  scan_id       SERIAL PRIMARY KEY,
  kind          TEXT NOT NULL CHECK (kind IN ('PREVIEW','CONFIRM')),
  result        TEXT NOT NULL CHECK (result IN ('PREVIEW_ALLOWED','NOT_VALID_UNKNOWN','NOT_VALID_REVOKED','NOT_VALID_ENDED','NO_ACTION','DUPLICATE','RECORDED_IN','RECORDED_OUT','CONFIRM_REFUSED')),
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

CREATE OR REPLACE FUNCTION card_scan_guard() RETURNS trigger AS $$
BEGIN
  IF TG_OP <> 'INSERT' THEN RAISE EXCEPTION 'card scan: the scan log is append-only'; END IF;
  IF NEW.result IN ('RECORDED_IN','RECORDED_OUT') AND NOT EXISTS (SELECT 1 FROM card_scans p WHERE p.scan_id = NEW.ticket_ref AND p.result = 'PREVIEW_ALLOWED' AND p.card_id = NEW.card_id AND p.employee_id = NEW.employee_id AND p.shift_id = NEW.shift_id
  AND p.action = NEW.action AND p.cinema_id = NEW.cinema_id AND p.scanned_by = NEW.scanned_by AND p.session_ref = NEW.session_ref AND NEW.created_at <= p.expires_at) THEN RAISE EXCEPTION 'card scan: a recording must match its preview (card, person, shift, action, branch, scanner, session) and come before it expires'; END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS card_scan_guard_trg ON card_scans;
CREATE TRIGGER card_scan_guard_trg BEFORE INSERT OR UPDATE OR DELETE ON card_scans FOR EACH ROW EXECUTE FUNCTION card_scan_guard();
COMMIT;
