// GET /api/notifications on the real POS void routes and the real schema (in-memory SQLite). No network, no .env.
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const express = require('express');

process.env.JWT_SECRET ||= 'test-only-secret';
process.env.POS_SELL_LIMIT_PER_MIN = '100000';
process.env.POS_VOID_LIMIT_PER_MIN = '100000';
let db;
let queries = 0;
const counted = () => new Proxy(db, { get: (t, k) => (k === 'prepare' ? (sql) => { queries++; return t.prepare(sql); } : t[k]) });
require.cache[require.resolve('../db')] = { exports: { getDb: () => (db ? counted() : null), USE_POSTGRES: false, USE_ORACLE: false }, loaded: true };
const { sign } = require('../config/auth');
const { freshDb } = require('./posTestKit');
const posRouter = require('./pos');
const voidRouter = require('./posVoid');
const createNotificationsRouter = require('./notifications');

const A = 1, B = 2, C = 3, MGR1 = 4, HEAD = 5, SUPER = 6, CUST = 7, TICKET = 9, MGR2 = 10, D = 11;
const ROLE = { [A]: 'POS_STAFF', [B]: 'POS_STAFF', [C]: 'POS_STAFF', [D]: 'POS_STAFF', [MGR1]: 'MANAGER', [HEAD]: 'MANAGER', [SUPER]: 'SUPERADMIN', [CUST]: 'CUSTOMER', [TICKET]: 'TICKET_STAFF', [MGR2]: 'MANAGER' };
const REASON = 'Customer returned the popcorn, it was cold';
const NOTE = 'Cashier went home sick';

async function setup(t, { warnings = [] } = {}) {
  db = freshDb();
  db.raw.exec("INSERT INTO users (user_id, username, role, cinema_id) VALUES (11,'cashD','POS_STAFF',1)");
  db.raw.exec(`CREATE TABLE branch_closure_requests (request_id INTEGER PRIMARY KEY AUTOINCREMENT, branch_id INTEGER, requested_by INTEGER, action TEXT, reason TEXT,
    status TEXT NOT NULL DEFAULT 'PENDING', decided_by INTEGER, decided_at TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP)`);
  const clock = { t: Date.now() };
  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json());
  app.use('/pos', [posRouter, voidRouter]);
  app.use('/api/notifications', createNotificationsRouter({ systemWarnings: async () => warnings, now: () => clock.t }));
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (who, method, p, body) => {
    const res = await fetch(base + p, { method, headers: { 'Content-Type': 'application/json', ...(who ? { Authorization: `Bearer ${sign({ user_id: who, username: 'x', role: ROLE[who] })}` } : {}) }, body: body && JSON.stringify(body) });
    return { status: res.status, body: await res.json().catch(() => null) };
  };
  const s = {
    raw: db.raw, clock, call,
    next: () => { clock.t += 20_000; }, // past the 15 s cache
    get: (who) => call(who, 'GET', '/api/notifications'),
    types: async (who) => { s.next(); const r = await s.get(who); assert.strictEqual(r.status, 200, `user ${who}`); return r.body.items.map((i) => `${i.kind}:${i.type}`); },
    sale: async (who = A) => (await call(who, 'POST', '/pos/sales', { clientTxnId: crypto.randomUUID(), items: [{ itemId: 1, qty: 2 }], tenderedCents: 5000 })).body.sale,
    ask: async (who = A) => (await call(who, 'POST', `/pos/sales/${(await s.sale(who)).saleId}/void-requests`, { reason: REASON })).body.request,
    decide: (who, op, id, body = {}) => call(who, 'POST', `/pos/void-requests/${id}/${op}`, body),
    closure: (by, branch, status = 'PENDING', decidedAt = null) => s.raw.prepare("INSERT INTO branch_closure_requests (branch_id, requested_by, action, reason, status, decided_by, decided_at, created_at) VALUES (?, ?, 'CLOSE_TEMP', 'Water leak in the hall, closing for repairs', ?, ?, ?, '2030-01-01 00:00:00')").run(branch, by, status, status === 'PENDING' ? null : SUPER, decidedAt).lastInsertRowid,
  };
  return s;
}

test('a void request waiting: only approvers of that cinema are told; the cashier and other cinemas are not; customers and no sign-in are refused', async (t) => {
  const s = await setup(t);
  const rq = await s.ask(A);
  for (const who of [MGR1, HEAD, SUPER]) assert.deepStrictEqual(await s.types(who), ['action:VOID_REQUEST_PENDING'], `approver ${who}`);
  assert.deepStrictEqual(await s.types(MGR2), [], 'a manager of another cinema sees nothing');
  assert.deepStrictEqual(await s.types(A), [], 'a cashier is not told about their own pending request');
  assert.deepStrictEqual(await s.types(B), [], 'nor about another cashier\'s');
  assert.deepStrictEqual(await s.types(C), []);
  const m = (await s.get(MGR1)).body.items[0];
  assert.deepStrictEqual([m.params.requestId, m.params.cinemaId, m.section], [rq.id, 1, 'POS_VOIDS']);
  for (const who of [CUST, TICKET]) assert.strictEqual((await s.get(who)).status, 403, `user ${who}`);
  assert.strictEqual((await s.get(null)).status, 401);
  assert.strictEqual((await s.get(null)).status, 401);
});

