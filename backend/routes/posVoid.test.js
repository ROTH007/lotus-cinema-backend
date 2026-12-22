// POS void over the real SQLite schema (pos/schema.js + pos/voidSchema.js) and the real routers. No network, no .env.
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const express = require('express');

process.env.JWT_SECRET ||= 'test-only-secret';
process.env.POS_SELL_LIMIT_PER_MIN = '100000';
process.env.POS_VOID_LIMIT_PER_MIN = '100000';
let db;
require.cache[require.resolve('../db')] = { exports: { getDb: () => db } };
const { sign } = require('../config/auth');
const { shopDay, endOfShopDay } = require('../utils/shopTime');
const { buildReport } = require('../pos/report');
const { freshDb } = require('./posTestKit');
const posRouter = require('./pos');
const voidRouter = require('./posVoid');

const A = 1, B = 2, C = 3, MGR1 = 4, HEAD = 5, SUPER = 6, CUST = 7, TICKET = 9, MGR2 = 10;
const ROLE = { [A]: 'POS_STAFF', [B]: 'POS_STAFF', [C]: 'POS_STAFF', [MGR1]: 'MANAGER', [HEAD]: 'MANAGER', [SUPER]: 'SUPERADMIN', [CUST]: 'CUSTOMER', [TICKET]: 'TICKET_STAFF', [MGR2]: 'MANAGER' };
const uuid = () => crypto.randomUUID();
const REASON = 'Customer returned the popcorn, it was cold';

