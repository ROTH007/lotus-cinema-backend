// Phase 3C POS void tables. One source for both dialects, like pos/schema.js (which stays exactly as migrated in 3A):
// the SQLite demo runs tables(pk) + SQLITE_TRIGGERS after the 3A tables, and sql/pos_phase3c_voids.postgres.sql is generated
// from postgresSql()  (node pos/voidSchema.js > ../sql/pos_phase3c_voids.postgres.sql).
//
// A void has two steps, as the shop's workflow says: a manager APPROVES the refund, then the cashier CONFIRMS the cash was
// physically handed back. Only the second step creates the reversal (pos_voids, append-only, one per sale, ever).
//
//   PENDING -> APPROVED | REJECTED | CANCELLED (by the cashier) | WITHDRAWN (approver, requester stranded)
//   APPROVED -> COMPLETED (only by inserting its pos_voids row) | REVOKED (approver) | EXPIRED (end of the shop day)
//             | WITHDRAWN (approver, requester stranded)
//   APPROVED -> APPROVED with a new assigned_to: the approver hands the refund to another POS_STAFF of the same cinema.
//
// Recovery (Phase 3C part 2, sql/pos_phase3c2_recovery.postgres.sql): WITHDRAWN, assigned_to and the new rules. tables(pk) is the
// 3C shape that was migrated first; tables(pk, true) and SQLITE_TRIGGERS are the final shape the SQLite demo runs.
//
// The database enforces the whole chain, not only the application: who may request, who may approve (role and cinema), who
// may refund, that amount, cinema and people on the reversal match the sale and the request, and that a request is COMPLETED
// exactly when its reversal exists. The sale row is never edited except one controlled projection: pos_sales.status goes
// PAID -> VOIDED, by the reversal's own trigger and nothing else, with every other column held identical. That flag exists so an
// older backend (which sums only status = 'PAID') can never report a refunded sale as revenue after a rollback of the code.
const REC_COLS = `
  assigned_to INTEGER REFERENCES users(user_id),
  assigned_by INTEGER REFERENCES users(user_id),
  assigned_at TEXT,
  assigned_note TEXT CHECK (assigned_note IS NULL OR length(assigned_note) <= 500),`;
const tables = (pk, recovery = false) => `
CREATE TABLE IF NOT EXISTS pos_void_requests (
  request_id ${pk},
  sale_id INTEGER NOT NULL REFERENCES pos_sales(sale_id),
  cinema_id INTEGER NOT NULL REFERENCES cinemas(cinema_id),
  requested_by INTEGER NOT NULL REFERENCES users(user_id),
  reason TEXT NOT NULL CHECK (length(trim(reason)) >= 10 AND length(reason) <= 500),
  status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','APPROVED','REJECTED','CANCELLED','REVOKED','EXPIRED','COMPLETED'${recovery ? ",'WITHDRAWN'" : ''})),
  created_at TEXT NOT NULL,
  decided_by INTEGER REFERENCES users(user_id),
  decided_at TEXT,
  decision_note TEXT CHECK (decision_note IS NULL OR length(decision_note) <= 500),
  approval_expires_at TEXT,
  closed_by INTEGER REFERENCES users(user_id),
  closed_at TEXT,
  closed_note TEXT CHECK (closed_note IS NULL OR length(closed_note) <= 500),
  completed_by INTEGER REFERENCES users(user_id),
  completed_at TEXT,${recovery ? REC_COLS : ''}
  CHECK (decided_by IS NULL OR decided_by <> requested_by),
  CHECK (completed_by IS NULL OR decided_by IS NULL OR completed_by <> decided_by),
  CHECK (
    (status = 'PENDING' AND decided_by IS NULL AND decided_at IS NULL AND closed_at IS NULL AND completed_at IS NULL)
    OR (status = 'APPROVED' AND decided_by IS NOT NULL AND decided_at IS NOT NULL AND approval_expires_at IS NOT NULL AND closed_at IS NULL AND completed_at IS NULL)
    OR (status = 'REJECTED' AND decided_by IS NOT NULL AND decided_at IS NOT NULL AND decision_note IS NOT NULL AND closed_at IS NULL AND completed_at IS NULL)
    OR (status = 'CANCELLED' AND decided_by IS NULL AND closed_by IS NOT NULL AND closed_by = requested_by AND closed_at IS NOT NULL AND completed_at IS NULL)
    OR (status = 'REVOKED' AND decided_by IS NOT NULL AND closed_by IS NOT NULL AND closed_at IS NOT NULL AND completed_at IS NULL)
    OR (status = 'EXPIRED' AND decided_by IS NOT NULL AND closed_at IS NOT NULL AND completed_at IS NULL)
    OR (status = 'COMPLETED' AND decided_by IS NOT NULL AND completed_by IS NOT NULL AND completed_at IS NOT NULL AND closed_at IS NULL)${recovery ? `
    OR (status = 'WITHDRAWN' AND closed_by IS NOT NULL AND closed_at IS NOT NULL AND closed_note IS NOT NULL AND completed_at IS NULL)` : ''}
  )${recovery ? `,
  CHECK ((assigned_to IS NULL AND assigned_by IS NULL AND assigned_at IS NULL AND assigned_note IS NULL)
      OR (assigned_to IS NOT NULL AND assigned_by IS NOT NULL AND assigned_at IS NOT NULL AND assigned_note IS NOT NULL
          AND decided_by IS NOT NULL AND assigned_to <> requested_by AND assigned_to <> decided_by))` : ''}
);
-- One open (PENDING or APPROVED) request per sale: a second request, or a second refund, is impossible.
CREATE UNIQUE INDEX IF NOT EXISTS pos_void_one_open ON pos_void_requests (sale_id) WHERE status IN ('PENDING','APPROVED');
CREATE INDEX IF NOT EXISTS ix_pos_void_req_cinema ON pos_void_requests (cinema_id, status, created_at);
CREATE INDEX IF NOT EXISTS ix_pos_void_req_requester ON pos_void_requests (requested_by, created_at);

CREATE TABLE IF NOT EXISTS pos_voids (
  void_id ${pk},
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
`;

