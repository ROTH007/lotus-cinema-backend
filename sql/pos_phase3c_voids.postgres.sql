-- Phase 3C POS void (Postgres). GENERATED from backend/pos/voidSchema.js. Run by hand, on a test branch, after a snapshot.
-- Needs sql/pos_phase3a.postgres.sql (POS tables), sql/kiosk_phase2.postgres.sql (audit_log).
-- It replaces the pos_sales trigger from 3A (the only change to an existing object) and adds three tables.
-- Rollback: sql/pos_phase3c_voids.rollback.postgres.sql (refuses while any void exists; never deletes one).
BEGIN;

DO $$
BEGIN
  IF to_regclass('pos_sales') IS NULL OR to_regclass('pos_sale_items') IS NULL OR to_regclass('pos_receipt_counters') IS NULL THEN
    RAISE EXCEPTION 'The POS tables are missing: run sql/pos_phase3a.postgres.sql first';
  END IF;
  IF to_regclass('audit_log') IS NULL THEN
    RAISE EXCEPTION 'audit_log is missing: run sql/kiosk_phase2.postgres.sql first';
  END IF;
  IF to_regprocedure('pos_append_only()') IS NULL THEN
    RAISE EXCEPTION 'pos_append_only() is missing: run sql/pos_phase3a.postgres.sql first';
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS pos_void_requests (
  request_id SERIAL PRIMARY KEY,
  sale_id INTEGER NOT NULL REFERENCES pos_sales(sale_id),
  cinema_id INTEGER NOT NULL REFERENCES cinemas(cinema_id),
  requested_by INTEGER NOT NULL REFERENCES users(user_id),
  reason TEXT NOT NULL CHECK (length(trim(reason)) >= 10 AND length(reason) <= 500),
  status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','APPROVED','REJECTED','CANCELLED','REVOKED','EXPIRED','COMPLETED')),
  created_at TEXT NOT NULL,
  decided_by INTEGER REFERENCES users(user_id),
  decided_at TEXT,
  decision_note TEXT CHECK (decision_note IS NULL OR length(decision_note) <= 500),
  approval_expires_at TEXT,
  closed_by INTEGER REFERENCES users(user_id),
  closed_at TEXT,
  closed_note TEXT CHECK (closed_note IS NULL OR length(closed_note) <= 500),
  completed_by INTEGER REFERENCES users(user_id),
  completed_at TEXT,
  CHECK (decided_by IS NULL OR decided_by <> requested_by),
  CHECK (completed_by IS NULL OR decided_by IS NULL OR completed_by <> decided_by),
  CHECK (
    (status = 'PENDING' AND decided_by IS NULL AND decided_at IS NULL AND closed_at IS NULL AND completed_at IS NULL)
    OR (status = 'APPROVED' AND decided_by IS NOT NULL AND decided_at IS NOT NULL AND approval_expires_at IS NOT NULL AND closed_at IS NULL AND completed_at IS NULL)
    OR (status = 'REJECTED' AND decided_by IS NOT NULL AND decided_at IS NOT NULL AND decision_note IS NOT NULL AND closed_at IS NULL AND completed_at IS NULL)
    OR (status = 'CANCELLED' AND decided_by IS NULL AND closed_by IS NOT NULL AND closed_by = requested_by AND closed_at IS NOT NULL AND completed_at IS NULL)
    OR (status = 'REVOKED' AND decided_by IS NOT NULL AND closed_by IS NOT NULL AND closed_at IS NOT NULL AND completed_at IS NULL)
    OR (status = 'EXPIRED' AND decided_by IS NOT NULL AND closed_at IS NOT NULL AND completed_at IS NULL)
    OR (status = 'COMPLETED' AND decided_by IS NOT NULL AND completed_by IS NOT NULL AND completed_at IS NOT NULL AND closed_at IS NULL)
  )
);
-- One open (PENDING or APPROVED) request per sale: a second request, or a second refund, is impossible.
CREATE UNIQUE INDEX IF NOT EXISTS pos_void_one_open ON pos_void_requests (sale_id) WHERE status IN ('PENDING','APPROVED');
CREATE INDEX IF NOT EXISTS ix_pos_void_req_cinema ON pos_void_requests (cinema_id, status, created_at);
CREATE INDEX IF NOT EXISTS ix_pos_void_req_requester ON pos_void_requests (requested_by, created_at);

CREATE TABLE IF NOT EXISTS pos_voids (
  void_id SERIAL PRIMARY KEY,
  void_receipt_no TEXT NOT NULL UNIQUE,
  sale_id INTEGER NOT NULL UNIQUE REFERENCES pos_sales(sale_id),
  request_id INTEGER NOT NULL UNIQUE REFERENCES pos_void_requests(request_id),
  cinema_id INTEGER NOT NULL REFERENCES cinemas(cinema_id),
  refund_cents INTEGER NOT NULL CHECK (refund_cents > 0),
  currency TEXT NOT NULL DEFAULT 'USD' CHECK (currency = 'USD'),
  reason TEXT NOT NULL,
  requested_by INTEGER NOT NULL REFERENCES users(user_id),
  requested_at TEXT NOT NULL,
  approved_by INTEGER NOT NULL REFERENCES users(user_id),
  approved_at TEXT NOT NULL,
  refunded_by INTEGER NOT NULL REFERENCES users(user_id),
  refunded_at TEXT NOT NULL,
  void_day TEXT NOT NULL,
  CHECK (approved_by <> requested_by),
  CHECK (refunded_by <> approved_by)
);
CREATE INDEX IF NOT EXISTS ix_pos_voids_day ON pos_voids (cinema_id, void_day);

