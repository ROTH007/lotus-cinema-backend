// HR-3 routes on a real Postgres engine (PGlite, in memory): the REAL postgres adapter (placeholders, RETURNING ids, bigint as text, transactions, the advisory
// lock call) under the REAL routes, on the schema the migration files build (HR-1, HR-2, HR-3). What the SQLite tests cannot show: the Postgres dialect of the
// board query, the partial unique index and the plpgsql trigger through the adapter, the "HR-3 SQL not run yet" case with Postgres' own error text.
// Concurrent check-ins cannot race here (PGlite has ONE connection): the real-pool race stays PENDING, like the HR-1 and HR-2 ones. Never Neon.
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

test('HR-3 routes on Postgres through the real adapter: server time, duplicates, overlap, overnight, a check-in after the end, corrections, void, the HR-2 hooks and the missing-table case', { timeout: 240000 }, async (t) => {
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
  const shopTime = require('../utils/shopTime');
  const R = require('../hr/shiftRules');
  const realNow = shopTime.shopNow;
  t.after(() => { shopTime.shopNow = realNow; });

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
  for (const f of ['pos_phase3a.postgres.sql', 'pos_phase3c_voids.postgres.sql', 'pos_phase3c2_recovery.postgres.sql', 'account_lifecycle.postgres.sql', 'hr_phase1.postgres.sql', 'hr_phase2.postgres.sql']) await pg.exec(sql(f));
  await pg.exec(`INSERT INTO users (user_id, username, email, role, cinema_id, status) VALUES
    (4,'mgr1','m1@x.test','MANAGER',1,'ACTIVE'),(6,'boss','b@x.test','SUPERADMIN',NULL,'ACTIVE'),(9,'tix','t@x.test','TICKET_STAFF',NULL,'ACTIVE'),(10,'mgr2','m2@x.test','MANAGER',2,'ACTIVE'),(11,'hrA','ha@x.test','HR',NULL,'ACTIVE')`);

  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json());
  app.use('/api/hr', require('./hrAttendance'));
  app.use('/api/hr', require('./hrShifts'));
  app.use('/api/hr', require('./hr'));
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  let n = 0; const bad = [];
  const ok = (cond, label, extra) => { n++; if (!cond) { bad.push(`${label}${extra === undefined ? '' : ' ' + JSON.stringify(extra)}`); console.log('FAIL', bad[bad.length - 1]); } };
  const call = async (who, method, p, body) => {
    const res = await fetch(base + p, { method, headers: { 'Content-Type': 'application/json', ...(who ? { Authorization: `Bearer ${sign({ user_id: who, username: 'x', role: ROLE[who] })}` } : {}) }, body: method === 'GET' ? undefined : JSON.stringify(body || {}) });
    const text = await res.text(); let json = null; try { json = JSON.parse(text); } catch { /* not json */ }
    return { status: res.status, body: json, text };
  };
  const rows = async (q, p) => (await pg.query(q, p)).rows;
  const today = shopTime.shopDay(new Date());
  const W = R.mondayOf(R.addDays(today, 14)), D = (i) => R.addDays(W, i), at = (d, hm) => `${d}T${hm}`;
  const clock = (stamp) => { shopTime.shopNow = () => stamp; };
  const mkEmp = async (name, cinemaId = 1) => (await call(HRA, 'POST', '/api/hr/employees', { fullName: name, position: 'Usher', department: 'FRONT_OF_HOUSE', hireDate: R.addDays(today, -30), cinemaId })).body.id;
  const mkShift = async (e, date, st, et) => (await call(HRA, 'POST', '/api/hr/roster/shifts', { shifts: [{ employeeId: e, cinemaId: 1, kind: 'WORK', date, startTime: st, endTime: et }] })).body.created[0].id;
  const ci = (who, shiftId) => call(who, 'POST', '/api/hr/attendance/check-in', { shiftId });
  const co = (who, shiftId) => call(who, 'POST', '/api/hr/attendance/check-out', { shiftId });
  const corr = (who, shiftId, b) => call(who, 'PUT', `/api/hr/attendance/shifts/${shiftId}`, b);
  const board = (who, q = '') => call(who, 'GET', `/api/hr/attendance?${q}`);
  const it = (r, id) => ((r.body && r.body.items) || []).find((x) => x.shiftId === id);

  const e = await mkEmp('Chan Dara'), f = await mkEmp('Sok Visal');
  const s1 = await mkShift(e, D(1), '09:00', '17:00'), night = await mkShift(f, D(1), '22:00', '06:00');

  // ---- before the HR-3 SQL: Postgres' own "relation does not exist"; HR-1 and HR-2 keep working
  clock(at(D(1), '09:00'));
  const r0 = await board(HRA, `cinemaId=1&from=${D(1)}`);
  ok(r0.status === 503 && r0.body.code === 'ATTENDANCE_NOT_SET_UP', 'board before the HR-3 SQL: 503', [r0.status, r0.text.slice(0, 120)]);
  ok((await ci(MGR1, s1)).body.code === 'ATTENDANCE_NOT_SET_UP', 'check-in before the HR-3 SQL: 503');
  ok((await call(HRA, 'PUT', `/api/hr/shifts/${s1}`, { version: 1, endTime: '18:00' })).status === 200, 'HR-2 edit works without the HR-3 table');
  await call(HRA, 'PUT', `/api/hr/shifts/${s1}`, { version: 2, endTime: '17:00' });
  const usersBefore = JSON.stringify(await rows('SELECT * FROM users ORDER BY user_id'));
  await pg.exec(sql('hr_phase3.postgres.sql'));
  ok(JSON.stringify(await rows('SELECT * FROM users ORDER BY user_id')) === usersBefore, 'the HR-3 migration changed no users row');

  // ---- server time, duplicates, hours
  const c1 = await ci(MGR1, s1);
  ok(c1.status === 201 && c1.body.item.attendance.clockIn === at(D(1), '09:00') && c1.body.item.state === 'PRESENT', 'check-in stamps the server clock', c1.text.slice(0, 200));
  ok((await ci(HRA, s1)).body.code === 'ALREADY_CHECKED_IN', 'a second check-in: 409');
  ok(Number((await rows('SELECT count(*) AS n FROM attendance'))[0].n) === 1, 'one record');
  clock(at(D(1), '17:08'));
  const o1 = await co(MGR1, s1);
  ok(o1.status === 200 && o1.body.item.actualMinutes === 488 && o1.body.item.varianceMinutes === 8 && o1.body.item.plannedMinutes === 480, 'check-out: actual 488 vs planned 480', o1.text.slice(0, 200));
  ok(typeof o1.body.item.actualMinutes === 'number' && typeof o1.body.item.attendance.version === 'number', 'numbers are numbers (bigint did not leak as text)');
  ok((await co(MGR1, s1)).body.code === 'ALREADY_CHECKED_OUT', 'a second check-out: 409');

  // ---- overnight: one record across midnight, board on both days, hours on the start day
  clock(at(D(1), '21:55')); const n1 = await ci(MGR1, night);
  ok(n1.status === 201 && n1.body.item.overnight === true, 'night shift check-in', n1.text.slice(0, 160));
  clock(at(D(2), '01:15'));
  const mid = await board(MGR1, `from=${D(2)}`);
  ok(it(mid, night) && it(mid, night).state === 'PRESENT' && it(mid, night).can.checkOut === true && mid.body.days[D(2)].counts.PRESENT === 0, 'after midnight the night shift is still on the board, not counted again');
  clock(at(D(2), '06:02')); const n2 = await co(MGR1, night);
  ok(n2.status === 200 && n2.body.item.actualMinutes === 487 && n2.body.item.attendance.clockOut === at(D(2), '06:02'), 'night check-out the next morning', n2.text.slice(0, 160));
  const wk = await board(HRA, `from=${D(1)}&to=${D(7)}`);
  ok(wk.body.days[D(1)].counts.PRESENT === 2 && wk.body.total.actualMinutes === 488 + 487 && wk.body.total.varianceMinutes === 8 + 7 && wk.body.total.plannedMinutes === 960, 'week report: planned 960, actual 975, variance +15', wk.body.total);

  // ---- overlap: an open record blocks the next shift; the trigger floor (plpgsql) on raw SQL
  const a2 = await mkShift(e, D(2), '06:00', '14:00'), b2 = await mkShift(e, D(2), '14:00', '22:00');
  clock(at(D(2), '06:00')); await ci(MGR1, a2);
  clock(at(D(2), '14:00')); const pb = await ci(MGR1, b2);
  ok(pb.status === 409 && pb.body.code === 'PREVIOUS_OPEN' && pb.body.with.shiftId === a2, 'an earlier open record blocks the next shift', pb.text.slice(0, 160));
  await co(MGR1, a2); clock(at(D(2), '14:03'));
  const b2c = await ci(MGR1, b2);
  ok(b2c.status === 201, 'back to back once the first is closed', b2c.text.slice(0, 120));
  const raw = async (q) => { try { await pg.exec(q); return null; } catch (x) { await pg.exec('ROLLBACK').catch(() => {}); return x.message; } };
  const a2row = (await rows('SELECT attendance_id, version FROM attendance WHERE shift_id = $1', [a2]))[0];
  const c3 = await mkShift(e, D(3), '09:00', '17:00');
  ok(/still open/.test(await raw(`INSERT INTO attendance (shift_id, employee_id, cinema_id, clock_in_at, created_by, created_at) VALUES (${c3}, ${e}, 1, '${at(D(3), '09:00')}', 11, 'now')`) || ''), 'raw SQL: a record cannot open while another is open');
  clock(at(D(2), '20:00')); await co(MGR1, b2);
  ok(/overlaps/.test(await raw(`INSERT INTO attendance (shift_id, employee_id, cinema_id, clock_in_at, clock_out_at, created_by, created_at) VALUES (${c3}, ${e}, 1, '${at(D(2), '13:59')}', '${at(D(2), '15:00')}', 11, 'now')`) || ''), 'raw SQL: one minute of overlap refused');
  ok(/never deleted/.test(await raw(`DELETE FROM attendance WHERE attendance_id = ${a2row.attendance_id}`) || ''), 'raw SQL: no delete');
  ok(/correction with a reason/.test(await raw(`UPDATE attendance SET clock_in_at = '${at(D(2), '05:00')}', version = ${Number(a2row.version) + 1} WHERE attendance_id = ${a2row.attendance_id}`) || ''), 'raw SQL: times change only through a correction');
  ok(/never rewritten/.test(await raw(`UPDATE attendance SET shift_id = ${c3}, version = ${Number(a2row.version) + 1} WHERE attendance_id = ${a2row.attendance_id}`) || ''), 'raw SQL: a record cannot move to another shift');
  ok(/planned work shift/.test(await raw(`INSERT INTO attendance (shift_id, employee_id, cinema_id, clock_in_at, created_by, created_at) VALUES (${c3}, ${f}, 1, '${at(D(3), '09:00')}', 11, 'now')`) || ''), 'raw SQL: the record must match its shift\'s employee');
  ok(/duplicate key|unique/i.test(await raw(`INSERT INTO attendance (shift_id, employee_id, cinema_id, clock_in_at, clock_out_at, created_by, created_at) VALUES (${s1}, ${e}, 1, '${at(D(1), '18:00')}', '${at(D(1), '19:00')}', 11, 'now')`) || ''), 'raw SQL: one live record per shift (partial unique index), even at non-overlapping times');

  // ---- a check-in after the shift has ended, then the audited correction
  clock(at(D(3), '17:40'));
  const late = await ci(MGR1, c3);
  ok(late.status === 409 && late.body.code === 'SHIFT_ENDED', 'check-in after the shift ended: SHIFT_ENDED', late.text.slice(0, 160));
  ok(it(await board(MGR1, `from=${D(3)}`), c3).state === 'ABSENT', 'and the board says ABSENT');
  const fix = await corr(MGR1, c3, { clockIn: at(D(3), '09:25'), clockOut: at(D(3), '17:00'), reason: 'Arrived late, nobody checked in' });
  ok(fix.status === 200 && fix.body.item.state === 'LATE' && fix.body.item.lateMinutes === 25 && fix.body.item.actualMinutes === 455, 'correction records the real times', fix.text.slice(0, 200));
  const fix2 = await corr(HRA, c3, { version: fix.body.item.attendance.version, clockIn: at(D(3), '09:20'), clockOut: at(D(3), '17:00'), reason: 'HR checked the door log' });
  const au = await rows("SELECT detail_json, severity FROM audit_log WHERE action = 'HR_ATTENDANCE_CORRECTED' ORDER BY audit_id");
  const d2 = JSON.parse(au[1].detail_json);
  ok(fix2.status === 200 && au.length === 2 && au.every((x) => x.severity === 'WARN') && d2.from.clockIn === at(D(3), '09:25') && d2.to.clockIn === at(D(3), '09:20') && d2.reason === 'HR checked the door log', 'audit: old and new values and the reason', au.map((x) => x.detail_json));
  ok((await corr(HRA, c3, { version: 1, clockIn: at(D(3), '09:21'), clockOut: at(D(3), '17:00'), reason: 'Stale version try' })).body.code === 'STALE', 'stale version refused');
  ok(Number((await rows("SELECT count(*) AS n FROM audit_log WHERE action IN ('HR_ATTENDANCE_CHECKED_IN','HR_ATTENDANCE_CHECKED_OUT')"))[0].n) === 0, 'routine check-in and check-out are not audit rows');

  // ---- void and record again; excuse
  const rec = it(await board(MGR1, `from=${D(3)}`), c3).attendance;
  const vd = await call(MGR1, 'POST', `/api/hr/attendance/${rec.id}/void`, { version: rec.version, reason: 'Wrong person was recorded' });
  ok(vd.status === 200 && vd.body.item.attendance === null, 'void', vd.text.slice(0, 160));
  ok(Number((await rows("SELECT count(*) AS n FROM attendance WHERE shift_id = $1 AND status = 'VOIDED'", [c3]))[0].n) === 1, 'the voided record is kept');
  const exc = await call(MGR1, 'POST', '/api/hr/attendance/excuse', { shiftId: c3, reason: 'Sick, doctor note' });
  ok(exc.status === 201 && exc.body.item.state === 'EXCUSED', 'excuse after a void', exc.text.slice(0, 160));
  ok(JSON.parse((await rows("SELECT detail_json FROM audit_log WHERE action = 'HR_ATTENDANCE_EXCUSED'"))[0].detail_json).reason === 'Sick, doctor note', 'excuse audited with its reason');

  // ---- permissions
  clock(at(D(5), '09:00')); const s5 = await mkShift(e, D(5), '09:00', '17:00');
  ok((await ci(MGR2, s5)).status === 404 && (await board(MGR2, 'cinemaId=1')).status === 404, 'another branch: 404');
  ok((await ci(TICKET, s5)).status === 403 && (await ci(null, s5)).status === 401, 'ticket staff 403, no token 401');
  ok(!/phone|emergency|hireDate|"account"/.test((await board(MGR1, `from=${D(1)}`)).text), 'manager board has no private fields');
  ok((await call(SUPER, 'GET', `/api/hr/employees/${e}/attendance?from=${D(0)}&to=${D(7)}`)).body.records.length >= 3, 'per-person history for the Superadmin');
  ok((await call(MGR1, 'GET', `/api/hr/employees/${e}/attendance`)).status === 403, 'per-person history refused for a manager');

  // ---- HR-2 / HR-1 hooks through the adapter
  await ci(MGR1, s5);
  const ed = await call(HRA, 'PUT', `/api/hr/shifts/${s5}`, { version: 1, endTime: '18:00' });
  ok(ed.status === 409 && ed.body.code === 'HAS_ATTENDANCE', 'a checked-in shift cannot be edited', ed.text.slice(0, 120));
  ok((await call(HRA, 'POST', '/api/hr/roster/shifts/cancel', { ids: [s5], reason: 'Plan changed' })).body.code === 'HAS_ATTENDANCE', 'nor cancelled');
  const en = await call(HRA, 'POST', `/api/hr/employees/${e}/end`, { endDate: today, reason: 'Resigned today', cancelFutureShifts: true });
  ok(en.status === 409 && en.body.code === 'OPEN_ATTENDANCE' && en.body.open.shiftId === s5, 'ending while clocked in: 409 OPEN_ATTENDANCE', en.text.slice(0, 160));
  ok(Number((await rows("SELECT count(*) AS n FROM employees WHERE employee_id = $1 AND status = 'ENDED'", [e]))[0].n) === 0, 'and nothing changed');
  clock(at(D(5), '12:00')); await co(MGR1, s5);
  ok((await call(HRA, 'POST', `/api/hr/employees/${e}/end`, { endDate: today, reason: 'Resigned today', cancelFutureShifts: true })).status === 200, 'ending after the check-out works');

  // ---- the board query on Postgres: counts and minutes are numbers, a bad range is refused
  const full = await board(HRA, `cinemaId=1&from=${D(1)}&to=${D(5)}`);
  ok(full.status === 200 && Object.values(full.body.total.counts).every((x) => typeof x === 'number') && typeof full.body.total.actualMinutes === 'number', 'board totals are numbers');
  ok((await board(HRA, `from=${D(1)}&to=${D(9)}`)).status === 400, 'more than 7 days: 400');
  assert.deepStrictEqual(bad, [], `${n} checks, failures:\n${bad.join('\n')}`);
  console.log(`hrAttendancePg: ${n} checks passed`);
});
