-- Undo the guard changes of sql/pos_phase3c_voids.postgres.sql. It NEVER deletes a void, a void request or a sale.
--
-- Run it only if the 3C migration was applied and must be withdrawn, and only while NO void exists. Once a refund has been
-- recorded, pos_voids is a financial record: this script stops with an error instead of touching anything.
-- Do not roll the BACKEND code back to a version before 3C while voids exist either: an older backend does not know voids.
-- (It would still never count a voided sale as revenue, because a completed void sets pos_sales.status to VOIDED and the
-- older reports only sum PAID sales; it just could not show or reconcile the refunds.)
--
-- Before dropping the tables for good, export pos_void_requests, pos_voids and pos_void_counters, then run the commented block.
BEGIN;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pos_voids) THEN
    RAISE EXCEPTION 'Voids exist: this rollback refuses to run. Export them and decide with the owner first.';
  END IF;
  IF EXISTS (SELECT 1 FROM pos_sales WHERE status = 'VOIDED') THEN
    RAISE EXCEPTION 'Voided sales exist: this rollback refuses to run.';
  END IF;
END $$;

-- back to the strict 3A trigger: no sale can be edited at all
DROP TRIGGER IF EXISTS pos_sales_no_change ON pos_sales;
CREATE TRIGGER pos_sales_no_change BEFORE UPDATE OR DELETE ON pos_sales
  FOR EACH ROW EXECUTE FUNCTION pos_append_only();

-- the void triggers (their tables stay, empty or not)
DROP TRIGGER IF EXISTS pos_voids_after_insert ON pos_voids;
DROP TRIGGER IF EXISTS pos_voids_insert_check ON pos_voids;
DROP TRIGGER IF EXISTS pos_voids_no_change ON pos_voids;
DROP TRIGGER IF EXISTS pos_void_req_guard ON pos_void_requests;
DROP TRIGGER IF EXISTS pos_void_req_insert_check ON pos_void_requests;

COMMIT;

-- DESTRUCTIVE, manual only, after an export of all three tables:
-- DROP TABLE pos_voids;
-- DROP TABLE pos_void_requests;
-- DROP TABLE pos_void_counters;
-- DROP FUNCTION pos_sales_guard(), pos_void_req_insert_check(), pos_void_req_guard(), pos_voids_insert_check(), pos_voids_after_insert();
