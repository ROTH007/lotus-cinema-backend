// POS routes over the real SQLite schema (pos/schema.js) and the real router. No network, no .env.
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const express = require('express');

process.env.JWT_SECRET ||= 'test-only-secret';
process.env.POS_SELL_LIMIT_PER_MIN = '100000';
let db;
require.cache[require.resolve('../db')] = { exports: { getDb: () => db } };
const { sign } = require('../config/auth');
const { todayPhnomPenh } = require('../utils/pricing');
const posRouter = require('./pos');

const A = 1, B = 2, C = 3, MGR1 = 4, HEAD = 5, SUPER = 6, CUST = 7, NOCINEMA = 8, TICKET = 9;
const ROLE = { [A]: 'POS_STAFF', [B]: 'POS_STAFF', [C]: 'POS_STAFF', [MGR1]: 'MANAGER', [HEAD]: 'MANAGER', [SUPER]: 'SUPERADMIN', [CUST]: 'CUSTOMER', [NOCINEMA]: 'POS_STAFF', [TICKET]: 'TICKET_STAFF' };
const uuid = () => crypto.randomUUID();

const { freshDb } = require('./posTestKit');

async function setup(t, hook) {
  db = freshDb(hook);
  const app = express();
  app.use(express.json());
  app.use('/pos', posRouter);
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}/pos`;
  // `claim` is the role written in the token; the server must ignore it.
  const call = async (who, method, path, body, claim = ROLE[who]) => {
    const res = await fetch(base + path, {
      method,
      headers: { 'Content-Type': 'application/json', ...(who ? { Authorization: `Bearer ${sign({ user_id: who, username: 'x', role: claim })}` } : {}) },
      body: body && JSON.stringify(body),
    });
    return { status: res.status, body: await res.json().catch(() => null) };
  };
  return { call, raw: db.raw };
}

const order = (over = {}) => ({ clientTxnId: uuid(), items: [{ itemId: 1, qty: 2 }, { itemId: 2, qty: 1 }], tenderedCents: 1500, ...over });
const count = (raw, table) => raw.prepare(`SELECT COUNT(*) n FROM ${table}`).get().n;

test('a sale: prices, change and receipt come from the server', async (t) => {
  const { call, raw } = await setup(t);
  // 2 x 4.50 + 1 x 2.25 = 11.25; the body's own price and cinema are ignored
  const r = await call(A, 'POST', '/sales', order({ cinemaId: 2, items: [{ itemId: 1, qty: 2, price: 0.01 }, { itemId: 2, qty: 1, unitCents: 1 }] }));
  assert.strictEqual(r.status, 201);
  const s = r.body.sale;
  assert.strictEqual(s.totalCents, 1125);
  assert.strictEqual(s.changeCents, 375);
  assert.strictEqual(s.cinemaId, 1);
  assert.strictEqual(s.receiptNo, `C1-${todayPhnomPenh().replace(/-/g, '')}-0001`);
  assert.strictEqual(s.branchName, 'Aeon Mall');
  assert.strictEqual(s.cashier, 'Sok Dara'); // the full name, as the till header shows it
  assert.deepStrictEqual(s.items.map((i) => [i.name, i.unitCents, i.quantity, i.lineCents]), [['Popcorn', 450, 2, 900], ['Cola', 225, 1, 225]]);
  const second = await call(A, 'POST', '/sales', order());
  assert.match(second.body.sale.receiptNo, /-0002$/);
  assert.strictEqual(count(raw, 'audit_log'), 2);
  assert.strictEqual(raw.prepare("SELECT COUNT(*) n FROM audit_log WHERE action = 'POS_SALE_CREATED'").get().n, 2);
});

test('whole cents only: 7.99 x 3 is 2397, not a float', async (t) => {
  const { call } = await setup(t);
  const r = await call(A, 'POST', '/sales', order({ items: [{ itemId: 3, qty: 3 }], tenderedCents: 2397 }));
  assert.strictEqual(r.body.sale.totalCents, 2397);
  assert.strictEqual(r.body.sale.changeCents, 0);
});

test('refusals: not enough cash, unknown or unavailable items, nothing is written', async (t) => {
  const { call, raw } = await setup(t);
  const cash = await call(A, 'POST', '/sales', order({ tenderedCents: 1124 }));
  assert.deepStrictEqual([cash.status, cash.body.code, cash.body.totalCents], [422, 'INSUFFICIENT_CASH', 1125]);
  const gone = await call(A, 'POST', '/sales', order({ items: [{ itemId: 4, qty: 1 }, { itemId: 99, qty: 1 }, { itemId: 1, qty: 1 }] }));
  assert.deepStrictEqual([gone.status, gone.body.code, gone.body.itemIds], [422, 'ITEM_UNAVAILABLE', [4, 99]]);
  assert.strictEqual(count(raw, 'pos_sales'), 0);
  assert.strictEqual(count(raw, 'pos_receipt_counters'), 0);
  assert.strictEqual(raw.prepare("SELECT severity FROM audit_log WHERE action = 'POS_SALE_REJECTED'").get().severity, 'WARN');
});

test('bad requests are 400', async (t) => {
  const { call } = await setup(t);
  const cases = [
    order({ clientTxnId: 'not-a-uuid' }),
    order({ items: [] }),
    order({ items: [{ itemId: 1, qty: 0 }] }),
    order({ items: [{ itemId: 1, qty: 100 }] }),
    order({ items: [{ itemId: 1, qty: 1.5 }] }),
    order({ items: [{ itemId: '1', qty: 1 }] }),
    order({ items: [{ itemId: 1, qty: 1 }, { itemId: 1, qty: 2 }] }),
    order({ tenderedCents: 10.5 }),
    order({ tenderedCents: '1500' }),
    order({ tenderedCents: -1 }),
    order({ items: Array.from({ length: 31 }, (_, i) => ({ itemId: i + 1, qty: 1 })) }),
  ];
  for (const c of cases) assert.strictEqual((await call(A, 'POST', '/sales', c)).status, 400, JSON.stringify(c).slice(0, 80));
});

test('the same transaction id: same order returns the first sale, a different order is refused', async (t) => {
  const { call, raw } = await setup(t);
  const o = order();
  const first = await call(A, 'POST', '/sales', o);
  const again = await call(A, 'POST', '/sales', { ...o, items: [...o.items].reverse() }); // line order does not matter
  assert.deepStrictEqual([first.status, again.status, again.body.duplicate], [201, 200, true]);
  assert.strictEqual(again.body.sale.saleId, first.body.sale.saleId);
  for (const other of [{ items: [{ itemId: 1, qty: 3 }] }, { tenderedCents: 2000 }, { items: [{ itemId: 3, qty: 2 }, { itemId: 2, qty: 1 }] }]) {
    const r = await call(A, 'POST', '/sales', { ...o, ...other });
    assert.deepStrictEqual([r.status, r.body.code], [409, 'TXN_ID_REUSED']);
  }
  assert.strictEqual(count(raw, 'pos_sales'), 1);
  assert.strictEqual(raw.prepare("SELECT COUNT(*) n FROM audit_log WHERE action = 'POS_TXN_ID_REUSED'").get().n, 3);
  // another cashier may use the same id for their own sale
  assert.strictEqual((await call(B, 'POST', '/sales', o)).status, 201);
});

test('concurrent submissions of one transaction make exactly one sale', async (t) => {
  const { call, raw } = await setup(t);
  const o = order();
  const rs = await Promise.all(Array.from({ length: 8 }, () => call(A, 'POST', '/sales', o)));
  assert.deepStrictEqual(rs.map((r) => r.status).sort(), [200, 200, 200, 200, 200, 200, 200, 201]);
  assert.strictEqual(new Set(rs.map((r) => r.body.sale.saleId)).size, 1);
  assert.strictEqual(count(raw, 'pos_sales'), 1);
  assert.strictEqual(raw.prepare('SELECT last_no FROM pos_receipt_counters').get().last_no, 1);
});

test('the lost race: the database refuses the second insert and the loser gets the winner, with no gap in receipt numbers', async (t) => {
  // The loser read "no sale yet" before the winner committed. Simulate that stale read once.
  const { call, raw } = await setup(t);
  const o = order();
  assert.strictEqual((await call(A, 'POST', '/sales', o)).status, 201);
  // Replace the lookup with one that misses once, by hiding the row for that single read.
  const real = db.prepare.bind(db);
  let hid = false;
  db.prepare = (sql) => {
    const st = real(sql);
    if (!hid && /WHERE s\.cashier_id = \? AND s\.client_txn_id = \?/.test(sql)) {
      hid = true;
      return { ...st, get: async () => undefined };
    }
    return st;
  };
  const r = await call(A, 'POST', '/sales', o);
  assert.deepStrictEqual([r.status, r.body.duplicate], [200, true]);
  assert.strictEqual(count(raw, 'pos_sales'), 1);
  assert.strictEqual(raw.prepare('SELECT last_no FROM pos_receipt_counters').get().last_no, 1); // the loser's counter bump rolled back
  assert.strictEqual(count(raw, 'audit_log'), 1);
  const next = await call(A, 'POST', '/sales', order());
  assert.match(next.body.sale.receiptNo, /-0002$/);
});

test('atomic: if the audit row cannot be written, no sale, no lines and no receipt number remain', async (t) => {
  const { call, raw } = await setup(t);
  raw.exec('DROP TABLE audit_log');
  const r = await call(A, 'POST', '/sales', order());
  assert.strictEqual(r.status, 500);
  assert.deepStrictEqual([count(raw, 'pos_sales'), count(raw, 'pos_sale_items'), count(raw, 'pos_receipt_counters')], [0, 0, 0]);
});

test('receipts keep the name and price as sold when the catalogue changes later', async (t) => {
  const { call, raw } = await setup(t);
  const sale = (await call(A, 'POST', '/sales', order())).body.sale;
  raw.exec("UPDATE concessions SET name = 'Renamed', price = 99, available = 0 WHERE item_id = 1");
  const r = await call(A, 'GET', `/sales/${sale.saleId}`);
  assert.deepStrictEqual(r.body.sale.items[0], { itemId: 1, name: 'Popcorn', nameKm: 'ពោត', size: 'L', unitCents: 450, quantity: 2, lineCents: 900 });
  assert.strictEqual(r.body.sale.totalCents, 1125);
});

test('a closed, inactive or switched-off branch takes no new sale, but an old one can still be replayed', async (t) => {
  const { call, raw } = await setup(t);
  const o = order();
  assert.strictEqual((await call(A, 'POST', '/sales', o)).status, 201);
  const cases = [
    ["status = 'TEMPORARILY_CLOSED'", 'BRANCH_TEMP_CLOSED'],
    ["status = 'INACTIVE'", 'BRANCH_INACTIVE'],
    ['is_active = 0, status = \'ACTIVE\'', 'BRANCH_INACTIVE'],
  ];
  for (const [set, code] of cases) {
    raw.exec(`UPDATE branches SET ${set} WHERE branch_id = 1`);
    const r = await call(A, 'POST', '/sales', order());
    assert.deepStrictEqual([r.status, r.body.code], [409, code]);
    assert.strictEqual((await call(A, 'GET', '/menu')).body.canSell, false);
    assert.strictEqual((await call(A, 'POST', '/sales', o)).body.duplicate, true); // replay of the sale made while open
    raw.exec("UPDATE branches SET is_active = 1, status = 'ACTIVE' WHERE branch_id = 1");
  }
  assert.strictEqual(count(raw, 'pos_sales'), 1);
  assert.strictEqual((await call(A, 'POST', '/sales', order())).status, 201); // and it sells again once reopened
  assert.strictEqual((await call(C, 'POST', '/sales', order())).status, 201); // other cinema was never closed
});

test('role and cinema come from the database, not the token', async (t) => {
  const { call, raw } = await setup(t);
  assert.strictEqual((await call(null, 'POST', '/sales', order())).status, 401);
  for (const who of [CUST, TICKET, MGR1, HEAD, SUPER]) assert.strictEqual((await call(who, 'POST', '/sales', order())).status, 403, `role of user ${who}`);
  const none = await call(NOCINEMA, 'POST', '/sales', order());
  assert.deepStrictEqual([none.status, none.body.code], [403, 'NO_CINEMA']);
  // token claims POS_STAFF, database says CUSTOMER
  assert.strictEqual((await call(CUST, 'POST', '/sales', order(), 'POS_STAFF')).status, 403);
  // token claims CUSTOMER, database says POS_STAFF
  assert.strictEqual((await call(A, 'POST', '/sales', order(), 'CUSTOMER')).status, 201);
  // demoted after login: the very next request is refused
  raw.exec("UPDATE users SET role = 'CUSTOMER', cinema_id = NULL WHERE user_id = 1");
  assert.strictEqual((await call(A, 'POST', '/sales', order())).status, 403);
  // moved to another cinema after login: the sale lands in the new cinema
  raw.exec("UPDATE users SET role = 'POS_STAFF', cinema_id = 2 WHERE user_id = 1");
  assert.strictEqual((await call(A, 'POST', '/sales', order())).body.sale.cinemaId, 2);
  // a vanished account
  raw.exec('DELETE FROM users WHERE user_id = 2');
  assert.strictEqual((await call(B, 'POST', '/sales', order())).status, 401);
});

test('a database error while checking access denies (503), it never lets the request through', async (t) => {
  const { call } = await setup(t, async (sql) => {
    if (/FROM users WHERE user_id/.test(sql)) throw new Error('db down');
  });
  assert.strictEqual((await call(A, 'POST', '/sales', order())).status, 503);
});

test('history: a cashier sees only their own sales, a branch manager their cinema, a head manager everything', async (t) => {
  const { call } = await setup(t);
  const a = (await call(A, 'POST', '/sales', order())).body.sale;
  const b = (await call(B, 'POST', '/sales', order())).body.sale;
  const c = (await call(C, 'POST', '/sales', order())).body.sale;
  const ids = async (who, q = '') => (await call(who, 'GET', `/sales${q}`)).body.sales.map((s) => s.saleId).sort();
  assert.deepStrictEqual(await ids(A), [a.saleId]);
  assert.strictEqual((await call(A, 'GET', '/sales?cinemaId=2')).status, 403); // a cashier cannot name another cinema
  assert.deepStrictEqual(await ids(MGR1), [a.saleId, b.saleId]);
  assert.deepStrictEqual(await ids(HEAD), [a.saleId, b.saleId, c.saleId]);
  assert.deepStrictEqual(await ids(HEAD, '?cinemaId=2'), [c.saleId]);
  assert.deepStrictEqual(await ids(SUPER), [a.saleId, b.saleId, c.saleId]);
  assert.strictEqual((await call(MGR1, 'GET', '/sales?cinemaId=2')).status, 403);
  assert.strictEqual((await call(CUST, 'GET', '/sales')).status, 403);
  // by id: out of scope looks like a missing sale
  assert.strictEqual((await call(A, 'GET', `/sales/${b.saleId}`)).status, 404);
  assert.strictEqual((await call(A, 'GET', `/sales/${c.saleId}`)).status, 404);
  assert.strictEqual((await call(MGR1, 'GET', `/sales/${c.saleId}`)).status, 404);
  assert.strictEqual((await call(MGR1, 'GET', `/sales/${b.saleId}`)).status, 200);
  assert.strictEqual((await call(SUPER, 'GET', `/sales/${c.saleId}`)).status, 200);
  assert.strictEqual((await call(A, 'GET', '/sales/abc')).status, 404);
});

test('history filters: day range, receipt search, paging, bad dates', async (t) => {
  const { call, raw } = await setup(t);
  for (let i = 0; i < 3; i++) await call(A, 'POST', '/sales', order());
  raw.exec("DROP TRIGGER pos_sales_no_update; UPDATE pos_sales SET sale_day = '2020-01-01' WHERE sale_id = 1");
  assert.strictEqual((await call(HEAD, 'GET', '/sales?from=2021-01-01')).body.total, 2);
  assert.strictEqual((await call(HEAD, 'GET', '/sales?to=2020-12-31')).body.total, 1);
  assert.strictEqual((await call(HEAD, 'GET', '/sales?q=-0003')).body.total, 1);
  const page = await call(HEAD, 'GET', '/sales?limit=2&offset=2');
  assert.deepStrictEqual([page.body.total, page.body.sales.length], [3, 1]);
  assert.strictEqual((await call(HEAD, 'GET', '/sales?from=yesterday')).status, 400);
});

test('reports: managers by scope, superadmin everything, POS_STAFF none; voided sales never count', async (t) => {
  const { call, raw } = await setup(t);
  await call(A, 'POST', '/sales', order()); // 1125
  await call(B, 'POST', '/sales', order({ items: [{ itemId: 3, qty: 1 }], tenderedCents: 800 })); // 799
  await call(C, 'POST', '/sales', order()); // 1125, other cinema
  const m = (await call(MGR1, 'GET', '/reports/summary')).body;
  assert.deepStrictEqual([m.salesCount, m.totalCents], [2, 1924]);
  assert.deepStrictEqual(m.byCashier.map((x) => [x.username, x.totalCents]), [['cashA', 1125], ['cashB', 799]]);
  assert.deepStrictEqual(m.byItem.map((x) => [x.name, x.quantity, x.totalCents]), [['Popcorn', 2, 900], ['Combo', 1, 799], ['Cola', 1, 225]]);
  assert.strictEqual(m.byDay.length, 1);
  assert.strictEqual((await call(HEAD, 'GET', '/reports/summary')).body.totalCents, 3049);
  assert.strictEqual((await call(SUPER, 'GET', '/reports/summary?cinemaId=2')).body.totalCents, 1125);
  assert.strictEqual((await call(MGR1, 'GET', '/reports/summary?cinemaId=2')).status, 403);
  assert.strictEqual((await call(A, 'GET', '/reports/summary')).status, 403);
  raw.exec("DROP TRIGGER pos_sales_no_update; UPDATE pos_sales SET status = 'VOIDED' WHERE sale_id = 1");
  assert.strictEqual((await call(MGR1, 'GET', '/reports/summary')).body.totalCents, 799);
});

test('menu: prices in cents, only available items, who may open it', async (t) => {
  const { call } = await setup(t);
  const m = (await call(A, 'GET', '/menu')).body;
  assert.deepStrictEqual(m.items.map((i) => [i.id, i.priceCents]).sort(), [[1, 450], [2, 225], [3, 799]]);
  assert.deepStrictEqual([m.cinemaId, m.canSell], [1, true]);
  assert.strictEqual((await call(SUPER, 'GET', '/menu')).body.canSell, false); // only a till sells
  assert.strictEqual((await call(CUST, 'GET', '/menu')).status, 403);
});

test('menu: the header facts come from the database: cashier name and cinema', async (t) => {
  const { call, raw } = await setup(t);
  let m = (await call(A, 'GET', '/menu')).body;
  assert.deepStrictEqual([m.cashier.name, m.branch.name], ['Sok Dara', 'Aeon Mall']); // full name wins
  m = (await call(B, 'GET', '/menu')).body;
  assert.strictEqual(m.cashier.name, 'cashB'); // no full name: the username
  assert.strictEqual((await call(C, 'GET', '/menu')).body.branch.name, 'Chip Mong');
  raw.exec('DELETE FROM branches WHERE cinema_id = 1'); // no branch row: the cinema's own name
  assert.strictEqual((await call(A, 'GET', '/menu')).body.branch.name, 'Aeon');
  assert.strictEqual((await call(HEAD, 'GET', '/menu')).body.branch, null); // a head manager has no single cinema
});

test('the database itself refuses edits, deletes and wrong money', async (t) => {
  const { call, raw } = await setup(t);
  await call(A, 'POST', '/sales', order());
  assert.throws(() => raw.exec('UPDATE pos_sales SET total_cents = 1'), /append-only/);
  assert.throws(() => raw.exec('DELETE FROM pos_sales'), /append-only/);
  assert.throws(() => raw.exec('UPDATE pos_sale_items SET quantity = 9'), /append-only/);
  assert.throws(() => raw.exec('DELETE FROM pos_sale_items'), /append-only/);
  const row = (over) => ({ receipt_no: 'X', cinema_id: 1, cashier_id: 1, client_txn_id: 'x', request_hash: 'h', sale_day: '2026-01-01', total_cents: 100, tendered_cents: 200, change_cents: 100, created_at: 'x', ...over });
  const ins = (r) => raw.prepare(`INSERT INTO pos_sales (${Object.keys(r).join(',')}) VALUES (${Object.keys(r).map(() => '?').join(',')})`).run(...Object.values(r));
  assert.throws(() => ins(row({ change_cents: 99 })), /CHECK/); // change must be tendered - total
  assert.throws(() => ins(row({ tendered_cents: 50, change_cents: 0 })), /CHECK/);
  assert.throws(() => ins(row({ receipt_no: 'Y', client_txn_id: 'y', currency: 'KHR' })), /CHECK/);
  assert.throws(() => ins(row({ receipt_no: 'Z', client_txn_id: 'z', payment_method: 'CARD' })), /CHECK/);
});

test('a closure that lands after the first check but before the sale commits is honoured, and nothing is written', async (t) => {
  for (const [set, code] of [["status = 'TEMPORARILY_CLOSED'", 'BRANCH_TEMP_CLOSED'], ['is_active = 0', 'BRANCH_INACTIVE']]) {
    const { call, raw } = await setup(t);
    const real = db.transaction.bind(db);
    // the closure is approved right after the sale's transaction begins
    db.transaction = (fn) => real(async (...a) => { raw.exec(`UPDATE branches SET ${set} WHERE branch_id = 1`); return fn(...a); });
    const o = order();
    const r = await call(A, 'POST', '/sales', o);
    assert.deepStrictEqual([r.status, r.body.code], [409, code]);
    assert.deepStrictEqual([count(raw, 'pos_sales'), count(raw, 'pos_sale_items'), count(raw, 'pos_receipt_counters'), count(raw, 'audit_log')], [0, 0, 0, 0]);
    db.transaction = real;
    raw.exec("UPDATE branches SET is_active = 1, status = 'ACTIVE' WHERE branch_id = 1");
    assert.strictEqual((await call(A, 'POST', '/sales', o)).status, 201); // the refused attempt left the transaction id free
  }
});

test('a database without branches.status (the SQLite demo) still closes on is_active', async (t) => {
  const { call, raw } = await setup(t);
  raw.exec(`DROP TABLE branches; CREATE TABLE branches (branch_id INTEGER PRIMARY KEY, name TEXT, name_km TEXT, address TEXT, address_km TEXT,
    map_url TEXT, cinema_id INTEGER, is_active INTEGER DEFAULT 1, sort_order INTEGER DEFAULT 0);
    INSERT INTO branches (branch_id, name, cinema_id) VALUES (1,'Aeon Mall',1);`);
  assert.strictEqual((await call(A, 'POST', '/sales', order())).status, 201);
  raw.exec('UPDATE branches SET is_active = 0 WHERE branch_id = 1');
  const r = await call(A, 'POST', '/sales', order());
  assert.deepStrictEqual([r.status, r.body.code], [409, 'BRANCH_INACTIVE']);
  raw.exec('DROP TABLE branches'); // no branches table at all: the cinema is open
  assert.strictEqual((await call(A, 'POST', '/sales', order())).status, 201);
});
