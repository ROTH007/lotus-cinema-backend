// GET /api/pos/reports/daily-close on the real POS schema and router (in-memory SQLite). No network, no .env.
const test = require('node:test');
const assert = require('node:assert');
const express = require('express');

process.env.JWT_SECRET ||= 'test-only-secret';
process.env.POS_SELL_LIMIT_PER_MIN = '100000';
let db;
require.cache[require.resolve('../db')] = { exports: { getDb: () => db } };
const { sign } = require('../config/auth');
const { endOfShopDay } = require('../utils/shopTime');
const { freshDb } = require('./posTestKit');
const posRouter = require('./pos');

const A = 1, MGR1 = 4, HEAD = 5, SUPER = 6, CUST = 7, TICKET = 9, MGR2 = 10;
const ROLE = { [A]: 'POS_STAFF', [MGR1]: 'MANAGER', [HEAD]: 'MANAGER', [SUPER]: 'SUPERADMIN', [CUST]: 'CUSTOMER', [TICKET]: 'TICKET_STAFF', [MGR2]: 'MANAGER' };
const D1 = '2030-06-01', D2 = '2030-06-02'; // D2 is "today" below
const NOW_D2 = Date.parse('2030-06-02T03:00:00Z'); // 10:00 on D2 in Phnom Penh
const REASON = 'Customer returned the popcorn, it was cold';
const raw = () => db.raw;
const n = (table) => raw().prepare(`SELECT COUNT(*) n FROM ${table}`).get().n;

let seq = 0;
function sale({ cinema = 1, total, day, cashier = A }) {
  const k = ++seq;
  const id = Number(raw().prepare(`INSERT INTO pos_sales (receipt_no, cinema_id, cashier_id, client_txn_id, request_hash, sale_day, currency, total_cents, payment_method, tendered_cents, change_cents, status, created_at)
    VALUES (?,?,?,?,?,?,'USD',?,'CASH',?,0,'PAID',?)`).run(`RAW-${k}`, cinema, cashier, `raw-${k}`, 'h', day, total, total, `${day}T03:00:00.000Z`).lastInsertRowid);
  raw().prepare('INSERT INTO pos_sale_items (sale_id, item_id, name_snapshot, unit_cents, quantity, line_cents) VALUES (?,?,?,?,?,?)').run(id, 1, 'Popcorn', total, 1, total);
  return id;
}
// a refund that really went back on `voidDay` (request approved and completed, then the reversal row), through the real triggers
function refund(saleId, voidDay) {
  const s = raw().prepare('SELECT * FROM pos_sales WHERE sale_id = ?').get(saleId);
  const created = `${voidDay}T01:00:00.000Z`, decided = `${voidDay}T02:00:00.000Z`, paid = `${voidDay}T05:00:00.000Z`;
  const rid = Number(raw().prepare("INSERT INTO pos_void_requests (sale_id, cinema_id, requested_by, reason, status, created_at) VALUES (?,?,?,?,'PENDING',?)").run(saleId, s.cinema_id, s.cashier_id, REASON, created).lastInsertRowid);
  raw().prepare("UPDATE pos_void_requests SET status='APPROVED', decided_by=?, decided_at=?, approval_expires_at=? WHERE request_id=?").run(HEAD, decided, endOfShopDay(new Date(decided)), rid);
  raw().prepare(`INSERT INTO pos_voids (void_receipt_no, sale_id, request_id, cinema_id, refund_cents, currency, reason, requested_by, requested_at, approved_by, approved_at, refunded_by, refunded_at, void_day)
    VALUES (?,?,?,?,?,'USD',?,?,?,?,?,?,?,?)`).run(`RAWV-${++seq}`, saleId, rid, s.cinema_id, s.total_cents, REASON, s.cashier_id, created, HEAD, decided, s.cashier_id, paid, voidDay);
}
const request = (saleId, status, created = `${D2}T01:00:00.000Z`) => { // an open request (pending, or approved until the end of today)
  const s = raw().prepare('SELECT * FROM pos_sales WHERE sale_id = ?').get(saleId);
  const rid = Number(raw().prepare("INSERT INTO pos_void_requests (sale_id, cinema_id, requested_by, reason, status, created_at) VALUES (?,?,?,?,'PENDING',?)").run(saleId, s.cinema_id, s.cashier_id, REASON, created).lastInsertRowid);
  if (status === 'APPROVED') raw().prepare("UPDATE pos_void_requests SET status='APPROVED', decided_by=?, decided_at=?, approval_expires_at=? WHERE request_id=?").run(HEAD, `${D2}T02:00:00.000Z`, endOfShopDay(new Date(NOW_D2)), rid);
};

