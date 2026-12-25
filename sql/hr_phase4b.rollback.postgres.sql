-- Undo sql/hr_phase4b.postgres.sql. GENERATED from backend/hr/scanSchema.js.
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
