// HR-4b scan routes on a real Postgres engine (PGlite, in memory) through the REAL postgres adapter (placeholders, RETURNING ids, bigint as text, transactions, the advisory
// lock call) on the schema the migration files build. What the SQLite tests cannot show: the Postgres dialect of the scan queries, the plpgsql binding trigger, and the
// "HR-4b SQL not run yet" case with Postgres' own error text. Two requests racing for one ticket cannot happen on ONE connection: the real-pool race stays PENDING, like
// HR-1 to HR-4a (the unique index and the per-person lock are the floor; the SQLite test fires two at once). Never Neon.
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const express = require('express');

process.env.JWT_SECRET ||= 'test-only-secret';
for (const k of ['HR_WRITE_LIMIT_PER_MIN', 'HR_READ_LIMIT_PER_MIN', 'HR_SCAN_LIMIT_PER_MIN', 'LIFECYCLE_LIMIT_PER_MIN']) process.env[k] = '100000';
const PEPPER = 'pg-scan-pepper-0123456789-0123456789-abcdef';
process.env.HR_CARD_TOKEN_PEPPER = PEPPER;
const sql = (f) => fs.readFileSync(path.join(__dirname, '..', '..', 'sql', f), 'utf8');
const MGR1 = 4, SUPER = 6, MGR2 = 10, HRA = 11;
const ROLE = { 4: 'MANAGER', 6: 'SUPERADMIN', 10: 'MANAGER', 11: 'HR' };

