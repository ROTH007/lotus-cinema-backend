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
      full_name TEXT, phone TEXT, cinema_id INTEGER);
    INSERT INTO users (user_id, username, email, role) VALUES (1,'head','h@x','MANAGER'), (2,'m1','m1@x','MANAGER'),
      (4,'boss','b@x','SUPERADMIN'), (5,'cust','c@x','CUSTOMER'), (9,'staff','s@x','TICKET_STAFF');
    UPDATE users SET cinema_id = 1 WHERE user_id = 2;
    CREATE TABLE cinemas (cinema_id INTEGER PRIMARY KEY, name TEXT);
    INSERT INTO cinemas VALUES (1, 'One'), (2, 'Two');
  `);
  return { prepare: (sql) => raw.prepare(sql) };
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

const NEW = { username: 'newmgr', email: 'n@x', password: 'long-enough-1', fullName: 'New', role: 'MANAGER', cinemaId: 2 };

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

test('staff list: manager, ticket staff and superadmin accounts only', async (t) => {
  const r = await call(t, 'GET', '/staff');
  assert.strictEqual(r.status, 200);
  assert.deepStrictEqual(r.body.users.map((u) => u.role).sort(), ['MANAGER', 'MANAGER', 'SUPERADMIN', 'TICKET_STAFF']);
});