test('an approval reaches the cashier who holds the refund; after a reassignment the NEW holder is told and the old one is not asked to act', async (t) => {
  const s = await setup(t);
  const rq = await s.ask(A);
  assert.strictEqual((await s.decide(MGR1, 'approve', rq.id)).status, 200);
  assert.deepStrictEqual(await s.types(A), ['action:VOID_REFUND_READY']);
  assert.deepStrictEqual(await s.types(MGR1), [], 'the decided request leaves the approver\'s list');
  assert.strictEqual((await s.get(A)).body.items[0].params.reassigned, false);
  assert.deepStrictEqual(await s.types(D), []);
  const re = await s.decide(MGR1, 'reassign', rq.id, { assignTo: D, note: NOTE, cashNotReturned: true });
  assert.strictEqual(re.status, 200, JSON.stringify(re.body));
  assert.deepStrictEqual(await s.types(D), ['action:VOID_REFUND_READY'], 'the current holder is told');
  assert.strictEqual((await s.get(D)).body.items[0].params.reassigned, true);
  assert.deepStrictEqual(await s.types(A), ['info:VOID_REASSIGNED_AWAY'], 'the first cashier is told it moved, with nothing to act on');
  assert.deepStrictEqual(await s.types(B), [], 'a cashier who is not involved hears nothing');
  // the holder completes it: nobody has anything left to do
  assert.strictEqual((await s.decide(D, 'complete', rq.id)).status, 201);
  for (const who of [A, D, MGR1, SUPER]) assert.deepStrictEqual(await s.types(who), [], `user ${who}`);
});

test('rejected, revoked and an approval that ran out: the requesting cashier hears it, as information', async (t) => {
  const s = await setup(t);
  const r1 = await s.ask(A), r2 = await s.ask(A), r3 = await s.ask(A);
  await s.decide(MGR1, 'reject', r1.id, { note: 'Not a valid reason' });
  await s.decide(MGR1, 'approve', r2.id); await s.decide(MGR1, 'revoke', r2.id);
  await s.decide(MGR1, 'approve', r3.id);
  s.clock.t += 2 * 86400e3; // two days later: the approval (good until the end of its shop day) has run out; the database does not let anyone edit it
  s.next();
  const got = (await s.get(A)).body.items;
  assert.deepStrictEqual(got.map((i) => [i.kind, i.type, i.params.outcome]).sort(), [['info', 'VOID_DECIDED', 'EXPIRED'], ['info', 'VOID_DECIDED', 'REJECTED'], ['info', 'VOID_DECIDED', 'REVOKED']]);
  assert.ok(got.every((i) => /^void-(rejected|revoked|expired):\d+$/.test(i.key)), 'one stable key per event');
  // older than a week: gone
  s.clock.t += 8 * 86400e3;
  assert.deepStrictEqual(await s.types(A), []);
});

test('the answer is only ids, receipt numbers, names and codes: no reason, note, amount or login name', async (t) => {
  const s = await setup(t);
  const rq = await s.ask(A);
  await s.decide(MGR1, 'reject', rq.id, { note: 'Not a valid reason at all' });
  await s.ask(A);
  const text = JSON.stringify([(await s.get(A)).body, (await s.get(MGR1)).body, (await s.get(SUPER)).body]);
  assert.ok(!/Customer returned|Not a valid reason|total|cashA|boss|mgr1|password|token|stack|amount/i.test(text), text.slice(0, 400));
});

test('cached answers cannot cross users, roles or branches; a suspended account is refused at once', async (t) => {
  const s = await setup(t);
  await s.ask(A);
  s.next();
  assert.strictEqual((await s.get(MGR1)).body.items.length, 1);
  assert.strictEqual((await s.get(MGR2)).body.items.length, 0, 'same instant, other branch: not the other branch\'s cached answer');
  // the branch manager is moved to cinema 2 inside the cache window: the answer changes immediately
  s.raw.prepare('UPDATE users SET cinema_id = 2 WHERE user_id = ?').run(MGR1);
  assert.strictEqual((await s.get(MGR1)).body.items.length, 0, 'moved to another branch: no stale answer from the old one');
  s.raw.prepare('UPDATE users SET cinema_id = 1 WHERE user_id = ?').run(MGR1);
  assert.strictEqual((await s.get(MGR1)).body.items.length, 1);
  // demoted to customer inside the window
  s.raw.prepare("UPDATE users SET role = 'CUSTOMER' WHERE user_id = ?").run(MGR1);
  assert.strictEqual((await s.get(MGR1)).status, 403, 'a demotion applies at once');
  // suspended inside the window
  s.raw.prepare("UPDATE users SET role = 'MANAGER' WHERE user_id = ?").run(MGR1);
  assert.strictEqual((await s.get(MGR1)).status, 200);
  s.raw.prepare("UPDATE users SET status = 'SUSPENDED', token_version = token_version + 1 WHERE user_id = ?").run(MGR1);
  assert.strictEqual((await s.get(MGR1)).status, 401, 'a suspended account gets nothing, cached or not');
});