async function setup(t, hook) {
  db = freshDb(hook);
  const app = express();
  app.use(express.json());
  app.use('/pos', [posRouter, voidRouter]);
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}/pos`;
  const call = async (who, method, p, body, claim = ROLE[who]) => {
    const res = await fetch(base + p, {
      method,
      headers: { 'Content-Type': 'application/json', ...(who ? { Authorization: `Bearer ${sign({ user_id: who, username: 'x', role: claim })}` } : {}) },
      body: body && JSON.stringify(body),
    });
    return { status: res.status, body: await res.json().catch(() => null) };
  };
  const api = {
    call, raw: db.raw,
    sale: async (who = A, items = [{ itemId: 1, qty: 2 }, { itemId: 2, qty: 1 }], tendered = 5000) =>
      (await call(who, 'POST', '/sales', { clientTxnId: uuid(), items, tenderedCents: tendered })).body.sale,
    ask: (who, saleId, reason = REASON) => call(who, 'POST', `/sales/${saleId}/void-requests`, { reason }),
    approve: (who, id, note) => call(who, 'POST', `/void-requests/${id}/approve`, note ? { note } : {}),
    reject: (who, id, note = 'Not a valid reason') => call(who, 'POST', `/void-requests/${id}/reject`, { note }),
    revoke: (who, id) => call(who, 'POST', `/void-requests/${id}/revoke`, {}),
    cancel: (who, id) => call(who, 'POST', `/void-requests/${id}/cancel`),
    complete: (who, id) => call(who, 'POST', `/void-requests/${id}/complete`),
  };
  // a request taken all the way to APPROVED
  api.approved = async (who = A, mgr = MGR1) => {
    const sale = await api.sale(who);
    const rq = (await api.ask(who, sale.saleId)).body.request;
    await api.approve(mgr, rq.id);
    return { sale, request: rq };
  };
  return api;
}
const count = (raw, table, where = '1=1') => raw.prepare(`SELECT COUNT(*) n FROM ${table} WHERE ${where}`).get().n;
const row = (raw, sql, ...p) => raw.prepare(sql).get(...p);
const throwsDb = (raw, sql, re = /void|append-only/i) => assert.throws(() => raw.exec(sql), re, sql.slice(0, 90));

/* ---- fixtures written straight to the database, through the real triggers (they check every step), with chosen dates ---- */
function rawSale(raw, { cinema = 1, cashier = 1, total = 1000, day, at, status = 'PAID' }) {
  const n = count(raw, 'pos_sales') + 1;
  const id = Number(raw.prepare(`INSERT INTO pos_sales (receipt_no, cinema_id, cashier_id, client_txn_id, request_hash, sale_day, currency, total_cents, payment_method,
    tendered_cents, change_cents, status, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(`RAW-${n}`, cinema, cashier, `raw-${n}`, 'h', day, 'USD', total, 'CASH', total, 0, status, at || `${day}T03:00:00.000Z`).lastInsertRowid);
  raw.prepare('INSERT INTO pos_sale_items (sale_id, item_id, name_snapshot, unit_cents, quantity, line_cents) VALUES (?,?,?,?,?,?)').run(id, 1, 'Popcorn', total, 1, total);
  return id;
}
function rawVoid(raw, { saleId, voidDay, approver = 4, refunder }) {
  const s = row(raw, 'SELECT * FROM pos_sales WHERE sale_id = ?', saleId);
  const requester = s.cashier_id;
  const created = `${voidDay}T01:00:00.000Z`, decided = `${voidDay}T02:00:00.000Z`, refunded = `${voidDay}T05:00:00.000Z`; // 12:00 in Phnom Penh
  const rid = Number(raw.prepare("INSERT INTO pos_void_requests (sale_id, cinema_id, requested_by, reason, status, created_at) VALUES (?,?,?,?,'PENDING',?)").run(saleId, s.cinema_id, requester, REASON, created).lastInsertRowid);
  raw.prepare("UPDATE pos_void_requests SET status='APPROVED', decided_by=?, decided_at=?, approval_expires_at=? WHERE request_id=?").run(approver, decided, endOfShopDay(new Date(decided)), rid);
  const no = `RAWV-${count(raw, 'pos_voids') + 1}`;
  return Number(raw.prepare(`INSERT INTO pos_voids (void_receipt_no, sale_id, request_id, cinema_id, refund_cents, currency, reason, requested_by, requested_at,
    approved_by, approved_at, refunded_by, refunded_at, void_day) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(no, saleId, rid, s.cinema_id, s.total_cents, s.currency, REASON, requester, created, approver, decided, refunder || requester, refunded, voidDay).lastInsertRowid);
}

/* ======================= the whole flow ======================= */

test('the full flow: ask, approve, hand back the cash, confirm. The sale is never edited, the void is recorded when the cash moves', async (t) => {
  const s = await setup(t);
  const sale = await s.sale();
  const before = row(s.raw, 'SELECT * FROM pos_sales WHERE sale_id = ?', sale.saleId);
  const linesBefore = JSON.stringify(s.raw.prepare('SELECT * FROM pos_sale_items WHERE sale_id = ? ORDER BY line_id').all(sale.saleId));

  const asked = await s.ask(A, sale.saleId);
  assert.strictEqual(asked.status, 201);
  assert.deepStrictEqual([asked.body.request.status, asked.body.request.reason, asked.body.request.requestedBy.id], ['PENDING', REASON, A]);
  assert.strictEqual((await s.call(A, 'GET', `/sales/${sale.saleId}`)).body.sale.voidStatus, 'PENDING_APPROVAL');

  const ok = await s.approve(MGR1, asked.body.request.id, 'Checked with the customer');
  assert.strictEqual(ok.status, 200);
  assert.strictEqual(ok.body.request.status, 'APPROVED');
  assert.strictEqual(ok.body.request.approvalExpiresAt, endOfShopDay(new Date())); // good until the end of the shop day
  const mid = (await s.call(A, 'GET', `/sales/${sale.saleId}`)).body.sale;
  assert.deepStrictEqual([mid.status, mid.voidStatus, mid.void], ['PAID', 'AWAITING_REFUND', null]); // approval alone moves no money
  assert.strictEqual(count(s.raw, 'pos_voids'), 0);
  assert.strictEqual((await s.call(MGR1, 'GET', '/reports/summary')).body.voidCents, 0);

  const done = await s.complete(A, asked.body.request.id);
  assert.strictEqual(done.status, 201);
  const slip = done.body.void;
  assert.match(slip.voidReceiptNo, new RegExp(`^V1-${shopDay().replace(/-/g, '')}-0001$`));
  assert.deepStrictEqual([slip.saleReceiptNo, slip.refundCents, slip.reason, slip.cashier], [sale.receiptNo, sale.totalCents, REASON, 'Sok Dara']);
  assert.deepStrictEqual([slip.requestedBy.id, slip.approvedBy.id, slip.refundedBy.id], [A, MGR1, A]);
  assert.deepStrictEqual(slip.items.map((i) => [i.name, i.unitCents, i.quantity, i.lineCents]), sale.items.map((i) => [i.name, i.unitCents, i.quantity, i.lineCents]));
  assert.ok(slip.requestedAt <= slip.approvedAt && slip.approvedAt <= slip.refundedAt);
  assert.strictEqual(slip.voidDay, shopDay());

  const after = (await s.call(A, 'GET', `/sales/${sale.saleId}`)).body.sale;
  assert.deepStrictEqual([after.status, after.voidStatus, after.void.voidReceiptNo, after.voidRequest.status], ['VOIDED', 'VOIDED', slip.voidReceiptNo, 'COMPLETED']);
  assert.strictEqual(after.receiptNo, sale.receiptNo); // the original receipt number is untouched
  // the sale and its lines are exactly as they were; only the status projection moved
  const now = row(s.raw, 'SELECT * FROM pos_sales WHERE sale_id = ?', sale.saleId);
  assert.deepStrictEqual({ ...now, status: 'PAID' }, before);
  assert.strictEqual(JSON.stringify(s.raw.prepare('SELECT * FROM pos_sale_items WHERE sale_id = ? ORDER BY line_id').all(sale.saleId)), linesBefore);
  assert.strictEqual(row(s.raw, 'SELECT status, completed_by FROM pos_void_requests WHERE request_id = ?', asked.body.request.id).completed_by, A);

  // who may fetch the slip
  for (const who of [A, MGR1, HEAD, SUPER]) assert.strictEqual((await s.call(who, 'GET', `/voids/${slip.voidId}`)).status, 200, `user ${who}`);
  for (const who of [B, C, MGR2, CUST, TICKET]) assert.ok([403, 404].includes((await s.call(who, 'GET', `/voids/${slip.voidId}`)).status), `user ${who}`);

  // the audit trail names who did what, and when
  const audit = s.raw.prepare("SELECT action, actor_type, actor_id, entity, detail_json, created_at FROM audit_log WHERE action LIKE 'POS_VOID%' ORDER BY audit_id").all();
  assert.deepStrictEqual(audit.map((a) => [a.action, a.actor_id]), [['POS_VOID_REQUESTED', A], ['POS_VOID_APPROVED', MGR1], ['POS_VOID_COMPLETED', A]]);
  assert.ok(audit.every((a) => a.actor_type === 'USER' && a.created_at));
  assert.deepStrictEqual(audit.map((a) => JSON.parse(a.detail_json).reason || JSON.parse(a.detail_json).note), [REASON, 'Checked with the customer', REASON]);
  const d = JSON.parse(audit[2].detail_json);
  assert.deepStrictEqual([d.voidReceiptNo, d.refundCents, d.requestedBy, d.approvedBy], [slip.voidReceiptNo, sale.totalCents, A, MGR1]);
});

/* ======================= authorization ======================= */

test('authorization: who may ask, approve, reject, revoke, complete and cancel', async (t) => {
  const s = await setup(t);
  const sale = await s.sale(A);
  // asking: only the cashier of that sale
  assert.strictEqual((await s.ask(null, sale.saleId)).status, 401);
  for (const who of [MGR1, HEAD, SUPER, CUST, TICKET]) assert.strictEqual((await s.ask(who, sale.saleId)).status, 403, `ask by ${who}`);
  for (const who of [B, C]) assert.strictEqual((await s.ask(who, sale.saleId)).status, 404, `ask by cashier ${who}`);
  assert.strictEqual(count(s.raw, 'pos_void_requests'), 0);
  const rq = (await s.ask(A, sale.saleId)).body.request;

  // deciding: not the till, not customers, not another cinema's manager
  for (const [name, act] of [['approve', s.approve], ['reject', s.reject], ['revoke', s.revoke]]) {
    for (const who of [A, B, C, CUST, TICKET]) assert.strictEqual((await act(who, rq.id)).status, 403, `${name} by ${who}`);
    assert.strictEqual((await act(null, rq.id)).status, 401);
    assert.strictEqual((await act(MGR2, rq.id)).status, 404, `${name} by the other cinema's manager`); // looks missing
  }
  assert.strictEqual(count(s.raw, 'pos_void_requests', "status = 'PENDING'"), 1);
  assert.strictEqual(row(s.raw, "SELECT COUNT(*) n FROM audit_log WHERE action = 'POS_VOID_REFUSED'").n, 3); // the out-of-scope attempts were logged

  // approving: the branch manager of that cinema, a head manager and a superadmin each can
  assert.strictEqual((await s.approve(MGR1, rq.id)).status, 200);
  const sale2 = await s.sale(A);
  const rq2 = (await s.ask(A, sale2.saleId)).body.request;
  assert.strictEqual((await s.approve(HEAD, rq2.id)).status, 200);
  const sale3 = await s.sale(C);
  const rq3 = (await s.ask(C, sale3.saleId)).body.request;
  assert.strictEqual((await s.approve(MGR1, rq3.id)).status, 404); // cinema 2's request, cinema 1's manager
  assert.strictEqual((await s.approve(SUPER, rq3.id)).status, 200);
  const sale4 = await s.sale(C);
  const rq4 = (await s.ask(C, sale4.saleId)).body.request;
  assert.strictEqual((await s.approve(MGR2, rq4.id)).status, 200);

  // completing the refund: only the requester, and not a manager
  assert.strictEqual((await s.complete(B, rq.id)).status, 404); // same cinema, other cashier
  assert.strictEqual((await s.complete(C, rq.id)).status, 404);
  for (const who of [MGR1, HEAD, SUPER, CUST, TICKET]) assert.strictEqual((await s.complete(who, rq.id)).status, 403);
  assert.strictEqual((await s.complete(null, rq.id)).status, 401);
  assert.strictEqual((await s.complete(A, rq.id)).status, 201);

  // cancelling: only the requester, only while pending
  const sale5 = await s.sale(B);
  const rq5 = (await s.ask(B, sale5.saleId)).body.request;
  assert.strictEqual((await s.cancel(A, rq5.id)).status, 404);
  for (const who of [MGR1, SUPER]) assert.strictEqual((await s.cancel(who, rq5.id)).status, 403);
  assert.strictEqual((await s.cancel(B, rq5.id)).status, 200);

  // lists are scoped
  const ids = async (who, q = '') => (await s.call(who, 'GET', `/void-requests${q}`)).body.requests.map((r) => r.id).sort((x, y) => x - y);
  assert.deepStrictEqual(await ids(A), [rq.id, rq2.id]);
  assert.deepStrictEqual(await ids(B), [rq5.id]);
  assert.deepStrictEqual(await ids(MGR1), [rq.id, rq2.id, rq5.id]);
  assert.deepStrictEqual(await ids(MGR2), [rq3.id, rq4.id]);
  assert.deepStrictEqual(await ids(HEAD), [rq.id, rq2.id, rq3.id, rq4.id, rq5.id]);
  assert.deepStrictEqual(await ids(SUPER, '?cinemaId=2'), [rq3.id, rq4.id]);
  assert.strictEqual((await s.call(MGR1, 'GET', '/void-requests?cinemaId=2')).status, 403);
  assert.strictEqual((await s.call(CUST, 'GET', '/void-requests')).status, 403);
  assert.strictEqual((await s.call(HEAD, 'GET', '/void-requests?status=NOPE')).status, 400);
  assert.deepStrictEqual(await ids(HEAD, '?status=CANCELLED'), [rq5.id]);
});

