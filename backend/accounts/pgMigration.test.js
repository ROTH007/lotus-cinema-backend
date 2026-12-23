// sql/account_lifecycle.postgres.sql and its rollback on a real Postgres engine (PGlite, in memory), on top of the POS migrations.
// No network, no credentials. Races on a real connection pool: accounts/pgPoolCheck.js (by hand, isolated branch only).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..', '..');
const sql = (f) => fs.readFileSync(path.join(ROOT, 'sql', f), 'utf8');

test('account lifecycle migration: applies without touching a row, is idempotent, guards, and rolls back', { timeout: 240000 }, async () => {
  const { PGlite } = await import('@electric-sql/pglite');
  const pg = new PGlite();
  const one = async (q, p) => (await pg.query(q, p)).rows[0];
  const fails = async (q, re, label) => {
    let msg = null;
    try { await pg.exec(q); } catch (e) { msg = e.message; await pg.exec('ROLLBACK').catch(() => {}); }
    assert.ok(msg && re.test(msg), `${label || q.slice(0, 70)} -> ${msg}`);
  };

  // what TEST looks like before: users with the Google and cinema columns, POS 3A, 3C, 3C2 applied, audit_log
  await pg.exec(`
    CREATE TABLE cinemas (cinema_id SERIAL PRIMARY KEY, name TEXT); INSERT INTO cinemas (name) VALUES ('Aeon'),('Chip');
    CREATE TABLE users (user_id SERIAL PRIMARY KEY, username TEXT NOT NULL UNIQUE, email TEXT NOT NULL UNIQUE, password_hash TEXT, role TEXT DEFAULT 'CUSTOMER',
      full_name TEXT, phone TEXT, created_at TEXT, google_id TEXT UNIQUE, picture_url TEXT, cinema_id INTEGER REFERENCES cinemas(cinema_id));
    ALTER TABLE users ADD CONSTRAINT users_role_check CHECK (role IN ('CUSTOMER','MANAGER','TICKET_STAFF','POS_STAFF','SUPERADMIN'));
    INSERT INTO users (username, email, password_hash, role, cinema_id) VALUES
      ('boss','boss@x','$2a$10$abc','SUPERADMIN',NULL),('boss2','boss2@x','$2a$10$def','SUPERADMIN',NULL),('mgr','m@x','h','MANAGER',NULL),
      ('till','t@x','h','POS_STAFF',1),('cust','c@x','h','CUSTOMER',NULL),('cust2','c2@x','h','CUSTOMER',NULL);
    CREATE TABLE concessions (item_id SERIAL PRIMARY KEY, name TEXT, name_km TEXT, category TEXT, item_size TEXT, price REAL, image_url TEXT, description TEXT, available INTEGER DEFAULT 1);
    CREATE TABLE branches (branch_id SERIAL PRIMARY KEY, name TEXT, name_km TEXT, address TEXT, address_km TEXT, map_url TEXT, cinema_id INTEGER, is_active INTEGER DEFAULT 1, status TEXT NOT NULL DEFAULT 'ACTIVE', sort_order INTEGER DEFAULT 0);
    CREATE TABLE audit_log (audit_id SERIAL PRIMARY KEY, actor_type TEXT, actor_id INTEGER, action TEXT NOT NULL, entity TEXT, entity_id INTEGER, severity TEXT, detail_json TEXT, ip TEXT, created_at TEXT);
  `);
  for (const f of ['pos_phase3a.postgres.sql', 'pos_phase3c_voids.postgres.sql', 'pos_phase3c2_recovery.postgres.sql']) await pg.exec(sql(f));
  const OLD = 'user_id, username, email, password_hash, role, full_name, phone, created_at, google_id, picture_url, cinema_id';
  const snapshot = async () => JSON.stringify((await pg.query(`SELECT ${OLD} FROM users ORDER BY user_id`)).rows);
  const before = await snapshot();

  // ---- apply
  await pg.exec(sql('account_lifecycle.postgres.sql'));
  assert.strictEqual(await snapshot(), before, 'no existing value changed');
  const u = await one("SELECT status, token_version, must_change_password, password_expires_at, status_reason FROM users WHERE username = 'till'");
  assert.deepStrictEqual(u, { status: 'ACTIVE', token_version: 0, must_change_password: 0, password_expires_at: null, status_reason: null });
  assert.strictEqual((await one("SELECT COUNT(*)::int n FROM users WHERE status <> 'ACTIVE' OR token_version <> 0 OR must_change_password <> 0")).n, 0, 'everyone starts active, nobody signed out');

  // ---- idempotent
  await pg.exec(sql('account_lifecycle.postgres.sql'));
  assert.strictEqual(await snapshot(), before);
  assert.strictEqual((await one("SELECT COUNT(*)::int n FROM pg_trigger WHERE tgname = 'users_account_guard'")).n, 1);

  // ---- constraints
  await fails("UPDATE users SET status = 'ARCHIVED' WHERE username = 'till'", /users_status_check/, 'unknown status');
  await fails("UPDATE users SET must_change_password = 2 WHERE username = 'till'", /users_must_change_check/);
  await fails(`UPDATE users SET status_reason = '${'x'.repeat(501)}' WHERE username = 'till'`, /users_status_reason_check/);
  await fails("UPDATE users SET status_changed_by = 9999 WHERE username = 'till'", /users_status_changed_by_fkey/);

  // ---- the floor under the application rules
  await pg.exec("UPDATE users SET status = 'SUSPENDED', token_version = token_version + 1 WHERE username = 'boss2'"); // two active -> one is fine
  await fails("UPDATE users SET status = 'SUSPENDED' WHERE username = 'boss'", /last active SUPERADMIN/, 'last superadmin suspended');
  await fails("UPDATE users SET status = 'DEACTIVATED' WHERE username = 'boss'", /last active SUPERADMIN/, 'last superadmin deactivated');
  await fails("UPDATE users SET role = 'MANAGER' WHERE username = 'boss'", /last active SUPERADMIN/, 'last superadmin demoted');
  await pg.exec("UPDATE users SET password_hash = 'x', token_version = token_version + 1 WHERE username = 'boss'"); // other changes are fine
  await pg.exec("UPDATE users SET status = 'ACTIVE' WHERE username = 'boss2'");
  await pg.exec("UPDATE users SET status = 'SUSPENDED' WHERE username = 'boss'"); // boss2 is active again: allowed
  await fails("UPDATE users SET status = 'SUSPENDED' WHERE username = 'boss2'", /last active SUPERADMIN/, 'now boss2 is the last');
  await pg.exec("UPDATE users SET status = 'ACTIVE' WHERE username = 'boss'");
  await pg.exec("UPDATE users SET token_version = 3 WHERE username = 'till'");
  await fails("UPDATE users SET token_version = 2 WHERE username = 'till'", /session version never goes down/);
  await fails("DELETE FROM users WHERE username = 'till'", /never deleted/, 'staff are never deleted');
  await fails("DELETE FROM users WHERE username = 'boss2'", /never deleted/);
  await pg.exec("DELETE FROM users WHERE username = 'cust2'"); // a customer with no history may go
  assert.strictEqual((await one("SELECT COUNT(*)::int n FROM users WHERE username = 'cust2'")).n, 0);

  // ---- rollback refuses while anything is non-active or on a temporary password, and never touches a row
  await pg.exec("UPDATE users SET status = 'SUSPENDED', status_reason = 'test' WHERE username = 'till'");
  const mid = await snapshot();
  await fails(sql('account_lifecycle.rollback.postgres.sql'), /rollback refused: 1 account/, 'rollback while one is suspended');
  assert.strictEqual(await snapshot(), mid);
  assert.strictEqual((await one("SELECT COUNT(*)::int n FROM information_schema.columns WHERE table_name = 'users' AND column_name = 'status'")).n, 1, 'still migrated after a refused rollback');
  await pg.exec("UPDATE users SET status = 'ACTIVE' WHERE username = 'till'; UPDATE users SET must_change_password = 1 WHERE username = 'mgr'");
  await fails(sql('account_lifecycle.rollback.postgres.sql'), /rollback refused: 1 account/, 'rollback on a temporary password');
  await pg.exec("UPDATE users SET must_change_password = 0 WHERE username = 'mgr'");

  // ---- rollback, then the whole round trip again
  // sessions were revoked on this database (till is at version 3): the rollback refuses until the operator confirms JWT_SECRET was changed
  await fails(sql('account_lifecycle.rollback.postgres.sql'), /sessions revoked, and the old code would honour/, 'rollback without the JWT_SECRET confirmation');
  await fails("SET lotus.jwt_secret_rotated = 'no'; " + sql('account_lifecycle.rollback.postgres.sql'), /sessions revoked/, 'a wrong confirmation');
  await pg.exec("SET lotus.jwt_secret_rotated = 'yes'; " + sql('account_lifecycle.rollback.postgres.sql'));
  await pg.exec("RESET lotus.jwt_secret_rotated");
  assert.strictEqual((await one("SELECT COUNT(*)::int n FROM information_schema.columns WHERE table_name = 'users' AND column_name IN ('status','must_change_password','password_expires_at','password_changed_at','status_reason','status_changed_at','status_changed_by')")).n, 0);
  // the session version survives the rollback: a revoked token cannot come back when the migration is applied again
  assert.strictEqual((await one("SELECT token_version FROM users WHERE username = 'till'")).token_version, 3);
  assert.strictEqual((await one("SELECT COUNT(*)::int n FROM pg_trigger WHERE tgname = 'users_account_guard'")).n, 0);
  assert.strictEqual((await one("SELECT COUNT(*)::int n FROM pg_proc WHERE proname = 'users_account_guard'")).n, 0);
  const afterRollback = JSON.parse(await snapshot()).map((r) => r.username).sort();
  assert.deepStrictEqual(afterRollback, ['boss', 'boss2', 'cust', 'mgr', 'till']);
  await pg.exec(sql('account_lifecycle.rollback.postgres.sql')); // a second rollback is a no-op
  await pg.exec(sql('account_lifecycle.postgres.sql'));
  assert.strictEqual((await one("SELECT COUNT(*)::int n FROM users WHERE status = 'ACTIVE'")).n, 5);
  assert.strictEqual((await one("SELECT token_version FROM users WHERE username = 'till'")).token_version, 3, 're-applied: the session version was not reset');
  await fails("UPDATE users SET token_version = 0 WHERE username = 'till'", /session version never goes down/, 'the guard is back');

  // ---- the POS side still holds after all this
  await pg.exec("SELECT 1 FROM pos_void_requests LIMIT 1");
});
