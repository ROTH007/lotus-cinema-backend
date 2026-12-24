-- Phase 4 HR-4a: employee ID cards and private photos (Postgres). GENERATED from backend/hr/cardSchema.js.
-- Written only. NOT run on any database. Run by hand, on an isolated test branch, after a backup; TEST and production each need their own approval.
-- Needs the HR-1, HR-2 and HR-3 tables first (employees) and users. It adds TWO tables, three indexes, three functions and three triggers (one of them on employees:
-- it revokes the cards of an employee whose employment ends). It changes no existing table, column, constraint or row. Safe to re-run.
-- Rollback: sql/hr_phase4a.rollback.postgres.sql (refuses while any card or photo row exists).
BEGIN;

CREATE TABLE IF NOT EXISTS employee_cards (
  card_id          SERIAL PRIMARY KEY,
  employee_id      INTEGER NOT NULL REFERENCES employees(employee_id),
  token_hash       TEXT NOT NULL UNIQUE CHECK (length(token_hash) = 64),
  pepper_id        TEXT NOT NULL CHECK (length(pepper_id) >= 1 AND length(pepper_id) <= 16),
  status           TEXT NOT NULL DEFAULT 'ISSUED' CHECK (status IN ('ISSUED','REVOKED')),
  issued_by        INTEGER NOT NULL REFERENCES users(user_id),
  issued_at        TEXT NOT NULL,
  replaces_card_id INTEGER REFERENCES employee_cards(card_id),
  revoked_by       INTEGER REFERENCES users(user_id),
  revoked_at       TEXT,
  revoke_kind      TEXT CHECK (revoke_kind IS NULL OR revoke_kind IN ('MANUAL','REISSUED','EMPLOYMENT_ENDED')),
  revoke_reason    TEXT CHECK (revoke_reason IS NULL OR (length(trim(revoke_reason)) >= 3 AND length(revoke_reason) <= 300)),
  CHECK ((status = 'REVOKED') = (revoked_at IS NOT NULL) AND (revoked_at IS NULL) = (revoked_by IS NULL) AND (revoked_at IS NULL) = (revoke_kind IS NULL) AND (revoked_at IS NULL) = (revoke_reason IS NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_card_employee_issued ON employee_cards (employee_id) WHERE status = 'ISSUED';
CREATE INDEX IF NOT EXISTS ix_card_employee ON employee_cards (employee_id, card_id);

CREATE TABLE IF NOT EXISTS employee_photos (
  photo_id    SERIAL PRIMARY KEY,
  employee_id INTEGER NOT NULL REFERENCES employees(employee_id),
  mime        TEXT NOT NULL CHECK (mime IN ('image/jpeg','image/png','image/webp')),
  data        TEXT NOT NULL,
  size_bytes  INTEGER NOT NULL CHECK (size_bytes > 0 AND size_bytes <= 524288),
  width       INTEGER NOT NULL CHECK (width > 0),
  height      INTEGER NOT NULL CHECK (height > 0),
  status      TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','REPLACED')),
  uploaded_by INTEGER NOT NULL REFERENCES users(user_id),
  uploaded_at TEXT NOT NULL,
  replaced_at TEXT,
  CHECK ((status = 'REPLACED') = (replaced_at IS NOT NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_photo_active ON employee_photos (employee_id) WHERE status = 'ACTIVE';

CREATE OR REPLACE FUNCTION card_guard() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'card: a card is never deleted, revoke it'; END IF;
  PERFORM pg_advisory_xact_lock(7001, NEW.employee_id);
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'ISSUED' OR NEW.revoked_at IS NOT NULL THEN RAISE EXCEPTION 'card: a new card is entered issued'; END IF;
    IF NOT EXISTS (SELECT 1 FROM employees e WHERE e.employee_id = NEW.employee_id AND e.status <> 'ENDED') THEN RAISE EXCEPTION 'card: an ended employee gets no card'; END IF;
    IF NEW.replaces_card_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM employee_cards o WHERE o.card_id = NEW.replaces_card_id AND o.employee_id = NEW.employee_id AND o.status = 'REVOKED') THEN RAISE EXCEPTION 'card: a reissue replaces a revoked card of the same employee'; END IF;
  ELSE
    IF NEW.card_id <> OLD.card_id OR NEW.employee_id <> OLD.employee_id OR NEW.token_hash <> OLD.token_hash OR NEW.pepper_id <> OLD.pepper_id OR NEW.issued_by <> OLD.issued_by OR NEW.issued_at <> OLD.issued_at OR NEW.replaces_card_id IS DISTINCT FROM OLD.replaces_card_id THEN RAISE EXCEPTION 'card: history is never rewritten'; END IF;
    IF OLD.status = 'REVOKED' THEN RAISE EXCEPTION 'card: a revoked card never changes again'; END IF;
    IF NEW.status <> 'REVOKED' THEN RAISE EXCEPTION 'card: the only change is revoking'; END IF;
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS card_guard_trg ON employee_cards;
CREATE TRIGGER card_guard_trg BEFORE INSERT OR UPDATE OR DELETE ON employee_cards FOR EACH ROW EXECUTE FUNCTION card_guard();

CREATE OR REPLACE FUNCTION photo_guard() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'photo: a photo is never deleted, replace it'; END IF;
  PERFORM pg_advisory_xact_lock(7001, NEW.employee_id);
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'ACTIVE' OR NEW.replaced_at IS NOT NULL THEN RAISE EXCEPTION 'photo: a new photo is entered active'; END IF;
    IF NOT EXISTS (SELECT 1 FROM employees e WHERE e.employee_id = NEW.employee_id AND e.status <> 'ENDED') THEN RAISE EXCEPTION 'photo: an ended employee gets no photo'; END IF;
  ELSE
    IF NEW.photo_id <> OLD.photo_id OR NEW.employee_id <> OLD.employee_id OR NEW.mime <> OLD.mime OR NEW.data <> OLD.data OR NEW.size_bytes <> OLD.size_bytes OR NEW.width <> OLD.width OR NEW.height <> OLD.height OR NEW.uploaded_by <> OLD.uploaded_by OR NEW.uploaded_at <> OLD.uploaded_at THEN RAISE EXCEPTION 'photo: a stored photo is never rewritten'; END IF;
    IF OLD.status = 'REPLACED' THEN RAISE EXCEPTION 'photo: a replaced photo never changes again'; END IF;
    IF NEW.status <> 'REPLACED' THEN RAISE EXCEPTION 'photo: the only change is replacing'; END IF;
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS photo_guard_trg ON employee_photos;
CREATE TRIGGER photo_guard_trg BEFORE INSERT OR UPDATE OR DELETE ON employee_photos FOR EACH ROW EXECUTE FUNCTION photo_guard();

-- Automatic revocation: when an employee becomes ENDED, every issued card of that person is revoked in the same statement. The name sorts after attendance_employee_guard_trg
-- and before employees_guard_trg; if a later guard refuses the ending, the whole statement (and this revocation) is rolled back.
CREATE OR REPLACE FUNCTION card_employee_end() RETURNS trigger AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(7001, OLD.employee_id);
  UPDATE employee_cards SET status = 'REVOKED', revoked_by = COALESCE(NEW.updated_by, OLD.created_by), revoked_at = to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), revoke_kind = 'EMPLOYMENT_ENDED', revoke_reason = 'Employment ended'
  WHERE employee_id = OLD.employee_id AND status = 'ISSUED';
  RETURN NEW;
END $$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS card_employee_end_trg ON employees;
CREATE TRIGGER card_employee_end_trg BEFORE UPDATE ON employees FOR EACH ROW WHEN (NEW.status = 'ENDED' AND OLD.status <> 'ENDED') EXECUTE FUNCTION card_employee_end();
COMMIT;