test('role and cinema come from the database, not the token', async (t) => {
  const s = await setup(t);
  const { request } = await s.approved();
  // a token claiming MANAGER for a cashier is still a cashier
  assert.strictEqual((await s.call(B, 'POST', `/void-requests/${request.id}/revoke`, {}, 'MANAGER')).status, 403);
  // a manager demoted after login is refused on the very next request, whatever the token claims
  s.raw.exec("UPDATE users SET role = 'CUSTOMER' WHERE user_id = 4");
  assert.strictEqual((await s.revoke(MGR1, request.id)).status, 403);
  // a branch manager moved to another cinema can no longer reach this one's requests
  s.raw.exec("UPDATE users SET role = 'MANAGER', cinema_id = 2 WHERE user_id = 4");
  assert.strictEqual((await s.revoke(MGR1, request.id)).status, 404);
  // a cashier moved to another cinema can no longer confirm a refund for the old one
  s.raw.exec('UPDATE users SET cinema_id = 2 WHERE user_id = 1');
  assert.strictEqual((await s.complete(A, request.id)).status, 404); // not in their cinema any more
  assert.strictEqual(count(s.raw, 'pos_voids'), 0);
});

/* ======================= validation and state ======================= */

test('validation: reason and note bounds', async (t) => {
  const s = await setup(t);
  const sale = await s.sale();
  for (const reason of [undefined, null, '', '   ', 'too short', 'x'.repeat(501), 12345, ['a long enough reason']])
    assert.strictEqual((await s.call(A, 'POST', `/sales/${sale.saleId}/void-requests`, { reason })).status, 400, JSON.stringify(reason));
  assert.strictEqual((await s.call(A, 'POST', `/sales/${sale.saleId}/void-requests`, {})).status, 400);
  assert.strictEqual((await s.call(A, 'POST', '/sales/abc/void-requests', { reason: REASON })).status, 404);
  assert.strictEqual((await s.call(A, 'POST', '/sales/99999/void-requests', { reason: REASON })).status, 404);
  assert.strictEqual(count(s.raw, 'pos_void_requests'), 0);
  const rq = (await s.ask(A, sale.saleId, `  ${REASON}  `)).body.request;
  assert.strictEqual(rq.reason, REASON); // trimmed
  assert.strictEqual((await s.call(MGR1, 'POST', `/void-requests/${rq.id}/reject`, {})).status, 400); // a rejection needs a note
  assert.strictEqual((await s.call(MGR1, 'POST', `/void-requests/${rq.id}/reject`, { note: 'no' })).status, 400);
  assert.strictEqual((await s.call(MGR1, 'POST', `/void-requests/${rq.id}/reject`, { note: 'x'.repeat(501) })).status, 400);
  assert.strictEqual((await s.call(MGR1, 'POST', `/void-requests/${rq.id}/approve`, { note: 'x'.repeat(501) })).status, 400);
  assert.strictEqual((await s.call(MGR1, 'POST', `/void-requests/${rq.id}/approve`, { note: 7 })).status, 400);
  assert.strictEqual((await s.call(MGR1, 'POST', '/void-requests/abc/approve', {})).status, 404);
  assert.strictEqual((await s.call(MGR1, 'POST', '/void-requests/99999/approve', {})).status, 404);
  assert.strictEqual(row(s.raw, 'SELECT status FROM pos_void_requests WHERE request_id = ?', rq.id).status, 'PENDING');
});

test('state machine: every wrong step is a 409 and changes nothing', async (t) => {
  const s = await setup(t);
  const sale = await s.sale();
  const rq = (await s.ask(A, sale.saleId)).body.request;
  const code = async (p) => { const r = await p; return [r.status, r.body.code]; };
  assert.deepStrictEqual(await code(s.complete(A, rq.id)), [409, 'NOT_APPROVED']); // not approved yet
  assert.deepStrictEqual(await code(s.revoke(MGR1, rq.id)), [409, 'NOT_APPROVED']);
  assert.strictEqual((await s.approve(MGR1, rq.id)).status, 200);
  assert.deepStrictEqual(await code(s.approve(MGR1, rq.id)), [409, 'ALREADY_DECIDED']);
  assert.deepStrictEqual(await code(s.approve(HEAD, rq.id)), [409, 'ALREADY_DECIDED']);
  assert.deepStrictEqual(await code(s.reject(MGR1, rq.id)), [409, 'ALREADY_DECIDED']);
  assert.deepStrictEqual(await code(s.cancel(A, rq.id)), [409, 'NOT_PENDING']);
  assert.strictEqual((await s.revoke(MGR1, rq.id)).status, 200);
  assert.deepStrictEqual(await code(s.complete(A, rq.id)), [409, 'NOT_APPROVED']); // revoked: no refund
  assert.deepStrictEqual(await code(s.revoke(MGR1, rq.id)), [409, 'NOT_APPROVED']);
  assert.strictEqual(count(s.raw, 'pos_voids'), 0);
  assert.strictEqual(row(s.raw, 'SELECT status FROM pos_sales WHERE sale_id = ?', sale.saleId).status, 'PAID');
  // after a revoke the cashier may ask again, and the whole trail stays
  const again = (await s.ask(A, sale.saleId, 'Asking again after the manager changed their mind')).body.request;
  assert.ok(again.id > rq.id);
  assert.strictEqual((await s.cancel(A, again.id)).status, 200);
  assert.deepStrictEqual(await code(s.approve(MGR1, again.id)), [409, 'ALREADY_DECIDED']); // cancelled
  assert.strictEqual(count(s.raw, 'pos_void_requests'), 2);
});

test('rejection: the cashier sees the manager\'s reason and may ask again', async (t) => {
  const s = await setup(t);
  const sale = await s.sale();
  const rq = (await s.ask(A, sale.saleId)).body.request;
  const rej = await s.reject(MGR1, rq.id, 'The product was eaten, no refund');
  assert.deepStrictEqual([rej.status, rej.body.request.status, rej.body.request.decisionNote], [200, 'REJECTED', 'The product was eaten, no refund']);
  const seen = (await s.call(A, 'GET', `/sales/${sale.saleId}`)).body.sale;
  assert.deepStrictEqual([seen.voidStatus, seen.voidRequest.status, seen.voidRequest.decisionNote, seen.voidRequest.decidedBy.id], ['NONE', 'REJECTED', 'The product was eaten, no refund', MGR1]);
  assert.strictEqual((await s.complete(A, rq.id)).status, 409);
  assert.strictEqual((await s.ask(A, sale.saleId, 'Customer came back with the receipt and the cup')).status, 201);
  assert.strictEqual(row(s.raw, "SELECT COUNT(*) n FROM audit_log WHERE action = 'POS_VOID_REJECTED'").n, 1);
});

test('the request window: a cashier can ask within 24 hours of the sale', async (t) => {
  const s = await setup(t);
  const day = shopDay(new Date(Date.now() - 3 * 24 * 3600 * 1000));
  const old = rawSale(s.raw, { day, at: new Date(Date.now() - 25 * 3600 * 1000).toISOString() });
  const young = rawSale(s.raw, { day, at: new Date(Date.now() - 23 * 3600 * 1000).toISOString() });
  const r = await s.ask(A, old);
  assert.deepStrictEqual([r.status, r.body.code], [409, 'TOO_OLD']);
  assert.strictEqual((await s.ask(A, young)).status, 201);
});

test('an approval that was not used by the end of the shop day expires, and the sale can be asked about again', async (t) => {
  const s = await setup(t);
  const sale = await s.sale();
  const rq = (await s.ask(A, sale.saleId)).body.request;
  // approved earlier, valid until an hour ago: already over
  s.raw.prepare("UPDATE pos_void_requests SET status='APPROVED', decided_by=4, decided_at=?, approval_expires_at=? WHERE request_id=?")
    .run(new Date(Date.now() - 20 * 3600 * 1000).toISOString(), new Date(Date.now() - 3600 * 1000).toISOString(), rq.id);
  const late = await s.complete(A, rq.id);
  assert.deepStrictEqual([late.status, late.body.code], [409, 'APPROVAL_EXPIRED']);
  assert.strictEqual(row(s.raw, 'SELECT status FROM pos_void_requests WHERE request_id = ?', rq.id).status, 'EXPIRED');
  assert.strictEqual(count(s.raw, 'pos_voids'), 0);
  const e = row(s.raw, "SELECT actor_type, actor_id, entity_id FROM audit_log WHERE action = 'POS_VOID_EXPIRED'");
  assert.deepStrictEqual([e.actor_type, e.actor_id, e.entity_id], ['SYSTEM', null, sale.saleId]);
  assert.strictEqual((await s.ask(A, sale.saleId, 'Asking again, the manager approved too late')).status, 201);
});

