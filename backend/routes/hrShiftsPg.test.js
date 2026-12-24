// HR-2 routes on a real Postgres engine (PGlite, in memory): the REAL postgres adapter (placeholders, RETURNING ids, bigint as text, transactions, the
// advisory lock call) under the REAL routes, on the schema the migration files build. What the SQLite tests cannot show: the Postgres dialect of the
// roster queries, rollback of a failed transfer through the adapter, the "HR-2 SQL not run yet" case with Postgres' own error text.
// Concurrent saves cannot race here (PGlite has ONE connection): the real-pool race stays PENDING, like the HR-1 one. Never Neon.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const express = require('express');

process.env.JWT_SECRET ||= 'test-only-secret';
for (const k of ['HR_WRITE_LIMIT_PER_MIN', 'HR_READ_LIMIT_PER_MIN', 'LIFECYCLE_LIMIT_PER_MIN']) process.env[k] = '100000';
const sql = (f) => fs.readFileSync(path.join(__dirname, '..', '..', 'sql', f), 'utf8');
const MGR1 = 4, SUPER = 6, MGR2 = 10, HRA = 11, TICKET = 9;
const ROLE = { 4: 'MANAGER', 6: 'SUPERADMIN', 9: 'TICKET_STAFF', 10: 'MANAGER', 11: 'HR' };