async function setup(t, { now = NOW_D2, seed = true } = {}) {
  t.mock.timers.enable({ apis: ['Date'], now });
  db = freshDb();
  if (seed) {
    const s1 = sale({ total: 1000, day: D1 }), s2 = sale({ total: 2500, day: D1 }), s3 = sale({ cinema: 2, total: 4000, day: D1, cashier: 3 }), s4 = sale({ total: 700, day: D2 });
    refund(s1, D2); // an earlier day's sale, refunded today: counts today, not on D1
    refund(s3, D1); // refunded the same day
    request(s2, 'PENDING', `${D1}T04:00:00.000Z`);
    request(s4, 'APPROVED');
  }
  const app = express();
  app.use(express.json());
  app.use('/pos', posRouter);
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}/pos`;
  const call = async (who, method, p, body) => {
    const res = await fetch(base + p, { method, headers: { 'Content-Type': 'application/json', ...(who ? { Authorization: `Bearer ${sign({ user_id: who, username: 'x', role: ROLE[who] })}` } : {}) }, body: body && JSON.stringify(body) });
    return { status: res.status, body: await res.json().catch(() => null) };
  };
  return { call, close: (who, q = '') => call(who, 'GET', `/reports/daily-close${q}`) };
}

test('a day: gross on the day of the sale, refunds on the day the cash went back, net, counts; branch rows add up to the totals', async (t) => {
  const s = await setup(t);
  const d1 = (await s.close(SUPER, `?date=${D1}`)).body;
  assert.deepStrictEqual([d1.salesCount, d1.grossCents, d1.voidCount, d1.voidCents, d1.netCents], [3, 7500, 1, 4000, 3500]);
  const d2 = (await s.close(SUPER, `?date=${D2}`)).body;
  assert.deepStrictEqual([d2.salesCount, d2.grossCents, d2.voidCount, d2.voidCents, d2.netCents], [1, 700, 1, 1000, -300], 'the refund of D1\'s sale counts on D2, the day the cash went back; a day\'s net can be negative');
  assert.deepStrictEqual([d2.voids.ofEarlierSales.count, d2.voids.ofEarlierSales.cents], [1, 1000]);
  for (const d of [d1, d2]) {
    assert.strictEqual(d.grossCents - d.voidCents, d.netCents);
    const sum = (k) => d.byCinema.reduce((x, c) => x + c[k], 0);
    assert.deepStrictEqual([sum('salesCount'), sum('grossCents'), sum('voidCount'), sum('voidCents'), sum('netCents')], [d.salesCount, d.grossCents, d.voidCount, d.voidCents, d.netCents], 'the branches add up to the day');
  }
  assert.deepStrictEqual(d1.byCinema.map((c) => [c.name, c.grossCents, c.voidCents, c.netCents]), [['Aeon', 3500, 0, 3500], ['Chip Mong', 4000, 4000, 0]]);
  // the two days add up to the range that covers both (the existing report's guarantee, unchanged)
  const range = (await s.call(SUPER, 'GET', `/reports/summary?from=${D1}&to=${D2}`)).body;
  assert.deepStrictEqual([range.grossCents, range.voidCents, range.netCents], [d1.grossCents + d2.grossCents, d1.voidCents + d2.voidCents, d1.netCents + d2.netCents]);
  assert.ok(!('byCinema' in range), 'the existing report is unchanged');
});

test('Phnom Penh dates: a sale at 23:59 local belongs to that day and one at 00:00 to the next, whatever UTC says; "today" follows Phnom Penh', async (t) => {
  const s = await setup(t, { seed: false, now: Date.parse('2030-06-01T16:59:30Z') }); // 23:59:30 on 1 June in Phnom Penh
  const sell = () => s.call(A, 'POST', '/sales', { clientTxnId: crypto.randomUUID(), items: [{ itemId: 1, qty: 1 }], tenderedCents: 5000 });
  assert.strictEqual((await sell()).status, 201);
  assert.strictEqual((await s.close(SUPER)).body.date, '2030-06-01', 'no date given: today in Phnom Penh');
  t.mock.timers.setTime(Date.parse('2030-06-01T17:00:30Z')); // 00:00:30 on 2 June in Phnom Penh, still 1 June in UTC
  assert.strictEqual((await sell()).status, 201);
  const [a, b] = [(await s.close(SUPER, '?date=2030-06-01')).body, (await s.close(SUPER, '?date=2030-06-02')).body];
  assert.deepStrictEqual([a.salesCount, b.salesCount, a.isToday, b.isToday, b.date], [1, 1, false, true, '2030-06-02']);
  assert.strictEqual(b.timeZone, 'Asia/Phnom_Penh');
});

test('past and present are told apart, and no day is ever financially locked; bad and future dates are refused', async (t) => {
  const s = await setup(t);
  const [past, today] = [(await s.close(SUPER, `?date=${D1}`)).body, (await s.close(SUPER)).body];
  assert.deepStrictEqual([past.isToday, today.isToday, past.financiallyLocked, today.financiallyLocked], [false, true, false, false]);
  assert.strictEqual(today.date, D2);
  for (const q of ['?date=2030-02-30', '?date=abc', '?date=2030-6-1', '?date=2030-06-01&date=2030-06-02', '?date=']) assert.deepStrictEqual([(await s.close(SUPER, q)).status, (await s.close(SUPER, q)).body.code], [400, 'BAD_DATE'], q);
  assert.deepStrictEqual([(await s.close(SUPER, '?date=2030-06-03')).status, (await s.close(SUPER, '?date=2030-06-03')).body.code], [400, 'FUTURE_DATE']);
  assert.strictEqual((await s.close(SUPER, '?date=2030-06-02')).status, 200, 'today is allowed');
});

test('open items are what is outstanding now, labelled with when: waiting requests and approved refunds not yet paid out; informational, not in the totals', async (t) => {
  const s = await setup(t);
  const r = (await s.close(SUPER, `?date=${D1}`)).body;
  assert.strictEqual(r.openItems.asOf, new Date(NOW_D2).toISOString(), 'as of now, not as of the day asked for');
  assert.deepStrictEqual([r.openItems.pending.count, r.openItems.pending.cents, r.openItems.pending.oldestRequestedAt], [1, 2500, `${D1}T04:00:00.000Z`]);
  assert.deepStrictEqual([r.openItems.approvedNotRefunded.count, r.openItems.approvedNotRefunded.cents, r.openItems.approvedNotRefunded.firstExpiresAt], [1, 700, endOfShopDay(new Date(NOW_D2))]);
  assert.strictEqual(r.grossCents - r.voidCents, r.netCents);
  assert.strictEqual(r.voidCents, 4000, 'an open request changes no total');
  // an approval that ran out is not outstanding
  t.mock.timers.setTime(NOW_D2 + 20 * 3600e3);
  assert.strictEqual((await s.close(SUPER)).body.openItems.approvedNotRefunded.count, 0);
});

test('a branch manager sees only their own cinema; another cinema by name is refused; a head manager and the Superadmin see all with the branch rows', async (t) => {
  const s = await setup(t);
  const m1 = await s.close(MGR1, `?date=${D1}`);
  assert.deepStrictEqual([m1.body.grossCents, m1.body.voidCents, m1.body.netCents, 'byCinema' in m1.body], [3500, 0, 3500, false]);
  assert.deepStrictEqual([m1.body.openItems.pending.count, m1.body.openItems.approvedNotRefunded.count], [1, 1]);
  assert.strictEqual((await s.close(MGR1, `?date=${D1}&cinemaId=1`)).status, 200);
  assert.deepStrictEqual([(await s.close(MGR1, `?date=${D1}&cinemaId=2`)).status, (await s.close(MGR1, `?date=${D1}&cinemaId=2`)).body.code], [403, 'OTHER_CINEMA']);
  const m2 = (await s.close(MGR2, `?date=${D1}`)).body;
  assert.deepStrictEqual([m2.grossCents, m2.voidCents, m2.netCents, m2.openItems.pending.count, m2.openItems.approvedNotRefunded.count], [4000, 4000, 0, 0, 0], 'the other cinema: its own totals and none of the first cinema\'s open items');
  for (const who of [HEAD, SUPER]) {
    const all = (await s.close(who, `?date=${D1}`)).body;
    assert.deepStrictEqual([all.grossCents, all.byCinema.length], [7500, 2], `user ${who}`);
    const one = (await s.close(who, `?date=${D1}&cinemaId=2`)).body;
    assert.deepStrictEqual([one.grossCents, 'byCinema' in one], [4000, false], 'filtered to one cinema: that cinema only');
  }
});

test('cashiers, ticket staff, customers and signed-out visitors get nothing', async (t) => {
  const s = await setup(t);
  for (const who of [A, TICKET, CUST]) assert.strictEqual((await s.close(who)).status, 403, `user ${who}`);
  assert.strictEqual((await s.close(null)).status, 401);
});

test('an empty day answers with zeros, every cinema listed; asking changes nothing and the answer has no reasons or customer data', async (t) => {
  const s = await setup(t);
  const before = ['pos_sales', 'pos_voids', 'pos_void_requests', 'audit_log', 'pos_receipt_counters'].map(n);
  const e = await s.close(SUPER, '?date=2030-05-01');
  assert.deepStrictEqual([e.body.salesCount, e.body.grossCents, e.body.voidCents, e.body.netCents, e.body.byDay.length], [0, 0, 0, 0, 0]);
  assert.deepStrictEqual(e.body.byCinema.map((c) => [c.name, c.netCents]), [['Aeon', 0], ['Chip Mong', 0]]);
  const text = JSON.stringify((await s.close(SUPER, `?date=${D1}`)).body);
  assert.ok(!/Customer returned|"reason"|"note"|password|token|@/i.test(text), text.slice(0, 300));
  assert.deepStrictEqual(['pos_sales', 'pos_voids', 'pos_void_requests', 'audit_log', 'pos_receipt_counters'].map(n), before, 'read-only: no row written anywhere');
});