test('a closed or inactive branch still refunds: voids are not blocked by the branch status', async (t) => {
  const s = await setup(t);
  const sale = await s.sale();
  s.raw.exec("UPDATE branches SET status = 'TEMPORARILY_CLOSED' WHERE branch_id = 1");
  assert.strictEqual((await s.call(A, 'POST', '/sales', { clientTxnId: uuid(), items: [{ itemId: 1, qty: 1 }], tenderedCents: 900 })).status, 409); // no new sale
  const rq = (await s.ask(A, sale.saleId)).body.request;
  assert.strictEqual((await s.approve(MGR1, rq.id)).status, 200);
  s.raw.exec('UPDATE branches SET is_active = 0 WHERE branch_id = 1');
  assert.strictEqual((await s.complete(A, rq.id)).status, 201);
});

/* ======================= duplicates and concurrency ======================= */

test('a second refund for the same sale is impossible at every step', async (t) => {
  const s = await setup(t);
  const { sale, request } = await s.approved();
  const open = await s.ask(A, sale.saleId); // approved but not refunded: still open
  assert.deepStrictEqual([open.status, open.body.code], [409, 'VOID_PENDING']);
  const first = await s.complete(A, request.id);
  assert.strictEqual(first.status, 201);
  const again = await s.complete(A, request.id); // a retry after a dropped answer
  assert.deepStrictEqual([again.status, again.body.duplicate, again.body.void.voidId], [200, true, first.body.void.voidId]);
  const asked = await s.ask(A, sale.saleId);
  assert.deepStrictEqual([asked.status, asked.body.code], [409, 'ALREADY_VOIDED']);
  assert.strictEqual(count(s.raw, 'pos_voids'), 1);
  assert.strictEqual(count(s.raw, 'pos_void_requests'), 1);
  // even straight into the database
  throwsDb(s.raw, `INSERT INTO pos_void_requests (sale_id, cinema_id, requested_by, reason, status, created_at) VALUES (${sale.saleId}, 1, 1, '${REASON}', 'PENDING', 'x')`, /void request/);
});

test('concurrent requests, approvals and refund confirmations each produce exactly one result', async (t) => {
  const s = await setup(t);
  const sale = await s.sale();
  const asks = await Promise.all(Array.from({ length: 8 }, () => s.ask(A, sale.saleId)));
  assert.deepStrictEqual(asks.map((r) => r.status).sort(), [201, 409, 409, 409, 409, 409, 409, 409]);
  const rid = asks.find((r) => r.status === 201).body.request.id;
  const apps = await Promise.all([MGR1, HEAD, SUPER, MGR1, HEAD, SUPER].map((who) => s.approve(who, rid)));
  assert.deepStrictEqual(apps.map((r) => r.status).sort(), [200, 409, 409, 409, 409, 409]);
  assert.strictEqual(count(s.raw, 'audit_log', "action = 'POS_VOID_APPROVED'"), 1);
  const dones = await Promise.all(Array.from({ length: 8 }, () => s.complete(A, rid)));
  assert.deepStrictEqual(dones.map((r) => r.status).sort(), [200, 200, 200, 200, 200, 200, 200, 201]);
  assert.strictEqual(new Set(dones.map((r) => r.body.void.voidId)).size, 1);
  assert.strictEqual(count(s.raw, 'pos_voids'), 1);
  assert.strictEqual(row(s.raw, 'SELECT last_no FROM pos_void_counters').last_no, 1);
  assert.strictEqual(count(s.raw, 'audit_log', "action = 'POS_VOID_COMPLETED'"), 1);
});

test('a lost race on the refund: the database refuses the second insert and the loser is answered from what is true', async (t) => {
  const s = await setup(t);
  const { request } = await s.approved();
  assert.strictEqual((await s.complete(A, request.id)).status, 201);
  // the loser read "APPROVED" before the winner committed: simulate that stale read once
  const real = db.prepare.bind(db);
  let stale = true;
  db.prepare = (sql) => {
    const st = real(sql);
    if (stale && /FROM pos_void_requests WHERE request_id = \? AND requested_by = \?/.test(sql)) {
      stale = false;
      return { ...st, get: async (...a) => ({ ...(await st.get(...a)), status: 'APPROVED' }) };
    }
    return st;
  };
  const r = await s.complete(A, request.id);
  assert.deepStrictEqual([r.status, r.body.duplicate], [200, true]);
  assert.strictEqual(count(s.raw, 'pos_voids'), 1);
  assert.strictEqual(row(s.raw, 'SELECT last_no FROM pos_void_counters').last_no, 1); // the loser's counter bump rolled back
  assert.strictEqual(count(s.raw, 'audit_log', "action = 'POS_VOID_COMPLETED'"), 1);
});

test('a revoke that lands just before the refund is recorded: nothing is voided and no void number is used', async (t) => {
  const s = await setup(t);
  const { sale, request } = await s.approved();
  const real = db.transaction.bind(db);
  db.transaction = (fn) => real(async (...a) => { // the manager revokes after the cashier's checks, inside the same moment
    s.raw.prepare("UPDATE pos_void_requests SET status='REVOKED', closed_by=4, closed_at=? WHERE request_id=?").run(new Date().toISOString(), request.id);
    return fn(...a);
  });
  const r = await s.complete(A, request.id);
  assert.deepStrictEqual([r.status, r.body.code], [409, 'NOT_APPROVED']);
  assert.deepStrictEqual([count(s.raw, 'pos_voids'), count(s.raw, 'pos_void_counters'), count(s.raw, 'audit_log', "action = 'POS_VOID_COMPLETED'")], [0, 0, 0]);
  assert.strictEqual(row(s.raw, 'SELECT status FROM pos_sales WHERE sale_id = ?', sale.saleId).status, 'PAID');
});

test('void numbers: consecutive per cinema per day, one counter for each, no gaps', async (t) => {
  const s = await setup(t);
  const nos = [];
  for (const [who, mgr] of [[A, MGR1], [B, MGR1], [C, MGR2], [A, MGR1]]) {
    const { request } = await s.approved(who, mgr);
    nos.push((await s.complete(who, request.id)).body.void.voidReceiptNo);
  }
  const d = shopDay().replace(/-/g, '');
  assert.deepStrictEqual(nos, [`V1-${d}-0001`, `V1-${d}-0002`, `V2-${d}-0001`, `V1-${d}-0003`]);
});

/* ======================= history, receipts and reports ======================= */

test('sales history and the receipt show the void state; the original receipt is intact', async (t) => {
  const s = await setup(t);
  const plain = await s.sale();
  const { sale, request } = await s.approved();
  const states = async (q = '') => (await s.call(A, 'GET', `/sales${q}`)).body.sales.map((x) => [x.saleId, x.voidStatus]).sort((x, y) => x[0] - y[0]);
  assert.deepStrictEqual(await states(), [[plain.saleId, 'NONE'], [sale.saleId, 'AWAITING_REFUND']]);
  await s.complete(A, request.id);
  assert.deepStrictEqual(await states(), [[plain.saleId, 'NONE'], [sale.saleId, 'VOIDED']]);
  assert.deepStrictEqual(await states('?voidStatus=VOIDED'), [[sale.saleId, 'VOIDED']]);
  assert.deepStrictEqual(await states('?voidStatus=NONE'), [[plain.saleId, 'NONE']]);
  assert.strictEqual((await s.call(A, 'GET', '/sales?voidStatus=NOPE')).status, 400);
  assert.strictEqual((await s.call(A, 'GET', '/sales?voidStatus=VOIDED')).body.total, 1);
  // a catalogue change later does not touch the voided receipt or its slip
  s.raw.exec("UPDATE concessions SET name = 'Renamed', price = 99 WHERE item_id = 1");
  const r = (await s.call(MGR1, 'GET', `/sales/${sale.saleId}`)).body.sale;
  assert.deepStrictEqual([r.items[0].name, r.items[0].unitCents, r.totalCents, r.void.items[0].name], ['Popcorn', 450, sale.totalCents, 'Popcorn']);
});