test('a cashier moved to another cinema is not told about the old one', async (t) => {
  const s = await setup(t);
  const rq = await s.ask(A);
  await s.decide(MGR1, 'approve', rq.id);
  assert.deepStrictEqual(await s.types(A), ['action:VOID_REFUND_READY']);
  s.raw.prepare('UPDATE users SET cinema_id = 2 WHERE user_id = ?').run(A);
  assert.deepStrictEqual(await s.types(A), []);
  s.raw.prepare('UPDATE users SET cinema_id = NULL WHERE user_id = ?').run(A);
  const r = await s.get(A);
  assert.deepStrictEqual([r.status, r.body.items], [200, []], 'a till with no cinema gets an empty answer, not an error');
});

test('closure requests: the Superadmin is told of a pending one; the manager who asked is told of the decision, in their own branch only', async (t) => {
  const s = await setup(t);
  const id = s.closure(MGR1, 1);
  assert.deepStrictEqual(await s.types(SUPER), ['action:CLOSURE_REQUEST_PENDING']);
  const it = (await s.get(SUPER)).body.items[0];
  assert.deepStrictEqual([it.params.branch, it.params.action, it.params.requestId, it.key, it.section], ['Aeon Mall', 'CLOSE_TEMP', id, `closure-pending:${id}`, 'CLOSURES']);
  for (const who of [MGR1, HEAD, MGR2, A]) assert.deepStrictEqual(await s.types(who), [], `user ${who}`);
  s.raw.prepare("UPDATE branch_closure_requests SET status = 'APPROVED', decided_by = ?, decided_at = ? WHERE request_id = ?").run(SUPER, new Date(s.clock.t - 60_000).toISOString(), id);
  assert.deepStrictEqual(await s.types(SUPER), [], 'decided: it leaves the Superadmin\'s list');
  assert.deepStrictEqual(await s.types(MGR1), ['info:CLOSURE_DECIDED']);
  assert.strictEqual((await s.get(MGR1)).body.items[0].params.outcome, 'APPROVED');
  for (const who of [MGR2, HEAD, A]) assert.deepStrictEqual(await s.types(who), [], `user ${who}`);
  s.raw.prepare('UPDATE users SET cinema_id = 2 WHERE user_id = ?').run(MGR1);
  assert.deepStrictEqual(await s.types(MGR1), [], 'a manager moved to another branch is not told about the old branch');
  s.raw.prepare('UPDATE users SET cinema_id = 1 WHERE user_id = ?').run(MGR1);
  s.clock.t += 8 * 86400e3;
  assert.deepStrictEqual(await s.types(MGR1), [], 'older than a week: gone');
});

test('system warnings reach the Superadmin only; informational ones do not count as needing action', async (t) => {
  const w = [{ code: 'DB_DOWN', key: 'sys:DB_DOWN', severity: 'critical', params: {} }, { code: 'KIOSK_UNKNOWN', key: 'sys:KIOSK_UNKNOWN:3', severity: 'info', params: { count: 1, labels: ['Front'] } }];
  const s = await setup(t, { warnings: w });
  assert.deepStrictEqual(await s.types(SUPER), ['action:SYSTEM_DB_DOWN', 'info:SYSTEM_KIOSK_UNKNOWN']);
  assert.deepStrictEqual((await s.get(SUPER)).body.counts, { actionNeeded: 1, info: 1 });
  for (const who of [MGR1, HEAD, MGR2, A]) assert.deepStrictEqual(await s.types(who), [], `user ${who}`);
});

test('a database without the closure table (not migrated) still answers: that source is skipped and named', async (t) => {
  const s = await setup(t);
  s.raw.exec('DROP TABLE branch_closure_requests');
  await s.ask(A);
  s.next();
  const r = await s.get(SUPER);
  assert.deepStrictEqual([r.status, r.body.unavailable, r.body.items.map((i) => i.type)], [200, ['closure', 'hr'], ['VOID_REQUEST_PENDING']]);
});

test('the bell cannot cause many queries: 7 at most on a miss, and none for a repeat inside 15 seconds; rate limited per user', async (t) => {
  const s = await setup(t);
  await s.ask(A);
  const q = async (who) => { s.next(); queries = 0; await s.get(who); return queries; };
  const miss = { cashier: await q(A), manager: await q(MGR1), super: await q(SUPER) };
  // each count includes the one account lookup `auth` makes for every request; the HR items (HR-5b) add three bounded reads for a manager (incomplete records, lately) or the Superadmin (+ account warnings)
  assert.ok(miss.cashier <= 2 && miss.manager <= 5 && miss.super <= 7, JSON.stringify(miss));
  queries = 0; await s.get(SUPER);
  assert.strictEqual(queries, 1, 'a repeat inside the cache window asks the database only for the account (sign-in check)');
  let last;
  for (let i = 0; i < 31; i++) last = await s.get(C);
  assert.strictEqual(last.status, 429, 'the 31st request in a minute is refused');
});
