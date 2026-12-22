-- Phase 3C part 2: void recovery (Postgres). GENERATED from backend/pos/voidSchema.js. Run by hand, on a test branch, after a snapshot.
-- Needs sql/pos_phase3c_voids.postgres.sql first. Adds assigned_* columns and the WITHDRAWN status to pos_void_requests,
-- and replaces two functions (pos_void_req_guard, pos_voids_insert_check). It deletes nothing and rewrites no row.
-- Rollback: sql/pos_phase3c2_recovery.rollback.postgres.sql (refuses while any request is WITHDRAWN or reassigned).
BEGIN;

DO $$
BEGIN
  IF to_regclass('pos_void_requests') IS NULL OR to_regclass('pos_voids') IS NULL OR to_regclass('pos_void_counters') IS NULL
     OR to_regprocedure('pos_void_req_guard()') IS NULL OR to_regprocedure('pos_voids_insert_check()') IS NULL THEN
    RAISE EXCEPTION 'The void tables are missing: run sql/pos_phase3c_voids.postgres.sql first';
  END IF;
END $$;

ALTER TABLE pos_void_requests ADD COLUMN IF NOT EXISTS assigned_to INTEGER REFERENCES users(user_id);
ALTER TABLE pos_void_requests ADD COLUMN IF NOT EXISTS assigned_by INTEGER REFERENCES users(user_id);
ALTER TABLE pos_void_requests ADD COLUMN IF NOT EXISTS assigned_at TEXT;
ALTER TABLE pos_void_requests ADD COLUMN IF NOT EXISTS assigned_note TEXT CHECK (assigned_note IS NULL OR length(assigned_note) <= 500);

-- The 3C status list and per-status shape are replaced (found by what they say, whatever Postgres named them), then named.
DO $$
DECLARE c RECORD;
BEGIN
  FOR c IN SELECT conname FROM pg_constraint
            WHERE conrelid = 'pos_void_requests'::regclass AND contype = 'c' AND pg_get_constraintdef(oid) LIKE '%PENDING%' LOOP
    EXECUTE format('ALTER TABLE pos_void_requests DROP CONSTRAINT %I', c.conname);
  END LOOP;
END $$;
ALTER TABLE pos_void_requests DROP CONSTRAINT IF EXISTS pos_void_req_assigned_ck;
ALTER TABLE pos_void_requests ADD CONSTRAINT pos_void_req_status_ck
  CHECK (status IN ('PENDING','APPROVED','REJECTED','CANCELLED','REVOKED','EXPIRED','COMPLETED','WITHDRAWN'));
ALTER TABLE pos_void_requests ADD CONSTRAINT pos_void_req_shape_ck CHECK (
    (status = 'PENDING' AND decided_by IS NULL AND decided_at IS NULL AND closed_at IS NULL AND completed_at IS NULL)
    OR (status = 'APPROVED' AND decided_by IS NOT NULL AND decided_at IS NOT NULL AND approval_expires_at IS NOT NULL AND closed_at IS NULL AND completed_at IS NULL)
    OR (status = 'REJECTED' AND decided_by IS NOT NULL AND decided_at IS NOT NULL AND decision_note IS NOT NULL AND closed_at IS NULL AND completed_at IS NULL)
    OR (status = 'CANCELLED' AND decided_by IS NULL AND closed_by IS NOT NULL AND closed_by = requested_by AND closed_at IS NOT NULL AND completed_at IS NULL)
    OR (status = 'REVOKED' AND decided_by IS NOT NULL AND closed_by IS NOT NULL AND closed_at IS NOT NULL AND completed_at IS NULL)
    OR (status = 'EXPIRED' AND decided_by IS NOT NULL AND closed_at IS NOT NULL AND completed_at IS NULL)
    OR (status = 'COMPLETED' AND decided_by IS NOT NULL AND completed_by IS NOT NULL AND completed_at IS NOT NULL AND closed_at IS NULL)
    OR (status = 'WITHDRAWN' AND closed_by IS NOT NULL AND closed_at IS NOT NULL AND closed_note IS NOT NULL AND completed_at IS NULL)
  );
ALTER TABLE pos_void_requests ADD CONSTRAINT pos_void_req_assigned_ck CHECK (
    (assigned_to IS NULL AND assigned_by IS NULL AND assigned_at IS NULL AND assigned_note IS NULL)
    OR (assigned_to IS NOT NULL AND assigned_by IS NOT NULL AND assigned_at IS NOT NULL AND assigned_note IS NOT NULL
        AND decided_by IS NOT NULL AND assigned_to <> requested_by AND assigned_to <> decided_by));
CREATE INDEX IF NOT EXISTS ix_pos_void_req_assignee ON pos_void_requests (assigned_to) WHERE assigned_to IS NOT NULL;

