// Void races against a REAL Postgres connection pool. Not part of `npm test`, and NOT RUN YET.
//
// It WRITES sales, void requests and voids (they can never be deleted: the tables are append-only), so run it only on an
// isolated, disposable test database (for example a Neon branch made for this check), never on the shared TEST data and
// never on production. It refuses to start without the flag below.
//
//   TEST_DATABASE_URL=<isolated database> JWT_SECRET=<anything> \
//     POS_CHECK_USER_ID=<POS_STAFF A> POS_CHECK_USER_ID_2=<POS_STAFF B, another cinema> \
//     POS_CHECK_USER_ID_3=<POS_STAFF in A's cinema> POS_CHECK_USER_ID_4=<another POS_STAFF in A's cinema> \
//     POS_CHECK_MANAGER_ID=<head MANAGER> POS_CHECK_MANAGER_ID_2=<SUPERADMIN> POS_CHECK_MANAGER_C2=<MANAGER of B's cinema> \
//     node pos/pgVoidPoolCheck.js --isolated-test-database --expect-endpoint=<ep-... of the isolated branch>
//
// The database comes from TEST_DATABASE_URL only (DATABASE_URL is replaced by it), so the development configuration never has
// to point at a test database. It refuses to run unless the host starts with the endpoint you name, so a wrong or production
// URL cannot be hit by mistake. The POS migrations (3A, 3C, 3C2) must already be applied there.
process.env.USE_POSTGRES = 'true';
if (!process.argv.includes('--isolated-test-database')) {
  console.error('Refusing to run: pass --isolated-test-database to confirm this is a disposable database.');
  process.exit(2);
}
{
  const expect = (process.argv.find((a) => a.startsWith('--expect-endpoint=')) || '').split('=')[1];
  if (!process.env.TEST_DATABASE_URL) { console.error('Refusing to run: set TEST_DATABASE_URL.'); process.exit(2); }
  if (!expect) { console.error('Refusing to run: pass --expect-endpoint=<ep-... of the isolated branch>.'); process.exit(2); }
  const host = new URL(process.env.TEST_DATABASE_URL).hostname;
  if (!host.startsWith(expect)) { console.error(`Refusing to run: TEST_DATABASE_URL points at ${host.split('.')[0]}, not ${expect}.`); process.exit(2); }
  process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
  console.log(`target verified: ${host.split('.')[0]}`);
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
  // numbers run per cinema: group by the V<cinema>-<day> prefix
  const seqs = Object.values(nos.reduce((m, x) => { (m[x.slice(0, -5)] = m[x.slice(0, -5)] || []).push(Number(x.slice(-4))); return m; }, {}));
  check('10 concurrent confirmations: all 201, unique numbers', results.every((r) => r.status === 201) && new Set(nos).size === 10, results.map((r) => r.status));
  check('...consecutive with no gap, per cinema', seqs.every((q) => q.every((x, i) => i === 0 || x === q[i - 1] + 1)), nos);

  // 6. The report reconciles, and no completed void is missing its sale mark.
  const rep = (await call(M1, 'GET', '/reports/summary')).body;
  check('report: net = gross - void, and the day, item and cashier breakdowns agree', rep.netCents === rep.grossCents - rep.voidCents &&
    rep.byDay.reduce((x, d) => x + d.netCents, 0) === rep.netCents && rep.byItem.reduce((x, d) => x + d.netCents, 0) === rep.netCents && rep.byCashier.reduce((x, d) => x + d.netCents, 0) === rep.netCents, rep);
  check('every void has a COMPLETED request and a VOIDED sale; no VOIDED sale lacks a void',
    (await n("SELECT COUNT(*) AS n FROM pos_voids v JOIN pos_void_requests r ON r.request_id = v.request_id JOIN pos_sales s ON s.sale_id = v.sale_id WHERE r.status <> 'COMPLETED' OR s.status <> 'VOIDED'")) === 0 &&
    (await n("SELECT COUNT(*) AS n FROM pos_sales s WHERE s.status = 'VOIDED' AND NOT EXISTS (SELECT 1 FROM pos_voids v WHERE v.sale_id = s.sale_id)")) === 0 &&
    (await n("SELECT COUNT(*) AS n FROM pos_void_requests r WHERE r.status = 'COMPLETED' AND NOT EXISTS (SELECT 1 FROM pos_voids v WHERE v.request_id = r.request_id)")) === 0);

  // ---- 7+. Lifecycle, expiry, atomicity, lost response, authorization, recovery, date reconciliation ----
  const cancel = (who, id) => call(who, 'POST', `/void-requests/${id}/cancel`);
  const reject = (who, id, note) => call(who, 'POST', `/void-requests/${id}/reject`, { note });
  const MX = Number(process.env.POS_CHECK_MANAGER_C2) || 0; // a MANAGER of the OTHER cinema than A's
  if (MX) roles[MX] = await roleOf(MX);
  const reqRow = (id) => pg.prepare('SELECT * FROM pos_void_requests WHERE request_id = ?').get(id);
  const saleRow = (id) => pg.prepare('SELECT * FROM pos_sales WHERE sale_id = ?').get(id);
  const tryDb = async (fn) => { try { await fn(); return null; } catch (e) { return String(e.message); } };
  const cinemaOf = async (id) => Number((await pg.prepare('SELECT cinema_id AS c FROM users WHERE user_id = ?').get(id)).c);
  const today = (d = new Date()) => new Date(d.getTime() + 7 * 3600e3).toISOString().slice(0, 10);
  const counterNow = async (cinema, day) => { const r = await pg.prepare('SELECT last_no FROM pos_void_counters WHERE cinema_id = ? AND void_day = ?').get(cinema, day); return r ? Number(r.last_no) : 0; };
  // a reversal row as the route would write it, for the direct-to-database attempts
  const voidParams = async (requestId, over = {}) => {
    const r = await reqRow(requestId); const s = await saleRow(r.sale_id); const at = over.refunded_at || new Date().toISOString();
    return { void_receipt_no: `PC-${crypto.randomUUID().slice(0, 8)}`, sale_id: r.sale_id, request_id: requestId, cinema_id: r.cinema_id, refund_cents: s.total_cents, currency: 'USD', reason: r.reason,
      requested_by: r.requested_by, requested_at: r.created_at, approved_by: r.decided_by, approved_at: r.decided_at, refunded_by: r.requested_by, refunded_at: at, void_day: today(new Date(at)), ...over };
  };
  const insertVoid = (v) => pg.prepare('INSERT INTO pos_voids (void_receipt_no, sale_id, request_id, cinema_id, refund_cents, currency, reason, requested_by, requested_at, approved_by, approved_at, refunded_by, refunded_at, void_day) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
    .run(v.void_receipt_no, v.sale_id, v.request_id, v.cinema_id, v.refund_cents, v.currency, v.reason, v.requested_by, v.requested_at, v.approved_by, v.approved_at, v.refunded_by, v.refunded_at, v.void_day);
  const auditN = (action, entityId) => n('SELECT COUNT(*) AS n FROM audit_log WHERE action = ? AND entity_id = ?', action, entityId);
  const C1 = await cinemaOf(A);

  // 7. Cancel, reject, ask again.
  { const s = await mkSale(A); const r = (await ask(A, s.saleId)).body.request;
    check('cancel: only the requester (404 for another cashier)', (await cancel(B, r.id)).status === 404);
    const c1 = await cancel(A, r.id); const c2 = await cancel(A, r.id);
    check('cancel: 200 CANCELLED, a second cancel is 409', c1.status === 200 && (await reqRow(r.id)).status === 'CANCELLED' && c2.status === 409, [c1.status, c2.status]);
    check('cancelled: cannot be approved (409)', (await approve(M1, r.id)).status === 409);
    const r2 = await ask(A, s.saleId);
    check('after a cancel the cashier can ask again (201)', r2.status === 201, r2.status);
    check('reject needs a note (400), then 200 REJECTED with the note stored', (await reject(M1, r2.body.request.id, '')).status === 400 && (await reject(M1, r2.body.request.id, 'Receipt does not match')).status === 200 && (await reqRow(r2.body.request.id)).decision_note === 'Receipt does not match');
    const r3 = await ask(A, s.saleId);
    check('after a rejection the cashier can ask again (201)', r3.status === 201, r3.status);
    check('audit rows for cancel, reject, request', (await auditN('POS_VOID_CANCELLED', s.saleId)) === 1 && (await auditN('POS_VOID_REJECTED', s.saleId)) === 1 && (await auditN('POS_VOID_REQUESTED', s.saleId)) === 3); }

  // 8. Revoke an unused approval.
  { const s = await mkSale(A); const r = (await ask(A, s.saleId)).body.request; await approve(M1, r.id);
    const rv = await revoke(M2, r.id);
    check('revoke: 200 REVOKED, then the cashier cannot confirm (409)', rv.status === 200 && (await complete(A, r.id)).status === 409 && (await reqRow(r.id)).status === 'REVOKED');
    check('revoke twice: 409; sale still PAID; no void; audit row', (await revoke(M2, r.id)).status === 409 && (await saleRow(s.saleId)).status === 'PAID' && (await n('SELECT COUNT(*) AS n FROM pos_voids WHERE sale_id = ?', s.saleId)) === 0 && (await auditN('POS_VOID_REVOKED', s.saleId)) === 1);
    check('after a revoke the cashier can ask again (201)', (await ask(A, s.saleId)).status === 201); }

  // 9. Expiry. An approval from a past shop day is built the only legal way (PENDING -> APPROVED with past timestamps).
  { const s = await mkSale(A); const r = (await ask(A, s.saleId)).body.request;
    const past = new Date(Date.now() - 30 * 3600e3).toISOString(), ends = new Date(Date.now() - 6 * 3600e3).toISOString();
    await pg.prepare("UPDATE pos_void_requests SET status='APPROVED', decided_by=?, decided_at=?, approval_expires_at=? WHERE request_id=?").run(M1, past, ends, r.id);
    const e1 = await tryDb(async () => insertVoid(await voidParams(r.id)));
    check('expiry at the database: a reversal after the approval window is refused', !!e1 && /void:/.test(e1), e1);
    const e2 = await tryDb(async () => insertVoid(await voidParams(r.id, { refunded_at: new Date(Date.now() - 40 * 3600e3).toISOString() })));
    check('...and one before the approval was given is refused too', !!e2 && /void:/.test(e2), e2);
    const c = await complete(A, r.id);
    check('expiry in the route: 409 APPROVAL_EXPIRED, request EXPIRED, sale PAID, no void', c.status === 409 && c.body.code === 'APPROVAL_EXPIRED' && (await reqRow(r.id)).status === 'EXPIRED' && (await saleRow(s.saleId)).status === 'PAID' && (await n('SELECT COUNT(*) AS n FROM pos_voids WHERE sale_id = ?', s.saleId)) === 0, c.body);
    check('...with one SYSTEM audit row, and the cashier can ask again', (await auditN('POS_VOID_EXPIRED', s.saleId)) === 1 && (await ask(A, s.saleId)).status === 201); }

  // 10. Atomicity: a failure after the counter and the reversal rolls everything back, including the void number.
  { const s = await mkSale(A); const r = (await ask(A, s.saleId)).body.request; await approve(M1, r.id);
    const day = today(); const before = await counterNow(C1, day);
    const bump = () => pg.prepare('INSERT INTO pos_void_counters (cinema_id, void_day, last_no) VALUES (?, ?, 1) ON CONFLICT (cinema_id, void_day) DO UPDATE SET last_no = pos_void_counters.last_no + 1 RETURNING last_no').get(C1, day);
    const e1 = await tryDb(() => pg.transaction(async () => { await bump(); await insertVoid(await voidParams(r.id)); throw new Error('forced failure after the reversal'); })());
    const mid = async () => (await reqRow(r.id)).status === 'APPROVED' && (await saleRow(s.saleId)).status === 'PAID' && (await n('SELECT COUNT(*) AS n FROM pos_voids WHERE request_id = ?', r.id)) === 0 && (await counterNow(C1, day)) === before;
    check('atomic: a failure AFTER a valid reversal rolls back request, sale, void and counter', /forced failure/.test(e1) && (await mid()), e1);
    const e2 = await tryDb(() => pg.transaction(async () => { await bump(); await insertVoid(await voidParams(r.id, { refund_cents: 1 })); })());
    check('atomic: a reversal the database refuses (wrong amount) leaves nothing behind', /void:/.test(e2) && (await mid()), e2);
    const ok = await complete(A, r.id);
    check('...and the next real confirmation takes the very next number (no gap)', ok.status === 201 && Number(ok.body.void.voidReceiptNo.slice(-4)) === before + 1, ok.body); }

  // 11. A lost response during the refund confirmation.
  { const s = await mkSale(A); const r = (await ask(A, s.saleId)).body.request; await approve(M1, r.id);
    const first = await complete(A, r.id); // the answer is "lost": the client keeps nothing and retries
    const retry1 = await complete(A, r.id), retry2 = await complete(A, r.id);
    check('lost response: retry is 200 duplicate with the SAME void number, twice', first.status === 201 && retry1.status === 200 && retry1.body.duplicate && retry2.body.duplicate && retry1.body.void.voidReceiptNo === first.body.void.voidReceiptNo && retry2.body.void.voidReceiptNo === first.body.void.voidReceiptNo);
    check('...exactly one void, one counter step, one completion audit row', (await n('SELECT COUNT(*) AS n FROM pos_voids WHERE sale_id = ?', s.saleId)) === 1 && (await auditN('POS_VOID_COMPLETED', first.body.voidId)) === 1);
    // the connection really drops: the client aborts while the server works, then retries
    const s2 = await mkSale(A); const r2 = (await ask(A, s2.saleId)).body.request; await approve(M1, r2.id);
    const ac = new AbortController();
    const dropped = fetch(`${base}/void-requests/${r2.id}/complete`, { method: 'POST', headers: { Authorization: `Bearer ${sign({ user_id: A, username: 'x', role: roles[A] })}` }, signal: ac.signal }).catch((e) => e.name);
    await new Promise((x) => setTimeout(x, 5)); ac.abort(); await dropped; await new Promise((x) => setTimeout(x, 3000));
    const reached = (await n('SELECT COUNT(*) AS n FROM pos_voids WHERE request_id = ?', r2.id)) === 1;
    const rt = await complete(A, r2.id);
    check(`dropped connection (${reached ? 'server finished the refund' : 'request never arrived'}): the retry never makes a second void`, (reached ? rt.status === 200 && rt.body.duplicate : rt.status === 201) && (await n('SELECT COUNT(*) AS n FROM pos_voids WHERE request_id = ?', r2.id)) === 1, rt.status);
    console.log(`     (aborted request ${reached ? 'had reached the server and committed' : 'had not reached the server'})`); }

  // 12. Cross-branch authorization.
  { const s = await mkSale(A); const r = (await ask(A, s.saleId)).body.request;
    check('another cashier cannot ask for this sale (404)', (await ask(B, s.saleId)).status === 404);
    if (MX && (await cinemaOf(MX)) !== C1) {
      check('a manager of the other cinema cannot approve / reject (404)', (await approve(MX, r.id)).status === 404 && (await reject(MX, r.id, 'not mine to say')).status === 404 && (await reqRow(r.id)).status === 'PENDING');
      check('...and sees none of this cinema in the list', (await call(MX, 'GET', '/void-requests?limit=200')).body.requests.every((x) => Number(x.cinemaId) !== C1));
      check('...and the refusal is audited as WARN', (await n("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'POS_VOID_REFUSED' AND severity = 'WARN' AND entity_id = ?", r.id)) >= 1);
      const done = dones.find((d) => d.status === 201).body;
      check('...and cannot read this cinema\'s void slip (404)', (await call(MX, 'GET', `/voids/${done.voidId}`)).status === 404);
    } else console.log('SKIP cross-cinema manager checks (set POS_CHECK_MANAGER_C2 to a MANAGER of the other cinema)');
    await approve(M1, r.id);
    check('another cashier cannot confirm this refund (404)', (await complete(B, r.id)).status === 404);
    check('a cashier cannot approve (403)', (await approve(A, r.id)).status === 403);
    // database-level: the wrong refunder / wrong approver / a second reversal, directly
    const eRef = await tryDb(async () => insertVoid(await voidParams(r.id, { refunded_by: B })));
    check('database: a reversal refunded by someone other than the requester is refused', !!eRef, eRef);
    await complete(A, r.id);
    const eTwo = await tryDb(async () => insertVoid(await voidParams(r.id)));
    check('database: a second reversal for the same sale is refused', !!eTwo, eTwo);
    check('database: the reversal and the sale cannot be edited or deleted', !!(await tryDb(() => pg.prepare("UPDATE pos_voids SET refund_cents = 1 WHERE request_id = ?").run(r.id))) && !!(await tryDb(() => pg.prepare('DELETE FROM pos_voids WHERE request_id = ?').run(r.id))) && !!(await tryDb(() => pg.prepare("UPDATE pos_sales SET status = 'PAID' WHERE sale_id = ?").run(s.saleId))) && !!(await tryDb(() => pg.prepare('UPDATE pos_sales SET total_cents = 1 WHERE sale_id = ?').run(s.saleId)))); }

  // 13. The cashier is moved, deactivated or gone before confirming an approved refund.
  { const s = await mkSale(A); const r = (await ask(A, s.saleId)).body.request; await approve(M1, r.id);
    const orig = await pg.prepare('SELECT role, cinema_id FROM users WHERE user_id = ?').get(A);
    const other = Number((await pg.prepare('SELECT cinema_id AS c FROM cinemas WHERE cinema_id <> ? ORDER BY cinema_id LIMIT 1').get(C1)).c);
    try {
      await pg.prepare("UPDATE users SET cinema_id = ? WHERE user_id = ?").run(other, A);
      const c1 = await complete(A, r.id);
      check('cashier transferred to another cinema: cannot confirm (404), request stays APPROVED', c1.status === 404 && (await reqRow(r.id)).status === 'APPROVED', c1.status);
      const dbT = await tryDb(async () => insertVoid(await voidParams(r.id)));
      check('...and the database refuses a reversal by a cashier of another cinema', !!dbT && /void:/.test(dbT), dbT);
      await pg.prepare("UPDATE users SET role = 'CUSTOMER', cinema_id = NULL WHERE user_id = ?").run(A);
      const c2 = await complete(A, r.id);
      check('cashier deactivated (no longer POS_STAFF): cannot confirm (403), request stays APPROVED', c2.status === 403 && (await reqRow(r.id)).status === 'APPROVED', c2.status);
      const dbD = await tryDb(async () => insertVoid(await voidParams(r.id)));
      check('...and the database refuses a reversal by a user who is not POS_STAFF', !!dbD && /void:/.test(dbD), dbD);
    } finally { await pg.prepare('UPDATE users SET role = ?, cinema_id = ? WHERE user_id = ?').run(orig.role, orig.cinema_id, A); }
    check('cashier restored: the same approval can still be confirmed (201)', (await complete(A, r.id)).status === 201); }

  // 14. Reconciliation across dates, with refunds of earlier sales. An independent SQL total is compared with the report.
  { const d0 = today(), dm1 = today(new Date(Date.now() - 24 * 3600e3)), dm3 = today(new Date(Date.now() - 72 * 3600e3));
    const base = await saleRow((await mkSale(A)).saleId);
    const clone = async (days, hours) => {
      const at = new Date(Date.now() - (days * 24 + hours) * 3600e3).toISOString();
      const info = await pg.prepare('INSERT INTO pos_sales (receipt_no, cinema_id, cashier_id, client_txn_id, request_hash, sale_day, currency, total_cents, payment_method, tendered_cents, change_cents, status, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)')
        .run(`PC-OLD-${crypto.randomUUID().slice(0, 8)}`, base.cinema_id, A, crypto.randomUUID(), base.request_hash, today(new Date(at)), 'USD', base.total_cents, 'CASH', base.tendered_cents, base.change_cents, 'PAID', at);
      const id = Number(info.lastInsertRowid);
      await pg.prepare('INSERT INTO pos_sale_items (sale_id, item_id, name_snapshot, name_km_snapshot, size_snapshot, unit_cents, quantity, line_cents) SELECT ?, item_id, name_snapshot, name_km_snapshot, size_snapshot, unit_cents, quantity, line_cents FROM pos_sale_items WHERE sale_id = ?').run(id, base.sale_id);
      return id; };
    const old3 = await clone(3, 0), old1 = await clone(0, 20);
    const tooOld = await ask(A, old3);
    check('24-hour rule: the cashier cannot ask for a 3-day-old sale (409 TOO_OLD)', tooOld.status === 409 && tooOld.body.code === 'TOO_OLD', tooOld.body);
    // an approver-side recovery path would create the request for the cashier; here it is inserted directly, as an admin would
    const rq = Number((await pg.prepare("INSERT INTO pos_void_requests (sale_id, cinema_id, requested_by, reason, status, created_at) VALUES (?,?,?,?,?,?)").run(old3, base.cinema_id, A, 'Customer came back three days later', 'PENDING', new Date().toISOString())).lastInsertRowid);
    const r1 = (await ask(A, old1)).body.request;
    await approve(M1, rq); await approve(M2, r1.id);
    check('the refund of an old sale is recorded on the refund day, not the sale day', (await complete(A, rq)).status === 201 && (await complete(A, r1.id)).status === 201 && (await n('SELECT COUNT(*) AS n FROM pos_voids WHERE sale_id = ? AND void_day = ?', old3, d0)) === 1);
    const rep = async (from, to, cin = C1) => (await call(M1, 'GET', `/reports/summary?cinemaId=${cin}${from ? `&from=${from}` : ''}${to ? `&to=${to}` : ''}`)).body;
    const raw = async (from, to, cin = C1) => ({
      gross: Number((await pg.prepare('SELECT COALESCE(SUM(total_cents),0) AS n FROM pos_sales WHERE cinema_id = ? AND sale_day >= ? AND sale_day <= ?').get(cin, from, to)).n),
      void: Number((await pg.prepare('SELECT COALESCE(SUM(refund_cents),0) AS n FROM pos_voids WHERE cinema_id = ? AND void_day >= ? AND void_day <= ?').get(cin, from, to)).n) });
    const lo = today(new Date(Date.now() - 10 * 24 * 3600e3));
    const all = await rep(lo, d0), pieces = [await rep(lo, dm3), await rep(today(new Date(Date.now() - 48 * 3600e3)), dm1), await rep(d0, d0)];
    const sum = (k) => pieces.reduce((x, p) => x + p[k], 0);
    const rw = await raw(lo, d0);
    check('report equals the independent SQL totals (gross and void)', all.grossCents === rw.gross && all.voidCents === rw.void && all.netCents === rw.gross - rw.void, { all, rw });
    check('splitting the range in three adds up exactly (gross, void, net)', sum('grossCents') === all.grossCents && sum('voidCents') === all.voidCents && sum('netCents') === all.netCents, { all: [all.grossCents, all.voidCents, all.netCents], parts: pieces.map((p) => [p.grossCents, p.voidCents, p.netCents]) });
    check('the old sale\'s refund shows on its refund day (void on a day with the sale on another)', pieces[2].voidCents > 0 && pieces[2].voids && pieces[2].voids.ofEarlierSales.count > 0 && pieces[2].voids.ofEarlierSales.cents > 0, pieces[2].voids);
    check('breakdowns by day, item and cashier all sum to net', [all.byDay, all.byItem, all.byCashier].every((a) => a.reduce((x, d) => x + d.netCents, 0) === all.netCents));
    const oldStyle = Number((await pg.prepare("SELECT COALESCE(SUM(total_cents),0) AS n FROM pos_sales WHERE cinema_id = ? AND status = 'PAID'").get(C1)).n);
    const allTime = await rep(null, null);
    check('rollback protection: an OLD backend (sums only status = PAID) reports exactly the new net, so no refund counts as revenue', oldStyle === allTime.netCents, { oldStyle, net: allTime.netCents });
    check('and the cinema totals add up to the all-cinema total', (await rep(lo, d0, C1)).netCents + (await rep(lo, d0, await cinemaOf(B))).netCents === (await call(M1, 'GET', `/reports/summary?from=${lo}&to=${d0}`)).body.netCents); }

  // ---- 15. Recovery under real concurrency: reassign, confirm, withdraw and approval expiry ----
  const A2 = Number(process.env.POS_CHECK_USER_ID_3), A3 = Number(process.env.POS_CHECK_USER_ID_4);
  if (A2 && A3) {
    roles[A2] = await roleOf(A2); roles[A3] = await roleOf(A3);
    const reassign = (who, id, to) => call(who, 'POST', `/void-requests/${id}/reassign`, { assignTo: to, note: 'Cashier went home sick', cashNotReturned: true });
    const withdraw = (who, id) => call(who, 'POST', `/void-requests/${id}/withdraw`, { note: 'Cashier left the company' });
    const approvedFor = async () => { const s = await mkSale(A); const r = (await ask(A, s.saleId)).body.request; await approve(M1, r.id); return { s, id: r.id }; };

    // 15a. Two reassignments and the requester's own confirmation at once: never two refunds, every hand-over audited once,
    //      and the refunder on the record is always the person who held the refund at that moment.
    let cWins = 0, rWins = 0, bad15a = 0, staleRefused = 0, notFound = 0;
    const why15a = [];
    for (let i = 0; i < 8; i++) {
      const { s, id } = await approvedFor();
      const [r1, r2, c] = await Promise.all([reassign(M1, id, A2), reassign(M2, id, A3), complete(A, id)]);
      const q = await reqRow(id); const v = await pg.prepare('SELECT refunded_by FROM pos_voids WHERE request_id = ?').get(id);
      const wins = [r1, r2].filter((x) => x.status === 200).length;
      if (c.status === 201) { cWins++; if (!(v && Number(v.refunded_by) === A && q.status === 'COMPLETED' && wins === 0)) bad15a++; }
      else {
        // a hand-over won. Both can succeed one after the other (A -> A2, then A2 -> A3), so one or two; each is one audit row.
        rWins++;
        const handovers = await n("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'POS_VOID_REASSIGNED' AND entity_id = ?", s.saleId);
        // the original holder is refused either way: 404 when it read the request after the hand-over, 409 when it read it just
        // before and the database refused the stale holder's reversal (COMPLETE_CONFLICT)
        if (c.status === 409) staleRefused++; else if (c.status === 404) notFound++;
        if (!(wins >= 1 && wins <= 2 && handovers === wins && (c.status === 404 || c.status === 409) && !v && q.status === 'APPROVED' && [A2, A3].includes(Number(q.assigned_to)))) { bad15a++; why15a.push({ wins, handovers, c: c.status, v: !!v, status: q.status, to: q.assigned_to }); }
        else { const fin = await complete(Number(q.assigned_to), id); if (fin.status !== 201) bad15a++; }
      }
      if ((await n('SELECT COUNT(*) AS n FROM pos_voids WHERE sale_id = ?', s.saleId)) > 1) bad15a++;
    }
    check(`reassign x2 + confirm at once (8 rounds; requester won ${cWins}, a hand-over won ${rWins}): never two refunds, refunder = holder; stale holder refused: ${notFound}x 404, ${staleRefused}x 409 by the database`, bad15a === 0, { bad15a, why15a });

    // 15b. A hand-over while the new holder and the old holder both try to confirm.
    let bad15b = 0;
    for (let i = 0; i < 6; i++) {
      const { id } = await approvedFor();
      const first = await reassign(M1, id, A2);
      const [c1, c2, back] = await Promise.all([complete(A, id), complete(A2, id), reassign(M2, id, A3)]);
      const nv = await n('SELECT COUNT(*) AS n FROM pos_voids WHERE request_id = ?', id);
      const v = await pg.prepare('SELECT refunded_by FROM pos_voids WHERE request_id = ?').get(id);
      if (first.status !== 200 || c1.status !== 404 || nv > 1) bad15b++;
      else if (c2.status === 201) { if (!(v && Number(v.refunded_by) === A2 && back.status === 409)) bad15b++; }
      else if (!(nv === 0 && back.status === 200)) bad15b++;
      if (nv === 0) { const q = await reqRow(id); if ((await complete(Number(q.assigned_to), id)).status !== 201) bad15b++; }
    }
    check('old holder, new holder and a second hand-over at once (6 rounds): only the current holder can pay, once', bad15b === 0, { bad15b });

    // 15c. Approval expiry racing a confirmation and a hand-over. The approval is built (PENDING -> APPROVED) to end ~1.5 s from now.
    let bad15c = 0, lateSeen = 0, paid = 0;
    for (let i = 0; i < 5; i++) {
      const s = await mkSale(A); const r = (await ask(A, s.saleId)).body.request;
      const ends = Date.now() + 1500;
      await pg.prepare("UPDATE pos_void_requests SET status='APPROVED', decided_by=?, decided_at=?, approval_expires_at=? WHERE request_id=?").run(M1, new Date(Date.now() - 3600e3).toISOString(), new Date(ends).toISOString(), r.id);
      await new Promise((x) => setTimeout(x, Math.max(0, ends - Date.now() - 60)));
      const burst = await Promise.all([complete(A, r.id), complete(A, r.id), reassign(M1, r.id, A2), reassign(M2, r.id, A3), complete(A2, r.id), complete(A3, r.id)]);
      const q = await reqRow(r.id); const v = await pg.prepare('SELECT refunded_at, refunded_by FROM pos_voids WHERE request_id = ?').get(r.id);
      const sale = await saleRow(s.saleId);
      const nv = await n('SELECT COUNT(*) AS n FROM pos_voids WHERE request_id = ?', r.id);
      if (nv > 1 || (nv === 1) !== (sale.status === 'VOIDED') || (nv === 1) !== (q.status === 'COMPLETED')) bad15c++;
      else if (v) { paid++; if (!(v.refunded_at <= q.approval_expires_at)) bad15c++; const holder = Number(q.assigned_to || q.requested_by); if (Number(v.refunded_by) !== holder) bad15c++; }
      else { lateSeen++; if (!['EXPIRED', 'APPROVED'].includes(q.status)) bad15c++; if (q.status === 'APPROVED') { await new Promise((x) => setTimeout(x, 300)); await complete(A, r.id); if ((await reqRow(r.id)).status !== 'EXPIRED' && (await reqRow(r.id)).status !== 'COMPLETED') bad15c++; } }
      void burst;
    }
    check(`approval expiry vs confirm vs hand-over (5 rounds; paid in time ${paid}, expired ${lateSeen}): never a refund after the window, never two`, bad15c === 0, { bad15c });
    check('...expiry is audited once per expired request', (await n("SELECT COUNT(*) AS n FROM (SELECT entity_id, COUNT(*) c FROM audit_log WHERE action = 'POS_VOID_EXPIRED' GROUP BY entity_id HAVING COUNT(*) > 1) d")) === 0);

    // 15d. A stranded cashier's request: withdraw and approve at once. Withdraw first, or approve then withdraw: always WITHDRAWN at the end.
    const origRole = await pg.prepare('SELECT role, cinema_id FROM users WHERE user_id = ?').get(A3);
    let bad15d = 0, order = { withdrawFirst: 0, approveFirst: 0 };
    try {
      for (let i = 0; i < 6; i++) {
        const s = await mkSale(A3); const r = (await ask(A3, s.saleId)).body.request;
        await pg.prepare("UPDATE users SET role = 'CUSTOMER', cinema_id = NULL WHERE user_id = ?").run(A3);
        const [w, ap] = await Promise.all([withdraw(M1, r.id), approve(M2, r.id)]);
        if (w.status === 200 && ap.status === 409) order.withdrawFirst++; else if (w.status === 200 && ap.status === 200) order.approveFirst++; else bad15d++;
        if ((await reqRow(r.id)).status !== 'WITHDRAWN' || (await saleRow(s.saleId)).status !== 'PAID') bad15d++;
        await pg.prepare('UPDATE users SET role = ?, cinema_id = ? WHERE user_id = ?').run(origRole.role, origRole.cinema_id, A3);
      }
    } finally { await pg.prepare('UPDATE users SET role = ?, cinema_id = ? WHERE user_id = ?').run(origRole.role, origRole.cinema_id, A3); }
    check(`withdraw vs approve on a stranded request (6 rounds: ${JSON.stringify(order)}): always WITHDRAWN, sale PAID, nothing paid`, bad15d === 0, { bad15d });

    // 15e. Audit, preservation and the cross-cinema walls, on the real database.
    const { s: sx, id: ix } = await approvedFor();
    check('cross-cinema: a reassignment to the other cinema\'s cashier is refused (400), and so is a stranger\'s manager (404)',
      (await reassign(M1, ix, B)).status === 400 && (MX ? (await reassign(MX, ix, A2)).status === 404 : true));
    const bypass = await tryDb(() => pg.prepare('UPDATE pos_void_requests SET assigned_to = ?, assigned_by = ?, assigned_at = ?, assigned_note = ? WHERE request_id = ?').run(B, M1, new Date().toISOString(), 'n', ix));
    check('cross-cinema at the database: the trigger refuses it too', !!bypass && /POS_STAFF member of this cinema/.test(bypass), bypass);
    check('reassign without the cash attestation is refused (400)', (await call(M1, 'POST', `/void-requests/${ix}/reassign`, { assignTo: A2, note: 'Cashier went home sick' })).body.code === 'CASH_STATUS_UNCERTAIN');
    const ok = await reassign(M1, ix, A2);
    const q = await reqRow(ix);
    check('reassign: requester and approver stay on the record', ok.status === 200 && Number(q.requested_by) === A && Number(q.decided_by) === M1 && Number(q.assigned_to) === A2 && Number(q.assigned_by) === M1);
    check('...audit row with from, to and the attestation', (await n("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'POS_VOID_REASSIGNED' AND entity_id = ?", sx.saleId)) === 1);
    const done = await complete(A2, ix);
    check('the new holder confirms (201); the slip shows the hand-over', done.status === 201 && done.body.void.reassigned && done.body.void.refundedBy.id === A2 && done.body.void.requestedBy.id === A);
    check('a completed refund cannot be reassigned (409) or withdrawn (409)', (await reassign(M1, ix, A3)).status === 409 && (await withdraw(M1, ix)).status === 409);
    const recErr = await tryDb(() => pg.prepare("UPDATE pos_void_requests SET assigned_to = ?, assigned_by = ?, assigned_at = ?, assigned_note = 'n' WHERE request_id = ?").run(A3, M1, new Date().toISOString(), ix));
    check('...and the database refuses it too', !!recErr, recErr);
    check('final integrity: every void has a COMPLETED request and a VOIDED sale; no open request is duplicated',
      (await n("SELECT COUNT(*) AS n FROM pos_voids v JOIN pos_void_requests r ON r.request_id = v.request_id JOIN pos_sales s ON s.sale_id = v.sale_id WHERE r.status <> 'COMPLETED' OR s.status <> 'VOIDED' OR v.refunded_by <> COALESCE(r.assigned_to, r.requested_by)")) === 0 &&
      (await n("SELECT COUNT(*) AS n FROM (SELECT sale_id FROM pos_void_requests WHERE status IN ('PENDING','APPROVED') GROUP BY sale_id HAVING COUNT(*) > 1) d")) === 0);
  } else console.log('SKIP recovery concurrency (set POS_CHECK_USER_ID_3 and _4: two more POS_STAFF in the first cashier\'s cinema)');

  server.close();
  console.log(failed ? `\n${failed} check(s) FAILED` : '\nall checks passed');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