// ---------------------------------------------------------------- SQLite
const SALE_COLS = ['sale_id', 'receipt_no', 'cinema_id', 'cashier_id', 'client_txn_id', 'request_hash', 'sale_day', 'currency', 'total_cents', 'payment_method', 'tendered_cents', 'change_cents', 'created_at'];
const sqliteSameSale = SALE_COLS.map((c) => `NEW.${c} IS OLD.${c}`).join(' AND ');
const sqliteApprover = (who, cinema) =>
  `EXISTS (SELECT 1 FROM users u WHERE u.user_id = ${who} AND (u.role = 'SUPERADMIN' OR (u.role = 'MANAGER' AND (u.cinema_id IS NULL OR u.cinema_id = ${cinema}))))`;

const SQLITE_TRIGGERS = `
DROP TRIGGER IF EXISTS pos_sales_no_update;
CREATE TRIGGER pos_sales_no_update BEFORE UPDATE ON pos_sales
WHEN NOT (OLD.status = 'PAID' AND NEW.status = 'VOIDED' AND ${sqliteSameSale} AND EXISTS (SELECT 1 FROM pos_voids WHERE sale_id = OLD.sale_id))
BEGIN SELECT RAISE(ABORT, 'pos_sales is append-only (only a completed void may mark a sale VOIDED)'); END;

CREATE TRIGGER IF NOT EXISTS pos_voids_no_update BEFORE UPDATE ON pos_voids BEGIN SELECT RAISE(ABORT, 'pos_voids is append-only'); END;
CREATE TRIGGER IF NOT EXISTS pos_voids_no_delete BEFORE DELETE ON pos_voids BEGIN SELECT RAISE(ABORT, 'pos_voids is append-only'); END;
CREATE TRIGGER IF NOT EXISTS pos_void_req_no_delete BEFORE DELETE ON pos_void_requests BEGIN SELECT RAISE(ABORT, 'pos_void_requests rows are never deleted'); END;

CREATE TRIGGER IF NOT EXISTS pos_void_req_insert_check BEFORE INSERT ON pos_void_requests
BEGIN
  SELECT RAISE(ABORT, 'void request: the sale must exist, in the same cinema, for this cashier, and still be PAID')
  WHERE NOT EXISTS (SELECT 1 FROM pos_sales s WHERE s.sale_id = NEW.sale_id AND s.cinema_id = NEW.cinema_id AND s.cashier_id = NEW.requested_by AND s.status = 'PAID')
     OR EXISTS (SELECT 1 FROM pos_voids v WHERE v.sale_id = NEW.sale_id);
  SELECT RAISE(ABORT, 'void request: the requester must be POS_STAFF')
  WHERE NOT EXISTS (SELECT 1 FROM users u WHERE u.user_id = NEW.requested_by AND u.role = 'POS_STAFF');
  SELECT RAISE(ABORT, 'void request: a request starts PENDING') WHERE NEW.status <> 'PENDING';
END;

DROP TRIGGER IF EXISTS pos_void_req_guard;
CREATE TRIGGER pos_void_req_guard BEFORE UPDATE ON pos_void_requests
BEGIN
  SELECT RAISE(ABORT, 'void request: sale, cinema, requester, reason and time cannot change')
  WHERE NEW.sale_id IS NOT OLD.sale_id OR NEW.cinema_id IS NOT OLD.cinema_id OR NEW.requested_by IS NOT OLD.requested_by
     OR NEW.reason IS NOT OLD.reason OR NEW.created_at IS NOT OLD.created_at;
  SELECT RAISE(ABORT, 'void request: that status change is not allowed')
  WHERE NOT ((OLD.status = 'PENDING' AND NEW.status IN ('APPROVED','REJECTED','CANCELLED','WITHDRAWN'))
          OR (OLD.status = 'APPROVED' AND NEW.status IN ('APPROVED','REVOKED','EXPIRED','COMPLETED','WITHDRAWN')));
  SELECT RAISE(ABORT, 'void request: the approval cannot change')
  WHERE OLD.status = 'APPROVED' AND (NEW.decided_by IS NOT OLD.decided_by OR NEW.decided_at IS NOT OLD.decided_at
     OR NEW.decision_note IS NOT OLD.decision_note OR NEW.approval_expires_at IS NOT OLD.approval_expires_at);
  SELECT RAISE(ABORT, 'void request: an assignment cannot be removed')
  WHERE OLD.assigned_to IS NOT NULL AND NEW.assigned_to IS NULL;
  SELECT RAISE(ABORT, 'void request: only an approved refund can be reassigned, and it must name a new person')
  WHERE (NEW.assigned_to IS NOT OLD.assigned_to OR NEW.assigned_by IS NOT OLD.assigned_by OR NEW.assigned_at IS NOT OLD.assigned_at OR NEW.assigned_note IS NOT OLD.assigned_note)
    AND (NOT (OLD.status = 'APPROVED' AND NEW.status = 'APPROVED') OR NEW.assigned_to IS OLD.assigned_to OR NEW.assigned_at IS OLD.assigned_at);
  SELECT RAISE(ABORT, 'void request: nothing changed')
  WHERE OLD.status = 'APPROVED' AND NEW.status = 'APPROVED' AND NEW.assigned_to IS OLD.assigned_to;
  SELECT RAISE(ABORT, 'void request: the refund can only be assigned to a POS_STAFF member of this cinema')
  WHERE NEW.assigned_to IS NOT OLD.assigned_to
    AND NOT EXISTS (SELECT 1 FROM users u WHERE u.user_id = NEW.assigned_to AND u.role = 'POS_STAFF' AND u.cinema_id = NEW.cinema_id);
  SELECT RAISE(ABORT, 'void request: the approver is not allowed to reassign for this cinema')
  WHERE NEW.assigned_to IS NOT OLD.assigned_to AND NOT ${sqliteApprover('NEW.assigned_by', 'NEW.cinema_id')};
  SELECT RAISE(ABORT, 'void request: the approval has run out')
  WHERE NEW.assigned_to IS NOT OLD.assigned_to AND (NEW.assigned_at > OLD.approval_expires_at OR NEW.assigned_at < OLD.decided_at);
  SELECT RAISE(ABORT, 'void request: the approver is not allowed to decide for this cinema')
  WHERE NEW.status IN ('APPROVED','REJECTED') AND NEW.status <> OLD.status AND NOT ${sqliteApprover('NEW.decided_by', 'NEW.cinema_id')};
  SELECT RAISE(ABORT, 'void request: the approver is not allowed to revoke for this cinema')
  WHERE NEW.status = 'REVOKED' AND NOT ${sqliteApprover('NEW.closed_by', 'NEW.cinema_id')};
  SELECT RAISE(ABORT, 'void request: the approver is not allowed to withdraw for this cinema')
  WHERE NEW.status = 'WITHDRAWN' AND NOT ${sqliteApprover('NEW.closed_by', 'NEW.cinema_id')};
  SELECT RAISE(ABORT, 'void request: only a request whose cashier is no longer a POS_STAFF member of this cinema can be withdrawn')
  WHERE NEW.status = 'WITHDRAWN'
    AND EXISTS (SELECT 1 FROM users u WHERE u.user_id = NEW.requested_by AND u.role = 'POS_STAFF' AND u.cinema_id = NEW.cinema_id);
  SELECT RAISE(ABORT, 'void request: it is completed only by its reversal record')
  WHERE NEW.status = 'COMPLETED' AND NOT EXISTS (SELECT 1 FROM pos_voids WHERE request_id = OLD.request_id);
END;

DROP TRIGGER IF EXISTS pos_voids_insert_check;
CREATE TRIGGER pos_voids_insert_check BEFORE INSERT ON pos_voids
BEGIN
  SELECT RAISE(ABORT, 'void: the reversal does not match its approved request and its sale')
  WHERE NOT EXISTS (
    SELECT 1 FROM pos_void_requests r JOIN pos_sales s ON s.sale_id = r.sale_id
     WHERE r.request_id = NEW.request_id AND r.status = 'APPROVED' AND r.sale_id = NEW.sale_id
       AND r.cinema_id = NEW.cinema_id AND s.cinema_id = NEW.cinema_id
       AND s.total_cents = NEW.refund_cents AND s.currency = NEW.currency AND s.status = 'PAID'
       AND r.requested_by = NEW.requested_by AND r.created_at = NEW.requested_at
       AND r.decided_by = NEW.approved_by AND r.decided_at = NEW.approved_at AND r.reason = NEW.reason
       AND NEW.refunded_by = COALESCE(r.assigned_to, r.requested_by) AND NEW.refunded_at >= r.decided_at AND NEW.refunded_at <= r.approval_expires_at
       AND date(NEW.refunded_at, '+7 hours') = NEW.void_day
       AND EXISTS (SELECT 1 FROM users u WHERE u.user_id = NEW.refunded_by AND u.role = 'POS_STAFF' AND u.cinema_id = NEW.cinema_id));
END;

CREATE TRIGGER IF NOT EXISTS pos_voids_after_insert AFTER INSERT ON pos_voids
BEGIN
  UPDATE pos_void_requests SET status = 'COMPLETED', completed_by = NEW.refunded_by, completed_at = NEW.refunded_at
   WHERE request_id = NEW.request_id AND status = 'APPROVED';
  UPDATE pos_sales SET status = 'VOIDED' WHERE sale_id = NEW.sale_id AND status = 'PAID';
END;
`;

