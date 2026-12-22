// Void races against a REAL Postgres connection pool. Not part of `npm test`, and NOT RUN YET.
//
// It WRITES sales, void requests and voids (they can never be deleted: the tables are append-only), so run it only on an
// isolated, disposable test database (for example a Neon branch made for this check), never on the shared TEST data and
// never on production. It refuses to start without the flag below.
//
//   DATABASE_URL=<isolated database> JWT_SECRET=<anything> \
//     POS_CHECK_USER_ID=<POS_STAFF A> POS_CHECK_USER_ID_2=<POS_STAFF B, same cinema> \
//     POS_CHECK_MANAGER_ID=<MANAGER of that cinema, or a head manager> POS_CHECK_MANAGER_ID_2=<another MANAGER or SUPERADMIN> \
//     node pos/pgVoidPoolCheck.js --isolated-test-database
//
// The POS migrations (3A and 3C) must already be applied there, and the cashiers' cinema needs an ACTIVE branch.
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
  process.env.POS_VOID_LIMIT_PER_MIN = '100000';
  const { sign } = require('../config/auth');
  const app = express();
  app.use(express.json());
  app.use('/pos', [require('../routes/pos'), require('../routes/posVoid')]);
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  const base = `http://127.0.0.1:${server.address().port}/pos`;
  const ids = ['POS_CHECK_USER_ID', 'POS_CHECK_USER_ID_2', 'POS_CHECK_MANAGER_ID', 'POS_CHECK_MANAGER_ID_2'].map((k) => Number(process.env[k]));
  if (ids.some((n) => !Number.isInteger(n) || n <= 0)) throw new Error('Set the four POS_CHECK_* ids (see the header).');
  const [A, B, M1, M2] = ids;
  const roleOf = async (id) => (await pg.prepare('SELECT role FROM users WHERE user_id = ?').get(id)).role;
  const roles = { [A]: await roleOf(A), [B]: await roleOf(B), [M1]: await roleOf(M1), [M2]: await roleOf(M2) };
  const call = async (who, method, path, body) => {
    const res = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${sign({ user_id: who, username: 'x', role: roles[who] })}` }, body: body && JSON.stringify(body) });
    return { status: res.status, body: await res.json().catch(() => null) };
  };
  const menu = (await call(A, 'GET', '/menu')).body;
  const item = menu.items[0];
  const mkSale = async (who) => (await call(who, 'POST', '/sales', { clientTxnId: crypto.randomUUID(), items: [{ itemId: item.id, qty: 1 }], tenderedCents: item.priceCents + 100 })).body.sale;
  const REASON = 'Pool check: customer returned the item';
  const ask = (who, saleId) => call(who, 'POST', `/sales/${saleId}/void-requests`, { reason: REASON });
  const approve = (who, id) => call(who, 'POST', `/void-requests/${id}/approve`, {});
  const complete = (who, id) => call(who, 'POST', `/void-requests/${id}/complete`);
  const revoke = (who, id) => call(who, 'POST', `/void-requests/${id}/revoke`, {});
  const n = async (sql, ...p) => Number((await pg.prepare(sql).get(...p)).n);

  let failed = 0;
  const check = (name, ok, detail) => { if (!ok) failed++; console.log(ok ? 'ok  ' : 'FAIL', name, ok ? '' : JSON.stringify(detail)); };

  // 1. Twelve simultaneous requests for one sale: exactly one request.
  const s1 = await mkSale(A);
  const asks = await Promise.all(Array.from({ length: 12 }, () => ask(A, s1.saleId)));
  check('12 concurrent requests: one 201, eleven 409', asks.filter((r) => r.status === 201).length === 1 && asks.filter((r) => r.status === 409).length === 11, asks.map((r) => r.status));
  const rid = asks.find((r) => r.status === 201).body.request.id;
  check('...one open request row', (await n("SELECT COUNT(*) AS n FROM pos_void_requests WHERE sale_id = ? AND status IN ('PENDING','APPROVED')", s1.saleId)) === 1);

  // 2. Twelve simultaneous approvals (two managers): exactly one.
  const apps = await Promise.all(Array.from({ length: 12 }, (_, i) => approve(i % 2 ? M1 : M2, rid)));
  check('12 concurrent approvals: one 200, eleven 409', apps.filter((r) => r.status === 200).length === 1 && apps.filter((r) => r.status === 409).length === 11, apps.map((r) => r.status));

  // 3. Twelve simultaneous refund confirmations: one void, eleven replays of it.
  const dones = await Promise.all(Array.from({ length: 12 }, () => complete(A, rid)));
  check('12 concurrent confirmations: one 201, eleven 200 replays', dones.filter((r) => r.status === 201).length === 1 && dones.filter((r) => r.status === 200 && r.body.duplicate).length === 11, dones.map((r) => r.status));
  check('...one void, one counter step, request COMPLETED, sale VOIDED',
    (await n('SELECT COUNT(*) AS n FROM pos_voids WHERE sale_id = ?', s1.saleId)) === 1 &&
    (await n("SELECT COUNT(*) AS n FROM pos_void_requests WHERE request_id = ? AND status = 'COMPLETED'", rid)) === 1 &&
    (await n("SELECT COUNT(*) AS n FROM pos_sales WHERE sale_id = ? AND status = 'VOIDED'", s1.saleId)) === 1);
  check('...and one completion audit row', (await n("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'POS_VOID_COMPLETED' AND entity_id = ?", dones.find((r) => r.status === 201).body.voidId)) === 1);

  // 4. Revoke and confirm at the very same moment, many times over: never both, never neither-and-a-void, no gap in numbers.
  let both = 0, voided = 0, revoked = 0;
  for (let i = 0; i < 12; i++) {
    const s = await mkSale(B);
    const r = (await ask(B, s.saleId)).body.request;
    await approve(M1, r.id);
    const [c, v] = await Promise.all([complete(B, r.id), revoke(M2, r.id)]);
    const status = (await pg.prepare('SELECT status FROM pos_void_requests WHERE request_id = ?').get(r.id)).status;
    const hasVoid = (await n('SELECT COUNT(*) AS n FROM pos_voids WHERE request_id = ?', r.id)) === 1;
    if (status === 'COMPLETED' && hasVoid && c.status === 201 && v.status === 409) voided++;
    else if (status === 'REVOKED' && !hasVoid && c.status === 409 && v.status === 200) revoked++;
    else both++;
  }
  check('12 confirm-vs-revoke races: every one has exactly one winner and a consistent database', both === 0, { voided, revoked, inconsistent: both });

  // 5. Distinct confirmations at once: consecutive void numbers, none skipped or repeated.
  const reqs = [];
  for (let i = 0; i < 10; i++) {
    const s = await mkSale(i % 2 ? A : B);
    const who = i % 2 ? A : B;
    const r = (await ask(who, s.saleId)).body.request;
    await approve(M1, r.id);
    reqs.push([who, r.id]);
  }
  const results = await Promise.all(reqs.map(([who, id]) => complete(who, id)));
  const nos = results.map((r) => r.body && r.body.void && r.body.void.voidReceiptNo).filter(Boolean).sort();
  const seq = nos.map((x) => Number(x.slice(-4)));
  check('10 concurrent confirmations: all 201, unique numbers', results.every((r) => r.status === 201) && new Set(nos).size === 10, results.map((r) => r.status));
  check('...consecutive with no gap', seq.every((x, i) => i === 0 || x === seq[i - 1] + 1), nos);

  // 6. The report reconciles, and no completed void is missing its sale mark.
  const rep = (await call(M1, 'GET', '/reports/summary')).body;
  check('report: net = gross - void, and the day, item and cashier breakdowns agree', rep.netCents === rep.grossCents - rep.voidCents &&
    rep.byDay.reduce((x, d) => x + d.netCents, 0) === rep.netCents && rep.byItem.reduce((x, d) => x + d.netCents, 0) === rep.netCents && rep.byCashier.reduce((x, d) => x + d.netCents, 0) === rep.netCents, rep);
  check('every void has a COMPLETED request and a VOIDED sale; no VOIDED sale lacks a void',
    (await n("SELECT COUNT(*) AS n FROM pos_voids v JOIN pos_void_requests r ON r.request_id = v.request_id JOIN pos_sales s ON s.sale_id = v.sale_id WHERE r.status <> 'COMPLETED' OR s.status <> 'VOIDED'")) === 0 &&
    (await n("SELECT COUNT(*) AS n FROM pos_sales s WHERE s.status = 'VOIDED' AND NOT EXISTS (SELECT 1 FROM pos_voids v WHERE v.sale_id = s.sale_id)")) === 0 &&
    (await n("SELECT COUNT(*) AS n FROM pos_void_requests r WHERE r.status = 'COMPLETED' AND NOT EXISTS (SELECT 1 FROM pos_voids v WHERE v.request_id = r.request_id)")) === 0);

  server.close();
  console.log(failed ? `\n${failed} check(s) FAILED` : '\nall checks passed');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
