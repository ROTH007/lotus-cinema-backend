// auth + requireRoleFromDb together: the role comes from the database (read once by `auth`), never from the JWT.
// No real database, no network.
const { test, beforeEach } = require('node:test');
const assert = require('node:assert');

process.env.JWT_SECRET ||= 'test-only-secret';
const accounts = new Map(); // user_id -> row
let failNext = false;
const lookups = [];
const fakeDb = {
  prepare: (sql) => ({
    get: async (id) => {
      lookups.push({ sql, id });
      if (failNext) { failNext = false; throw new Error('database is down'); }
      return accounts.get(id);
    },
  }),
};
require.cache[require.resolve('../db')] = { exports: { getDb: () => fakeDb } };

const jwt = require('jsonwebtoken');
const { auth, sign } = require('../config/auth');
const { requireRoleFromDb } = require('./roleFromDb');
const { ROLES } = require('../config/roles');

const row = (id, role, extra = {}) => ({ user_id: id, username: `u${id}`, email: `u${id}@x`, role, status: 'ACTIVE', token_version: 0, must_change_password: 0, password_expires_at: null, cinema_id: null, ...extra });
const fakeRes = () => ({ statusCode: 200, body: undefined, status(c) { this.statusCode = c; return this; }, json(p) { this.body = p; return this; } });

// token: what the caller presents; the gate runs after the real `auth`
async function run(gate, token) {
  const req = { headers: token === undefined ? {} : { authorization: `Bearer ${token}` } };
  const res = fakeRes();
  let nextCalled = false;
  await auth(req, res, () => { nextCalled = true; });
  if (nextCalled) { nextCalled = false; await gate(req, res, () => { nextCalled = true; }); }
  return { req, res, nextCalled };
}
const tokenFor = (id, claimedRole) => sign({ user_id: id, username: `u${id}`, role: claimedRole, token_version: 0 });

beforeEach(() => { accounts.clear(); failNext = false; lookups.length = 0; });

test('a SUPERADMIN in the database is allowed through; ONE lookup serves auth and the gate', async () => {
  accounts.set(10, row(10, ROLES.SUPERADMIN));
  const r = await run(requireRoleFromDb(ROLES.SUPERADMIN), tokenFor(10, ROLES.SUPERADMIN));
  assert.strictEqual(r.nextCalled, true);
  assert.strictEqual(r.req.userRole, ROLES.SUPERADMIN);
  assert.strictEqual(lookups.length, 1);
});

test('wrong roles are refused with 403', async () => {
  for (const [id, role] of [[12, ROLES.CUSTOMER], [13, ROLES.TICKET_STAFF], [14, ROLES.POS_STAFF]]) {
    accounts.set(id, row(id, role));
    const r = await run(requireRoleFromDb(ROLES.MANAGER), tokenFor(id, role));
    assert.strictEqual(r.nextCalled, false);
    assert.strictEqual(r.res.statusCode, 403);
  }
});

test('no token, a bad token, a token for another purpose, or a bad id is 401 and the database is not asked', async () => {
  const gate = requireRoleFromDb(ROLES.SUPERADMIN);
  for (const t of [undefined, 'not-a-token', jwt.sign({ purpose: 'kiosk-staff' }, process.env.JWT_SECRET), jwt.sign({ id: 0 }, process.env.JWT_SECRET), jwt.sign({ id: '5' }, process.env.JWT_SECRET)]) {
    const r = await run(gate, t);
    assert.strictEqual(r.nextCalled, false);
    assert.strictEqual(r.res.statusCode, 401);
  }
  assert.strictEqual(lookups.length, 0);
});

test('a user who no longer exists is 401', async () => {
  const r = await run(requireRoleFromDb(ROLES.SUPERADMIN), tokenFor(99, ROLES.SUPERADMIN));
  assert.strictEqual(r.nextCalled, false);
  assert.strictEqual(r.res.statusCode, 401);
});

test('a database error is 503 (fail closed) and the raw error does not leak', async () => {
  accounts.set(15, row(15, ROLES.SUPERADMIN));
  failNext = true;
  const r = await run(requireRoleFromDb(ROLES.SUPERADMIN), tokenFor(15, ROLES.SUPERADMIN));
  assert.strictEqual(r.nextCalled, false);
  assert.strictEqual(r.res.statusCode, 503);
  assert.ok(!JSON.stringify(r.res.body).includes('database is down'));
});

test('a stale JWT claiming SUPERADMIN cannot pass when the database says CUSTOMER', async () => {
  accounts.set(16, row(16, ROLES.CUSTOMER));
  const r = await run(requireRoleFromDb(ROLES.SUPERADMIN), tokenFor(16, ROLES.SUPERADMIN));
  assert.strictEqual(r.nextCalled, false);
  assert.strictEqual(r.res.statusCode, 403);
});

test('the gate alone never lets anyone through: no account loaded by auth is 401', async () => {
  for (const req of [{}, { user: { id: 5 } }, { user: { id: 5 }, account: row(6, ROLES.SUPERADMIN) }]) {
    const res = fakeRes();
    let next = false;
    await requireRoleFromDb(ROLES.SUPERADMIN)(req, res, () => { next = true; });
    assert.strictEqual(next, false);
    assert.strictEqual(res.statusCode, 401);
  }
});

test('requireRoleFromDb itself refuses a call with no roles or an unknown role', () => {
  assert.throws(() => requireRoleFromDb(), /at least one role/);
  assert.throws(() => requireRoleFromDb('GOD'), /unknown role/);
});
