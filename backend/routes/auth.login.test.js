// POST /api/auth/login with a fake users table: no database, no network.
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const express = require('express');

process.env.JWT_SECRET ||= 'test-only-secret';
const real = crypto.randomBytes(8).toString('hex');
const OK = { status: 'ACTIVE', token_version: 0, must_change_password: 0, password_expires_at: null };
const users = [
  { user_id: 1, username: 'with-password', email: 'a@test.local', role: 'CUSTOMER', password_hash: bcrypt.hashSync(real, 4), ...OK },
  { user_id: 2, username: 'google-null', email: 'b@test.local', role: 'CUSTOMER', password_hash: null, ...OK },
  { user_id: 3, username: 'google-empty', email: 'c@test.local', role: 'CUSTOMER', password_hash: '', ...OK },
];
const fakeDb = {
  prepare: () => ({ get: async (a, b) => users.find((u) => u.email === a || u.username === b) }),
};
require.cache[require.resolve('../db')] = { exports: { getDb: () => fakeDb } };

async function login(email, password) {
  const app = express();
  app.use(express.json());
  app.use('/api/auth', require('./auth'));
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/auth/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password }),
    });
    return { status: res.status, body: await res.json() };
  } finally {
    server.close();
  }
}

test('a NULL or empty password hash gets the same 401 as a wrong password or an unknown user', async () => {
  const wrong = await login('a@test.local', 'not-the-password');
  assert.strictEqual(wrong.status, 401);
  for (const email of ['b@test.local', 'google-empty', 'nobody@test.local']) {
    const r = await login(email, 'anything');
    assert.deepStrictEqual([r.status, r.body], [wrong.status, wrong.body], email);
    assert.strictEqual(r.body.token, undefined);
  }
  const ok = await login('a@test.local', real);
  assert.strictEqual(ok.status, 200);
  assert.ok(ok.body.token);
});
