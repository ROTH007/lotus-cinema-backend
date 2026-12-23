// SUPERADMIN account admin over the real route, in-memory SQLite. No network, no .env.
const test = require('node:test');
const assert = require('node:assert');
const Database = require('better-sqlite3');
const express = require('express');

process.env.JWT_SECRET ||= 'test-only-secret';
let db;
require.cache[require.resolve('../db')] = { exports: { getDb: () => db } };
const { sign } = require('../config/auth');
const usersRouter = require('./users');

function testDb() {
  const raw = new Database(':memory:');
  raw.exec(`
    CREATE TABLE users (user_id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT, email TEXT, password_hash TEXT, role TEXT,
      full_name TEXT, phone TEXT, cinema_id INTEGER, status TEXT NOT NULL DEFAULT 'ACTIVE', token_version INTEGER NOT NULL DEFAULT 0, must_change_password INTEGER NOT NULL DEFAULT 0, password_expires_at TEXT, password_changed_at TEXT, status_reason TEXT, status_changed_at TEXT, status_changed_by INTEGER);
    INSERT INTO users (user_id, username, email, role) VALUES (1,'head','h@x','MANAGER'), (2,'m1','m1@x','MANAGER'),
      (4,'boss','b@x','SUPERADMIN'), (5,'cust','c@x','CUSTOMER'), (9,'staff','s@x','TICKET_STAFF'), (10,'till','t@x','POS_STAFF');
    UPDATE users SET cinema_id = 1 WHERE user_id = 2;
    UPDATE users SET cinema_id = 2 WHERE user_id = 10;
    CREATE TABLE audit_log (audit_id INTEGER PRIMARY KEY AUTOINCREMENT, actor_type TEXT, actor_id INTEGER, action TEXT, entity TEXT, entity_id INTEGER, severity TEXT, detail_json TEXT, ip TEXT, created_at TEXT);
    CREATE TABLE cinemas (cinema_id INTEGER PRIMARY KEY, name TEXT);
    INSERT INTO cinemas VALUES (1, 'One'), (2, 'Two');
  `);
  return { prepare: (sql) => raw.prepare(sql), raw };
}

async function call(t, method, path, body, who = 4) {
  db = testDb();
  const app = express();
  app.use(express.json());
  app.use('/users', usersRouter);
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  t.after(() => server.close());
  const role = { 4: 'SUPERADMIN', 1: 'MANAGER', 2: 'MANAGER' }[who];
  const res = await fetch(`http://127.0.0.1:${server.address().port}/users${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${sign({ user_id: who, username: 'x', role })}` },
    body: body && JSON.stringify(body),
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

const NEW = { username: 'newmgr', email: 'n@x', password: 'long-enough-password-1', fullName: 'New', role: 'MANAGER', cinemaId: 2 };

test('create: a SUPERADMIN adds a branch manager limited to a cinema', async (t) => {
  const r = await call(t, 'POST', '/', NEW);
  assert.strictEqual(r.status, 201);
  assert.ok(r.body.userId > 0);
});

test('create: a head manager (no cinema) and ticket staff are allowed; a cinema is refused for ticket staff', async (t) => {
  assert.strictEqual((await call(t, 'POST', '/', { ...NEW, cinemaId: null })).status, 201);
  assert.strictEqual((await call(t, 'POST', '/', { ...NEW, role: 'TICKET_STAFF', cinemaId: undefined })).status, 201);
  assert.strictEqual((await call(t, 'POST', '/', { ...NEW, role: 'TICKET_STAFF', cinemaId: 1 })).status, 400);
});

test('create: SUPERADMIN, CUSTOMER and short passwords are refused; duplicates and unknown cinemas too', async (t) => {
  assert.strictEqual((await call(t, 'POST', '/', { ...NEW, role: 'SUPERADMIN' })).status, 400);
  assert.strictEqual((await call(t, 'POST', '/', { ...NEW, role: 'CUSTOMER' })).status, 400);
  assert.strictEqual((await call(t, 'POST', '/', { ...NEW, password: 'short' })).status, 400);
  assert.strictEqual((await call(t, 'POST', '/', { ...NEW, password: 'fourteen-chars' })).status, 400); // 14: the minimum is 15
  assert.strictEqual((await call(t, 'POST', '/', { ...NEW, username: 'm1' })).status, 409);
  assert.strictEqual((await call(t, 'POST', '/', { ...NEW, cinemaId: 99 })).status, 400);
});

test('create: a branch manager (MANAGER) cannot add accounts', async (t) => {
  assert.strictEqual((await call(t, 'POST', '/', NEW, 1)).status, 403);
});

test('role: a SUPERADMIN moves a customer to ticket staff and clears any cinema', async (t) => {
  const r = await call(t, 'PUT', '/5/role', { role: 'TICKET_STAFF' });
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.body.cinemaId, null);
});