// ---------------------------------------------------------------- Postgres
const pgSameSale = SALE_COLS.map((c) => `NEW.${c}`).join(', ');
const pgOldSale = SALE_COLS.map((c) => `OLD.${c}`).join(', ');
const pgApprover = (who) =>
  `EXISTS (SELECT 1 FROM users u WHERE u.user_id = ${who} AND (u.role = 'SUPERADMIN' OR (u.role = 'MANAGER' AND (u.cinema_id IS NULL OR u.cinema_id = NEW.cinema_id))))`;

const POSTGRES_PRECONDITIONS = `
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
`;

const POSTGRES_TRIGGERS = `
-- pos_sales: still append-only, with one controlled exception: PAID -> VOIDED, only when the sale's reversal exists
-- and every other column is identical. (Replaces the 3A trigger; sale_items stay under pos_append_only().)
CREATE OR REPLACE FUNCTION pos_sales_guard() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'pos_sales is append-only'; END IF;
  IF OLD.status = 'PAID' AND NEW.status = 'VOIDED'
     AND ROW(${pgSameSale}) IS NOT DISTINCT FROM ROW(${pgOldSale})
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
  IF NEW.status IN ('APPROVED','REJECTED') AND NOT ${pgApprover('NEW.decided_by')} THEN
    RAISE EXCEPTION 'void request: the approver is not allowed to decide for this cinema';
  END IF;
  IF NEW.status = 'REVOKED' AND NOT ${pgApprover('NEW.closed_by')} THEN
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
`;