test('HR-4b scan on Postgres through the real adapter: preview, single-use confirmation, the HR-3 rules, isolation, generic refusals, a clean scan log, the missing-table case', { timeout: 240000 }, async (t) => {
  const { PGlite } = await import('@electric-sql/pglite');
  const pg = new PGlite({ parsers: { 20: (v) => v, 1700: (v) => v } });
  const run = async (text, values) => { const r = await pg.query(text, values); return { rows: r.rows, rowCount: r.affectedRows || r.rows.length }; };
  class Pool { on() {} async connect() { return { query: run, release() {} }; } query(text, values) { return run(text, values); } }
  const pgPath = require.resolve('pg');
  require.cache[pgPath] = { id: pgPath, filename: pgPath, loaded: true, exports: { Pool } };
  const adapter = require('../db/postgres-adapter');
  await adapter.initPool();
  const db = adapter.makeDb();
  require.cache[require.resolve('../db')] = { exports: { getDb: () => db, USE_POSTGRES: true, USE_ORACLE: false }, loaded: true };
  const { sign } = require('../config/auth');
  const { jpeg } = require('../utils/imageFixtures');
  const shopTime = require('../utils/shopTime');
  const scanMod = require('./hrScan');
  const R = require('../hr/shiftRules');

  await pg.exec(`
    CREATE TABLE cinemas (cinema_id SERIAL PRIMARY KEY, name TEXT); INSERT INTO cinemas (name) VALUES ('Aeon'),('Chip');
    CREATE TABLE users (user_id SERIAL PRIMARY KEY, username TEXT NOT NULL UNIQUE, email TEXT NOT NULL UNIQUE, password_hash TEXT, role TEXT DEFAULT 'CUSTOMER',
      full_name TEXT, phone TEXT, created_at TEXT, google_id TEXT UNIQUE, picture_url TEXT, cinema_id INTEGER REFERENCES cinemas(cinema_id));
    ALTER TABLE users ADD CONSTRAINT users_role_check CHECK (role IN ('CUSTOMER','MANAGER','TICKET_STAFF','POS_STAFF','SUPERADMIN'));
    CREATE TABLE concessions (item_id SERIAL PRIMARY KEY, name TEXT, name_km TEXT, category TEXT, item_size TEXT, price REAL, image_url TEXT, description TEXT, available INTEGER DEFAULT 1);
    CREATE TABLE branches (branch_id SERIAL PRIMARY KEY, name TEXT, name_km TEXT, address TEXT, address_km TEXT, map_url TEXT, cinema_id INTEGER, is_active INTEGER DEFAULT 1, status TEXT NOT NULL DEFAULT 'ACTIVE', sort_order INTEGER DEFAULT 0);
    INSERT INTO branches (name, cinema_id) VALUES ('Aeon Mall', 1), ('Chip Mong', 2);
    CREATE TABLE audit_log (audit_id SERIAL PRIMARY KEY, actor_type TEXT NOT NULL CHECK (actor_type IN ('USER','DEVICE','SYSTEM')), actor_id INTEGER, action TEXT NOT NULL, entity TEXT NOT NULL,
      entity_id INTEGER, severity TEXT NOT NULL DEFAULT 'INFO' CHECK (severity IN ('INFO','WARN','ALERT')), detail_json TEXT, ip TEXT, created_at TEXT NOT NULL);
  `);
  for (const f of ['pos_phase3a.postgres.sql', 'pos_phase3c_voids.postgres.sql', 'pos_phase3c2_recovery.postgres.sql', 'account_lifecycle.postgres.sql', 'hr_phase1.postgres.sql', 'hr_phase2.postgres.sql', 'hr_phase3.postgres.sql', 'hr_phase4a.postgres.sql']) await pg.exec(sql(f));
  await pg.exec(`INSERT INTO users (user_id, username, email, role, cinema_id, status) VALUES (4,'mgr1','m1@x.test','MANAGER',1,'ACTIVE'),(6,'boss','b@x.test','SUPERADMIN',NULL,'ACTIVE'),(10,'mgr2','m2@x.test','MANAGER',2,'ACTIVE'),(11,'hrA','ha@x.test','HR',NULL,'ACTIVE')`);

  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json());
  app.use('/api/hr', require('./hrCards'));
  app.use('/api/hr', require('./hrAttendance'));
  app.use('/api/hr', scanMod);
  app.use('/api/hr', require('./hrShifts'));
  app.use('/api/hr', require('./hr'));
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  const realNow = shopTime.shopNow, realClock = scanMod.clock.now;
  t.after(() => { server.close(); shopTime.shopNow = realNow; scanMod.clock.now = realClock; });
  const base = `http://127.0.0.1:${server.address().port}`;
  let n = 0; const bad = [];
  const ok = (cond, label, extra) => { n++; if (!cond) { bad.push(`${label}${extra === undefined ? '' : ' ' + JSON.stringify(extra)}`); console.log('FAIL', bad[bad.length - 1]); } };
  const tokens = new Map(); // one token per user, like a real login: the ticket is bound to the login's issue time
  const bearer = (who) => { if (!who) return {}; if (!tokens.has(who)) tokens.set(who, sign({ user_id: who, username: 'x', role: ROLE[who] })); return { Authorization: `Bearer ${tokens.get(who)}` }; };
  const call = async (who, method, p, body) => {
    const res = await fetch(base + p, { method, headers: { 'Content-Type': 'application/json', ...bearer(who) }, body: method === 'GET' ? undefined : JSON.stringify(body || {}) });
    const text = await res.text(); let json = null; try { json = JSON.parse(text); } catch { /* not json */ }
    return { status: res.status, body: json, text };
  };
  const rows = async (q, p) => (await pg.query(q, p)).rows;
  const today = shopTime.shopDay(new Date());
  const day = R.addDays(R.mondayOf(R.addDays(today, 14)), 1);
  const clock = (hm) => { shopTime.shopNow = () => `${day}T${hm}`; };
  let T = Date.now(); scanMod.clock.now = () => T;
  const mk = async (name, cinemaId = 1) => {
    const e = (await call(HRA, 'POST', '/api/hr/employees', { fullName: name, position: 'Usher', department: 'FRONT_OF_HOUSE', hireDate: R.addDays(today, -30), cinemaId })).body.id;
    await fetch(`${base}/api/hr/employees/${e}/photo`, { method: 'PUT', headers: { 'Content-Type': 'application/octet-stream', ...bearer(HRA) }, body: jpeg() });
    const c = await call(HRA, 'POST', `/api/hr/employees/${e}/card`);
    return { e, token: c.body.token };
  };
  const plan = async (e, st, et, cinemaId = 1) => (await call(HRA, 'POST', '/api/hr/roster/shifts', { shifts: [{ employeeId: e, cinemaId, kind: 'WORK', date: day, startTime: st, endTime: et }] })).body.created[0].id;

  // ---- before the HR-4b SQL: Postgres' own "relation does not exist"; the manual buttons keep working
  const early = await mk('Chan Dara'); const sh1 = await plan(early.e, '09:00', '17:00'); clock('09:00');
  const r0 = await call(MGR1, 'POST', '/api/hr/attendance/scan', { token: early.token, cinemaId: 1 });
  ok(r0.status === 503 && r0.body.code === 'SCANS_NOT_SET_UP', 'scan before the HR-4b SQL: 503', [r0.status, r0.text.slice(0, 120)]);
  ok((await call(MGR1, 'POST', '/api/hr/attendance/scan/confirm', { ticket: 'ST1.' + 'a'.repeat(43) })).body.code === 'SCANS_NOT_SET_UP', 'confirm before the HR-4b SQL: 503');
  const usersBefore = JSON.stringify(await rows('SELECT * FROM users ORDER BY user_id'));
  await pg.exec(sql('hr_phase4b.postgres.sql'));
  ok(JSON.stringify(await rows('SELECT * FROM users ORDER BY user_id')) === usersBefore, 'the HR-4b migration changed no users row');

  // ---- preview and confirm
  const pv = await call(MGR1, 'POST', '/api/hr/attendance/scan', { token: early.token, cinemaId: 1 });
  ok(pv.status === 200 && pv.body.action === 'IN' && /^ST1\.[A-Za-z0-9_-]{43}$/.test(pv.body.ticket) && pv.body.photo.startsWith('data:image/jpeg;base64,') && pv.body.person.fullName === 'Chan Dara', 'preview: action IN with name, photo and a ticket', pv.text.slice(0, 160));
  ok((await rows('SELECT count(*)::int AS n FROM attendance'))[0].n === 0, 'the preview wrote nothing to attendance');
  const cf = await call(MGR1, 'POST', '/api/hr/attendance/scan/confirm', { ticket: pv.body.ticket });
  const att = await rows('SELECT clock_in_at, in_by FROM attendance WHERE shift_id = $1', [sh1]);
  ok(cf.status === 201 && att.length === 1 && att[0].clock_in_at === `${day}T09:00` && Number(att[0].in_by) === MGR1, 'confirm: recorded with the server clock by the scanner', [cf.status, att]);
  const log = await rows('SELECT result FROM card_scans ORDER BY scan_id');
  ok(JSON.stringify(log.map((r) => r.result).slice(-2)) === '["PREVIEW_ALLOWED","RECORDED_IN"]', 'the scan log has the preview and the recording', log);
  ok((await call(MGR1, 'POST', '/api/hr/attendance/scan/confirm', { ticket: pv.body.ticket })).body.code === 'TICKET_USED', 'the ticket is single-use');
  const dup = await call(MGR1, 'POST', '/api/hr/attendance/scan', { token: early.token, cinemaId: 1 });
  ok(dup.status === 409 && dup.body.code === 'DUPLICATE_SCAN' && !dup.body.ticket, 'a second scan of the same card: duplicate, no ticket', dup.text.slice(0, 120));
  T += 61_000; clock('17:05');
  const out = await call(MGR1, 'POST', '/api/hr/attendance/scan', { token: early.token, cinemaId: 1 });
  const cfo = await call(MGR1, 'POST', '/api/hr/attendance/scan/confirm', { ticket: out.body.ticket });
  ok(out.body.action === 'OUT' && cfo.status === 200 && (await rows('SELECT clock_out_at FROM attendance WHERE shift_id = $1', [sh1]))[0].clock_out_at === `${day}T17:05`, 'check-out through the scan', [out.text.slice(0, 100), cfo.status]);

  // ---- binding and expiry
  clock('09:00'); const g = await mk('Sok Visal'); const sh2 = await plan(g.e, '09:00', '17:00');
  const pg2 = await call(MGR1, 'POST', '/api/hr/attendance/scan', { token: g.token, cinemaId: 1 });
  ok((await call(SUPER, 'POST', '/api/hr/attendance/scan/confirm', { ticket: pg2.body.ticket })).status === 404, 'another user cannot confirm');
  T += 60_001;
  const late = await call(MGR1, 'POST', '/api/hr/attendance/scan/confirm', { ticket: pg2.body.ticket });
  ok(late.status === 409 && late.body.code === 'TICKET_EXPIRED' && (await rows('SELECT count(*)::int AS n FROM attendance WHERE shift_id = $1', [sh2]))[0].n === 0, 'an expired ticket records nothing', late.text.slice(0, 100));
  // revoked between preview and confirm
  const pg3 = await call(MGR1, 'POST', '/api/hr/attendance/scan', { token: g.token, cinemaId: 1 });
  await call(HRA, 'POST', `/api/hr/employees/${g.e}/card/revoke`, { reason: 'Lost on the bus' });
  const rv = await call(MGR1, 'POST', '/api/hr/attendance/scan/confirm', { ticket: pg3.body.ticket });
  ok(rv.status === 422 && rv.body.code === 'CARD_NOT_VALID' && (await rows('SELECT count(*)::int AS n FROM attendance WHERE shift_id = $1', [sh2]))[0].n === 0, 'a card revoked after the preview cannot be confirmed', rv.text.slice(0, 100));

  // ---- generic refusals, isolation
  const unknown = 'LC1.' + crypto.randomBytes(32).toString('base64url');
  const bads = [await call(MGR1, 'POST', '/api/hr/attendance/scan', { token: unknown, cinemaId: 1 }), await call(MGR1, 'POST', '/api/hr/attendance/scan', { token: g.token, cinemaId: 1 }), await call(MGR1, 'POST', '/api/hr/attendance/scan', { token: 'junk', cinemaId: 1 })];
  ok(bads.every((r) => r.status === 422) && new Set(bads.map((r) => r.text)).size === 1, 'unknown, revoked and malformed cards answer identically', bads.map((r) => r.status));
  const h = await mk('Kim Sreyneang'); await plan(h.e, '09:00', '17:00');
  const iso = await call(MGR2, 'POST', '/api/hr/attendance/scan', { token: h.token, cinemaId: 2 });
  ok(iso.status === 409 && iso.body.code === 'NOTHING_TO_RECORD' && !iso.text.includes('Kim') && !iso.text.includes('data:image'), 'another branch\'s manager gets "nothing to record", no name, no photo', iso.text.slice(0, 120));
  ok((await call(MGR2, 'POST', '/api/hr/attendance/scan', { token: h.token, cinemaId: 1 })).status === 404, 'a foreign branch id is 404');
  const w = await rows("SELECT severity, detail_json FROM audit_log WHERE action = 'HR_CARD_SCAN_DENIED'");
  ok(w.length >= 1 && w.every((x) => x.severity === 'WARN'), 'the revoked card used at a scanner is a WARN audit row', w);

  // ---- nothing secret in the log; no pepper
  const everything = JSON.stringify(await rows('SELECT * FROM card_scans')) + JSON.stringify(await rows('SELECT * FROM audit_log'));
  const hashes = (await rows('SELECT token_hash FROM employee_cards')).map((r) => r.token_hash);
  ok(![early.token, g.token, h.token, unknown, pv.body.ticket, ...hashes].some((x) => everything.includes(x)), 'no token, no card hash and no ticket in the scan log or the audit log');
  ok((await rows('SELECT length(ticket_hash) AS l FROM card_scans WHERE ticket_hash IS NOT NULL')).every((r) => r.l === 64), 'tickets are stored only as a 64-character hash');
  delete process.env.HR_CARD_TOKEN_PEPPER;
  const np = await call(MGR1, 'POST', '/api/hr/attendance/scan', { token: h.token, cinemaId: 1 }); const before = (await rows('SELECT count(*)::int AS n FROM card_scans'))[0].n;
  process.env.HR_CARD_TOKEN_PEPPER = PEPPER;
  ok(np.status === 503 && np.body.code === 'CARD_NOT_CONFIGURED' && (await rows('SELECT count(*)::int AS n FROM card_scans'))[0].n === before, 'no pepper: 503 and nothing written');
  assert.deepStrictEqual(bad, [], `${bad.length} of ${n} checks failed`);
  console.log(`hrScanPg: ${n} checks`);
});
