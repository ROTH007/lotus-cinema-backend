// requireRoleFromDb: the role comes from the database, never from the JWT. No real database, no network.
const { test, beforeEach } = require('node:test');
const assert = require('node:assert');

// Fake users table: user_id -> role. `failNext` makes the next lookup throw.
const rows = new Map();
let failNext = false;
const lookups = [];
const fakeDb = {
  prepare: (sql) => ({
    get: async (id) => {
      lookups.push({ sql, id });
      if (failNext) {
        failNext = false;
        throw new Error('database is down');
      }
      const role = rows.get(id);
      return role === undefined ? undefined : { role };
    },
  }),
};
require.cache[require.resolve('../db')] = { exports: { getDb: () => fakeDb } };

const { requireRoleFromDb } = require('./roleFromDb');
const { ROLES } = require('../config/roles');

function fakeRes() {
  return {
    statusCode: 200,
    body: undefined,
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.body = payload; return this; },
  };
}

// Runs the gate once. `token` is what `auth` would have put on req.user (id and a stale role claim).
async function run(gate, token) {
  const req = token === undefined ? {} : { user: token };
  const res = fakeRes();
  let nextCalled = false;
  await gate(req, res, () => { nextCalled = true; });
  return { req, res, nextCalled };
}

beforeEach(() => {
  rows.clear();
  failNext = false;
  lookups.length = 0;
});

test('a SUPERADMIN in the database is allowed through and the role is recorded on the request', async () => {
  rows.set(10, ROLES.SUPERADMIN);
  const gate = requireRoleFromDb(ROLES.SUPERADMIN);
  const r = await run(gate, { id: 10, role: ROLES.SUPERADMIN });
  assert.strictEqual(r.nextCalled, true);
  assert.strictEqual(r.req.userRole, ROLES.SUPERADMIN);
  assert.strictEqual(lookups.length, 1);
});

test('a MANAGER in the database is allowed when MANAGER is required', async () => {
  rows.set(11, ROLES.MANAGER);
  const r = await run(requireRoleFromDb(ROLES.MANAGER), { id: 11, role: ROLES.MANAGER });
  assert.strictEqual(r.nextCalled, true);
  assert.strictEqual(r.req.userRole, ROLES.MANAGER);
});

test('a CUSTOMER is denied with 403 when MANAGER is required', async () => {
  rows.set(12, ROLES.CUSTOMER);
  const r = await run(requireRoleFromDb(ROLES.MANAGER), { id: 12, role: ROLES.CUSTOMER });
  assert.strictEqual(r.nextCalled, false);
  assert.strictEqual(r.res.statusCode, 403);
});

test('a TICKET_STAFF is denied with 403 when MANAGER is required', async () => {
  rows.set(13, ROLES.TICKET_STAFF);
  const r = await run(requireRoleFromDb(ROLES.MANAGER), { id: 13, role: ROLES.TICKET_STAFF });
  assert.strictEqual(r.nextCalled, false);
  assert.strictEqual(r.res.statusCode, 403);
});

test('no signed-in user is denied with 401 and the database is not asked', async () => {
  const r = await run(requireRoleFromDb(ROLES.SUPERADMIN), undefined);
  assert.strictEqual(r.nextCalled, false);
  assert.strictEqual(r.res.statusCode, 401);
  assert.strictEqual(lookups.length, 0);
});

test('a missing, zero, fractional or text user id is denied with 401', async () => {
  rows.set(14, ROLES.SUPERADMIN);
  for (const id of [undefined, null, 0, -3, 1.5, '14', NaN]) {
    const r = await run(requireRoleFromDb(ROLES.SUPERADMIN), { id, role: ROLES.SUPERADMIN });
    assert.strictEqual(r.nextCalled, false, `id ${String(id)} must be denied`);
    assert.strictEqual(r.res.statusCode, 401, `id ${String(id)}`);
  }
  assert.strictEqual(lookups.length, 0);
});

test('a user id that no longer exists in the database is denied with 401', async () => {
  const r = await run(requireRoleFromDb(ROLES.SUPERADMIN), { id: 99, role: ROLES.SUPERADMIN });
  assert.strictEqual(r.nextCalled, false);
  assert.strictEqual(r.res.statusCode, 401);
});

test('a database error is denied with 503 and never reaches the handler', async () => {
  rows.set(15, ROLES.SUPERADMIN);
  failNext = true;
  const r = await run(requireRoleFromDb(ROLES.SUPERADMIN), { id: 15, role: ROLES.SUPERADMIN });
  assert.strictEqual(r.nextCalled, false);
  assert.strictEqual(r.res.statusCode, 503);
  assert.ok(!JSON.stringify(r.res.body).includes('database is down'), 'the raw error must not leak');
});

test('a stale JWT claiming SUPERADMIN cannot pass when the database says CUSTOMER', async () => {
  rows.set(16, ROLES.CUSTOMER);
  const r = await run(requireRoleFromDb(ROLES.SUPERADMIN), { id: 16, role: ROLES.SUPERADMIN });
  assert.strictEqual(r.nextCalled, false);
  assert.strictEqual(r.res.statusCode, 403);
});

test('a stale JWT claiming MANAGER cannot pass after the database demotes the user', async () => {
  rows.set(17, ROLES.CUSTOMER);
  const r = await run(requireRoleFromDb(ROLES.MANAGER, ROLES.SUPERADMIN), { id: 17, role: ROLES.MANAGER });
  assert.strictEqual(r.nextCalled, false);
  assert.strictEqual(r.res.statusCode, 403);
});

test('the database role wins even when the JWT claims a lower role', async () => {
  rows.set(18, ROLES.SUPERADMIN);
  const r = await run(requireRoleFromDb(ROLES.SUPERADMIN), { id: 18, role: ROLES.CUSTOMER });
  assert.strictEqual(r.nextCalled, true);
  assert.strictEqual(r.req.userRole, ROLES.SUPERADMIN);
});

test('a NULL role in the database is denied with 403', async () => {
  rows.set(19, null);
  const r = await run(requireRoleFromDb(ROLES.MANAGER), { id: 19, role: ROLES.MANAGER });
  assert.strictEqual(r.nextCalled, false);
  assert.strictEqual(r.res.statusCode, 403);
});

test('the lookup reads only the role of the user id from the signed token', async () => {
  rows.set(20, ROLES.MANAGER);
  await run(requireRoleFromDb(ROLES.MANAGER), { id: 20, role: ROLES.SUPERADMIN });
  assert.strictEqual(lookups.length, 1);
  assert.strictEqual(lookups[0].id, 20);
  assert.match(lookups[0].sql, /SELECT role FROM users WHERE user_id = \?/);
});

test('the gate refuses to be built with no role or with an unknown role', () => {
  assert.throws(() => requireRoleFromDb(), /at least one role/);
  assert.throws(() => requireRoleFromDb('ADMIN'), /unknown role "ADMIN"/);
  assert.throws(() => requireRoleFromDb(ROLES.MANAGER, 'superadmin'), /unknown role "superadmin"/);
});
