// SQLite side of sql/account_lifecycle.postgres.sql: used by the demo database at start-up and by the test fixtures, so the
// rules (columns, last-Superadmin floor, no staff delete, session version never down) are the same ones Postgres has.
// Idempotent. Needs a users table (and cinemas for nothing here: status_changed_by points back at users).
const COLUMNS = [
  ['status', "TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','SUSPENDED','DEACTIVATED'))"],
  ['token_version', 'INTEGER NOT NULL DEFAULT 0'],
  ['must_change_password', 'INTEGER NOT NULL DEFAULT 0 CHECK (must_change_password IN (0,1))'],
  ['password_expires_at', 'TEXT'],
  ['password_changed_at', 'TEXT'],
  ['status_reason', 'TEXT CHECK (status_reason IS NULL OR length(status_reason) <= 500)'],
  ['status_changed_at', 'TEXT'],
  ['status_changed_by', 'INTEGER REFERENCES users(user_id)'],
];
const COLUMN_NAMES = COLUMNS.map(([n]) => n);

const TRIGGERS = `
CREATE TRIGGER IF NOT EXISTS users_account_guard_update BEFORE UPDATE ON users
BEGIN
  SELECT RAISE(ABORT, 'account: the session version never goes down') WHERE NEW.token_version < OLD.token_version;
  SELECT RAISE(ABORT, 'account: the last active SUPERADMIN cannot be suspended, deactivated or demoted')
   WHERE OLD.role = 'SUPERADMIN' AND OLD.status = 'ACTIVE' AND (NEW.role <> 'SUPERADMIN' OR NEW.status <> 'ACTIVE')
     AND NOT EXISTS (SELECT 1 FROM users u WHERE u.role = 'SUPERADMIN' AND u.status = 'ACTIVE' AND u.user_id <> OLD.user_id);
END;
CREATE TRIGGER IF NOT EXISTS users_account_guard_delete BEFORE DELETE ON users WHEN OLD.role <> 'CUSTOMER'
BEGIN
  SELECT RAISE(ABORT, 'account: a staff account is never deleted (suspend or deactivate it instead)');
END;
CREATE INDEX IF NOT EXISTS users_not_active_idx ON users (status) WHERE status <> 'ACTIVE';`;

function ensureSqliteAccountColumns(raw) {
  const have = new Set(raw.prepare('PRAGMA table_info(users)').all().map((c) => c.name));
  for (const [name, ddl] of COLUMNS) if (!have.has(name)) raw.exec(`ALTER TABLE users ADD COLUMN ${name} ${ddl}`);
  raw.exec(TRIGGERS);
}

module.exports = { ensureSqliteAccountColumns, COLUMN_NAMES, TRIGGERS };