test('reports reconcile across dates: gross, void and net add up for any split of the range', async (t) => {
  const s = await setup(t);
  const day = (n) => `2026-12-${String(n).padStart(2, '0')}`;
  const sale = (d, total, o = {}) => rawSale(s.raw, { day: day(d), total, ...o });
  const S1 = sale(20, 1000);                 // voided on the 21st: a void on a later day than its sale
  const S2 = sale(21, 2000, { cashier: 2 }); // voided the same day
  const S3 = sale(22, 500);                  // voided on the 23rd
  sale(21, 700);                             // never voided
  sale(23, 300, { cinema: 2, cashier: 3 });  // other cinema
  rawVoid(s.raw, { saleId: S1, voidDay: day(21) });
  rawVoid(s.raw, { saleId: S2, voidDay: day(21) });
  rawVoid(s.raw, { saleId: S3, voidDay: day(23) });

  const rep = (cinemaId, from, to) => buildReport(db, { cinemaId, from: from && day(from), to: to && day(to) });
  const all = await rep(null, 20, 23);
  assert.deepStrictEqual([all.salesCount, all.grossCents, all.voidCount, all.voidCents, all.netCents], [5, 4500, 3, 3500, 1000]);
  assert.deepStrictEqual(all.byDay.map((d) => [d.day, d.grossCents, d.voidCents, d.netCents]),
    [[day(20), 1000, 0, 1000], [day(21), 2700, 3000, -300], [day(22), 500, 0, 500], [day(23), 300, 500, -200]]);
  // any split of the range adds up to the whole
  for (let cut = 20; cut < 23; cut++) {
    const a = await rep(null, 20, cut);
    const b = await rep(null, cut + 1, 23);
    assert.deepStrictEqual([a.grossCents + b.grossCents, a.voidCents + b.voidCents, a.netCents + b.netCents], [all.grossCents, all.voidCents, all.netCents], `split after ${cut}`);
    assert.deepStrictEqual([a.salesCount + b.salesCount, a.voidCount + b.voidCount], [all.salesCount, all.voidCount]);
  }
  // inside one report, every breakdown agrees with the totals
  for (const r of [all, await rep(null, 21, 22), await rep(1, 20, 23), await rep(2, 20, 23), await rep(null, null, null)]) {
    assert.strictEqual(r.netCents, r.grossCents - r.voidCents);
    assert.strictEqual(r.byDay.reduce((n, d) => n + d.netCents, 0), r.netCents);
    assert.strictEqual(r.byItem.reduce((n, d) => n + d.netCents, 0), r.netCents);
    assert.strictEqual(r.byCashier.reduce((n, d) => n + d.netCents, 0), r.netCents);
    assert.strictEqual(r.voids.ofSalesInRange.cents + r.voids.ofEarlierSales.cents, r.voidCents);
  }
  // a void shows on the day the cash went back, and says that its sale was earlier
  const only21 = await rep(null, 21, 21);
  assert.deepStrictEqual([only21.grossCents, only21.voidCents, only21.netCents], [2700, 3000, -300]);
  assert.deepStrictEqual([only21.voids.ofEarlierSales.count, only21.voids.ofEarlierSales.cents, only21.voids.ofSalesInRange.cents], [1, 1000, 2000]);
  // a sale in the range that is refunded after it is flagged, but not counted in this range's net
  const only22 = await rep(null, 22, 22);
  assert.deepStrictEqual([only22.grossCents, only22.voidCents, only22.netCents, only22.voidedAfterRange.count, only22.voidedAfterRange.cents], [500, 0, 500, 1, 500]);
  // by item and by cashier: sold, voided, net
  assert.deepStrictEqual(all.byItem.map((i) => [i.itemId, i.soldCents, i.voidedCents, i.netCents]), [[1, 4500, 3500, 1000]]);
  const byName = Object.fromEntries(all.byCashier.map((c) => [c.username, [c.grossCents, c.voidCents, c.netCents]]));
  assert.deepStrictEqual(byName, { cashA: [2200, 1500, 700], cashB: [2000, 2000, 0], cashC: [300, 0, 300] });
  // scope: a branch manager's report is their cinema's only
  const viaApi = (await s.call(MGR1, 'GET', `/reports/summary?from=${day(20)}&to=${day(23)}`)).body;
  assert.deepStrictEqual([viaApi.grossCents, viaApi.voidCents, viaApi.netCents], [4200, 3500, 700]);
  assert.strictEqual((await s.call(MGR1, 'GET', '/reports/summary?cinemaId=2')).status, 403);
  assert.strictEqual((await s.call(MGR2, 'GET', `/reports/summary?from=${day(20)}&to=${day(23)}`)).body.netCents, 300);
  assert.strictEqual((await s.call(A, 'GET', '/reports/summary')).status, 403);
  assert.strictEqual((await s.call(HEAD, 'GET', '/reports/summary?from=21-12-2026')).status, 400);
});

test('an older backend that only sums PAID sales can never count a refunded sale as revenue', async (t) => {
  const s = await setup(t);
  const kept = await s.sale(A, [{ itemId: 3, qty: 1 }]);
  const { sale, request } = await s.approved();
  const oldReport = () => Number(row(s.raw, "SELECT COALESCE(SUM(total_cents), 0) AS c FROM pos_sales s WHERE s.status = 'PAID'").c); // the 3A report query
  assert.strictEqual(oldReport(), kept.totalCents + sale.totalCents); // approved but not refunded yet: still revenue
  await s.complete(A, request.id);
  assert.strictEqual(oldReport(), kept.totalCents); // refunded: gone from the old report too
  const now = (await s.call(HEAD, 'GET', '/reports/summary')).body;
  assert.strictEqual(now.netCents, kept.totalCents);
  assert.strictEqual(oldReport(), now.netCents);
});

/* ======================= the database itself ======================= */

test('database: a request needs a real sale of that cashier in that cinema that is still PAID', async (t) => {
  const s = await setup(t);
  const sale = await s.sale(A);
  const ins = (o) => {
    const v = { sale: sale.saleId, cinema: 1, by: 1, ...o };
    return `INSERT INTO pos_void_requests (sale_id, cinema_id, requested_by, reason, status, created_at) VALUES (${v.sale}, ${v.cinema}, ${v.by}, '${REASON}', '${v.status || 'PENDING'}', 'x')`;
  };
  throwsDb(s.raw, ins({ sale: 9999 }), /void request/);   // no such sale
  throwsDb(s.raw, ins({ cinema: 2 }), /void request/);    // wrong cinema
  throwsDb(s.raw, ins({ by: 2 }), /void request/);        // another cashier
  throwsDb(s.raw, ins({ by: 4 }), /void request/);        // a manager is not a requester
  throwsDb(s.raw, ins({ status: 'APPROVED' }), /void request|CHECK/);
  throwsDb(s.raw, `INSERT INTO pos_void_requests (sale_id, cinema_id, requested_by, reason, status, created_at) VALUES (${sale.saleId}, 1, 1, 'short', 'PENDING', 'x')`, /CHECK/);
  s.raw.exec(ins({}));
  throwsDb(s.raw, ins({}), /UNIQUE/); // one open request per sale
});

