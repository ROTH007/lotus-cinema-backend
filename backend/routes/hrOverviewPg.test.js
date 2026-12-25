// HR-5a overview and Live `staff` part on a real Postgres engine (PGlite, in memory) through the REAL postgres adapter, on the schema the migration files build:
// what the SQLite tests cannot show is the Postgres dialect of the grouped counts (COUNT comes back as text), the partial-index queries, the LIMIT, and Postgres' own
// "relation does not exist" for the HR-4a / HR-4b tables that are not migrated yet. Never Neon. The real-pool concurrency question does not arise (read-only).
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
const NOW = Date.parse('2030-06-02T03:00:00Z'); // 10:00 on 2 June 2030 in Phnom Penh
const TODAY = '2030-06-02', YDAY = '2030-06-01', T0 = '2030-01-01T00:00:00.000Z';

test('HR-5a overview and live staff on Postgres through the real adapter: the same figures as SQLite, text counts read as numbers, missing HR-4a/4b tables are named not zero', { timeout: 240000 }, async (t) => {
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

  await pg.exec(sql('hr_phase3.postgres.sql')); // HR-1..HR-3 only for now: the card and scan tables are NOT there yet

  let eid = 0, sid = 0;
  const emp = async (name, cinema, extra = '') => { const id = ++eid; await pg.query("INSERT INTO employees (employee_id, full_name, position, department, hire_date, created_by, created_at) VALUES ($1,$2,'Usher','FRONT_OF_HOUSE','2029-01-01',6,$3)", [id, name, T0]); await pg.query("INSERT INTO employee_assignments (employee_id, cinema_id, start_date, reason, created_by, created_at) VALUES ($1,$2,'2029-01-01','Hired',6,$3)", [id, cinema, T0]); return id; };
  const shift = async (e, cinema, date, st, endDate, et) => { const id = ++sid; await pg.query("INSERT INTO shifts (shift_id, employee_id, cinema_id, kind, shift_date, start_time, end_date, end_time, created_by, created_at) VALUES ($1,$2,$3,'WORK',$4,$5,$6,$7,6,$8)", [id, e, cinema, date, st, endDate, et, T0]); return id; };
  const att = (sh, e, cinema, inAt, outAt = null, mark = null) => pg.query('INSERT INTO attendance (shift_id, employee_id, cinema_id, clock_in_at, clock_out_at, mark, excuse_reason, in_by, created_by, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,6,6,$8)', [sh, e, cinema, inAt, outAt, mark, mark ? 'Sick, doctor note' : null, T0]);
  const day = await emp('P Day', 1), night = await emp('P Night', 1), late = await emp('P Late', 1), miss = await emp('P Miss', 1), later = await emp('P Later', 1), stale = await emp('P Stale', 1), done = await emp('P Done', 1), twice = await emp('P Twice', 1), other = await emp('P Other', 2), excused = await emp('P Excused', 1);
  await att(await shift(day, 1, TODAY, '08:00', TODAY, '16:00'), day, 1, `${TODAY}T07:55`);
  await att(await shift(night, 1, YDAY, '23:00', TODAY, '11:00'), night, 1, `${YDAY}T22:55`);
  await att(await shift(late, 1, TODAY, '08:00', TODAY, '16:00'), late, 1, `${TODAY}T08:30`);
  await shift(miss, 1, TODAY, '09:00', TODAY, '17:00');
  await shift(later, 1, TODAY, '14:00', TODAY, '22:00');
  await att(await shift(stale, 1, YDAY, '08:00', YDAY, '16:00'), stale, 1, `${YDAY}T08:00`);
  await att(await shift(done, 1, TODAY, '06:00', TODAY, '09:30'), done, 1, `${TODAY}T06:00`, `${TODAY}T09:30`);
  await att(await shift(twice, 1, TODAY, '07:00', TODAY, '09:00'), twice, 1, `${TODAY}T07:00`, `${TODAY}T09:00`);
  await att(await shift(twice, 1, TODAY, '09:30', TODAY, '17:00'), twice, 1, `${TODAY}T09:30`);
  await att(await shift(other, 2, TODAY, '08:00', TODAY, '16:00'), other, 2, `${TODAY}T08:00`);
  await att(await shift(excused, 1, TODAY, '08:00', TODAY, '16:00'), excused, 1, null, null, 'EXCUSED');

  const createOverview = require('./hrOverview'), createLive = require('./live');
  const app = express();
  app.set('trust proxy', 1);
  app.use('/api/hr', createOverview({ now: () => clock.t, partTimeoutMs: 8000 }));
  app.use('/api/dashboard', createLive({ now: () => clock.t, partTimeoutMs: 8000, systemWarnings: async () => [], liveParts: async () => ({ kiosks: null, tills: () => [] }) }));
  const clock = { t: NOW };
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  let n = 0; const bad = [];
  const ok = (cond, label, extra) => { n++; if (!cond) { bad.push(`${label}${extra === undefined ? '' : ' ' + JSON.stringify(extra)}`); console.log('FAIL', bad[bad.length - 1]); } };
  const get = async (who, p) => { const r = await fetch(base + p, { headers: who ? { Authorization: `Bearer ${sign({ user_id: who, username: 'x', role: ROLE[who] })}` } : {} }); const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch { /* not json */ } return { status: r.status, body: json, text }; };
  const next = () => { clock.t += 20_000; };

  // ---- HR-1..HR-3 only: the card and scan tables do not exist yet (Postgres' own error text)
  let r = await get(HRA, '/api/hr/overview');
  ok(r.status === 200, 'overview answers without the HR-4a/4b tables', r.status);
  const o = r.body;
  ok(o.onDuty.onDuty === 5 && o.onDuty.late === 1 && o.onDuty.notArrived === 1 && o.onDuty.later === 1 && o.onDuty.finished === 2 && o.onDuty.absent === 0 && o.onDuty.incomplete === 1, 'on-duty buckets are numbers and equal the SQLite figures', o.onDuty);
  ok(o.onDuty.byBranch.find((b) => b.cinemaId === 1).onDuty === 4 && o.onDuty.byBranch.find((b) => b.cinemaId === 2).onDuty === 1, 'per branch, a person once');
  ok(o.workforce.current === 10 && o.workforce.byBranch.length === 2 && typeof o.workforce.current === 'number' && o.workforce.lifecycle.hired === 0, 'headcount: COUNT(*) text is read as a number', o.workforce);
  ok(o.attendance.total.week.shifts === 11 && o.attendance.total.today.counts.NOT_ARRIVED === 1 && o.attendance.total.week.people === 10, 'attendance tally: shifts and distinct people', [o.attendance.total.week.shifts, o.attendance.total.week.people]);
  ok(o.scanner === null && o.unavailable.includes('scanner'), 'no card_scans table: scanner is null and named, not 0', o.unavailable);
  ok(o.attention.withoutPhoto === null && o.attention.withoutCard === null && o.unavailable.includes('attention.withoutPhoto') && o.unavailable.includes('attention.withoutCard'), 'no photo/card table: those two figures are unavailable, the rest of "attention" answers', o.attention);
  ok(o.attention.accounts === 0 && o.attention.incompleteRecords === 1 && Array.isArray(o.attention.branchesWithoutShiftTomorrow), 'the "needs attention" count uses the employee list\'s own SQL', o.attention);

  // ---- who sees what, on Postgres
  next();
  const m1 = (await get(MGR1, '/api/hr/overview')).body, m2 = (await get(MGR2, '/api/hr/overview')).body;
  ok(m1.workforce.current === 9 && m1.onDuty.onDuty === 4 && !('attention' in m1) && !('byType' in m1.workforce), 'branch 1 manager: own branch, roster tier', [m1.workforce.current, m1.onDuty.onDuty]);
  ok(m2.workforce.current === 1 && m2.onDuty.onDuty === 1, 'branch 2 manager: not branch 1\'s cached answer');
  ok((await get(TICKET, '/api/hr/overview')).status === 403 && (await get(null, '/api/hr/overview')).status === 401, 'ticket staff 403, anonymous 401');
  const text = JSON.stringify([o, m1, m2]);
  ok(!/P Day|P Night|P Late|P Miss|x\.test/.test(text), 'no name or e-mail in any answer');

  // ---- the Live dashboard's staff part
  const live = (await get(SUPER, '/api/dashboard/live')).body;
  ok(live.staff && live.staff.onDuty === 5 && live.staff.byBranch.length === 2 && !live.unavailable.includes('staff'), 'live staff part on Postgres', live.staff);
  const lm = (await get(MGR2, '/api/dashboard/live')).body;
  ok(lm.staff.onDuty === 1 && lm.staff.byBranch.length === 1, 'live: a branch manager sees their branch only', lm.staff);

  // ---- now apply HR-4a and HR-4b: the same figures, with the two missing parts real zeros
  await pg.exec(sql('hr_phase4a.postgres.sql')); await pg.exec(sql('hr_phase4b.postgres.sql'));
  next();
  const o2 = (await get(HRA, '/api/hr/overview')).body;
  ok(o2.unavailable.length === 0 && o2.scanner.recordedIn === 0 && o2.scanner.notValid === 0, 'after the HR-4a/4b migrations: nothing is unavailable and "no scans" is a real zero', [o2.unavailable, o2.scanner]);
  ok(o2.attention.withoutPhoto === 10 && o2.attention.withoutCard === 10, 'no photos, no cards yet: 10 and 10', o2.attention);
  await pg.query("INSERT INTO card_scans (scan_id, kind, result, reason, scanned_by, cinema_id, created_at) VALUES (1,'PREVIEW','NOT_VALID_UNKNOWN',NULL,6,1,$1),(2,'PREVIEW','NOT_VALID_UNKNOWN',NULL,6,1,$1)", [new Date(NOW).toISOString()]);
  next();
  ok((await get(HRA, '/api/hr/overview')).body.scanner.notValid === 2, 'scanner counts: two unknown cards today');
  const s = await get(HRA, '/api/hr/overview');
  ok(s.status === 200, 'still answers');

  assert.deepStrictEqual(bad, [], `${n} checks, failures: ${bad.join(' | ')}`);
  console.log(`hrOverview on Postgres: ${n} checks ok`);
});