-- Part 2 of the request guard: adds WITHDRAWN and the reassignment (APPROVED -> APPROVED with a new assigned_to).
CREATE OR REPLACE FUNCTION pos_void_req_guard() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'pos_void_requests rows are never deleted'; END IF;
  IF ROW(NEW.sale_id, NEW.cinema_id, NEW.requested_by, NEW.reason, NEW.created_at)
     IS DISTINCT FROM ROW(OLD.sale_id, OLD.cinema_id, OLD.requested_by, OLD.reason, OLD.created_at) THEN
    RAISE EXCEPTION 'void request: sale, cinema, requester, reason and time cannot change';
  END IF;
  IF NOT ((OLD.status = 'PENDING' AND NEW.status IN ('APPROVED','REJECTED','CANCELLED','WITHDRAWN'))
       OR (OLD.status = 'APPROVED' AND NEW.status IN ('APPROVED','REVOKED','EXPIRED','COMPLETED','WITHDRAWN'))) THEN
    RAISE EXCEPTION 'void request: % to % is not allowed', OLD.status, NEW.status;
  END IF;
  IF OLD.status = 'APPROVED' AND ROW(NEW.decided_by, NEW.decided_at, NEW.decision_note, NEW.approval_expires_at)
     IS DISTINCT FROM ROW(OLD.decided_by, OLD.decided_at, OLD.decision_note, OLD.approval_expires_at) THEN
    RAISE EXCEPTION 'void request: the approval cannot change';
  END IF;
  IF OLD.assigned_to IS NOT NULL AND NEW.assigned_to IS NULL THEN
    RAISE EXCEPTION 'void request: an assignment cannot be removed';
  END IF;
  IF ROW(NEW.assigned_to, NEW.assigned_by, NEW.assigned_at, NEW.assigned_note)
     IS DISTINCT FROM ROW(OLD.assigned_to, OLD.assigned_by, OLD.assigned_at, OLD.assigned_note) THEN
    IF NOT (OLD.status = 'APPROVED' AND NEW.status = 'APPROVED') OR NEW.assigned_to IS NOT DISTINCT FROM OLD.assigned_to
       OR NEW.assigned_at IS NOT DISTINCT FROM OLD.assigned_at THEN
      RAISE EXCEPTION 'void request: only an approved refund can be reassigned, and it must name a new person';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM users u WHERE u.user_id = NEW.assigned_to AND u.role = 'POS_STAFF' AND u.cinema_id = NEW.cinema_id) THEN
      RAISE EXCEPTION 'void request: the refund can only be assigned to a POS_STAFF member of this cinema';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM users u WHERE u.user_id = NEW.assigned_by AND (u.role = 'SUPERADMIN' OR (u.role = 'MANAGER' AND (u.cinema_id IS NULL OR u.cinema_id = NEW.cinema_id)))) THEN
      RAISE EXCEPTION 'void request: the approver is not allowed to reassign for this cinema';
    END IF;
    IF NEW.assigned_at > OLD.approval_expires_at OR NEW.assigned_at < OLD.decided_at THEN
      RAISE EXCEPTION 'void request: the approval has run out';
    END IF;
  ELSIF OLD.status = 'APPROVED' AND NEW.status = 'APPROVED' THEN
    RAISE EXCEPTION 'void request: nothing changed';
  END IF;
  IF NEW.status IN ('APPROVED','REJECTED') AND NEW.status <> OLD.status AND NOT EXISTS (SELECT 1 FROM users u WHERE u.user_id = NEW.decided_by AND (u.role = 'SUPERADMIN' OR (u.role = 'MANAGER' AND (u.cinema_id IS NULL OR u.cinema_id = NEW.cinema_id)))) THEN
    RAISE EXCEPTION 'void request: the approver is not allowed to decide for this cinema';
  END IF;
  IF NEW.status = 'REVOKED' AND NOT EXISTS (SELECT 1 FROM users u WHERE u.user_id = NEW.closed_by AND (u.role = 'SUPERADMIN' OR (u.role = 'MANAGER' AND (u.cinema_id IS NULL OR u.cinema_id = NEW.cinema_id)))) THEN
    RAISE EXCEPTION 'void request: the approver is not allowed to revoke for this cinema';
  END IF;
  IF NEW.status = 'WITHDRAWN' THEN
    IF NOT EXISTS (SELECT 1 FROM users u WHERE u.user_id = NEW.closed_by AND (u.role = 'SUPERADMIN' OR (u.role = 'MANAGER' AND (u.cinema_id IS NULL OR u.cinema_id = NEW.cinema_id)))) THEN
      RAISE EXCEPTION 'void request: the approver is not allowed to withdraw for this cinema';
    END IF;
    IF EXISTS (SELECT 1 FROM users u WHERE u.user_id = NEW.requested_by AND u.role = 'POS_STAFF' AND u.cinema_id = NEW.cinema_id) THEN
      RAISE EXCEPTION 'void request: only a request whose cashier is no longer a POS_STAFF member of this cinema can be withdrawn';
    END IF;
  END IF;
  IF NEW.status = 'COMPLETED' AND NOT EXISTS (SELECT 1 FROM pos_voids WHERE request_id = OLD.request_id) THEN
    RAISE EXCEPTION 'void request: it is completed only by its reversal record';
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;

-- The reversal's refunder is whoever holds the refund now: the person it was assigned to, else the requester.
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
     OR NEW.refunded_by <> COALESCE(r.assigned_to, r.requested_by) OR NEW.refunded_at < r.decided_at OR NEW.refunded_at > r.approval_expires_at
     OR to_char(NEW.refunded_at::timestamptz AT TIME ZONE 'Asia/Phnom_Penh', 'YYYY-MM-DD') <> NEW.void_day
     OR NOT EXISTS (SELECT 1 FROM users u WHERE u.user_id = NEW.refunded_by AND u.role = 'POS_STAFF' AND u.cinema_id = NEW.cinema_id) THEN
    RAISE EXCEPTION 'void: the reversal does not match its approved request and its sale';
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
COMMIT;
