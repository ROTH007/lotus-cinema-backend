// Branch closure routes over real HTTP, with an in-memory fake database. No real database, no network.
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert');

process.env.JWT_SECRET = 'test-only-secret';
const jwt = require('jsonwebtoken');
const express = require('express');

// ---- fake database -------------------------------------------------------
const state = { users: {}, branches: {}, requests: [], nextId: 1, missingTable: false };
const clone = () => structuredClone(state);
const restore = (snap) => Object.assign(state, snap);

function fakeQuery(sql, args) {
  const q = sql.replace(/\s+/g, ' ').trim();
  if (state.missingTable && q.includes('branch_closure_requests')) {
    throw new Error('relation "branch_closure_requests" does not exist');
  }
  if (q.startsWith('SELECT user_id, role, status')) { // what `auth` reads for every request
    const u = state.users[args[0]];
    return { get: () => (u ? { user_id: args[0], role: u.role, cinema_id: u.cinema_id ?? null, status: 'ACTIVE', token_version: 0, must_change_password: 0, password_expires_at: null } : undefined) };
  }
  if (q.startsWith('SELECT role, cinema_id FROM users')) {
    const u = state.users[args[0]];
    return { get: () => (u ? { role: u.role, cinema_id: u.cinema_id ?? null } : undefined) };
  }
  if (q.startsWith('SELECT role FROM users')) {
    const u = state.users[args[0]];
    return { get: () => (u ? { role: u.role } : undefined) };
  }
  if (q.startsWith('SELECT branch_id, status, cinema_id FROM branches')) {
    const b = state.branches[args[0]];
    return { get: () => (b ? { branch_id: b.branch_id, status: b.status, cinema_id: b.cinema_id ?? null } : undefined) };
  }
  if (q.startsWith('INSERT INTO branch_closure_requests')) {
    return {
      run: () => {
        const [branchId, requestedBy, action, reason] = args;
        if (state.requests.some((r) => r.branch_id === branchId && r.status === 'PENDING')) {
          const e = new Error('duplicate key value violates unique constraint');
          e.code = '23505';
          throw e;
        }
        state.requests.push({
          request_id: state.nextId++, branch_id: branchId, requested_by: requestedBy,
          action, reason, status: 'PENDING', decided_by: null, decided_at: null, created_at: '2026-12-16T07:00:00Z',
        });
        return { changes: 1 };
      },
    };
  }
  if (q.includes('FROM branch_closure_requests r JOIN branches b')) {
    return {
      all: (...a) => {
        const rows = q.includes('WHERE r.requested_by = ?')
          ? state.requests.filter((r) => r.requested_by === a[0])
          : state.requests;
        return rows.map((r) => ({ ...r, branch_name: state.branches[r.branch_id]?.name }));
      },
    };
  }
  if (q.startsWith('SELECT request_id, branch_id, requested_by, action, status FROM branch_closure_requests')) {
    return { get: () => state.requests.find((r) => r.request_id === args[0]) };
  }
  if (q.startsWith('UPDATE branch_closure_requests')) {
    return {
      run: () => {
        const [outcome, decidedBy, requestId] = args;
        const r = state.requests.find((x) => x.request_id === requestId);
        if (!r || r.status !== 'PENDING') return { changes: 0 };
        Object.assign(r, { status: outcome, decided_by: decidedBy, decided_at: '2026-12-16T07:05:00Z' });
        return { changes: 1 };
      },
    };
  }
  if (q.startsWith('UPDATE branches SET status')) {
    return {
      run: () => {
        const [to, branchId, from] = args;
        const b = state.branches[branchId];
        if (!b || b.status !== from) return { changes: 0 };
        b.status = to;
        return { changes: 1 };
      },
    };
  }
  throw new Error(`fake database: unexpected SQL: ${q}`);
}

const fakeDb = {
  prepare: (sql) => {
    const q = fakeQuery(sql, []); // validate the statement shape
    return {
      get: (...a) => fakeQuery(sql, a).get(...a),
      all: (...a) => fakeQuery(sql, a).all(...a),
      run: (...a) => fakeQuery(sql, a).run(...a),
    };
  },
  // Same contract as the real adapters: run fn, roll back all changes if it throws.
  transaction: (fn) => async (...args) => {
    const snap = clone();
    try {
      return await fn(...args);
    } catch (e) {
      restore(snap);
      throw e;
    }
  },
};
require.cache[require.resolve('../db')] = { exports: { getDb: () => fakeDb } };

