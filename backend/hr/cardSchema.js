// Phase 4 HR-4a: employee ID cards and private photos. Same pattern as hr/attendanceSchema.js: ONE source for both dialects. The SQLite demo and the tests run
// tables(pk) + SQLITE_TRIGGERS; sql/hr_phase4a.postgres.sql and its rollback are GENERATED:
//   node hr/cardSchema.js            > ../sql/hr_phase4a.postgres.sql
//   node hr/cardSchema.js --rollback > ../sql/hr_phase4a.rollback.postgres.sql
//
// employee_cards   one row per card ever issued. Only the keyed HASH of the QR token is stored (see hr/cardCrypto.js), never the token. A card is never deleted and
//                  never rewritten: the only change it can get is ONE revoke (who, when, why, and how: MANUAL, REISSUED, EMPLOYMENT_ENDED). One ISSUED card per employee
//                  (partial unique index); a reissue revokes the old card and inserts the new one (replaces_card_id) in ONE transaction.
// employee_photos  the private photo (cleaned bytes, base64 text like the other image tables). One ACTIVE photo per employee; a new one marks the old REPLACED, kept.
//                  Bytes, size and owner never change; never deleted; never served without a signed-in HR / Superadmin session.
// The database repeats the structural rules for hand-run SQL, and AUTOMATICALLY revokes the card of an employee whose employment ends (trigger on employees,
// which runs inside the same statement: the card is dead the moment the employment is, even without the route).
// Postgres: every trigger first takes pg_advisory_xact_lock(7001, employee_id), the SAME per-person lock as HR-2 / HR-3.
const REASON = (c, min) => `${c} IS NULL OR (length(trim(${c})) >= ${min} AND length(${c}) <= 300)`;

const tables = (pk) => `
CREATE TABLE IF NOT EXISTS employee_cards (
  card_id          ${pk},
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
  revoke_reason    TEXT CHECK (${REASON('revoke_reason', 3)}),
  CHECK ((status = 'REVOKED') = (revoked_at IS NOT NULL) AND (revoked_at IS NULL) = (revoked_by IS NULL) AND (revoked_at IS NULL) = (revoke_kind IS NULL) AND (revoked_at IS NULL) = (revoke_reason IS NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_card_employee_issued ON employee_cards (employee_id) WHERE status = 'ISSUED';
CREATE INDEX IF NOT EXISTS ix_card_employee ON employee_cards (employee_id, card_id);

CREATE TABLE IF NOT EXISTS employee_photos (
  photo_id    ${pk},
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
`;

const NOT_ENDED = (id) => `EXISTS (SELECT 1 FROM employees e WHERE e.employee_id = ${id} AND e.status <> 'ENDED')`;
const CARD_FIXED = 'NEW.card_id <> OLD.card_id OR NEW.employee_id <> OLD.employee_id OR NEW.token_hash <> OLD.token_hash OR NEW.pepper_id <> OLD.pepper_id OR NEW.issued_by <> OLD.issued_by OR NEW.issued_at <> OLD.issued_at';
const PHOTO_FIXED = 'NEW.photo_id <> OLD.photo_id OR NEW.employee_id <> OLD.employee_id OR NEW.mime <> OLD.mime OR NEW.data <> OLD.data OR NEW.size_bytes <> OLD.size_bytes OR NEW.width <> OLD.width OR NEW.height <> OLD.height OR NEW.uploaded_by <> OLD.uploaded_by OR NEW.uploaded_at <> OLD.uploaded_at';
const REPLACES_OK = `EXISTS (SELECT 1 FROM employee_cards o WHERE o.card_id = NEW.replaces_card_id AND o.employee_id = NEW.employee_id AND o.status = 'REVOKED')`;
const MSG = {
  ended: 'card: an ended employee gets no card', entered: 'card: a new card is entered issued', replaces: 'card: a reissue replaces a revoked card of the same employee',
  history: 'card: history is never rewritten', final: 'card: a revoked card never changes again', only: 'card: the only change is revoking', del: 'card: a card is never deleted, revoke it',
  pEnded: 'photo: an ended employee gets no photo', pEntered: 'photo: a new photo is entered active', pHistory: 'photo: a stored photo is never rewritten', pFinal: 'photo: a replaced photo never changes again',
  pOnly: 'photo: the only change is replacing', pDel: 'photo: a photo is never deleted, replace it',
};

