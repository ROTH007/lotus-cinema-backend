-- Undo sql/hr_phase4a.postgres.sql. GENERATED from backend/hr/cardSchema.js.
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