const branchClosure = require('./branchClosure');

// ---- app and helpers -----------------------------------------------------
const app = express();
app.use(express.json());
app.use('/api', branchClosure);
app.use((err, req, res, next) => res.status(500).json({ error: 'internal' }));

let server;
let base;
before(async () => {
  server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

beforeEach(() => {
  state.users = {
    1: { role: 'CUSTOMER' },
    2: { role: 'MANAGER' },
    3: { role: 'SUPERADMIN' },
    4: { role: 'TICKET_STAFF' },
    5: { role: 'MANAGER' },
  };
  state.branches = {
    7: { branch_id: 7, name: 'Aeon', status: 'ACTIVE' },
    8: { branch_id: 8, name: 'Chip Mong', status: 'ACTIVE' },
  };
  state.requests = [];
  state.nextId = 1;
  state.missingTable = false;
});

// A token as `auth` would see it. `role` is the (possibly stale) claim in the JWT.
const token = (id, role) => jwt.sign({ id, username: `u${id}`, role }, process.env.JWT_SECRET, { expiresIn: '7d' });

async function call(method, path, bearer, body) {
  const res = await fetch(base + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

const GOOD_REASON = 'Renovation of the main hall for two weeks.';
const submit = (bearer, branchId = 7, action = 'CLOSE_TEMP', reason = GOOD_REASON) =>
  call('POST', `/api/branches/${branchId}/closure-requests`, bearer, { action, reason });

// ---- submit --------------------------------------------------------------
test('a MANAGER submits a closure request for an ACTIVE branch: 201, stored PENDING', async () => {
  const r = await submit(token(2, 'MANAGER'));
  assert.strictEqual(r.status, 201);
  assert.deepStrictEqual(r.body, { ok: true, branchId: 7, action: 'CLOSE_TEMP', status: 'PENDING' });
  assert.strictEqual(state.requests.length, 1);
  assert.strictEqual(state.requests[0].requested_by, 2);
  assert.strictEqual(state.branches[7].status, 'ACTIVE', 'submitting never changes the branch');
});

test('a CUSTOMER and a TICKET_STAFF are denied with 403 and nothing is stored', async () => {
  assert.strictEqual((await submit(token(1, 'CUSTOMER'))).status, 403);
  assert.strictEqual((await submit(token(4, 'TICKET_STAFF'))).status, 403);
  assert.strictEqual(state.requests.length, 0);
});

test('a SUPERADMIN cannot submit: only MANAGER submits, so no one approves their own request', async () => {
  assert.strictEqual((await submit(token(3, 'SUPERADMIN'))).status, 403);
  assert.strictEqual(state.requests.length, 0);
});

test('no token is denied with 401', async () => {
  assert.strictEqual((await submit(undefined)).status, 401);
});

test('bad input is refused: action, reason length, branch id, unknown branch, wrong branch state', async () => {
  const m = token(2, 'MANAGER');
  assert.strictEqual((await submit(m, 7, 'DELETE_BRANCH')).status, 400);
  assert.strictEqual((await submit(m, 7, 'CLOSE_TEMP', 'short')).status, 400);
  assert.strictEqual((await submit(m, 7, 'CLOSE_TEMP', 'x'.repeat(501))).status, 400);
  assert.strictEqual((await submit(m, 'abc')).status, 400);
  assert.strictEqual((await submit(m, 999)).status, 404);
  const closed = await submit(m, 7, 'REOPEN'); // Aeon is ACTIVE, so there is nothing to reopen
  assert.strictEqual(closed.status, 409);
  assert.strictEqual(closed.body.code, 'BRANCH_STATE');
  assert.strictEqual(state.requests.length, 0);
});

test('a second open request for the same branch is refused with 409', async () => {
  assert.strictEqual((await submit(token(2, 'MANAGER'))).status, 201);
  const again = await submit(token(5, 'MANAGER'));
  assert.strictEqual(again.status, 409);
  assert.strictEqual(again.body.code, 'REQUEST_PENDING');
  assert.strictEqual(state.requests.length, 1);
});

// ---- list ----------------------------------------------------------------
test('a MANAGER lists only their own requests; a SUPERADMIN lists all; a CUSTOMER is denied', async () => {
  await submit(token(2, 'MANAGER'), 7);
  await submit(token(5, 'MANAGER'), 8);
  const mine = await call('GET', '/api/branch-closure-requests', token(2, 'MANAGER'));
  assert.strictEqual(mine.status, 200);
  assert.deepStrictEqual(mine.body.requests.map((r) => r.requestedBy), [2]);
  const all = await call('GET', '/api/branch-closure-requests', token(3, 'SUPERADMIN'));
  assert.strictEqual(all.body.requests.length, 2);
  assert.strictEqual((await call('GET', '/api/branch-closure-requests', token(1, 'CUSTOMER'))).status, 403);
});

// ---- approve and reject --------------------------------------------------
test('a SUPERADMIN approves a closure: branch becomes TEMPORARILY_CLOSED, request APPROVED with the decider', async () => {
  await submit(token(2, 'MANAGER'));
  const r = await call('POST', '/api/branch-closure-requests/1/approve', token(3, 'SUPERADMIN'));
  assert.strictEqual(r.status, 200);
  assert.deepStrictEqual(r.body, { ok: true, requestId: 1, branchId: 7, status: 'APPROVED' });
  assert.strictEqual(state.branches[7].status, 'TEMPORARILY_CLOSED');
  assert.strictEqual(state.requests[0].status, 'APPROVED');
  assert.strictEqual(state.requests[0].decided_by, 3);
});

test('a SUPERADMIN approves a reopening: branch becomes ACTIVE', async () => {
  state.branches[7].status = 'TEMPORARILY_CLOSED';
  await submit(token(2, 'MANAGER'), 7, 'REOPEN');
  const r = await call('POST', '/api/branch-closure-requests/1/approve', token(3, 'SUPERADMIN'));
  assert.strictEqual(r.status, 200);
  assert.strictEqual(state.branches[7].status, 'ACTIVE');
});

test('a SUPERADMIN rejects: request REJECTED, branch unchanged', async () => {
  await submit(token(2, 'MANAGER'));
  const r = await call('POST', '/api/branch-closure-requests/1/reject', token(3, 'SUPERADMIN'));
  assert.strictEqual(r.status, 200);
  assert.strictEqual(state.requests[0].status, 'REJECTED');
  assert.strictEqual(state.branches[7].status, 'ACTIVE');
});

test('a MANAGER cannot approve or reject: 403, nothing changes', async () => {
  await submit(token(2, 'MANAGER'));
  const m = token(2, 'MANAGER');
  assert.strictEqual((await call('POST', '/api/branch-closure-requests/1/approve', m)).status, 403);
  assert.strictEqual((await call('POST', '/api/branch-closure-requests/1/reject', m)).status, 403);
  assert.strictEqual(state.requests[0].status, 'PENDING');
  assert.strictEqual(state.branches[7].status, 'ACTIVE');
});

test('a decided request cannot be decided again: 409 ALREADY_DECIDED', async () => {
  await submit(token(2, 'MANAGER'));
  const s = token(3, 'SUPERADMIN');
  await call('POST', '/api/branch-closure-requests/1/approve', s);
  const again = await call('POST', '/api/branch-closure-requests/1/reject', s);
  assert.strictEqual(again.status, 409);
  assert.strictEqual(again.body.code, 'ALREADY_DECIDED');
  assert.strictEqual(state.requests[0].status, 'APPROVED');
});

test('self-decision is refused: a decider who is the requester gets 403 and nothing changes', async () => {
  // The requester is user 2. In the database user 2 is now SUPERADMIN, so only the self-check stops it.
  state.requests.push({
    request_id: 1, branch_id: 7, requested_by: 2, action: 'CLOSE_TEMP', reason: GOOD_REASON,
    status: 'PENDING', decided_by: null, decided_at: null, created_at: '2026-12-16T07:00:00Z',
  });
  state.nextId = 2;
  state.users[2].role = 'SUPERADMIN';
  const r = await call('POST', '/api/branch-closure-requests/1/approve', token(2, 'SUPERADMIN'));
  assert.strictEqual(r.status, 403);
  assert.strictEqual(r.body.code, 'SELF_DECISION');
  assert.strictEqual(state.requests[0].status, 'PENDING');
  assert.strictEqual(state.branches[7].status, 'ACTIVE');
});

test('a failed branch update rolls back the request decision too (no half-approved state)', async () => {
  await submit(token(2, 'MANAGER'));
  state.branches[7].status = 'INACTIVE'; // changed after the request was made
  const r = await call('POST', '/api/branch-closure-requests/1/approve', token(3, 'SUPERADMIN'));
  assert.strictEqual(r.status, 409);
  assert.strictEqual(r.body.code, 'BRANCH_STATE');
  assert.strictEqual(state.requests[0].status, 'PENDING', 'the request must be rolled back to PENDING');
  assert.strictEqual(state.requests[0].decided_by, null);
  assert.strictEqual(state.branches[7].status, 'INACTIVE');
});

test('an unknown request id is 404', async () => {
  const r = await call('POST', '/api/branch-closure-requests/42/approve', token(3, 'SUPERADMIN'));
  assert.strictEqual(r.status, 404);
});

// ---- stale tokens and role changes (database role wins) ------------------
test('a stale token claiming SUPERADMIN cannot approve when the database now says CUSTOMER', async () => {
  await submit(token(2, 'MANAGER'));
  state.users[3].role = 'CUSTOMER';
  const r = await call('POST', '/api/branch-closure-requests/1/approve', token(3, 'SUPERADMIN'));
  assert.strictEqual(r.status, 403);
  assert.strictEqual(state.requests[0].status, 'PENDING');
});

test('a stale token claiming MANAGER loses list access once the database demotes the user', async () => {
  state.users[2].role = 'CUSTOMER';
  const r = await call('GET', '/api/branch-closure-requests', token(2, 'MANAGER'));
  assert.strictEqual(r.status, 403);
});

test('a promotion applies without a new login: an old MANAGER token can approve after the database says SUPERADMIN', async () => {
  await submit(token(2, 'MANAGER'));
  state.users[5].role = 'SUPERADMIN'; // user 5 logged in earlier as MANAGER
  const r = await call('POST', '/api/branch-closure-requests/1/approve', token(5, 'MANAGER'));
  assert.strictEqual(r.status, 200);
  assert.strictEqual(state.requests[0].decided_by, 5);
});

// ---- migration not applied yet -------------------------------------------
test('before the table exists the routes answer 503, not 500', async () => {
  state.missingTable = true;
  const r = await submit(token(2, 'MANAGER'));
  assert.strictEqual(r.status, 503);
  assert.match(r.body.error, /not set up/);
});

// ---- branch managers (users.cinema_id) ------------------------------------
const ask = (bearer, branchId) => call('POST', `/api/branches/${branchId}/closure-requests`, bearer, { action: 'CLOSE_TEMP', reason: 'Test closure for flow check' });

test('a branch manager can request only for their own cinema; another cinema or an unknown id is 403, nothing stored', async () => {
  state.users[6] = { role: 'MANAGER', cinema_id: 1 };
  state.branches[7].cinema_id = 1;
  state.branches[8].cinema_id = 2;
  assert.strictEqual((await ask(token(6, 'MANAGER'), 8)).status, 403);
  assert.strictEqual((await ask(token(6, 'MANAGER'), 999)).status, 403);
  assert.strictEqual(state.requests.length, 0);
  assert.strictEqual((await ask(token(6, 'MANAGER'), 7)).status, 201);
});

test('a head manager (no cinema_id) can still request for any branch', async () => {
  state.branches[7].cinema_id = 1;
  state.branches[8].cinema_id = 2;
  assert.strictEqual((await ask(token(2, 'MANAGER'), 8)).status, 201);
  assert.strictEqual((await ask(token(2, 'MANAGER'), 7)).status, 201);
});

test('the cinema is read from the database: a changed cinema_id applies to an old token at once', async () => {
  state.users[6] = { role: 'MANAGER', cinema_id: 1 };
  state.branches[7].cinema_id = 1;
  state.branches[8].cinema_id = 2;
  const old = token(6, 'MANAGER');
  assert.strictEqual((await ask(old, 8)).status, 403);
  state.users[6].cinema_id = 2; // reassigned after the token was issued
  assert.strictEqual((await ask(old, 8)).status, 201);
  state.users[6].cinema_id = null; // made a head manager
  assert.strictEqual((await ask(old, 7)).status, 201);
});