const postgresSql = () =>
  `-- Phase 3C POS void (Postgres). GENERATED from backend/pos/voidSchema.js. Run by hand, on a test branch, after a snapshot.\n` +
  `-- Needs sql/pos_phase3a.postgres.sql (POS tables), sql/kiosk_phase2.postgres.sql (audit_log).\n` +
  `-- It replaces the pos_sales trigger from 3A (the only change to an existing object) and adds three tables.\n` +
  `-- Rollback: sql/pos_phase3c_voids.rollback.postgres.sql (refuses while any void exists; never deletes one).\n` +
  `BEGIN;\n${POSTGRES_PRECONDITIONS}${tables('SERIAL PRIMARY KEY')}${POSTGRES_TRIGGERS}COMMIT;\n`;

// ------------------------------------------------ Postgres, part 2: recovery (an upgrade of the 3C objects)
const pgApproverBy = (who) => pgApprover(who);
const RECOVERY_PRECONDITIONS = `
DO $$
BEGIN
  IF to_regclass('pos_void_requests') IS NULL OR to_regclass('pos_voids') IS NULL OR to_regclass('pos_void_counters') IS NULL
     OR to_regprocedure('pos_void_req_guard()') IS NULL OR to_regprocedure('pos_voids_insert_check()') IS NULL THEN
    RAISE EXCEPTION 'The void tables are missing: run sql/pos_phase3c_voids.postgres.sql first';
  END IF;
END $$;
`;

