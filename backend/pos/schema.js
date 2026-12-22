// Phase 3A POS tables. One source for both dialects, like kiosk/schema.js:
// the SQLite demo runs tables('INTEGER PRIMARY KEY AUTOINCREMENT') + SQLITE_TRIGGERS, and
// sql/pos_phase3a.postgres.sql is generated from postgresSql() (node pos/schema.js > ../sql/pos_phase3a.postgres.sql).
// The primary key is always the first column (postgres-adapter relies on it).
//
// Money is whole cents (INTEGER), never REAL. Names and prices are copied into pos_sale_items at sale time,
// so a receipt never changes when the catalogue does. Sales are append-only: no UPDATE, no DELETE.
// Void is not built yet; when it is, its migration replaces the pos_sales trigger.
const tables = (pk) => `
CREATE TABLE IF NOT EXISTS pos_sales (
  sale_id ${pk},
  receipt_no TEXT NOT NULL UNIQUE,
  cinema_id INTEGER NOT NULL REFERENCES cinemas(cinema_id),
  cashier_id INTEGER NOT NULL REFERENCES users(user_id),
  client_txn_id TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  sale_day TEXT NOT NULL,
  currency TEXT NOT NULL DEFAULT 'USD' CHECK (currency = 'USD'),
  total_cents INTEGER NOT NULL CHECK (total_cents >= 0),
  payment_method TEXT NOT NULL DEFAULT 'CASH' CHECK (payment_method IN ('CASH')),
  tendered_cents INTEGER NOT NULL CHECK (tendered_cents >= 0),
  change_cents INTEGER NOT NULL CHECK (change_cents >= 0),
  status TEXT NOT NULL DEFAULT 'PAID' CHECK (status IN ('PAID','VOIDED')),
  created_at TEXT NOT NULL,
  UNIQUE (cashier_id, client_txn_id),
  CHECK (tendered_cents >= total_cents AND change_cents = tendered_cents - total_cents)
);
CREATE INDEX IF NOT EXISTS ix_pos_sales_cinema ON pos_sales (cinema_id, created_at);
CREATE INDEX IF NOT EXISTS ix_pos_sales_cashier ON pos_sales (cashier_id, created_at);
CREATE INDEX IF NOT EXISTS ix_pos_sales_day ON pos_sales (cinema_id, sale_day);

CREATE TABLE IF NOT EXISTS pos_sale_items (
  line_id ${pk},
  sale_id INTEGER NOT NULL REFERENCES pos_sales(sale_id),
  item_id INTEGER NOT NULL REFERENCES concessions(item_id),
  name_snapshot TEXT NOT NULL,
  name_km_snapshot TEXT,
  size_snapshot TEXT,
  unit_cents INTEGER NOT NULL CHECK (unit_cents >= 0),
  quantity INTEGER NOT NULL CHECK (quantity BETWEEN 1 AND 99),
  line_cents INTEGER NOT NULL,
  UNIQUE (sale_id, item_id),
  CHECK (line_cents = unit_cents * quantity)
);

CREATE TABLE IF NOT EXISTS pos_receipt_counters (
  cinema_id INTEGER NOT NULL REFERENCES cinemas(cinema_id),
  sale_day TEXT NOT NULL,
  last_no INTEGER NOT NULL,
  PRIMARY KEY (cinema_id, sale_day)
);
`;

const SQLITE_TRIGGERS = `
CREATE TRIGGER IF NOT EXISTS pos_sales_no_update BEFORE UPDATE ON pos_sales BEGIN SELECT RAISE(ABORT, 'pos_sales is append-only'); END;
CREATE TRIGGER IF NOT EXISTS pos_sales_no_delete BEFORE DELETE ON pos_sales BEGIN SELECT RAISE(ABORT, 'pos_sales is append-only'); END;
CREATE TRIGGER IF NOT EXISTS pos_sale_items_no_update BEFORE UPDATE ON pos_sale_items BEGIN SELECT RAISE(ABORT, 'pos_sale_items is append-only'); END;
CREATE TRIGGER IF NOT EXISTS pos_sale_items_no_delete BEFORE DELETE ON pos_sale_items BEGIN SELECT RAISE(ABORT, 'pos_sale_items is append-only'); END;
`;

const POSTGRES_TRIGGERS = `
CREATE OR REPLACE FUNCTION pos_append_only() RETURNS trigger AS $$
BEGIN RAISE EXCEPTION '% is append-only', TG_TABLE_NAME; END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS pos_sales_no_change ON pos_sales;
CREATE TRIGGER pos_sales_no_change BEFORE UPDATE OR DELETE ON pos_sales
  FOR EACH ROW EXECUTE FUNCTION pos_append_only();
DROP TRIGGER IF EXISTS pos_sale_items_no_change ON pos_sale_items;
CREATE TRIGGER pos_sale_items_no_change BEFORE UPDATE OR DELETE ON pos_sale_items
  FOR EACH ROW EXECUTE FUNCTION pos_append_only();
`;

// Postgres only (the SQLite demo has no role CHECK). One transaction: the role constraint is never missing.
// A POS_STAFF row must carry a cinema; NOT VALID then VALIDATE checks existing rows without a long lock.
const POSTGRES_USERS = `
DO $$
BEGIN
  IF to_regclass('audit_log') IS NULL THEN
    RAISE EXCEPTION 'audit_log is missing: run sql/kiosk_phase2.postgres.sql first';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'users' AND column_name = 'cinema_id') THEN
    RAISE EXCEPTION 'users.cinema_id is missing: run sql/users_cinema_scope.postgres.sql first';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'branches' AND column_name = 'status') THEN
    RAISE EXCEPTION 'branches.status is missing: run sql/branch_status.postgres.sql first';
  END IF;
END $$;

ALTER TABLE users DROP CONSTRAINT IF EXISTS users_role_check;
ALTER TABLE users ADD CONSTRAINT users_role_check
  CHECK (role IN ('CUSTOMER', 'MANAGER', 'TICKET_STAFF', 'POS_STAFF', 'SUPERADMIN')) NOT VALID;
ALTER TABLE users VALIDATE CONSTRAINT users_role_check;

ALTER TABLE users DROP CONSTRAINT IF EXISTS users_pos_cinema_check;
ALTER TABLE users ADD CONSTRAINT users_pos_cinema_check
  CHECK (role <> 'POS_STAFF' OR cinema_id IS NOT NULL) NOT VALID;
ALTER TABLE users VALIDATE CONSTRAINT users_pos_cinema_check;
`;

const postgresSql = () =>
  `-- Phase 3A POS (Postgres). GENERATED from backend/pos/schema.js. Run by hand, on a test branch, after a snapshot.\n` +
  `-- Needs sql/kiosk_phase2.postgres.sql (audit_log), sql/users_cinema_scope.postgres.sql (users.cinema_id)
-- and sql/branch_status.postgres.sql (branches.status). Postgres and SQLite only: the POS is not built for Oracle.\n` +
  `-- Rollback: sql/pos_phase3a.rollback.postgres.sql (keeps every sale).\n` +
  `BEGIN;\n${POSTGRES_USERS}${tables('SERIAL PRIMARY KEY')}${POSTGRES_TRIGGERS}COMMIT;\n`;

module.exports = { tables, SQLITE_TRIGGERS, postgresSql };

if (require.main === module) process.stdout.write(postgresSql());