CREATE TABLE IF NOT EXISTS pos_void_counters (
  cinema_id INTEGER NOT NULL REFERENCES cinemas(cinema_id),
  void_day TEXT NOT NULL,
  last_no INTEGER NOT NULL,
  PRIMARY KEY (cinema_id, void_day)
);

-- pos_sales: still append-only, with one controlled exception: PAID -> VOIDED, only when the sale's reversal exists
-- and every other column is identical. (Replaces the 3A trigger; sale_items stay under pos_append_only().)
CREATE OR REPLACE FUNCTION pos_sales_guard() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'pos_sales is append-only'; END IF;
  IF OLD.status = 'PAID' AND NEW.status = 'VOIDED'
     AND ROW(NEW.sale_id, NEW.receipt_no, NEW.cinema_id, NEW.cashier_id, NEW.client_txn_id, NEW.request_hash, NEW.sale_day, NEW.currency, NEW.total_cents, NEW.payment_method, NEW.tendered_cents, NEW.change_cents, NEW.created_at) IS NOT DISTINCT FROM ROW(OLD.sale_id, OLD.receipt_no, OLD.cinema_id, OLD.cashier_id, OLD.client_txn_id, OLD.request_hash, OLD.sale_day, OLD.currency, OLD.total_cents, OLD.payment_method, OLD.tendered_cents, OLD.change_cents, OLD.created_at)
     AND EXISTS (SELECT 1 FROM pos_voids WHERE sale_id = OLD.sale_id) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'pos_sales is append-only (only a completed void may mark a sale VOIDED)';
END $$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS pos_sales_no_change ON pos_sales;
CREATE TRIGGER pos_sales_no_change BEFORE UPDATE OR DELETE ON pos_sales
  FOR EACH ROW EXECUTE FUNCTION pos_sales_guard();

DROP TRIGGER IF EXISTS pos_voids_no_change ON pos_voids;
CREATE TRIGGER pos_voids_no_change BEFORE UPDATE OR DELETE ON pos_voids
  FOR EACH ROW EXECUTE FUNCTION pos_append_only();

CREATE OR REPLACE FUNCTION pos_void_req_insert_check() RETURNS trigger AS $$
DECLARE s RECORD;
BEGIN
  SELECT cinema_id, cashier_id, status INTO s FROM pos_sales WHERE sale_id = NEW.sale_id;
  IF NOT FOUND OR s.cinema_id <> NEW.cinema_id OR s.cashier_id <> NEW.requested_by OR s.status <> 'PAID'
     OR EXISTS (SELECT 1 FROM pos_voids WHERE sale_id = NEW.sale_id) THEN
    RAISE EXCEPTION 'void request: the sale must exist, in the same cinema, for this cashier, and still be PAID';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM users WHERE user_id = NEW.requested_by AND role = 'POS_STAFF') THEN
    RAISE EXCEPTION 'void request: the requester must be POS_STAFF';
  END IF;
  IF NEW.status <> 'PENDING' THEN RAISE EXCEPTION 'void request: a request starts PENDING'; END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS pos_void_req_insert_check ON pos_void_requests;
CREATE TRIGGER pos_void_req_insert_check BEFORE INSERT ON pos_void_requests
  FOR EACH ROW EXECUTE FUNCTION pos_void_req_insert_check();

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
DROP TRIGGER IF EXISTS pos_void_req_guard ON pos_void_requests;
CREATE TRIGGER pos_void_req_guard BEFORE UPDATE OR DELETE ON pos_void_requests
  FOR EACH ROW EXECUTE FUNCTION pos_void_req_guard();

-- The reversal must match its APPROVED request and its sale exactly. The request row is locked first, so a
-- revoke, an expiry or a second completion at the same moment is decided by the database, not by timing.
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
DROP TRIGGER IF EXISTS pos_voids_insert_check ON pos_voids;
CREATE TRIGGER pos_voids_insert_check BEFORE INSERT ON pos_voids
  FOR EACH ROW EXECUTE FUNCTION pos_voids_insert_check();

-- The reversal itself completes its request and marks the sale: one statement, one transaction, nothing in between.
CREATE OR REPLACE FUNCTION pos_voids_after_insert() RETURNS trigger AS $$
BEGIN
  UPDATE pos_void_requests SET status = 'COMPLETED', completed_by = NEW.refunded_by, completed_at = NEW.refunded_at
   WHERE request_id = NEW.request_id AND status = 'APPROVED';
  IF NOT FOUND THEN RAISE EXCEPTION 'void: the request was not approved any more'; END IF;
  UPDATE pos_sales SET status = 'VOIDED' WHERE sale_id = NEW.sale_id AND status = 'PAID';
  IF NOT FOUND THEN RAISE EXCEPTION 'void: the sale is not payable any more'; END IF;
  RETURN NULL;
END $$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS pos_voids_after_insert ON pos_voids;
CREATE TRIGGER pos_voids_after_insert AFTER INSERT ON pos_voids
  FOR EACH ROW EXECUTE FUNCTION pos_voids_after_insert();
COMMIT;
