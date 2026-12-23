// The POS migrations (3A, 3C, 3C2) and the REAL route code, run against a real Postgres engine: PGlite, in memory, inside this process.
// No network and no credentials: this is the isolated Postgres database CI uses, and it never reads DATABASE_URL.
// Sequential only (PGlite has one connection); races are covered by pos/pgVoidPoolCheck.js on a real pool, run by hand against an isolated Neon branch.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const B = path.join(__dirname, '..', '..') + '/'; // repository root, where sql/ lives
let ok = 0, bad = 0;
const check = (name, cond, extra) => { cond ? ok++ : (bad++, console.log('FAIL', name, JSON.stringify(extra))); };

test('POS migrations and routes on a real Postgres engine (PGlite)', { timeout: 240000 }, async () => {
  const { PGlite } = await import('@electric-sql/pglite');
  const pg = new PGlite();
  const sql = (f) => fs.readFileSync(B + 'sql/' + f, 'utf8');
  const throws = async (q, re, label) => { try { await pg.exec(q); } catch (e) { await pg.exec('ROLLBACK').catch(() => {}); return check(label || q.slice(0, 70), re.test(e.message), e.message.split('\n')[0]); } check(label || q.slice(0, 70), false, 'did not throw'); };
  const one = async (q, p) => (await pg.query(q, p)).rows[0];

  // ---- stand-ins for what already exists on TEST
  await pg.exec(`
    CREATE TABLE cinemas (cinema_id SERIAL PRIMARY KEY, name TEXT); INSERT INTO cinemas (name) VALUES ('Aeon'),('Chip');
    CREATE TABLE users (user_id SERIAL PRIMARY KEY, username TEXT UNIQUE, role TEXT DEFAULT 'CUSTOMER', cinema_id INTEGER REFERENCES cinemas(cinema_id), full_name TEXT, status TEXT NOT NULL DEFAULT 'ACTIVE', token_version INTEGER NOT NULL DEFAULT 0, must_change_password INTEGER NOT NULL DEFAULT 0, password_expires_at TEXT, password_changed_at TEXT, status_reason TEXT, status_changed_at TEXT, status_changed_by INTEGER);
    ALTER TABLE users ADD CONSTRAINT users_role_check CHECK (role IN ('CUSTOMER','MANAGER','TICKET_STAFF','SUPERADMIN'));
    INSERT INTO users (user_id, username, role, cinema_id) VALUES (1,'cashA','CUSTOMER',NULL),(2,'cashB','CUSTOMER',NULL),(3,'cashC','CUSTOMER',NULL),
      (4,'mgr1','MANAGER',1),(5,'head','MANAGER',NULL),(6,'boss','SUPERADMIN',NULL),(7,'cust','CUSTOMER',NULL),(10,'mgr2','MANAGER',2);
    SELECT setval('users_user_id_seq', 20);
    CREATE TABLE concessions (item_id SERIAL PRIMARY KEY, name TEXT, name_km TEXT, category TEXT, item_size TEXT, price REAL, image_url TEXT, description TEXT, available INTEGER DEFAULT 1);
    INSERT INTO concessions (name,name_km,category,item_size,price,available) VALUES ('Popcorn','ពោត','POPCORN','L',4.5,1),('Cola',NULL,'DRINK',NULL,2.25,1);
    CREATE TABLE branches (branch_id SERIAL PRIMARY KEY, name TEXT, name_km TEXT, address TEXT, address_km TEXT, map_url TEXT, cinema_id INTEGER, is_active INTEGER DEFAULT 1, status TEXT NOT NULL DEFAULT 'ACTIVE', sort_order INTEGER DEFAULT 0);
    INSERT INTO branches (name, cinema_id) VALUES ('Aeon Mall',1),('Chip Mong',2);
    CREATE TABLE audit_log (audit_id SERIAL PRIMARY KEY, actor_type TEXT, actor_id INTEGER, action TEXT NOT NULL, entity TEXT, entity_id INTEGER, severity TEXT, detail_json TEXT, ip TEXT, created_at TEXT);
  `);
  await throws(sql('pos_phase3c_voids.postgres.sql'), /POS tables are missing/, '3C refuses to run before 3A');
  await pg.exec(sql('pos_phase3a.postgres.sql'));
  await pg.exec("UPDATE users SET role = 'POS_STAFF', cinema_id = 1 WHERE user_id IN (1,2); UPDATE users SET role = 'POS_STAFF', cinema_id = 2 WHERE user_id = 3");
  await pg.exec(sql('pos_phase3c_voids.postgres.sql'));
  check('3C migration applies', true);
  await pg.exec(sql('pos_phase3c_voids.postgres.sql'));
  check('3C migration is idempotent (second run)', true);

  // ---- data written by 3C only, then the 3C2 upgrade (recovery): nothing may be lost or rewritten
  const now0 = new Date(); const iso = (ms) => new Date(now0.getTime() + ms).toISOString();
  const seedSale = async (n, cashier, cinema) => (await one(`INSERT INTO pos_sales (receipt_no, cinema_id, cashier_id, client_txn_id, request_hash, sale_day, currency, total_cents, payment_method, tendered_cents, change_cents, status, created_at)
    VALUES ('SEED-${n}', ${cinema}, ${cashier}, 'seed-${n}', 'h', to_char(now() AT TIME ZONE 'Asia/Phnom_Penh', 'YYYY-MM-DD'), 'USD', 1000, 'CASH', 1000, 0, 'PAID', '${iso(-3600e3)}') RETURNING sale_id`)).sale_id;
  const seedReq = async (sale, who, cinema) => (await one(`INSERT INTO pos_void_requests (sale_id, cinema_id, requested_by, reason, status, created_at) VALUES (${sale}, ${cinema}, ${who}, 'Seeded before the recovery upgrade', 'PENDING', '${iso(-3000e3)}') RETURNING request_id`)).request_id;
  const sa = await seedSale(1, 3, 2), sb = await seedSale(2, 3, 2), sc = await seedSale(3, 3, 2); // cinema 2, so the cinema-1 numbers below stay as they were
  const ra = await seedReq(sa, 3, 2), rb = await seedReq(sb, 3, 2), rc = await seedReq(sc, 3, 2);
  for (const r of [rb, rc]) await pg.exec(`UPDATE pos_void_requests SET status='APPROVED', decided_by=10, decided_at='${iso(-2400e3)}', approval_expires_at='${iso(86400e3)}' WHERE request_id=${r}`);
  const rcRow = await one('SELECT created_at, decided_at FROM pos_void_requests WHERE request_id = $1', [rc]);
  const ppDay = (await one("SELECT to_char(now() AT TIME ZONE 'Asia/Phnom_Penh', 'YYYY-MM-DD') d")).d;
  await pg.exec(`INSERT INTO pos_voids (void_receipt_no, sale_id, request_id, cinema_id, refund_cents, currency, reason, requested_by, requested_at, approved_by, approved_at, refunded_by, refunded_at, void_day)
    VALUES ('V-SEED', ${sc}, ${rc}, 2, 1000, 'USD', 'Seeded before the recovery upgrade', 3, '${rcRow.created_at}', 10, '${rcRow.decided_at}', 3, '${iso(0)}', '${ppDay}')`);
  const snapRows = async () => JSON.stringify([(await pg.query('SELECT * FROM pos_voids ORDER BY void_id')).rows, (await pg.query('SELECT request_id, sale_id, cinema_id, requested_by, reason, status, created_at, decided_by, decided_at, approval_expires_at, completed_by, completed_at FROM pos_void_requests ORDER BY request_id')).rows, (await pg.query('SELECT * FROM pos_sales ORDER BY sale_id')).rows]);
  const preUpgrade = await snapRows();
  await pg.exec(sql('pos_phase3c2_recovery.postgres.sql'));
  check('3C2 recovery migration applies on a database holding 3C data', true);
  check('...and no row of any void table or sale changed', (await snapRows()) === preUpgrade);
  await pg.exec(sql('pos_phase3c2_recovery.postgres.sql'));
  check('3C2 migration is idempotent (second run)', (await snapRows()) === preUpgrade);
  check('...the seeded pending, approved and completed requests keep their status', (await pg.query('SELECT request_id, status FROM pos_void_requests ORDER BY request_id')).rows.map((r) => r.status).join() === 'PENDING,APPROVED,COMPLETED');
  const stripe = (await pg.query("SELECT conname FROM pg_constraint WHERE conrelid = 'pos_void_requests'::regclass AND contype = 'c' AND pg_get_constraintdef(oid) LIKE '%PENDING%'")).rows.map((r) => r.conname).sort().join();
  check('...exactly the two named status checks remain (no duplicates from re-running)', stripe === 'pos_void_req_shape_ck,pos_void_req_status_ck', stripe);

  // ---- the real routes over this database
  const q = (s) => { let i = 0; return s.replace(/\?/g, () => `$${++i}`); };
  const adapter = {
    prepare(s) {
      const isInsert = /^\s*INSERT/i.test(s) && !/RETURNING/i.test(s);
      const text = q(isInsert ? `${s.replace(/;?\s*$/, '')} RETURNING *` : s);
      return {
        get: async (...p) => (await pg.query(text, p)).rows[0],
        all: async (...p) => (await pg.query(text, p)).rows,
        run: async (...p) => { const r = await pg.query(text, p); const k = r.rows[0] && Object.keys(r.rows[0]).find((x) => x.endsWith('_id')); return { lastInsertRowid: k ? r.rows[0][k] : undefined, changes: r.affectedRows ?? r.rows.length }; },
      };
    },
    transaction(fn) { return async (...a) => { await pg.exec('BEGIN'); try { const o = await fn(...a); await pg.exec('COMMIT'); return o; } catch (e) { await pg.exec('ROLLBACK').catch(() => {}); throw e; } }; },
  };
  process.env.JWT_SECRET = 'pg-check-only'; process.env.POS_SELL_LIMIT_PER_MIN = '100000'; process.env.POS_VOID_LIMIT_PER_MIN = '100000';
  require.cache[require.resolve('../db')] = { exports: { getDb: () => adapter, USE_POSTGRES: true } };
  const { sign } = require('../config/auth');
  const express = require('express');
  const app = express(); app.use(express.json());
  app.use('/pos', [require('../routes/pos'), require('../routes/posVoid')]);
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  const role = { 1: 'POS_STAFF', 2: 'POS_STAFF', 3: 'POS_STAFF', 4: 'MANAGER', 5: 'MANAGER', 6: 'SUPERADMIN', 10: 'MANAGER' };
  const call = async (who, method, p, body) => { const r = await fetch(`http://127.0.0.1:${server.address().port}/pos${p}`, { method, headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + sign({ user_id: who, username: 'x', role: role[who] }) }, body: body && JSON.stringify(body) }); return { s: r.status, b: await r.json().catch(() => null) }; };
  const REASON = 'Customer returned the popcorn, it was cold';
  const sale = async (who = 1) => (await call(who, 'POST', '/sales', { clientTxnId: crypto.randomUUID(), items: [{ itemId: 1, qty: 2 }, { itemId: 2, qty: 1 }], tenderedCents: 5000 })).b.sale;

  const s1 = await sale();
  check('a sale still works on Postgres with the 3C triggers installed', s1 && s1.totalCents === 1125 && s1.voidStatus === 'NONE', s1);
  const snap = async (id) => (await one('SELECT sale_id, receipt_no, cinema_id, cashier_id, client_txn_id, request_hash, sale_day, currency, total_cents, payment_method, tendered_cents, change_cents, created_at FROM pos_sales WHERE sale_id = $1', [id]));
  const before = JSON.stringify(await snap(s1.saleId));
  const lines = JSON.stringify((await pg.query('SELECT * FROM pos_sale_items WHERE sale_id = $1 ORDER BY line_id', [s1.saleId])).rows);

  const rq = await call(1, 'POST', `/sales/${s1.saleId}/void-requests`, { reason: REASON });
  check('request: 201 PENDING', rq.s === 201 && rq.b.request.status === 'PENDING', rq);
  const id = rq.b.request.id;
  check('request: a second request is refused (409)', (await call(1, 'POST', `/sales/${s1.saleId}/void-requests`, { reason: REASON })).s === 409);
  check('request: another cashier gets 404', (await call(2, 'POST', `/sales/${s1.saleId}/void-requests`, { reason: REASON })).s === 404);
  check('approve: the other cinema\'s manager gets 404', (await call(10, 'POST', `/void-requests/${id}/approve`, {})).s === 404);
  check('approve: a cashier gets 403', (await call(2, 'POST', `/void-requests/${id}/approve`, {})).s === 403);
  check('complete before approval: 409', (await call(1, 'POST', `/void-requests/${id}/complete`)).s === 409);
  const ap = await call(4, 'POST', `/void-requests/${id}/approve`, { note: 'ok' });
  check('approve by the branch manager: 200 APPROVED', ap.s === 200 && ap.b.request.status === 'APPROVED', ap);
  check('approval moves no money (still PAID, gross = net)', (await one('SELECT status FROM pos_sales WHERE sale_id = $1', [s1.saleId])).status === 'PAID' && (await call(4, 'GET', '/reports/summary')).b.voidCents === 0);
  const done = await call(1, 'POST', `/void-requests/${id}/complete`);
  check('complete by the requester: 201 with the slip', done.s === 201 && /^V1-\d{8}-0001$/.test(done.b.void.voidReceiptNo) && done.b.void.refundCents === 1125, done);
  const st = await one('SELECT (SELECT status FROM pos_sales WHERE sale_id = $1) sale, (SELECT status FROM pos_void_requests WHERE request_id = $2) req, (SELECT completed_by FROM pos_void_requests WHERE request_id = $2) by', [s1.saleId, id]);
  check('the database marked the sale VOIDED and the request COMPLETED (completed_by = cashier)', st.sale === 'VOIDED' && st.req === 'COMPLETED' && st.by === 1, st);
  check('the original sale row and lines are byte-identical', JSON.stringify(await snap(s1.saleId)) === before && JSON.stringify((await pg.query('SELECT * FROM pos_sale_items WHERE sale_id = $1 ORDER BY line_id', [s1.saleId])).rows) === lines);
  const again = await call(1, 'POST', `/void-requests/${id}/complete`);
  check('a second completion is a replay of the same void (200, duplicate)', again.s === 200 && again.b.duplicate && again.b.void.voidId === done.b.void.voidId);
  check('a new request for a voided sale: 409 ALREADY_VOIDED', (await call(1, 'POST', `/sales/${s1.saleId}/void-requests`, { reason: REASON })).b.code === 'ALREADY_VOIDED');
  const rep = (await call(4, 'GET', '/reports/summary')).b;
  check('report on Postgres: gross 1125, void 1125, net 0, breakdowns reconcile', rep.grossCents === 1125 && rep.voidCents === 1125 && rep.netCents === 0 && rep.byDay[0].netCents === 0 && rep.byItem.every((i) => i.netCents === 0) && rep.byCashier[0].netCents === 0, rep);
  const hist = (await call(1, 'GET', '/sales?voidStatus=VOIDED')).b;
  check('history filter and receipt detail on Postgres', hist.total === 1 && (await call(1, 'GET', `/sales/${s1.saleId}`)).b.sale.void.voidReceiptNo === done.b.void.voidReceiptNo);
  check('the void slip loads', (await call(4, 'GET', `/voids/${done.b.void.voidId}`)).s === 200 && (await call(10, 'GET', `/voids/${done.b.void.voidId}`)).s === 404);
  const audit = (await pg.query("SELECT action, actor_id FROM audit_log WHERE action LIKE 'POS_VOID%' AND action <> 'POS_VOID_REFUSED' ORDER BY audit_id")).rows.map((r) => `${r.action}:${r.actor_id}`);
  check('audit: requested (cashier), approved (manager), completed (cashier); refused attempts are logged separately as WARN', audit.join() === 'POS_VOID_REQUESTED:1,POS_VOID_APPROVED:4,POS_VOID_COMPLETED:1', audit);

  // revoke, reject, cancel, expiry through the API on Postgres
  const s2 = await sale(1); const r2 = (await call(1, 'POST', `/sales/${s2.saleId}/void-requests`, { reason: REASON })).b.request;
  await call(5, 'POST', `/void-requests/${r2.id}/approve`, {});
  check('revoke by a head manager, then the cashier cannot complete', (await call(5, 'POST', `/void-requests/${r2.id}/revoke`, {})).s === 200 && (await call(1, 'POST', `/void-requests/${r2.id}/complete`)).s === 409);
  const r3 = (await call(1, 'POST', `/sales/${s2.saleId}/void-requests`, { reason: 'Asking again after the revoke' })).b.request;
  check('reject needs a note, then is recorded', (await call(6, 'POST', `/void-requests/${r3.id}/reject`, {})).s === 400 && (await call(6, 'POST', `/void-requests/${r3.id}/reject`, { note: 'No refund possible' })).s === 200);
  const r4 = (await call(1, 'POST', `/sales/${s2.saleId}/void-requests`, { reason: 'A third request for the same sale' })).b.request;
  check('cancel while pending', (await call(1, 'POST', `/void-requests/${r4.id}/cancel`)).s === 200);
  const r5 = (await call(1, 'POST', `/sales/${s2.saleId}/void-requests`, { reason: 'A fourth request, approved too late' })).b.request;
  await pg.exec(`UPDATE pos_void_requests SET status='APPROVED', decided_by=4, decided_at='${new Date(Date.now() - 5 * 3600e3).toISOString()}', approval_expires_at='${new Date(Date.now() - 3600e3).toISOString()}' WHERE request_id = ${r5.id}`);
  const late = await call(1, 'POST', `/void-requests/${r5.id}/complete`);
  check('an expired approval cannot be completed; it becomes EXPIRED with a system audit row', late.s === 409 && late.b.code === 'APPROVAL_EXPIRED' && (await one('SELECT status FROM pos_void_requests WHERE request_id = $1', [r5.id])).status === 'EXPIRED' && (await one("SELECT actor_type FROM audit_log WHERE action = 'POS_VOID_EXPIRED'")).actor_type === 'SYSTEM', late);

  // ---- the database's own rules, directly
  const s3 = await sale(1);
  const ins = (sale_, cin, by, extra = "'PENDING'") => `INSERT INTO pos_void_requests (sale_id, cinema_id, requested_by, reason, status, created_at) VALUES (${sale_}, ${cin}, ${by}, '${REASON}', ${extra}, '2026-12-22T01:00:00.000Z')`;
  await throws(ins(s3.saleId, 2, 1), /same cinema/, 'request: wrong cinema');
  await throws(ins(s3.saleId, 1, 2), /for this cashier/, 'request: another cashier');
  await throws(ins(s3.saleId, 1, 4), /for this cashier|POS_STAFF/, 'request: a manager cannot request');
  await throws(ins(9999, 1, 1), /must exist/, 'request: no such sale');
  await throws(ins(s1.saleId, 1, 1), /still be PAID/, 'request: an already voided sale');
  await throws(ins(s3.saleId, 1, 1, "'APPROVED'"), /starts PENDING|check/i, 'request: cannot start approved');
  const rid = (await one(`${ins(s3.saleId, 1, 1)} RETURNING request_id`)).request_id;
  const upd = (set) => `UPDATE pos_void_requests SET ${set} WHERE request_id = ${rid}`;
  const appr = (by) => upd(`status='APPROVED', decided_by=${by}, decided_at='2026-12-22T02:00:00.000Z', approval_expires_at='2026-12-22T17:00:00.000Z'`);
  await throws(ins(s3.saleId, 1, 1), /unique|duplicate/i, 'request: one open request per sale');
  await throws(appr(1), /check|approver/i, 'approve: the requester');
  await throws(appr(2), /approver is not allowed/, 'approve: another cashier');
  await throws(appr(7), /approver is not allowed/, 'approve: a customer');
  await throws(appr(10), /approver is not allowed/, 'approve: the other cinema\'s manager');
  await throws(upd("status='COMPLETED', completed_by=2, completed_at='x', decided_by=4, decided_at='x'"), /not allowed|reversal/, 'complete: not without a reversal');
  await throws(upd("reason='A completely different reason'"), /cannot change/, 'a request\'s reason is frozen');
  await throws(`DELETE FROM pos_void_requests WHERE request_id = ${rid}`, /never deleted/, 'a request is never deleted');
  await pg.exec(appr(5));
  await throws(upd('decided_by = 6'), /cannot change|not allowed/, 'the approval cannot be rewritten');
  await throws(upd("status='PENDING', decided_by=NULL, decided_at=NULL, approval_expires_at=NULL"), /not allowed/, 'no way back to PENDING');
  const row3 = await one('SELECT created_at, decided_at FROM pos_void_requests WHERE request_id = $1', [rid]);
  const mk = (o = {}) => { const v = { refund: 1125, cinema: 1, requester: 1, approver: 5, refunder: 1, at: '2026-12-22T05:00:00.000Z', day: '2026-12-22', reason: REASON, no: 'V-T', ...o }; return `INSERT INTO pos_voids (void_receipt_no, sale_id, request_id, cinema_id, refund_cents, currency, reason, requested_by, requested_at, approved_by, approved_at, refunded_by, refunded_at, void_day) VALUES ('${v.no}', ${s3.saleId}, ${rid}, ${v.cinema}, ${v.refund}, 'USD', '${v.reason}', ${v.requester}, '${row3.created_at}', ${v.approver}, '${row3.decided_at}', ${v.refunder}, '${v.at}', '${v.day}')`; };
  for (const [name, o, re] of [['wrong amount', { refund: 1124 }, /does not match/], ['wrong cinema', { cinema: 2 }, /does not match/], ['another requester', { requester: 2 }, /does not match/], ['another approver', { approver: 4 }, /does not match/],
    ['refunded by the approver', { refunder: 5 }, /check|does not match/i], ['refunded by another cashier', { refunder: 2 }, /does not match/], ['another reason', { reason: 'Some other reason entirely' }, /does not match/],
    ['wrong void day', { day: '2026-12-21' }, /does not match/], ['refunded after the approval expired', { at: '2026-12-23T05:00:00.000Z', day: '2026-12-23' }, /does not match/], ['refunded before the approval', { at: '2026-12-22T01:00:00.000Z' }, /does not match/]])
    await throws(mk(o), re, `reversal: ${name}`);
  // the shop day is Phnom Penh time: 17:30 UTC on the 22nd is already the 23rd there. Use a request whose approval allows it.
  await throws(mk({ at: '2026-12-22T17:30:00.000Z', day: '2026-12-22' }), /does not match/, 'reversal: UTC day is not the shop day');
  await pg.exec(mk());
  const after = await one('SELECT (SELECT status FROM pos_sales WHERE sale_id = $1) sale, (SELECT status FROM pos_void_requests WHERE request_id = $2) req', [s3.saleId, rid]);
  check('a matching reversal completes its request and marks the sale (by trigger)', after.sale === 'VOIDED' && after.req === 'COMPLETED', after);
  await throws(mk({ no: 'V-U' }), /unique|duplicate|does not match/i, 'reversal: a second one for the same sale or request');
  await throws("UPDATE pos_voids SET refund_cents = 1", /append-only/, 'reversals cannot be edited');
  await throws("DELETE FROM pos_voids", /append-only/, 'reversals cannot be deleted');
  await throws(`UPDATE pos_sales SET status = 'PAID' WHERE sale_id = ${s3.saleId}`, /append-only/, 'a voided sale cannot be un-voided');
  await throws(`UPDATE pos_sales SET total_cents = 1, status = 'VOIDED' WHERE sale_id = ${s1.saleId}`, /append-only/, 'a sale\'s money cannot change, even with VOIDED');
  await throws(`UPDATE pos_sales SET status = 'VOIDED' WHERE sale_id = ${s2.saleId}`, /append-only/, 'VOIDED without a reversal is refused');
  await throws('DELETE FROM pos_sales', /append-only/, 'sales cannot be deleted');
  await throws('UPDATE pos_sale_items SET quantity = 9', /append-only/, 'lines cannot be edited');

  // ---- Phnom Penh day: a refund at 18:30 UTC is already tomorrow's cash
  const s4 = await sale(1);
  const r6 = (await call(1, 'POST', `/sales/${s4.saleId}/void-requests`, { reason: 'Late evening refund test case' })).b.request;
  await pg.exec(`UPDATE pos_void_requests SET status='APPROVED', decided_by=4, decided_at='${new Date(Date.now() - 600e3).toISOString()}', approval_expires_at='${new Date(Date.now() + 86400e3).toISOString()}' WHERE request_id = ${r6.id}`);
  const row6 = await one('SELECT created_at, decided_at FROM pos_void_requests WHERE request_id = $1', [r6.id]);
  const late6 = `INSERT INTO pos_voids (void_receipt_no, sale_id, request_id, cinema_id, refund_cents, currency, reason, requested_by, requested_at, approved_by, approved_at, refunded_by, refunded_at, void_day)
    VALUES ('V-LATE', ${s4.saleId}, ${r6.id}, 1, 1125, 'USD', 'Late evening refund test case', 1, '${row6.created_at}', 4, '${row6.decided_at}', 1, '${new Date().toISOString()}', '1999-01-01')`;
  await throws(late6, /does not match/, 'a void_day that is not the Phnom Penh day of the refund is refused');
  const nowPP = (await one("SELECT to_char(now() AT TIME ZONE 'Asia/Phnom_Penh', 'YYYY-MM-DD') d")).d;
  await pg.exec(late6.replace("'1999-01-01'", `'${nowPP}'`));
  check('a void_day equal to the Phnom Penh day is accepted', (await one('SELECT status FROM pos_void_requests WHERE request_id = $1', [r6.id])).status === 'COMPLETED');

  // ---- recovery on the real engine: withdraw and reassign, through the routes and straight at the triggers
  await pg.exec("INSERT INTO users (user_id, username, role, cinema_id) VALUES (11,'cashD','POS_STAFF',1)"); role[11] = 'POS_STAFF';
  const one2 = async (who) => { const sl = await sale(who); const r = (await call(who, 'POST', `/sales/${sl.saleId}/void-requests`, { reason: REASON })).b.request; return { sl, r }; };
  const g1 = await one2(1); await call(4, 'POST', `/void-requests/${g1.r.id}/approve`, {});
  check('reassign without the cash attestation: 400 CASH_STATUS_UNCERTAIN', (await call(4, 'POST', `/void-requests/${g1.r.id}/reassign`, { assignTo: 2, note: 'Cashier went home sick' })).b.code === 'CASH_STATUS_UNCERTAIN');
  check('reassign to the other cinema\'s cashier: 400', (await call(4, 'POST', `/void-requests/${g1.r.id}/reassign`, { assignTo: 3, note: 'Cashier went home sick', cashNotReturned: true })).s === 400);
  check('reassign by the other cinema\'s manager: 404', (await call(10, 'POST', `/void-requests/${g1.r.id}/reassign`, { assignTo: 2, note: 'Cashier went home sick', cashNotReturned: true })).s === 404);
  const rs = await call(5, 'POST', `/void-requests/${g1.r.id}/reassign`, { assignTo: 2, note: 'Cashier went home sick', cashNotReturned: true });
  check('reassign by the head manager: 200, requester and approver preserved', rs.s === 200 && rs.b.request.assignedTo.id === 2 && rs.b.request.requestedBy.id === 1 && rs.b.request.decidedBy.id === 4, rs.b);
  check('the cashier who asked is refused (404); the new holder confirms (201)', (await call(1, 'POST', `/void-requests/${g1.r.id}/complete`)).s === 404 && (await call(2, 'POST', `/void-requests/${g1.r.id}/complete`)).s === 201);
  check('...the reversal names the holder as refunder, the requester and approver untouched', JSON.stringify(await one('SELECT requested_by, approved_by, refunded_by FROM pos_voids WHERE request_id = $1', [g1.r.id])) === JSON.stringify({ requested_by: 1, approved_by: 4, refunded_by: 2 }));
  check('a completed refund cannot be reassigned (409)', (await call(4, 'POST', `/void-requests/${g1.r.id}/reassign`, { assignTo: 11, note: 'Too late to do this', cashNotReturned: true })).s === 409);
  check('the hand-over is in the audit log', (await one("SELECT count(*)::int n FROM audit_log WHERE action = 'POS_VOID_REASSIGNED' AND entity_id = $1", [g1.sl.saleId])).n === 1);
  const g2 = await one2(1);
  check('withdraw while the cashier is still here: 409 NOT_STRANDED', (await call(4, 'POST', `/void-requests/${g2.r.id}/withdraw`, { note: 'Cashier left' })).b.code === 'NOT_STRANDED');
  await pg.exec('UPDATE users SET role = \'CUSTOMER\', cinema_id = NULL WHERE user_id = 1');
  const wd = await call(4, 'POST', `/void-requests/${g2.r.id}/withdraw`, { note: 'Cashier left' });
  check('withdraw once the cashier is gone: 200 WITHDRAWN, sale still PAID', wd.s === 200 && wd.b.request.status === 'WITHDRAWN' && (await one('SELECT status FROM pos_sales WHERE sale_id = $1', [g2.sl.saleId])).status === 'PAID', wd.b);
  await pg.exec("UPDATE users SET role = 'POS_STAFF', cinema_id = 1 WHERE user_id = 1");
  // straight at the database
  const g3 = await one2(1); await call(4, 'POST', `/void-requests/${g3.r.id}/approve`, {});
  const nowS = new Date().toISOString();
  const give = (to, by) => `UPDATE pos_void_requests SET assigned_to=${to}, assigned_by=${by}, assigned_at='${nowS}', assigned_note='n' WHERE request_id=${g3.r.id}`;
  await throws(give(3, 4), /POS_STAFF member of this cinema/, 'database: assigning to another cinema\'s cashier is refused');
  await throws(give(2, 10), /not allowed to reassign/, 'database: reassigning by another cinema\'s manager is refused');
  await throws(give(1, 4), /void|check/i, 'database: assigning back to the requester is refused');
  await throws(give(4, 4), /void|check/i, 'database: assigning to the approver is refused');
  await throws(`UPDATE pos_void_requests SET status='WITHDRAWN', closed_by=4, closed_at='${nowS}', closed_note='n' WHERE request_id=${g3.r.id}`, /no longer a POS_STAFF/, 'database: withdrawing a request of a cashier who is still here is refused');
  await pg.exec(give(2, 4));
  const insV = (by) => `INSERT INTO pos_voids (void_receipt_no, sale_id, request_id, cinema_id, refund_cents, currency, reason, requested_by, requested_at, approved_by, approved_at, refunded_by, refunded_at, void_day)
    SELECT 'V-REC-${by}', ${g3.sl.saleId}, ${g3.r.id}, 1, 1125, 'USD', reason, 1, created_at, decided_by, decided_at, ${by}, '${nowS}', '${ppDay}' FROM pos_void_requests WHERE request_id = ${g3.r.id}`;
  await throws(insV(1), /does not match/, 'database: after a hand-over the original requester cannot be the refunder');
  await throws(insV(11), /does not match/, 'database: nor can a cashier it was not handed to');
  await pg.exec(insV(2));
  check('database: the holder\'s reversal completes it', (await one('SELECT status FROM pos_void_requests WHERE request_id = $1', [g3.r.id])).status === 'COMPLETED');
  await throws(`UPDATE pos_void_requests SET assigned_to=11, assigned_by=4, assigned_at='${nowS}', assigned_note='n' WHERE request_id=${g3.r.id}`, /void request/, 'database: a completed refund cannot be reassigned');
  const repRec2 = (await call(5, 'GET', '/reports/summary')).b;
  check('reports still reconcile after recovery (net = gross - void)', repRec2.netCents === repRec2.grossCents - repRec2.voidCents, repRec2);

  // ---- 3C2 rollback
  await throws(sql('pos_phase3c2_recovery.rollback.postgres.sql'), /Withdrawn or reassigned/, '3C2 rollback refuses while a request is withdrawn or reassigned');
  const freshR = new PGlite();
  await freshR.exec(`
    CREATE TABLE cinemas (cinema_id SERIAL PRIMARY KEY, name TEXT); INSERT INTO cinemas (name) VALUES ('Aeon');
    CREATE TABLE users (user_id SERIAL PRIMARY KEY, username TEXT, role TEXT DEFAULT 'CUSTOMER', cinema_id INTEGER REFERENCES cinemas(cinema_id), status TEXT NOT NULL DEFAULT 'ACTIVE', token_version INTEGER NOT NULL DEFAULT 0, must_change_password INTEGER NOT NULL DEFAULT 0, password_expires_at TEXT, password_changed_at TEXT, status_reason TEXT, status_changed_at TEXT, status_changed_by INTEGER);
    ALTER TABLE users ADD CONSTRAINT users_role_check CHECK (role IN ('CUSTOMER','MANAGER','TICKET_STAFF','SUPERADMIN'));
    CREATE TABLE concessions (item_id SERIAL PRIMARY KEY, name TEXT, price REAL);
    CREATE TABLE branches (branch_id SERIAL PRIMARY KEY, cinema_id INTEGER, status TEXT DEFAULT 'ACTIVE');
    CREATE TABLE audit_log (audit_id SERIAL PRIMARY KEY, action TEXT);
  `);
  await freshR.exec(sql('pos_phase3a.postgres.sql'));
  try { await freshR.exec(sql('pos_phase3c2_recovery.postgres.sql')); check('3C2 refuses to run before 3C', false, 'did not throw'); } catch (e) { check('3C2 refuses to run before 3C', /void tables are missing/.test(e.message), e.message.split('\n')[0]); await freshR.exec('ROLLBACK').catch(() => {}); }
  await freshR.exec(sql('pos_phase3c_voids.postgres.sql')); await freshR.exec(sql('pos_phase3c2_recovery.postgres.sql'));
  await freshR.exec(sql("pos_phase3c2_recovery.rollback.postgres.sql"));
  check('3C2 rollback runs when nothing was withdrawn or reassigned', true);
  const cons = (await freshR.query("SELECT conname FROM pg_constraint WHERE conrelid = 'pos_void_requests'::regclass AND contype = 'c' AND pg_get_constraintdef(oid) LIKE '%PENDING%' ORDER BY 1")).rows.map((r) => r.conname).join();
  check('...the 3C checks are back (no WITHDRAWN, no assigned check)', cons === 'pos_void_req_shape_ck,pos_void_req_status_ck' && !(await freshR.query("SELECT 1 FROM pg_constraint WHERE conname = 'pos_void_req_assigned_ck'")).rows.length);
  await freshR.exec(sql('pos_phase3c2_recovery.postgres.sql'));
  check('...and 3C2 can be applied again afterwards', (await freshR.query("SELECT count(*)::int n FROM pg_constraint WHERE conname = 'pos_void_req_assigned_ck'")).rows[0].n === 1);

  // ---- rollback script
  const voidsBefore = (await one('SELECT count(*)::int n FROM pos_voids')).n;
  await throws(sql('pos_phase3c_voids.rollback.postgres.sql'), /Voids exist/, 'rollback refuses while a void exists');
  check('...and changed nothing', (await one('SELECT count(*)::int n FROM pos_voids')).n === voidsBefore && voidsBefore === 6 && (await one("SELECT count(*)::int n FROM pg_trigger WHERE tgname = 'pos_voids_insert_check'")).n === 1);

  // a fresh database with no voids: rollback runs, restores the strict trigger, and 3C can be applied again
  const fresh = new PGlite();
  const stubs = (await pg.query("SELECT 1")).rows && null; void stubs;
  await fresh.exec(`
    CREATE TABLE cinemas (cinema_id SERIAL PRIMARY KEY, name TEXT); INSERT INTO cinemas (name) VALUES ('Aeon');
    CREATE TABLE users (user_id SERIAL PRIMARY KEY, username TEXT, role TEXT DEFAULT 'CUSTOMER', cinema_id INTEGER REFERENCES cinemas(cinema_id), status TEXT NOT NULL DEFAULT 'ACTIVE', token_version INTEGER NOT NULL DEFAULT 0, must_change_password INTEGER NOT NULL DEFAULT 0, password_expires_at TEXT, password_changed_at TEXT, status_reason TEXT, status_changed_at TEXT, status_changed_by INTEGER);
    ALTER TABLE users ADD CONSTRAINT users_role_check CHECK (role IN ('CUSTOMER','MANAGER','TICKET_STAFF','SUPERADMIN'));
    CREATE TABLE concessions (item_id SERIAL PRIMARY KEY, name TEXT, price REAL);
    CREATE TABLE branches (branch_id SERIAL PRIMARY KEY, cinema_id INTEGER, status TEXT DEFAULT 'ACTIVE');
    CREATE TABLE audit_log (audit_id SERIAL PRIMARY KEY, action TEXT);
  `);
  await fresh.exec(sql('pos_phase3a.postgres.sql')); await fresh.exec(sql('pos_phase3c_voids.postgres.sql'));
  await fresh.exec(sql('pos_phase3c_voids.rollback.postgres.sql'));
  check('rollback runs on a database with no voids', true);
  const trig = (await fresh.query("SELECT tgname FROM pg_trigger WHERE NOT tgisinternal AND tgrelid = 'pos_sales'::regclass")).rows.map((r) => r.tgname);
  check('...and puts the strict 3A trigger back on pos_sales', trig.join() === 'pos_sales_no_change');
  await fresh.exec(sql('pos_phase3c_voids.postgres.sql'));
  check('...and 3C can be applied again afterwards', (await fresh.query("SELECT count(*)::int n FROM pg_trigger WHERE tgname = 'pos_voids_after_insert'")).rows[0].n === 1);

  server.close();
  assert.strictEqual(bad, 0, `${bad} of ${ok + bad} checks failed (see FAIL lines above)`);
});
