-- Undo sql/pos_phase3c2_recovery.postgres.sql. GENERATED from backend/pos/voidSchema.js. It NEVER deletes or edits a request.
--
-- It refuses while any request is WITHDRAWN or has been reassigned: those rows are a record of what a manager decided, and the
-- 3C rules cannot hold them. Do not roll the BACKEND back to a version before recovery while such rows exist either.
-- The assigned_* columns stay (empty or not); dropping them is manual, after an export (see the end).
BEGIN;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pos_void_requests WHERE status = 'WITHDRAWN' OR assigned_to IS NOT NULL) THEN
    RAISE EXCEPTION 'Withdrawn or reassigned requests exist: this rollback refuses to run. Export them and decide with the owner first.';
  END IF;
END $$;

CREATE OR REPLACE FUNCTION pos_void_req_guard() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'pos_void_requests rows are never deleted'; END IF;
  IF ROW(NEW.sale_id, NEW.cinema_id, NEW.requested_by, NEW.reason, NEW.created_at)
     IS DISTINCT FROM ROW(OLD.sale_id, OLD.cinema_id, OLD.requested_by, OLD.reason, OLD.created_at) THEN
    RAISE EXCEPTION 'void request: sale, cinema, requester, reason and time cannot change';
  END IF;
  IF NOT ((OLD.status = 'PENDING' AND NEW.status IN ('APPROVED','REJECTED','CANCELLED'))
       OR (OLD.status = 'APPROVED' AND NEW.status IN ('REVOKED','EXPIRED','COMPLETED'))) THEN
    RAISE EXCEPTION 'void request: % to % is not allowed', OLD.status, NEW.status;
  END IF;
  IF OLD.status = 'APPROVED' AND ROW(NEW.decided_by, NEW.decided_at, NEW.decision_note, NEW.approval_expires_at)
     IS DISTINCT FROM ROW(OLD.decided_by, OLD.decided_at, OLD.decision_note, OLD.approval_expires_at) THEN
    RAISE EXCEPTION 'void request: the approval cannot change';
  END IF;
  IF NEW.status IN ('APPROVED','REJECTED') AND NOT EXISTS (SELECT 1 FROM users u WHERE u.user_id = NEW.decided_by AND (u.role = 'SUPERADMIN' OR (u.role = 'MANAGER' AND (u.cinema_id IS NULL OR u.cinema_id = NEW.cinema_id)))) THEN
    RAISE EXCEPTION 'void request: the approver is not allowed to decide for this cinema';
  END IF;
  IF NEW.status = 'REVOKED' AND NOT EXISTS (SELECT 1 FROM users u WHERE u.user_id = NEW.closed_by AND (u.role = 'SUPERADMIN' OR (u.role = 'MANAGER' AND (u.cinema_id IS NULL OR u.cinema_id = NEW.cinema_id)))) THEN
    RAISE EXCEPTION 'void request: the approver is not allowed to revoke for this cinema';
  END IF;
  IF NEW.status = 'COMPLETED' AND NOT EXISTS (SELECT 1 FROM pos_voids WHERE request_id = OLD.request_id) THEN
    RAISE EXCEPTION 'void request: it is completed only by its reversal record';
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
CREATE OR REPLACE FUNCTION pos_voids_insert_check() RETURNS trigger AS $$
DECLARE r RECORD; s RECORD;
BEGIN
  SELECT * INTO r FROM pos_void_requests WHERE request_id = NEW.request_id FOR UPDATE;
  SELECT * INTO s FROM pos_sales WHERE sale_id = NEW.sale_id;
  IF r.request_id IS NULL OR s.sale_id IS NULL OR r.status <> 'APPROVED' OR r.sale_id <> NEW.sale_id
     OR r.cinema_id <> NEW.cinema_id OR s.cinema_id <> NEW.cinema_id
     OR s.total_cents <> NEW.refund_cents OR s.currency <> NEW.currency OR s.status <> 'PAID'
     OR r.requested_by <> NEW.requested_by OR r.created_at <> NEW.requested_at
     OR r.decided_by <> NEW.approved_by OR r.decided_at <> NEW.approved_at OR r.reason <> NEW.reason
     OR NEW.refunded_by <> r.requested_by OR NEW.refunded_at < r.decided_at OR NEW.refunded_at > r.approval_expires_at
     OR to_char(NEW.refunded_at::timestamptz AT TIME ZONE 'Asia/Phnom_Penh', 'YYYY-MM-DD') <> NEW.void_day
     OR NOT EXISTS (SELECT 1 FROM users u WHERE u.user_id = NEW.refunded_by AND u.role = 'POS_STAFF' AND u.cinema_id = NEW.cinema_id) THEN
    RAISE EXCEPTION 'void: the reversal does not match its approved request and its sale';
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;

ALTER TABLE pos_void_requests DROP CONSTRAINT IF EXISTS pos_void_req_assigned_ck;
ALTER TABLE pos_void_requests DROP CONSTRAINT IF EXISTS pos_void_req_status_ck;
ALTER TABLE pos_void_requests DROP CONSTRAINT IF EXISTS pos_void_req_shape_ck;
ALTER TABLE pos_void_requests ADD CONSTRAINT pos_void_req_status_ck
  CHECK (status IN ('PENDING','APPROVED','REJECTED','CANCELLED','REVOKED','EXPIRED','COMPLETED'));
ALTER TABLE pos_void_requests ADD CONSTRAINT pos_void_req_shape_ck CHECK (
    (status = 'PENDING' AND decided_by IS NULL AND decided_at IS NULL AND closed_at IS NULL AND completed_at IS NULL)
    OR (status = 'APPROVED' AND decided_by IS NOT NULL AND decided_at IS NOT NULL AND approval_expires_at IS NOT NULL AND closed_at IS NULL AND completed_at IS NULL)
    OR (status = 'REJECTED' AND decided_by IS NOT NULL AND decided_at IS NOT NULL AND decision_note IS NOT NULL AND closed_at IS NULL AND completed_at IS NULL)
    OR (status = 'CANCELLED' AND decided_by IS NULL AND closed_by IS NOT NULL AND closed_by = requested_by AND closed_at IS NOT NULL AND completed_at IS NULL)
    OR (status = 'REVOKED' AND decided_by IS NOT NULL AND closed_by IS NOT NULL AND closed_at IS NOT NULL AND completed_at IS NULL)
    OR (status = 'EXPIRED' AND decided_by IS NOT NULL AND closed_at IS NOT NULL AND completed_at IS NULL)
    OR (status = 'COMPLETED' AND decided_by IS NOT NULL AND completed_by IS NOT NULL AND completed_at IS NOT NULL AND closed_at IS NULL)
  );
DROP INDEX IF EXISTS ix_pos_void_req_assignee;

COMMIT;

-- DESTRUCTIVE, manual only, after an export of pos_void_requests:
-- ALTER TABLE pos_void_requests DROP COLUMN assigned_to, DROP COLUMN assigned_by, DROP COLUMN assigned_at, DROP COLUMN assigned_note;