test('database: a request moves only along the allowed steps, by the allowed people', async (t) => {
  const s = await setup(t);
  const sale = await s.sale(A);
  const id = Number(s.raw.prepare("INSERT INTO pos_void_requests (sale_id, cinema_id, requested_by, reason, status, created_at) VALUES (?,?,?,?,'PENDING','2026-12-22T01:00:00.000Z')").run(sale.saleId, 1, 1, REASON).lastInsertRowid);
  const upd = (set) => `UPDATE pos_void_requests SET ${set} WHERE request_id = ${id}`;
  const approve = (by) => upd(`status='APPROVED', decided_by=${by}, decided_at='2026-12-22T02:00:00.000Z', approval_expires_at='2026-12-22T17:00:00.000Z'`);
  throwsDb(s.raw, upd("status='COMPLETED', completed_by=2, completed_at='x', decided_by=4, decided_at='x'")); // only a reversal completes
  throwsDb(s.raw, upd("status='REVOKED', decided_by=4, decided_at='x', closed_by=4, closed_at='x'"));          // not from PENDING
  throwsDb(s.raw, approve(1));   // the requester cannot approve
  throwsDb(s.raw, approve(2));   // a cashier is not an approver
  throwsDb(s.raw, approve(7));   // nor is a customer
  throwsDb(s.raw, approve(10));  // a manager of another cinema
  throwsDb(s.raw, upd("reason='something else entirely'"));
  throwsDb(s.raw, upd('sale_id = 9999'));
  throwsDb(s.raw, `DELETE FROM pos_void_requests WHERE request_id = ${id}`, /never deleted/);
  throwsDb(s.raw, upd("status='REJECTED', decided_by=4, decided_at='x'"), /void|CHECK/);                          // a rejection carries its note
  s.raw.exec(approve(5));        // a head manager may
  throwsDb(s.raw, upd("status='PENDING', decided_by=NULL, decided_at=NULL, approval_expires_at=NULL"));           // no way back
  throwsDb(s.raw, upd('decided_by=6'));                                                                           // the approval cannot be rewritten
  throwsDb(s.raw, upd("status='COMPLETED', completed_by=2, completed_at='x'"));
  throwsDb(s.raw, upd("status='REVOKED', closed_by=2, closed_at='x'"));                                           // only an approver revokes
  s.raw.exec(upd("status='REVOKED', closed_by=6, closed_at='2026-12-22T03:00:00.000Z'"));
  throwsDb(s.raw, upd("status='APPROVED'"));                                                                      // finished is finished
  assert.strictEqual(row(s.raw, 'SELECT status FROM pos_void_requests WHERE request_id = ?', id).status, 'REVOKED');
});

