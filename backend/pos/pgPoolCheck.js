// Duplicate-sale and closure-race check against a REAL Postgres connection pool. Not part of `npm test`, and not run yet.
//
// It WRITES sales (they can never be deleted: pos_sales is append-only) and briefly changes the status of one branch,
// so run it only on an isolated, disposable test database (for example a Neon branch made for this check), never on
// the shared TEST data and never on production. It refuses to start without the flag below.
//
//   DATABASE_URL=<isolated database> JWT_SECRET=<anything> POS_CHECK_USER_ID=<a POS_STAFF id> \
//     [POS_CHECK_USER_ID_2=<a second POS_STAFF id>] \
//     node pos/pgPoolCheck.js --isolated-test-database
//
// The POS migration must already be applied there, and the cashier's cinema needs an ACTIVE, active branch.
process.env.USE_POSTGRES = 'true';
if (!process.argv.includes('--isolated-test-database')) {
  console.error('Refusing to run: pass --isolated-test-database to confirm this is a disposable database.');
  process.exit(2);
}
const crypto = require('crypto');
const express = require('express');

(async () => {
  const adapter = require('../db/postgres-adapter');
  await adapter.initPool();
  const pg = adapter.makeDb();
  require.cache[require.resolve('../db')] = { exports: { getDb: () => pg, USE_POSTGRES: true } };
  process.env.POS_SELL_LIMIT_PER_MIN = '100000';
  const { sign } = require('../config/auth');
  const router = require('../routes/pos');

  const app = express();
  app.use(express.json());
  app.use('/pos', router);
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  const base = `http://127.0.0.1:${server.address().port}/pos`;
  const u1 = Number(process.env.POS_CHECK_USER_ID);
  const u2 = Number(process.env.POS_CHECK_USER_ID_2) || null;
  const post = async (uid, body) => {
    const res = await fetch(`${base}/sales`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${sign({ user_id: uid, username: 'x', role: 'POS_STAFF' })}` }, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  };
  const menu = await (await fetch(`${base}/menu`, { headers: { Authorization: `Bearer ${sign({ user_id: u1, username: 'x', role: 'POS_STAFF' })}` } })).json();
  const item = menu.items[0];
  const order = (txn) => ({ clientTxnId: txn || crypto.randomUUID(), items: [{ itemId: item.id, qty: 1 }], tenderedCents: item.priceCents + 500 });

  let failed = 0;
  const check = (name, ok, detail) => { if (!ok) failed++; console.log(ok ? 'ok  ' : 'FAIL', name, ok ? '' : JSON.stringify(detail)); };
  const salesNow = async () => Number((await pg.prepare('SELECT COUNT(*) AS n FROM pos_sales').get()).n);
  const before = await salesNow();

  // 1. Twenty simultaneous copies of one transaction: exactly one sale.
  const same = order();
  const r1 = await Promise.all(Array.from({ length: 20 }, () => post(u1, same)));
  check('20 concurrent identical submissions: one 201, nineteen duplicates', r1.filter((r) => r.status === 201).length === 1 && r1.filter((r) => r.status === 200 && r.body.duplicate).length === 19, r1.map((r) => r.status));
  check('...all point at one sale', new Set(r1.map((r) => r.body.sale && r.body.sale.saleId)).size === 1);

  // 2. Twenty simultaneous different sales: unique, gapless receipt numbers.
  const r2 = await Promise.all(Array.from({ length: 20 }, () => post(u1, order())));
  const nos = r2.map((r) => r.body.sale && r.body.sale.receiptNo).sort();
  const seq = nos.map((n) => Number(n.slice(-4)));
  check('20 concurrent different sales: all 201', r2.every((r) => r.status === 201), r2.map((r) => r.status));
  check('...receipt numbers unique and consecutive', new Set(nos).size === 20 && seq.every((n, i) => i === 0 || n === seq[i - 1] + 1), nos);

  // 3. Same transaction id from two cashiers: two sales.
  if (u2) {
    const shared = order();
    const r3 = await Promise.all([post(u1, shared), post(u2, shared), post(u1, shared), post(u2, shared)]);
    check('same id from two cashiers: two sales, two duplicates', r3.filter((r) => r.status === 201).length === 2 && r3.filter((r) => r.body.duplicate).length === 2, r3.map((r) => r.status));
  }

  // 4. The same id with a different order while racing: one wins, the other is refused (409) or sees the winner.
  const clash = crypto.randomUUID();
  const r4 = await Promise.all([post(u1, order(clash)), post(u1, { ...order(clash), tenderedCents: item.priceCents + 900 })]);
  check('racing same id, different orders: one 201 and one 409', r4.map((r) => r.status).sort().join() === '201,409', r4.map((r) => r.status));

  const expected = 1 + 20 + (u2 ? 2 : 0) + 1;
  check(`sales written: ${expected}`, (await salesNow()) - before === expected, { before, after: await salesNow() });

  // 5. Closure race, made deterministic: a closure is written but not yet committed when a sale arrives.
  //    The sale's first check (no lock) still sees ACTIVE; the in-transaction check must wait for the closure and then refuse.
  const cinema = Number((await pg.prepare('SELECT cinema_id FROM users WHERE user_id = ?').get(u1)).cinema_id);
  const original = await pg.prepare('SELECT branch_id, status FROM branches WHERE cinema_id = ? ORDER BY branch_id LIMIT 1').get(cinema);
  const client = await adapter.pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("UPDATE branches SET status = 'TEMPORARILY_CLOSED' WHERE branch_id = $1", [original.branch_id]);
    let settled = false;
    const sale = post(u1, order()).then((r) => { settled = true; return r; });
    await new Promise((r) => setTimeout(r, 1500));
    check('a sale arriving during an uncommitted closure waits', settled === false);
    await client.query('COMMIT');
    const r5 = await sale;
    check('...and is refused once the closure commits (409 BRANCH_TEMP_CLOSED)', r5.status === 409 && r5.body.code === 'BRANCH_TEMP_CLOSED', r5);
  } finally {
    await client.query('ROLLBACK').catch(() => {});
    client.release();
    await pg.prepare('UPDATE branches SET status = ? WHERE branch_id = ?').run(original.status, original.branch_id);
    console.log(`branch ${original.branch_id} restored to ${original.status}`);
  }

  server.close();
  console.log(failed ? `\n${failed} check(s) FAILED` : '\nall checks passed');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