const RECOVERY_TABLE = `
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
`;

const RECOVERY_TRIGGERS = `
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
    IF NOT ${pgApproverBy('NEW.assigned_by')} THEN
      RAISE EXCEPTION 'void request: the approver is not allowed to reassign for this cinema';
    END IF;
    IF NEW.assigned_at > OLD.approval_expires_at OR NEW.assigned_at < OLD.decided_at THEN
      RAISE EXCEPTION 'void request: the approval has run out';
    END IF;
  ELSIF OLD.status = 'APPROVED' AND NEW.status = 'APPROVED' THEN
    RAISE EXCEPTION 'void request: nothing changed';
  END IF;
  IF NEW.status IN ('APPROVED','REJECTED') AND NEW.status <> OLD.status AND NOT ${pgApprover('NEW.decided_by')} THEN
    RAISE EXCEPTION 'void request: the approver is not allowed to decide for this cinema';
  END IF;
  IF NEW.status = 'REVOKED' AND NOT ${pgApprover('NEW.closed_by')} THEN
    RAISE EXCEPTION 'void request: the approver is not allowed to revoke for this cinema';
  END IF;
  IF NEW.status = 'WITHDRAWN' THEN
    IF NOT ${pgApprover('NEW.closed_by')} THEN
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
`;

const recoveryPostgresSql = () =>
  `-- Phase 3C part 2: void recovery (Postgres). GENERATED from backend/pos/voidSchema.js. Run by hand, on a test branch, after a snapshot.\n` +
  `-- Needs sql/pos_phase3c_voids.postgres.sql first. Adds assigned_* columns and the WITHDRAWN status to pos_void_requests,\n` +
  `-- and replaces two functions (pos_void_req_guard, pos_voids_insert_check). It deletes nothing and rewrites no row.\n` +
  `-- Rollback: sql/pos_phase3c2_recovery.rollback.postgres.sql (refuses while any request is WITHDRAWN or reassigned).\n` +
  `BEGIN;\n${RECOVERY_PRECONDITIONS}${RECOVERY_TABLE}${RECOVERY_TRIGGERS}COMMIT;\n`;

// The 3C bodies of the two replaced functions, taken from the 3C source so the rollback cannot drift from it.
const pg3cFunction = (name) => {
  const a = POSTGRES_TRIGGERS.indexOf(`CREATE OR REPLACE FUNCTION ${name}()`);
  const end = '$$ LANGUAGE plpgsql;';
  return POSTGRES_TRIGGERS.slice(a, POSTGRES_TRIGGERS.indexOf(end, a) + end.length);
};

const recoveryRollbackSql = () => `-- Undo sql/pos_phase3c2_recovery.postgres.sql. GENERATED from backend/pos/voidSchema.js. It NEVER deletes or edits a request.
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

${pg3cFunction('pos_void_req_guard')}
${pg3cFunction('pos_voids_insert_check')}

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
`;

module.exports = { tables, SQLITE_TRIGGERS, postgresSql, recoveryPostgresSql, recoveryRollbackSql };

if (require.main === module) {
  const a = process.argv;
  process.stdout.write(a.includes('--recovery-rollback') ? recoveryRollbackSql() : a.includes('--recovery') ? recoveryPostgresSql() : postgresSql());
}