const SQLITE_TRIGGERS = `
CREATE TRIGGER IF NOT EXISTS card_guard_insert BEFORE INSERT ON employee_cards
BEGIN
  SELECT RAISE(ABORT, '${MSG.entered}') WHERE NEW.status <> 'ISSUED' OR NEW.revoked_at IS NOT NULL;
  SELECT RAISE(ABORT, '${MSG.ended}') WHERE NOT ${NOT_ENDED('NEW.employee_id')};
  SELECT RAISE(ABORT, '${MSG.replaces}') WHERE NEW.replaces_card_id IS NOT NULL AND NOT ${REPLACES_OK};
END;
CREATE TRIGGER IF NOT EXISTS card_guard_update BEFORE UPDATE ON employee_cards
BEGIN
  SELECT RAISE(ABORT, '${MSG.history}') WHERE ${CARD_FIXED} OR NEW.replaces_card_id IS NOT OLD.replaces_card_id;
  SELECT RAISE(ABORT, '${MSG.final}') WHERE OLD.status = 'REVOKED';
  SELECT RAISE(ABORT, '${MSG.only}') WHERE NEW.status <> 'REVOKED';
END;
CREATE TRIGGER IF NOT EXISTS card_guard_delete BEFORE DELETE ON employee_cards
BEGIN
  SELECT RAISE(ABORT, '${MSG.del}');
END;
CREATE TRIGGER IF NOT EXISTS card_employee_end BEFORE UPDATE OF status ON employees WHEN NEW.status = 'ENDED' AND OLD.status <> 'ENDED'
BEGIN
  UPDATE employee_cards SET status = 'REVOKED', revoked_by = COALESCE(NEW.updated_by, OLD.created_by), revoked_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), revoke_kind = 'EMPLOYMENT_ENDED', revoke_reason = 'Employment ended'
  WHERE employee_id = OLD.employee_id AND status = 'ISSUED';
END;
CREATE TRIGGER IF NOT EXISTS photo_guard_insert BEFORE INSERT ON employee_photos
BEGIN
  SELECT RAISE(ABORT, '${MSG.pEntered}') WHERE NEW.status <> 'ACTIVE' OR NEW.replaced_at IS NOT NULL;
  SELECT RAISE(ABORT, '${MSG.pEnded}') WHERE NOT ${NOT_ENDED('NEW.employee_id')};
END;
CREATE TRIGGER IF NOT EXISTS photo_guard_update BEFORE UPDATE ON employee_photos
BEGIN
  SELECT RAISE(ABORT, '${MSG.pHistory}') WHERE ${PHOTO_FIXED};
  SELECT RAISE(ABORT, '${MSG.pFinal}') WHERE OLD.status = 'REPLACED';
  SELECT RAISE(ABORT, '${MSG.pOnly}') WHERE NEW.status <> 'REPLACED';
END;
CREATE TRIGGER IF NOT EXISTS photo_guard_delete BEFORE DELETE ON employee_photos
BEGIN
  SELECT RAISE(ABORT, '${MSG.pDel}');
END;
`;

