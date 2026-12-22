-- Undo the account side of sql/pos_phase3a.postgres.sql. It NEVER deletes sales: pos_sales, pos_sale_items and
-- pos_receipt_counters stay exactly as they are, with their append-only triggers.
--
-- Run it only if the POS migration was applied and must be withdrawn. Before it:
--   1. Stop the backend version that knows POS_STAFF (or accept that POS_STAFF logins stop working).
--   2. Have a Superadmin move every POS_STAFF account to another role (Manager Access). This script does not
--      change any account for you: it stops with an error while one is left.
-- To remove the sales tables as well, export them first, then run the commented block at the bottom by hand.
BEGIN;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM users WHERE role = 'POS_STAFF') THEN
    RAISE EXCEPTION 'POS_STAFF accounts still exist: move them to another role first';
  END IF;
END $$;

ALTER TABLE users DROP CONSTRAINT IF EXISTS users_pos_cinema_check;
ALTER TABLE users DROP CONSTRAINT IF EXISTS users_role_check;
ALTER TABLE users ADD CONSTRAINT users_role_check
  CHECK (role IN ('CUSTOMER', 'MANAGER', 'TICKET_STAFF', 'SUPERADMIN')) NOT VALID;
ALTER TABLE users VALIDATE CONSTRAINT users_role_check;

COMMIT;

-- DESTRUCTIVE, manual only, after an export of all three tables:
-- DROP TABLE pos_sale_items;
-- DROP TABLE pos_sales;
-- DROP TABLE pos_receipt_counters;
-- DROP FUNCTION pos_append_only();