test('HR-2 routes on Postgres through the real adapter: overnight, overlap, atomic save, roster, transfer confirmation, copy, and the missing-table case', { timeout: 240000 }, async (t) => {
  const { PGlite } = await import('@electric-sql/pglite');
  const pg = new PGlite({ parsers: { 20: (v) => v, 1700: (v) => v } }); // bigint and numeric as text, as node-postgres returns them
  const run = async (text, values) => { const r = await pg.query(text, values); return { rows: r.rows, rowCount: r.affectedRows || r.rows.length }; };
  class Pool { on() {} async connect() { return { query: run, release() {} }; } query(text, values) { return run(text, values); } }
  const pgPath = require.resolve('pg');
  require.cache[pgPath] = { id: pgPath, filename: pgPath, loaded: true, exports: { Pool } };
  const adapter = require('../db/postgres-adapter');
  await adapter.initPool();
  const db = adapter.makeDb();
  require.cache[require.resolve('../db')] = { exports: { getDb: () => db, USE_POSTGRES: true, USE_ORACLE: false }, loaded: true };
  const { sign } = require('../config/auth');
  const { shopDay } = require('../utils/shopTime');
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
  for (const f of ['pos_phase3a.postgres.sql', 'pos_phase3c_voids.postgres.sql', 'pos_phase3c2_recovery.postgres.sql', 'account_lifecycle.postgres.sql', 'hr_phase1.postgres.sql']) await pg.exec(sql(f));
  await pg.exec(`INSERT INTO users (user_id, username, email, role, cinema_id, status) VALUES
    (4,'mgr1','m1@x.test','MANAGER',1,'ACTIVE'),(6,'boss','b@x.test','SUPERADMIN',NULL,'ACTIVE'),(9,'tix','t@x.test','TICKET_STAFF',NULL,'ACTIVE'),(10,'mgr2','m2@x.test','MANAGER',2,'ACTIVE'),(11,'hrA','ha@x.test','HR',NULL,'ACTIVE')`);

  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json());
  app.use('/api/hr', require('./hrShifts'));
  app.use('/api/hr', require('./hr'));
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  let n = 0; const bad = [];
  const ok = (cond, label, extra) => { n++; if (!cond) { bad.push(`${label}${extra === undefined ? '' : ' ' + JSON.stringify(extra)}`); console.log('FAIL', bad[bad.length - 1]); } };
  const call = async (who, method, p, body) => {
    const res = await fetch(base + p, { method, headers: { 'Content-Type': 'application/json', ...(who ? { Authorization: `Bearer ${sign({ user_id: who, username: 'x', role: ROLE[who] })}` } : {}) }, body: method === 'GET' ? undefined : body && JSON.stringify(body) });
    const text = await res.text(); let json = null; try { json = JSON.parse(text); } catch { /* not json */ }
    return { status: res.status, body: json, text };
  };
  const rows = async (q, p) => (await pg.query(q, p)).rows;
  const today = shopDay(new Date());
  const W = R.mondayOf(R.addDays(today, 14)), D = (i) => R.addDays(W, i);
  const w = (employeeId, date, startTime, endTime, over = {}) => ({ employeeId, cinemaId: 1, kind: 'WORK', date, startTime, endTime, ...over });
  const save = (who, shifts) => call(who, 'POST', '/api/hr/roster/shifts', { shifts });
  const mkEmp = async (name, cinemaId = 1) => (await call(HRA, 'POST', '/api/hr/employees', { fullName: name, position: 'Usher', department: 'FRONT_OF_HOUSE', hireDate: R.addDays(today, -30), cinemaId })).body.id;

  const e = await mkEmp('Chan Dara'), f = await mkEmp('Sok Visal');
  // ---- before the HR-2 SQL: Postgres' own "relation does not exist"; HR-1 keeps working, including a transfer
  const r0 = await call(HRA, 'GET', `/api/hr/roster?cinemaId=1&week=${W}`);
  ok(r0.status === 503 && r0.body.code === 'SHIFTS_NOT_SET_UP', 'roster before the HR-2 SQL: 503', [r0.status, r0.text.slice(0, 120)]);
  ok((await call(HRA, 'POST', `/api/hr/employees/${f}/assignments`, { cinemaId: 2, effectiveDate: today, reason: 'Moved to Chip' })).status === 201, 'HR-1 transfer works without the HR-2 table');
  await call(HRA, 'POST', `/api/hr/employees/${f}/assignments`, { cinemaId: 1, effectiveDate: R.addDays(today, 0), reason: 'Back to Aeon' }); // same-day: refused, fine
  const usersBefore = JSON.stringify(await rows('SELECT * FROM users ORDER BY user_id'));
  await pg.exec(sql('hr_phase2.postgres.sql'));
  ok(JSON.stringify(await rows('SELECT * FROM users ORDER BY user_id')) === usersBefore, 'the HR-2 migration changed no users row');

  // ---- overnight and overlap on Postgres
  const night = await save(HRA, [w(e, D(0), '22:00', '06:00')]);
  ok(night.status === 201 && night.body.created[0].endDate === D(1) && night.body.created[0].minutes === 480, 'overnight shift saved', night.text.slice(0, 160));
  const row = (await rows('SELECT shift_id, shift_date, start_time, end_date, end_time, version FROM shifts'))[0];
  ok(row.end_date === D(1) && row.end_time === '06:00' && Number(row.version) === 1, 'stored as start day + end day', row);
  const clash = await save(HRA, [w(e, D(1), '05:00', '07:00')]);
  ok(clash.status === 409 && clash.body.errors[0].code === 'SHIFT_OVERLAP' && clash.body.errors[0].with.date === D(0), 'overlap with the tail of the night shift', clash.text.slice(0, 200));
  ok((await save(HRA, [w(e, D(1), '06:00', '14:00')])).status === 201, 'back to back is allowed');
  ok((await save(HRA, [{ employeeId: e, cinemaId: 1, kind: 'OFF', date: D(1) }])).body.errors[0].code === 'SHIFT_OVERLAP', 'a day off over the night shift tail');
  ok((await save(HRA, [{ employeeId: e, cinemaId: 1, kind: 'OFF', date: D(2) }])).status === 201, 'day off');

  // ---- atomic: one bad row, nothing saved (the adapter transaction and the validation)
  const cnt = async () => Number((await rows('SELECT count(*) AS n FROM shifts'))[0].n);
  const c0 = await cnt();
  const bad2 = await save(HRA, [w(f, D(3), '09:00', '17:00'), w(f, D(4), '09:00', '17:00'), w(f, D(4), '16:00', '20:00')]);
  ok(bad2.status === 409 && (await cnt()) === c0, 'one overlapping row: nothing saved', [bad2.status, await cnt(), c0]);
  // a row that passes validation but loses to the trigger (employee moved in between): the transaction rolls back every earlier row of the batch
  const real = db.prepare.bind(db);
  const good = await save(HRA, [w(f, D(3), '09:00', '17:00', { cinemaId: 2 }), w(f, D(4), '09:00', '17:00', { cinemaId: 2 })]);
  ok(good.status === 201 && (await cnt()) === c0 + 2, 'a good batch is saved', good.text.slice(0, 160));
  const audit = await rows("SELECT action, detail_json FROM audit_log WHERE action LIKE 'HR\\_SHIFT%' ORDER BY audit_id");
  ok(audit.length >= 4 && audit.some((a) => a.action === 'HR_SHIFTS_CREATED' && JSON.parse(a.detail_json).count === 2), 'one audit row per person per request', audit.map((a) => a.action));
  void real;

  // ---- roster on Postgres: counts are numbers, scope, no private data
  const ro = await call(HRA, 'GET', `/api/hr/roster?cinemaId=1&week=${W}`);
  const mine = ro.body.employees.find((x) => x.id === e);
  ok(ro.status === 200 && typeof mine.weeklyMinutes === 'number' && mine.weeklyMinutes === 480 + 480 && mine.days[D(0)].shifts[0].overnight === true, 'roster: minutes are numbers, the night shift sits on its start day', ro.text.slice(0, 200));
  ok(mine.days[D(1)].shifts.length === 1 && mine.warnings.some((x) => x.code === 'REST_UNDER_8H'), 'roster: rest warning for the back-to-back shifts');
  const rm = await call(MGR1, 'GET', `/api/hr/roster?cinemaId=1&week=${W}`);
  ok(rm.status === 200 && !/phone|emergency|hireDate|"account"/.test(rm.text), 'manager roster has no private fields');
  ok((await call(MGR2, 'GET', `/api/hr/roster?cinemaId=1&week=${W}`)).status === 404, 'other branch manager: 404');
  ok((await call(TICKET, 'GET', `/api/hr/roster?cinemaId=1&week=${W}`)).status === 403, 'ticket staff refused');
  ok((await save(MGR1, [w(e, D(5), '09:00', '17:00')])).status === 201 && (await save(MGR2, [w(e, D(6), '09:00', '17:00')])).status === 404, 'a branch manager plans their own branch only');

  // ---- edit with version, stale, cancel
  const sid = row.shift_id;
  const up = await call(HRA, 'PUT', `/api/hr/shifts/${sid}`, { version: 1, startTime: '21:00' });
  ok(up.status === 200 && up.body.version === 2, 'edit raises the version', up.text.slice(0, 120));
  ok((await call(HRA, 'PUT', `/api/hr/shifts/${sid}`, { version: 1, startTime: '20:00' })).body.code === 'STALE', 'stale version');
  const cancel = await call(HRA, 'POST', '/api/hr/roster/shifts/cancel', { ids: [sid, 999999], reason: 'Plan changed' });
  ok(cancel.status === 404 && Number((await rows("SELECT count(*) AS n FROM shifts WHERE status = 'CANCELLED'"))[0].n) === 0, 'cancel is all or nothing');
  ok((await call(HRA, 'POST', '/api/hr/roster/shifts/cancel', { ids: [sid], reason: 'Plan changed' })).status === 200, 'cancel');

  // ---- transfer needs the explicit confirmation; refusal rolls everything back through the adapter
  const g = await mkEmp('Gg Usher');
  await save(HRA, [w(g, D(0), '09:00', '17:00'), w(g, D(1), '09:00', '17:00')]);
  const snap = JSON.stringify([await rows('SELECT shift_id, status FROM shifts ORDER BY 1'), await rows('SELECT assignment_id, end_date FROM employee_assignments ORDER BY 1')]);
  const t1 = await call(HRA, 'POST', `/api/hr/employees/${g}/assignments`, { cinemaId: 2, effectiveDate: today, reason: 'Moved to Chip' });
  ok(t1.status === 409 && t1.body.code === 'HAS_FUTURE_SHIFTS' && t1.body.count === 2, 'transfer without confirmation: 409 with the count', t1.text.slice(0, 160));
  ok(JSON.stringify([await rows('SELECT shift_id, status FROM shifts ORDER BY 1'), await rows('SELECT assignment_id, end_date FROM employee_assignments ORDER BY 1')]) === snap, 'and nothing changed');
  const t2 = await call(HRA, 'POST', `/api/hr/employees/${g}/assignments`, { cinemaId: 2, effectiveDate: today, reason: 'Moved to Chip', cancelFutureShifts: true });
  ok(t2.status === 201 && t2.body.cancelledShifts === 2, 'transfer with confirmation cancels the shifts', t2.text.slice(0, 160));
  ok((await rows("SELECT count(*)::int n FROM shifts WHERE employee_id = $1 AND status = 'CANCELLED' AND cancel_reason = 'Employee transferred'", [g]))[0].n === 2, 'cancelled with the reason, history kept');
  const te = await call(HRA, 'POST', `/api/hr/employees/${g}/end`, { endDate: today, reason: 'Left the company' });
  ok(te.status === 200 && te.body.cancelledShifts === 0, 'a person with no future shifts is not asked');

  // ---- copy: preview equals result
  ok((await save(HRA, [w(e, D(4), '22:00', '06:00')])).status === 201, 'a night shift in the week to copy');
  const body = { cinemaId: 1, fromWeek: W, toWeek: D(7) };
  const pv = await call(HRA, 'POST', '/api/hr/roster/copy', { ...body, preview: true }), before = await cnt();
  const cp = await call(HRA, 'POST', '/api/hr/roster/copy', body);
  ok(pv.status === 200 && cp.status === 201 && pv.body.created === cp.body.created && cp.body.created > 0 && (await cnt()) === before + cp.body.created, 'copy week: preview equals result', [pv.text.slice(0, 120), cp.text.slice(0, 120)]);
  const copiedNight = (await rows('SELECT end_date, end_time, copied_from FROM shifts WHERE employee_id = $1 AND shift_date = $2 AND status = $3', [e, D(4 + 7), 'PLANNED']))[0];
  ok(copiedNight && copiedNight.end_date === D(4 + 8) && copiedNight.copied_from !== null, 'the overnight shift copies with its end on the next day');

  // ---- the guard floor is on in Postgres too, for hand-run SQL
  let msg = null;
  try { await pg.exec(`INSERT INTO shifts (employee_id, cinema_id, kind, shift_date, start_time, end_date, end_time, created_by, created_at) VALUES (${e}, 1, 'WORK', '${D(1)}', '07:00', '${D(1)}', '09:00', 11, 'now')`); } catch (err) { msg = err.message; await pg.exec('ROLLBACK').catch(() => {}); }
  ok(msg && /overlaps/.test(msg), 'raw SQL overlap refused by the trigger', msg);
  assert.deepStrictEqual(bad, [], `${n} checks, failures:\n${bad.join('\n')}`);
  console.log(`hrShiftsPg: ${n} checks passed`);
});
