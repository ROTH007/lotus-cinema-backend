// branches.status on the manager routes: exposed read-only, never written here. In-memory SQLite, no .env.
const test = require('node:test');
const assert = require('node:assert');
const Database = require('better-sqlite3');
const express = require('express');

process.env.JWT_SECRET ||= 'test-only-secret';
let db;
require.cache[require.resolve('../db')] = { exports: { getDb: () => db } };

const { sign } = require('../config/auth');
const branches = require('./branches');

function testDb({ withStatus = true } = {}) {
  const raw = new Database(':memory:');
  raw.exec(`CREATE TABLE cinemas (cinema_id INTEGER PRIMARY KEY, name TEXT);
    CREATE TABLE users (user_id INTEGER PRIMARY KEY, role TEXT, status TEXT NOT NULL DEFAULT 'ACTIVE', token_version INTEGER NOT NULL DEFAULT 0, must_change_password INTEGER NOT NULL DEFAULT 0, password_expires_at TEXT, password_changed_at TEXT, status_reason TEXT, status_changed_at TEXT, status_changed_by INTEGER);
    INSERT INTO users (user_id, role) VALUES (1, 'MANAGER'), (2, 'SUPERADMIN'), (3, 'CUSTOMER');
    CREATE TABLE branches (branch_id INTEGER PRIMARY KEY, name TEXT, name_km TEXT, address TEXT, address_km TEXT, phone TEXT,
      hours TEXT, hours_km TEXT, image_url TEXT, map_url TEXT, cinema_id INTEGER, is_active INTEGER, sort_order INTEGER, created_at TEXT
      ${withStatus ? ", status TEXT NOT NULL DEFAULT 'ACTIVE'" : ''});
    INSERT INTO branches (branch_id, name, address, cinema_id, is_active, sort_order) VALUES (7, 'One', 'x', NULL, 1, 0);`);
  if (withStatus) raw.exec("UPDATE branches SET status = 'TEMPORARILY_CLOSED' WHERE branch_id = 7");
  return { raw, prepare: (sql) => raw.prepare(sql) };
}

const USER_ID = { MANAGER: 1, SUPERADMIN: 2, CUSTOMER: 3 };

async function call(t, method, path, body, options = {}) {
  db = testDb(options);
  const app = express();
  app.use(express.json());
  app.use('/branches', branches);
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  t.after(() => server.close());
  const res = await fetch(`http://127.0.0.1:${server.address().port}/branches${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${sign({ user_id: USER_ID[options.as || 'MANAGER'], username: 'm', role: options.as || 'MANAGER' })}` },
    body: body && JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

const statusOf = (id) => db.raw.prepare('SELECT status FROM branches WHERE branch_id = ?').get(id).status;

test('GET /all returns each branch status', async (t) => {
  const r = await call(t, 'GET', '/all');
  assert.deepStrictEqual([r.status, r.body.branches.map((b) => b.status)], [200, ['TEMPORARILY_CLOSED']]);
});

test('GET /all reads ACTIVE on a database without the status column', async (t) => {
  const r = await call(t, 'GET', '/all', undefined, { withStatus: false });
  assert.deepStrictEqual([r.status, r.body.branches.map((b) => b.status)], [200, ['ACTIVE']]);
});

test('a plain edit (the toggle sends status back) cannot reopen a closed branch', async (t) => {
  const r = await call(t, 'PUT', '/7', { name: 'One', address: 'x', isActive: false, status: 'ACTIVE' });
  assert.strictEqual(r.status, 200, JSON.stringify(r.body));
  assert.deepStrictEqual([statusOf(7), r.body.branch.status], ['TEMPORARILY_CLOSED', 'TEMPORARILY_CLOSED']);
});

test('PUT works without the status column, and create ignores a status in the body', async (t) => {
  const put = await call(t, 'PUT', '/7', { name: 'Two', address: 'x', isActive: true }, { withStatus: false });
  assert.deepStrictEqual([put.status, put.body.branch.name, put.body.branch.status], [200, 'Two', 'ACTIVE']);
  const post = await call(t, 'POST', '', { name: 'New', address: 'y', isActive: true, status: 'TEMPORARILY_CLOSED' });
  assert.deepStrictEqual([post.status, post.body.branch.status, statusOf(post.body.branch.id)], [201, 'ACTIVE', 'ACTIVE']);
});

test('SUPERADMIN reads /all but cannot create, edit or delete a branch; CUSTOMER is refused; MANAGER unchanged', async (t) => {
  const own = (as) => ({ as });
  const all = await call(t, 'GET', '/all', undefined, own('SUPERADMIN'));
  assert.deepStrictEqual([all.status, all.body.branches.map((b) => b.status)], [200, ['TEMPORARILY_CLOSED']]);
  const body = { name: 'X', address: 'y', isActive: true };
  assert.strictEqual((await call(t, 'POST', '', body, own('SUPERADMIN'))).status, 403);
  assert.strictEqual((await call(t, 'PUT', '/7', body, own('SUPERADMIN'))).status, 403);
  assert.strictEqual((await call(t, 'DELETE', '/7', undefined, own('SUPERADMIN'))).status, 403);
  assert.strictEqual(db.raw.prepare('SELECT COUNT(*) AS n FROM branches').get().n, 1); // nothing was written
  assert.strictEqual((await call(t, 'GET', '/all', undefined, own('CUSTOMER'))).status, 403);
  assert.strictEqual((await call(t, 'GET', '/all', undefined, own('MANAGER'))).status, 200);
});

test('/all reads the role from the database, not the token', async (t) => {
  db = testDb();
  db.raw.exec("UPDATE users SET role = 'CUSTOMER' WHERE user_id = 1"); // demoted after the token was issued
  const app = express();
  app.use(express.json());
  app.use('/branches', branches);
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  t.after(() => server.close());
  const res = await fetch(`http://127.0.0.1:${server.address().port}/branches/all`, {
    headers: { Authorization: `Bearer ${sign({ user_id: 1, username: 'm', role: 'MANAGER' })}` },
  });
  assert.strictEqual(res.status, 403);
});