test('database: the reversal must match its sale and its approved request exactly', async (t) => {
  const s = await setup(t);
  const sale = await s.sale(A);
  const rq = (await s.ask(A, sale.saleId)).body.request;
  const mk = (o = {}) => {
    const r = row(s.raw, 'SELECT * FROM pos_void_requests WHERE request_id = ?', rq.id);
    const v = { no: 'V-X', refund: sale.totalCents, cinema: 1, requester: 1, approver: r.decided_by, refunder: 1, refundedAt: new Date().toISOString(), day: shopDay(), reason: REASON, ...o };
    return () => s.raw.prepare(`INSERT INTO pos_voids (void_receipt_no, sale_id, request_id, cinema_id, refund_cents, currency, reason, requested_by, requested_at,
      approved_by, approved_at, refunded_by, refunded_at, void_day) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(v.no, sale.saleId, rq.id, v.cinema, v.refund, 'USD', v.reason, v.requester, r.created_at, v.approver, r.decided_at, v.refunder, v.refundedAt, v.day);
  };
  assert.throws(mk({ approver: 4 }), /void|NOT NULL|CHECK/); // still PENDING: nothing is approved yet
  await s.approve(MGR1, rq.id);
  const later = new Date(Date.now() + 3 * 24 * 3600 * 1000);
  const bad = {
    'wrong amount': { refund: sale.totalCents - 1 }, 'wrong cinema': { cinema: 2 }, 'another requester': { requester: 2 },
    'another approver': { approver: 5 }, 'refunded by the approver': { refunder: 4 }, 'refunded by another cashier': { refunder: 2 },
    'a different reason': { reason: 'A different reason entirely' }, 'wrong void day': { day: '2020-01-01' },
    'refunded before approval': { refundedAt: '2020-01-01T00:00:00.000Z', day: '2020-01-01' },
    'refunded after the approval ran out': { refundedAt: later.toISOString(), day: shopDay(later) },
    'zero refund': { refund: 0 },
  };
  for (const [name, o] of Object.entries(bad)) assert.throws(mk(o), /void|CHECK/, name);
  assert.strictEqual(count(s.raw, 'pos_voids'), 0);
  assert.strictEqual(row(s.raw, 'SELECT status FROM pos_sales WHERE sale_id = ?', sale.saleId).status, 'PAID');
  mk()(); // the matching one goes in, and the database completes the request and marks the sale
  assert.deepStrictEqual([row(s.raw, 'SELECT status FROM pos_void_requests WHERE request_id = ?', rq.id).status, row(s.raw, 'SELECT status FROM pos_sales WHERE sale_id = ?', sale.saleId).status], ['COMPLETED', 'VOIDED']);
  assert.throws(mk({ no: 'V-Y' }), /UNIQUE|void/); // a second reversal for the same sale or request
});

test('database: sales and reversals cannot be edited or deleted; only the reversal may mark a sale VOIDED', async (t) => {
  const s = await setup(t);
  const { sale, request } = await s.approved();
  const id = sale.saleId;
  throwsDb(s.raw, `UPDATE pos_sales SET status = 'VOIDED' WHERE sale_id = ${id}`, /append-only/); // no reversal yet
  throwsDb(s.raw, `UPDATE pos_sales SET total_cents = 1 WHERE sale_id = ${id}`, /append-only/);
  throwsDb(s.raw, `DELETE FROM pos_sales WHERE sale_id = ${id}`, /append-only/);
  await s.complete(A, request.id);
  throwsDb(s.raw, `UPDATE pos_sales SET status = 'PAID' WHERE sale_id = ${id}`, /append-only/);          // cannot be un-voided
  throwsDb(s.raw, `UPDATE pos_sales SET receipt_no = 'X' WHERE sale_id = ${id}`, /append-only/);
  throwsDb(s.raw, `UPDATE pos_sales SET total_cents = 1, status = 'VOIDED' WHERE sale_id = ${id}`, /append-only/);
  throwsDb(s.raw, 'UPDATE pos_voids SET refund_cents = 1', /append-only/);
  throwsDb(s.raw, 'DELETE FROM pos_voids', /append-only/);
  throwsDb(s.raw, 'UPDATE pos_sale_items SET quantity = 9', /append-only/);
  throwsDb(s.raw, 'DELETE FROM pos_void_requests', /never deleted/);
  assert.deepStrictEqual([count(s.raw, 'pos_voids'), row(s.raw, 'SELECT status FROM pos_sales WHERE sale_id = ?', id).status], [1, 'VOIDED']);
});

/* ======================= recovery: withdraw and reassign ======================= */

const strand = (raw, user = A) => raw.prepare("UPDATE users SET role = 'CUSTOMER', cinema_id = NULL WHERE user_id = ?").run(user);
const restore = (raw, user = A, cinema = 1) => raw.prepare("UPDATE users SET role = 'POS_STAFF', cinema_id = ? WHERE user_id = ?").run(cinema, user);
const withdraw = (s, who, id, note = 'Cashier left the company') => s.call(who, 'POST', `/void-requests/${id}/withdraw`, { note });
const reassign = (s, who, id, assignTo, extra = {}) => s.call(who, 'POST', `/void-requests/${id}/reassign`, { assignTo, note: 'Cashier went home sick', cashNotReturned: true, ...extra });
const audit = (raw, action) => raw.prepare('SELECT actor_id, entity_id, severity, detail_json FROM audit_log WHERE action = ? ORDER BY audit_id').all(action);

test('withdraw: an approver closes a request whose cashier is gone; a cashier who is still here cannot be bypassed', async (t) => {
  const s = await setup(t);
  const sale = await s.sale(A);
  const rq = (await s.ask(A, sale.saleId)).body.request;
  assert.deepStrictEqual([(await withdraw(s, MGR1, rq.id)).status, (await withdraw(s, MGR1, rq.id)).body.code], [409, 'NOT_STRANDED']);
  strand(s.raw);
  assert.strictEqual((await withdraw(s, A, rq.id)).status, 403, 'a cashier cannot withdraw');
  assert.strictEqual((await withdraw(s, MGR1, rq.id, 'x')).status, 400, 'a real note is required');
  const refusedOther = await withdraw(s, MGR2, rq.id);
  assert.strictEqual(refusedOther.status, 404, 'another cinema\'s manager sees nothing');
  assert.ok(audit(s.raw, 'POS_VOID_REFUSED').length >= 1);
  const ok = await withdraw(s, MGR1, rq.id);
  assert.strictEqual(ok.status, 200);
  assert.deepStrictEqual([ok.body.request.status, ok.body.request.closedBy.id, ok.body.request.closedNote, ok.body.request.requestedBy.id], ['WITHDRAWN', MGR1, 'Cashier left the company', A]);
  assert.strictEqual(row(s.raw, 'SELECT status FROM pos_sales WHERE sale_id = ?', sale.saleId).status, 'PAID');
  assert.strictEqual(count(s.raw, 'pos_voids'), 0);
  const au = audit(s.raw, 'POS_VOID_WITHDRAWN');
  assert.deepStrictEqual([au.length, au[0].actor_id, au[0].entity_id], [1, MGR1, sale.saleId]);
  assert.strictEqual(JSON.parse(au[0].detail_json).previousStatus, 'PENDING');
  assert.strictEqual((await withdraw(s, MGR1, rq.id)).body.code, 'NOT_OPEN', 'a second withdrawal is a 409');
  // the sale is free again once the cashier is back
  restore(s.raw);
  assert.strictEqual((await s.ask(A, sale.saleId, 'Asking again after coming back')).status, 201);
});

test('withdraw: an approved request, the head manager and the superadmin; a completed one cannot be', async (t) => {
  const s = await setup(t);
  const a = await s.approved(A, MGR1);
  strand(s.raw);
  const w = await withdraw(s, SUPER, a.request.id);
  assert.deepStrictEqual([w.status, w.body.request.status], [200, 'WITHDRAWN']);
  assert.strictEqual(JSON.parse(audit(s.raw, 'POS_VOID_WITHDRAWN')[0].detail_json).previousStatus, 'APPROVED');
  restore(s.raw);
  const b = await s.approved(A, MGR1);
  assert.strictEqual((await s.complete(A, b.request.id)).status, 201);
  strand(s.raw);
  assert.deepStrictEqual([(await withdraw(s, HEAD, b.request.id)).status, (await withdraw(s, HEAD, b.request.id)).body.code], [409, 'NOT_OPEN']);
  assert.strictEqual(count(s.raw, 'pos_voids'), 1);
});

test('reassign: an approved refund goes to another cashier of the same cinema; requester and approver stay on the record', async (t) => {
  const s = await setup(t);
  const a = await s.approved(A, MGR1);
  const id = a.request.id;
  s.raw.exec("INSERT INTO users (user_id, username, role, cinema_id, full_name) VALUES (11,'cashD','POS_STAFF',1,'Chan Dy')");
  const pending = (await s.ask(B, (await s.sale(B)).saleId)).body.request;
  assert.deepStrictEqual([(await reassign(s, MGR1, pending.id, 11)).status, (await reassign(s, MGR1, pending.id, 11)).body.code], [409, 'NOT_APPROVED']);
  // refused: the cash status is not certain, nobody to give it to, wrong place, wrong person
  assert.strictEqual((await s.call(MGR1, 'POST', `/void-requests/${id}/reassign`, { assignTo: B, note: 'Cashier went home sick' })).body.code, 'CASH_STATUS_UNCERTAIN');
  assert.strictEqual((await reassign(s, MGR1, id, B, { cashNotReturned: false })).body.code, 'CASH_STATUS_UNCERTAIN');
  assert.strictEqual((await reassign(s, MGR1, id, B, { cashNotReturned: 'yes' })).body.code, 'CASH_STATUS_UNCERTAIN');
  assert.strictEqual((await reassign(s, MGR1, id, B, { note: '' })).body.code, 'NOTE_REQUIRED');
  assert.strictEqual((await reassign(s, MGR1, id, undefined)).body.code, 'BAD_ASSIGNEE');
  assert.strictEqual((await reassign(s, MGR1, id, C)).body.code, 'BAD_ASSIGNEE', 'another cinema\'s cashier');
  assert.strictEqual((await reassign(s, MGR1, id, A)).body.code, 'BAD_ASSIGNEE', 'the cashier who asked');
  assert.strictEqual((await reassign(s, MGR1, id, CUST)).body.code, 'BAD_ASSIGNEE');
  assert.strictEqual((await reassign(s, MGR1, id, MGR1)).body.code, 'BAD_ASSIGNEE', 'an approver is not a cashier');
  assert.strictEqual((await reassign(s, MGR2, id, B)).status, 404, 'another cinema\'s manager');
  assert.strictEqual((await reassign(s, A, id, B)).status, 403, 'a cashier cannot reassign');
  assert.strictEqual(row(s.raw, 'SELECT assigned_to FROM pos_void_requests WHERE request_id = ?', id).assigned_to, null);
  assert.strictEqual(audit(s.raw, 'POS_VOID_REASSIGNED').length, 0);

  const r = await reassign(s, HEAD, id, B);
  assert.strictEqual(r.status, 200);
  const q = r.body.request;
  assert.deepStrictEqual([q.status, q.requestedBy.id, q.decidedBy.id, q.assignedTo.id, q.assignedBy.id, q.refunder.id, q.refunderActive], ['APPROVED', A, MGR1, B, HEAD, B, true]);
  assert.strictEqual((await reassign(s, HEAD, id, B)).body.code, 'SAME_ASSIGNEE');
  assert.strictEqual((await s.complete(A, id)).status, 404, 'the cashier who asked can no longer hand it back');
  assert.strictEqual((await s.cancel(A, id)).status, 409);
  const mine = (await s.call(B, 'GET', '/void-requests?status=APPROVED')).body.requests;
  assert.ok(mine.some((x) => x.id === id), 'the new holder sees it');
  // and once more: D takes it over from B
  assert.strictEqual((await reassign(s, MGR1, id, 11)).status, 200);
  assert.strictEqual((await s.complete(B, id)).status, 404);
  const done = await s.complete(11, id);
  assert.strictEqual(done.status, 201);
  const slip = done.body.void;
  assert.deepStrictEqual([slip.requestedBy.id, slip.approvedBy.id, slip.refundedBy.id, slip.refundedBy.name, slip.reassigned.by], [A, MGR1, 11, 'Chan Dy', 'mgr1']);
  assert.strictEqual(row(s.raw, 'SELECT refunded_by FROM pos_voids WHERE request_id = ?', id).refunded_by, 11);
  assert.strictEqual((await s.call(A, 'GET', `/voids/${done.body.voidId}`)).status, 200, 'the requester can read the slip');
  assert.strictEqual((await s.call(11, 'GET', `/voids/${done.body.voidId}`)).status, 200, 'and so can the one who paid');
  assert.strictEqual((await s.call(B, 'GET', `/voids/${done.body.voidId}`)).status, 404);
  // every hand-over is in the audit log, with who, from, to and the cash attestation
  const au = audit(s.raw, 'POS_VOID_REASSIGNED');
  assert.deepStrictEqual(au.map((x) => [x.actor_id, JSON.parse(x.detail_json).from, JSON.parse(x.detail_json).to, JSON.parse(x.detail_json).cashNotReturned]), [[HEAD, A, B, true], [MGR1, B, 11, true]]);
  assert.strictEqual(JSON.parse(au[0].detail_json).requestedBy, A);
  assert.strictEqual(JSON.parse(au[0].detail_json).approvedBy, MGR1);
  // a completed refund can never be reassigned
  assert.strictEqual((await reassign(s, MGR1, id, B)).body.code, 'NOT_APPROVED');
  assert.strictEqual(count(s.raw, 'pos_voids', `request_id = ${id}`), 1);
});

test('reassign: an expired approval cannot be reassigned', async (t) => {
  const s = await setup(t);
  const sale = await s.sale(A);
  const rq = (await s.ask(A, sale.saleId)).body.request;
  s.raw.prepare("UPDATE pos_void_requests SET status='APPROVED', decided_by=4, decided_at=?, approval_expires_at=? WHERE request_id=?")
    .run(new Date(Date.now() - 20 * 3600 * 1000).toISOString(), new Date(Date.now() - 3600 * 1000).toISOString(), rq.id);
  const r = await reassign(s, MGR1, rq.id, B);
  assert.deepStrictEqual([r.status, r.body.code], [409, 'NOT_APPROVED']);
  assert.strictEqual(row(s.raw, 'SELECT status FROM pos_void_requests WHERE request_id = ?', rq.id).status, 'EXPIRED');
});

test('reassign, confirm, withdraw and approve at the same moment: one outcome, and the refunder is always the holder', async (t) => {
  const s = await setup(t);
  s.raw.exec("INSERT INTO users (user_id, username, role, cinema_id) VALUES (11,'cashD','POS_STAFF',1)");
  for (let i = 0; i < 6; i++) {
    const a = await s.approved(A, MGR1);
    const id = a.request.id;
    const [r1, r2, c] = await Promise.all([reassign(s, MGR1, id, B), reassign(s, HEAD, id, 11), s.complete(A, id)]);
    const v = row(s.raw, 'SELECT refunded_by FROM pos_voids WHERE request_id = ?', id);
    const q = row(s.raw, 'SELECT status, assigned_to FROM pos_void_requests WHERE request_id = ?', id);
    if (c.status === 201) { // the requester confirmed first: nothing could be reassigned afterwards
      assert.deepStrictEqual([v.refunded_by, q.status, r1.status, r2.status], [A, 'COMPLETED', 409, 409], `round ${i}`);
    } else { // a reassignment won: the requester was refused, and the refund is still open for its holder
      assert.strictEqual(c.status, 404, `round ${i}`);
      assert.deepStrictEqual([q.status, v], ['APPROVED', undefined]);
      assert.ok([B, 11].includes(q.assigned_to));
      assert.strictEqual([r1, r2].filter((x) => x.status === 200).length >= 1, true);
      assert.strictEqual((await s.complete(q.assigned_to, id)).status, 201);
    }
    assert.strictEqual(count(s.raw, 'pos_voids', `request_id = ${id}`), 1);
  }
  // withdraw against approve on a stranded request, and withdraw against confirm
  const sale = await s.sale(A);
  const rq = (await s.ask(A, sale.saleId)).body.request;
  strand(s.raw);
  const [w, ap] = await Promise.all([withdraw(s, MGR1, rq.id), s.approve(HEAD, rq.id)]);
  const st = row(s.raw, 'SELECT status FROM pos_void_requests WHERE request_id = ?', rq.id).status;
  assert.ok((w.status === 200 && st === 'WITHDRAWN' && ap.status === 409) || (ap.status === 200 && ['APPROVED', 'WITHDRAWN'].includes(st)), JSON.stringify([w.status, ap.status, st]));
  if (st === 'APPROVED') assert.strictEqual((await withdraw(s, MGR1, rq.id)).status, 200); // approved first, then withdrawn
  assert.strictEqual(row(s.raw, 'SELECT status FROM pos_void_requests WHERE request_id = ?', rq.id).status, 'WITHDRAWN');
  assert.strictEqual(count(s.raw, 'pos_voids', `sale_id = ${sale.saleId}`), 0);
});

test('database: reassignment and withdrawal are checked by the triggers too', async (t) => {
  const s = await setup(t);
  s.raw.exec("INSERT INTO users (user_id, username, role, cinema_id) VALUES (11,'cashD','POS_STAFF',1)");
  const a = await s.approved(A, MGR1);
  const id = a.request.id;
  const upd = (set) => `UPDATE pos_void_requests SET ${set} WHERE request_id = ${id}`;
  const now = new Date().toISOString();
  const give = (to, by = 4, at = now, note = "'n'") => `assigned_to=${to}, assigned_by=${by}, assigned_at='${at}', assigned_note=${note}`;
  throwsDb(s.raw, upd(give(3)), /POS_STAFF member of this cinema/);       // another cinema's cashier
  throwsDb(s.raw, upd(give(7)), /POS_STAFF member of this cinema/);       // not a cashier
  throwsDb(s.raw, upd(give(4)), /void|CHECK/);                            // the approver himself
  throwsDb(s.raw, upd(give(1)), /void|CHECK/);                            // the requester
  throwsDb(s.raw, upd(give(2, 1)), /not allowed to reassign/);            // by a cashier
  throwsDb(s.raw, upd(give(2, 10)), /not allowed to reassign/);           // by another cinema's manager
  throwsDb(s.raw, upd(give(2, 4, new Date(Date.now() + 40 * 3600e3).toISOString())), /has run out/);
  throwsDb(s.raw, upd('assigned_to = 2'), /void|CHECK/);                   // an assignment carries who, when and why
  throwsDb(s.raw, upd("status='REVOKED', closed_by=4, closed_at='x', assigned_to=2"), /void|CHECK/); // not smuggled into another change
  throwsDb(s.raw, `UPDATE pos_void_requests SET status = 'WITHDRAWN', closed_by = 4, closed_at = '${now}', closed_note = 'n' WHERE request_id = ${id}`, /no longer a POS_STAFF/); // the cashier is still here
  s.raw.exec(upd(give(2)));
  throwsDb(s.raw, upd('assigned_to = NULL, assigned_by = NULL, assigned_at = NULL, assigned_note = NULL'), /cannot be removed/);
  throwsDb(s.raw, upd(give(2)), /nothing changed|new person/);            // the same person again
  throwsDb(s.raw, upd('decided_by = 5'), /approval cannot change/);
  // the reversal must be paid by the holder: not by the one who asked, not by anyone else
  const base = row(s.raw, 'SELECT * FROM pos_void_requests WHERE request_id = ?', id);
  const insertVoid = (by) => `INSERT INTO pos_voids (void_receipt_no, sale_id, request_id, cinema_id, refund_cents, currency, reason, requested_by, requested_at, approved_by, approved_at, refunded_by, refunded_at, void_day)
    SELECT 'X-${by}', sale_id, ${id}, 1, 1, 'USD', '${REASON}', 1, '${base.created_at}', 4, '${base.decided_at}', ${by}, '${now}', '${shopDay(new Date(now))}' FROM pos_sales WHERE sale_id = ${base.sale_id}`;
  const total = row(s.raw, 'SELECT total_cents FROM pos_sales WHERE sale_id = ?', base.sale_id).total_cents;
  const ins = (by) => insertVoid(by).replace(', 1, \'USD\'', `, ${total}, 'USD'`);
  throwsDb(s.raw, ins(1));   // the original requester, after the hand-over
  throwsDb(s.raw, ins(11));  // a cashier it was not handed to
  s.raw.exec(ins(2));        // the holder
  assert.strictEqual(row(s.raw, 'SELECT status FROM pos_void_requests WHERE request_id = ?', id).status, 'COMPLETED');
  throwsDb(s.raw, upd(give(11)), /void|CHECK|not allowed/);              // a completed refund cannot be reassigned
  // a stranded request: only then may it be withdrawn, and only by an approver of the cinema
  const b = await s.approved(B, MGR1);
  const wd = (by) => `UPDATE pos_void_requests SET status='WITHDRAWN', closed_by=${by}, closed_at='${now}', closed_note='n' WHERE request_id = ${b.request.id}`;
  strand(s.raw, B);
  throwsDb(s.raw, wd(2), /not allowed to withdraw/);                      // the stranded cashier cannot withdraw their own
  throwsDb(s.raw, wd(10), /not allowed to withdraw/);                     // another cinema's manager
  s.raw.exec(wd(4));
  throwsDb(s.raw, upd("status='APPROVED'"), /void|CHECK/);
});

test('the generated Postgres files are current', () => {
  const root = path.join(__dirname, '..', '..', 'sql');
  const read = (f) => fs.readFileSync(path.join(root, f), 'utf8').replace(/\r\n/g, '\n');
  assert.strictEqual(read('pos_phase3a.postgres.sql'), require('../pos/schema').postgresSql());
  assert.strictEqual(read('pos_phase3c_voids.postgres.sql'), require('../pos/voidSchema').postgresSql());
  assert.strictEqual(read('pos_phase3c2_recovery.postgres.sql'), require('../pos/voidSchema').recoveryPostgresSql());
  assert.strictEqual(read('pos_phase3c2_recovery.rollback.postgres.sql'), require('../pos/voidSchema').recoveryRollbackSql());
});