const POSTGRES_TRIGGERS = `
CREATE OR REPLACE FUNCTION card_guard() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION '${MSG.del}'; END IF;
  PERFORM pg_advisory_xact_lock(7001, NEW.employee_id);
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'ISSUED' OR NEW.revoked_at IS NOT NULL THEN RAISE EXCEPTION '${MSG.entered}'; END IF;
    IF NOT ${NOT_ENDED('NEW.employee_id')} THEN RAISE EXCEPTION '${MSG.ended}'; END IF;
    IF NEW.replaces_card_id IS NOT NULL AND NOT ${REPLACES_OK} THEN RAISE EXCEPTION '${MSG.replaces}'; END IF;
  ELSE
    IF ${CARD_FIXED} OR NEW.replaces_card_id IS DISTINCT FROM OLD.replaces_card_id THEN RAISE EXCEPTION '${MSG.history}'; END IF;
    IF OLD.status = 'REVOKED' THEN RAISE EXCEPTION '${MSG.final}'; END IF;
    IF NEW.status <> 'REVOKED' THEN RAISE EXCEPTION '${MSG.only}'; END IF;
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS card_guard_trg ON employee_cards;
CREATE TRIGGER card_guard_trg BEFORE INSERT OR UPDATE OR DELETE ON employee_cards FOR EACH ROW EXECUTE FUNCTION card_guard();

CREATE OR REPLACE FUNCTION photo_guard() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION '${MSG.pDel}'; END IF;
  PERFORM pg_advisory_xact_lock(7001, NEW.employee_id);
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'ACTIVE' OR NEW.replaced_at IS NOT NULL THEN RAISE EXCEPTION '${MSG.pEntered}'; END IF;
    IF NOT ${NOT_ENDED('NEW.employee_id')} THEN RAISE EXCEPTION '${MSG.pEnded}'; END IF;
  ELSE
    IF ${PHOTO_FIXED} THEN RAISE EXCEPTION '${MSG.pHistory}'; END IF;
    IF OLD.status = 'REPLACED' THEN RAISE EXCEPTION '${MSG.pFinal}'; END IF;
    IF NEW.status <> 'REPLACED' THEN RAISE EXCEPTION '${MSG.pOnly}'; END IF;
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
`;

const postgresSql = () =>
  `-- Phase 4 HR-4a: employee ID cards and private photos (Postgres). GENERATED from backend/hr/cardSchema.js.\n` +
  `-- Written only. NOT run on any database. Run by hand, on an isolated test branch, after a backup; TEST and production each need their own approval.\n` +
  `-- Needs the HR-1, HR-2 and HR-3 tables first (employees) and users. It adds TWO tables, three indexes, three functions and three triggers (one of them on employees:\n` +
  `-- it revokes the cards of an employee whose employment ends). It changes no existing table, column, constraint or row. Safe to re-run.\n` +
  `-- Rollback: sql/hr_phase4a.rollback.postgres.sql (refuses while any card or photo row exists).\n` +
  `BEGIN;\n${tables('SERIAL PRIMARY KEY')}${POSTGRES_TRIGGERS}COMMIT;\n`;

const rollbackSql = () => `-- Undo sql/hr_phase4a.postgres.sql. GENERATED from backend/hr/cardSchema.js.
--
-- It REFUSES while any card or photo row exists: cards are the record of who could prove who they were, photos are personal data kept on purpose. Export them and decide
-- with the owner first. Do not roll the BACKEND back to a version before HR-4a while such rows exist.
BEGIN;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM employee_cards) OR EXISTS (SELECT 1 FROM employee_photos) THEN
    RAISE EXCEPTION 'Card or photo records exist: this rollback refuses to run. Export them and decide with the owner first.';
  END IF;
END $$;

DROP TRIGGER IF EXISTS card_employee_end_trg ON employees;
DROP TRIGGER IF EXISTS card_guard_trg ON employee_cards;
DROP TRIGGER IF EXISTS photo_guard_trg ON employee_photos;
DROP TABLE IF EXISTS employee_cards;
DROP TABLE IF EXISTS employee_photos;
DROP FUNCTION IF EXISTS card_employee_end();
DROP FUNCTION IF EXISTS card_guard();
DROP FUNCTION IF EXISTS photo_guard();

COMMIT;
`;

module.exports = { tables, SQLITE_TRIGGERS, POSTGRES_TRIGGERS, postgresSql, rollbackSql };

if (require.main === module) {
  process.stdout.write(process.argv.includes('--rollback') ? rollbackSql() : postgresSql());
}