test('role: a manager limited to a cinema moved to ticket staff loses the cinema', async (t) => {
  const r = await call(t, 'PUT', '/2/role', { role: 'TICKET_STAFF' });
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.body.cinemaId, null);
});

test('role: SUPERADMIN accounts are locked, your own role is locked, SUPERADMIN is never granted', async (t) => {
  assert.strictEqual((await call(t, 'PUT', '/4/role', { role: 'CUSTOMER' })).status, 400); // own account
  assert.strictEqual((await call(t, 'PUT', '/5/role', { role: 'SUPERADMIN' })).status, 400);
  assert.strictEqual((await call(t, 'PUT', '/4/role', { role: 'CUSTOMER' }, 1)).status, 403); // not a SUPERADMIN
});

test('staff list: manager, ticket staff, till and superadmin accounts only', async (t) => {
  const r = await call(t, 'GET', '/staff');
  assert.strictEqual(r.status, 200);
  assert.deepStrictEqual(r.body.users.map((u) => u.role).sort(), ['MANAGER', 'MANAGER', 'POS_STAFF', 'SUPERADMIN', 'TICKET_STAFF']);
});

test('POS_STAFF: a cinema is required, and must exist', async (t) => {
  const till = { ...NEW, username: 'till1', email: 't1@x', role: 'POS_STAFF' };
  assert.strictEqual((await call(t, 'POST', '/', { ...till, cinemaId: undefined })).status, 400);
  assert.strictEqual((await call(t, 'POST', '/', { ...till, cinemaId: null })).status, 400);
  assert.strictEqual((await call(t, 'POST', '/', { ...till, cinemaId: 99 })).status, 400);
  assert.strictEqual((await call(t, 'POST', '/', { ...till, cinemaId: 2 })).status, 201);
});

test('POS_STAFF: moving an account to it needs a cinema; moving off it clears the cinema', async (t) => {
  assert.strictEqual((await call(t, 'PUT', '/5/role', { role: 'POS_STAFF' })).status, 400);
  const moved = await call(t, 'PUT', '/5/role', { role: 'POS_STAFF', cinemaId: 1 });
  assert.deepStrictEqual([moved.status, moved.body.cinemaId], [200, 1]);
  assert.strictEqual((await call(t, 'PUT', '/10/role', { role: 'POS_STAFF', cinemaId: 1 })).body.cinemaId, 1); // till to another cinema
  assert.strictEqual((await call(t, 'PUT', '/10/role', { role: 'CUSTOMER' })).body.cinemaId, null);
  assert.strictEqual((await call(t, 'PUT', '/10/role', { role: 'TICKET_STAFF', cinemaId: 1 })).status, 400); // ticket staff has no cinema
});

test('POS_STAFF accounts are refused on an Oracle database (the till is not built for it); other roles are unaffected', async (t) => {
  const dbModule = require('../db');
  dbModule.USE_ORACLE = true;
  t.after(() => { delete dbModule.USE_ORACLE; });
  const make = await call(t, 'POST', '/', { ...NEW, username: 'till9', email: 't9@x', role: 'POS_STAFF', cinemaId: 2 });
  assert.deepStrictEqual([make.status, make.body.code], [400, 'POS_NOT_SUPPORTED']);
  const move = await call(t, 'PUT', '/5/role', { role: 'POS_STAFF', cinemaId: 1 });
  assert.deepStrictEqual([move.status, move.body.code], [400, 'POS_NOT_SUPPORTED']);
  assert.strictEqual((await call(t, 'POST', '/', NEW)).status, 201); // a manager is still fine
  assert.strictEqual((await call(t, 'PUT', '/5/role', { role: 'TICKET_STAFF' })).status, 200);
});

test('audit: creating an account and changing a role are written to the audit log, never a password', async (t) => {
  await call(t, 'POST', '/', { ...NEW, password: 'long-enough-secret-pw-9' });
  const made = db.raw.prepare("SELECT * FROM audit_log WHERE action = 'USER_CREATED'").all();
  assert.strictEqual(made.length, 1);
  assert.strictEqual(made[0].actor_id, 4);
  assert.ok(!JSON.stringify(db.raw.prepare('SELECT * FROM audit_log').all()).includes('long-enough-secret-pw-9'));
  await call(t, 'PUT', '/10/role', { role: 'CUSTOMER' });
  const changed = db.raw.prepare("SELECT * FROM audit_log WHERE action = 'USER_ROLE_CHANGED'").all();
  assert.strictEqual(changed.length, 1);
  assert.deepStrictEqual(JSON.parse(changed[0].detail_json), { targetUserId: 10, from: 'POS_STAFF', to: 'CUSTOMER', cinemaId: null });
});
