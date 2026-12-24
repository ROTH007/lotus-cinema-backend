// HR-2 shifts on the real routes and the real schema (in-memory SQLite, same schema code as the Postgres migration). No network, no .env.
// Overnight handling, overlap, atomic Save Week, in-process races through the trigger floor, branch permissions, the transfer / end confirmation,
// copy week, audit, and the "no HR-2 SQL yet" case. Postgres dialect and the migration: routes/hrShiftsPg.test.js and hr/hrShiftMigration.test.js.
const test = require('node:test');
const assert = require('node:assert');
const express = require('express');

process.env.JWT_SECRET ||= 'test-only-secret';
for (const k of ['POS_SELL_LIMIT_PER_MIN', 'POS_VOID_LIMIT_PER_MIN', 'HR_WRITE_LIMIT_PER_MIN', 'HR_READ_LIMIT_PER_MIN', 'LIFECYCLE_LIMIT_PER_MIN']) process.env[k] = '100000';
let db;
require.cache[require.resolve('../db')] = { exports: { getDb: () => db, USE_POSTGRES: false, USE_ORACLE: false }, loaded: true };
const { sign } = require('../config/auth');
const { freshDb } = require('./posTestKit');
const hrSchema = require('../hr/schema');
const shiftSchema = require('../hr/shiftSchema');
const R = require('../hr/shiftRules');
const { shopDay } = require('../utils/shopTime');

const POS1 = 1, MGR1 = 4, HEAD = 5, SUPER = 6, CUST = 7, TICKET = 9, MGR2 = 10, HRA = 11, HRB = 12;
const ROLE = { 1: 'POS_STAFF', 4: 'MANAGER', 5: 'MANAGER', 6: 'SUPERADMIN', 7: 'CUSTOMER', 9: 'TICKET_STAFF', 10: 'MANAGER', 11: 'HR', 12: 'HR' };
const PHONE = '+855 12 345 678';
const PRIVATE_KEYS = ['phone', 'emergencyName', 'emergencyPhone', 'hireDate', 'endDate', 'userId', 'account', 'employmentType', 'createdAt', 'assignmentId', 'assignmentStart'];
const today = () => shopDay(new Date());
const W = () => R.mondayOf(R.addDays(today(), 14)); // a Monday safely in the future: nothing is locked, nothing is too far
const D = (n) => R.addDays(W(), n);

async function setup(t, { shifts = true } = {}) {
  db = freshDb();
  db.raw.pragma('foreign_keys = ON');
  for (const [c, type] of [['email', 'TEXT'], ['password_hash', 'TEXT'], ['phone', 'TEXT'], ['password_expires_at', 'TEXT'], ['password_changed_at', 'TEXT']]) if (!db.raw.prepare('PRAGMA table_info(users)').all().some((x) => x.name === c)) db.raw.exec(`ALTER TABLE users ADD COLUMN ${c} ${type}`);
  db.raw.exec(hrSchema.tables('INTEGER PRIMARY KEY AUTOINCREMENT') + hrSchema.SQLITE_TRIGGERS);
  if (shifts) db.raw.exec(shiftSchema.tables('INTEGER PRIMARY KEY AUTOINCREMENT') + shiftSchema.SQLITE_TRIGGERS);
  db.raw.exec("INSERT INTO users (user_id, username, role, cinema_id, status) VALUES (11,'hrA','HR',NULL,'ACTIVE'),(12,'hrB','HR',NULL,'ACTIVE')");
  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json());
  app.use('/api/hr', require('./hrShifts'));
  app.use('/api/hr', require('./hr'));
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (who, method, p, body) => {
    const res = await fetch(base + p, { method, headers: { 'Content-Type': 'application/json', ...(who ? { Authorization: `Bearer ${sign({ user_id: who, username: 'x', role: ROLE[who] })}` } : {}) }, body: method === 'GET' ? undefined : body && JSON.stringify(body) });
    const text = await res.text(); let json = null; try { json = JSON.parse(text); } catch { /* not json */ }
    return { status: res.status, body: json, text };
  };
  const s = {
    raw: db.raw, call,
    emp: async (over = {}) => { const r = await call(HRA, 'POST', '/api/hr/employees', { fullName: 'Chan Dara', position: 'Usher', department: 'FRONT_OF_HOUSE', hireDate: R.addDays(today(), -30), cinemaId: 1, phone: PHONE, ...over }); assert.strictEqual(r.status, 201, r.text); return r.body.id; },
    save: (who, shifts) => call(who, 'POST', '/api/hr/roster/shifts', { shifts }),
    w: (employeeId, date, startTime, endTime, over = {}) => ({ employeeId, cinemaId: 1, kind: 'WORK', date, startTime, endTime, ...over }),
    count: (where = '1=1') => s.raw.prepare(`SELECT COUNT(*) AS n FROM shifts WHERE ${where}`).get().n,
    audits: (action) => s.raw.prepare('SELECT * FROM audit_log WHERE action = ? ORDER BY audit_id').all(action),
    roster: (who, q = '') => call(who, 'GET', `/api/hr/roster?${q}`),
  };
  return s;
}
const codes = (r) => (r.body && r.body.errors ? r.body.errors.map((e) => e.code) : [r.body && r.body.code]);

test('rules: overnight dates, durations, week boundaries, overlap and provisional warnings (pure)', () => {
  const n = R.plan('WORK', '2026-12-28', '22:00', '06:00');
  assert.ok(n.ok && n.overnight && n.endDate === '2026-12-29' && n.minutes === 480 && n.endAbs - n.startAbs === 480);
  const sameDay = R.plan('WORK', '2026-12-28', '09:00', '17:30');
  assert.ok(sameDay.ok && !sameDay.overnight && sameDay.endDate === '2026-12-28' && sameDay.minutes === 510);
  const year = R.plan('WORK', '2026-12-31', '20:00', '02:00'); // across the New Year
  assert.ok(year.ok && year.endDate === '2027-01-01' && year.minutes === 360);
  const leap = R.plan('WORK', '2028-02-28', '23:00', '05:00');
  assert.strictEqual(leap.endDate, '2028-02-29');
  for (const [s, e, code] of [['08:00', '08:00', 'BAD_LENGTH'], ['08:00', '08:30', 'BAD_LENGTH'], ['08:00', '20:01', 'BAD_LENGTH'], ['24:00', '08:00', 'BAD_INPUT'], ['8:00', '12:00', 'BAD_INPUT'], ['08:60', '12:00', 'BAD_INPUT']]) assert.strictEqual(R.plan('WORK', '2026-12-28', s, e).code, code, `${s}-${e}`);
  assert.ok(R.plan('WORK', '2026-12-28', '08:00', '20:00').ok, '12 h is the maximum, allowed');
  assert.ok(R.plan('WORK', '2026-12-28', '08:00', '09:00').ok, '1 h is the minimum, allowed');
  assert.strictEqual(R.plan('WORK', '2026-02-30', '08:00', '12:00').code, 'BAD_INPUT', '30 February');
  const off = R.plan('OFF', '2026-12-28');
  assert.ok(off.ok && off.minutes === 1440 && off.endDate === '2026-12-29' && off.startTime === '00:00' && off.endTime === '00:00');
  const a = R.plan('WORK', '2026-12-28', '08:00', '15:00'), b = R.plan('WORK', '2026-12-28', '15:00', '20:00'), c = R.plan('WORK', '2026-12-28', '14:59', '20:00');
  assert.ok(!R.overlaps(a, b), 'back to back is allowed');
  assert.ok(R.overlaps(a, c), 'one minute is an overlap');
  assert.ok(R.overlaps(n, off) === true && R.overlaps(R.plan('WORK', '2026-12-27', '22:00', '06:00'), off), 'a night shift ending on the day off overlaps it');
  assert.ok(!R.overlaps(R.plan('WORK', '2026-12-27', '14:00', '23:00'), off));
  assert.strictEqual(R.mondayOf('2026-12-27'), '2026-12-21'); // a Sunday belongs to the week that started on the Monday before
  assert.strictEqual(R.mondayOf('2026-12-28'), '2026-12-28');
  assert.ok(R.isMonday('2026-12-28') && !R.isMonday('2026-12-29'));
  // warnings
  const mk = (d, s, e) => ({ ...R.plan('WORK', d, s, e), id: 1, kind: 'WORK' });
  const week = R.analyze([mk('2026-12-28', '08:00', '16:00'), mk('2026-12-28', '23:00', '07:00')], '2026-12-28', {}); // 16:00 to 23:00 is 7 h of rest
  assert.deepStrictEqual(week.warnings.map((w) => w.code), ['REST_UNDER_8H']);
  const long = R.analyze([0, 1, 2, 3, 4, 5].map((i) => mk(R.addDays('2026-12-28', i), '08:00', '17:00')), '2026-12-28', {}); // 54 h
  assert.ok(long.warnings.some((w) => w.code === 'OVER_48H_WEEK') && long.weeklyMinutes === 54 * 60 && !long.warnings.some((w) => w.code === 'NO_REST_DAY'));
  const every = R.analyze([0, 1, 2, 3, 4, 5, 6].map((i) => mk(R.addDays('2026-12-28', i), '08:00', '12:00')), '2026-12-28', {});
  assert.ok(every.warnings.some((w) => w.code === 'NO_REST_DAY'));
  const sunNight = R.analyze([mk('2026-12-27', '22:00', '06:00')], '2026-12-28', {});
  assert.strictEqual(sunNight.weeklyMinutes, 0, 'a shift belongs to the week of the day it STARTS');
  assert.ok(R.analyze([mk('2026-12-28', '08:00', '12:00')], '2026-12-28', { employeeStatus: 'ON_LEAVE', branchStatus: 'TEMPORARILY_CLOSED' }).warnings.map((w) => w.code).join() === 'EMPLOYEE_ON_LEAVE,BRANCH_CLOSED');
  assert.strictEqual(R.RULES.provisional, true);
});

test('overnight shifts through the API: date, duration, overlap against the next day, days off, weekly hours', async (t) => {
  const s = await setup(t);
  const e = await s.emp();
  const night = await s.save(HRA, [s.w(e, D(0), '22:00', '06:00')]);
  assert.strictEqual(night.status, 201, night.text);
  assert.deepStrictEqual([night.body.created[0].endDate, night.body.created[0].overnight, night.body.created[0].minutes], [D(1), true, 480]);
  const row = s.raw.prepare('SELECT * FROM shifts').get();
  assert.deepStrictEqual([row.shift_date, row.start_time, row.end_date, row.end_time], [D(0), '22:00', D(1), '06:00'], 'stored as start day + end day');
  assert.strictEqual((await s.save(HRA, [s.w(e, D(1), '05:00', '07:00')])).status, 409, 'overlaps the tail of the night shift');
  assert.deepStrictEqual(codes(await s.save(HRA, [s.w(e, D(1), '05:00', '07:00')])), ['SHIFT_OVERLAP']);
  const after = await s.save(HRA, [s.w(e, D(1), '06:00', '14:00')]);
  assert.strictEqual(after.status, 201, 'starting exactly when the night shift ends is allowed');
  assert.ok(after.body.warnings.some((w) => w.code === 'REST_UNDER_8H'), 'but it is flagged as short rest');
  assert.deepStrictEqual(codes(await s.save(HRA, [{ employeeId: e, cinemaId: 1, kind: 'OFF', date: D(1) }])), ['SHIFT_OVERLAP'], 'a day off cannot cover the end of a night shift or the next shift');
  const off = await s.save(HRA, [{ employeeId: e, cinemaId: 1, kind: 'OFF', date: D(2) }]);
  assert.strictEqual(off.status, 201, off.text);
  assert.deepStrictEqual(codes(await s.save(HRA, [s.w(e, D(2), '10:00', '14:00')])), ['SHIFT_OVERLAP'], 'a shift on a day off');
  assert.deepStrictEqual(codes(await s.save(HRA, [s.w(e, D(1), '20:00', '04:00')])), ['SHIFT_OVERLAP'], 'a night shift running into the day off');
  assert.deepStrictEqual(codes(await s.save(HRA, [s.w(e, D(3), '08:00', '08:00')])), ['BAD_LENGTH']);
  // a Sunday night shift belongs to the week it starts in
  await s.save(HRA, [s.w(e, D(6), '22:00', '06:00')]);
  const r1 = (await s.roster(HRA, `cinemaId=1&week=${D(0)}`)).body, r2 = (await s.roster(HRA, `cinemaId=1&week=${D(7)}`)).body;
  const mine = (r) => r.employees.find((x) => x.id === e);
  assert.strictEqual(mine(r1).weeklyMinutes, 480 + 480 + 480, 'night (480) + morning (480) + Sunday night (480) in the week they START');
  assert.strictEqual(mine(r2).weeklyMinutes, 0, 'the tail on the next Monday is not counted again');
  assert.deepStrictEqual(mine(r1).days[D(0)].shifts.map((x) => [x.startTime, x.endDate, x.endTime, x.overnight]), [['22:00', D(1), '06:00', true]]);
  assert.strictEqual(r1.rules.provisional, true);
});

test('Save Week is atomic: one bad row saves nothing; a good batch is one transaction; limits and audit', async (t) => {
  const s = await setup(t);
  const [a, b] = [await s.emp({ fullName: 'Aaa Usher' }), await s.emp({ fullName: 'Bbb Usher' })];
  const week = (e) => [0, 1, 2, 3, 4].map((i) => s.w(e, D(i), '09:00', '17:00'));
  const bad = await s.save(HRA, [...week(a), ...week(b), s.w(a, D(4), '16:00', '20:00')]); // the last row overlaps the Friday shift of the same batch
  assert.strictEqual(bad.status, 409);
  assert.deepStrictEqual(bad.body.errors.map((x) => [x.index, x.code]), [[10, 'SHIFT_OVERLAP']]);
  assert.strictEqual(s.count(), 0, 'nothing was saved');
  assert.strictEqual(s.audits('HR_SHIFTS_CREATED').length + s.audits('HR_SHIFT_CREATED').length, 0, 'no audit row for a rejected save');
  const good = await s.save(HRA, [...week(a), ...week(b)]);
  assert.strictEqual(good.status, 201, good.text);
  assert.strictEqual(good.body.created.length, 10);
  assert.strictEqual(s.count(), 10);
  assert.strictEqual(s.audits('HR_SHIFTS_CREATED').length, 2, 'ONE audit row per person, not per shift');
  assert.strictEqual(JSON.parse(s.audits('HR_SHIFTS_CREATED')[0].detail_json).count, 5);
  // validation failures also save nothing and name the rows
  const mixed = await s.save(HRA, [s.w(a, D(5), '09:00', '17:00'), s.w(a, 'not-a-day', '09:00', '17:00'), { employeeId: 'x', cinemaId: 1, date: D(6), startTime: '09:00', endTime: '17:00' }]);
  assert.strictEqual(mixed.status, 400);
  assert.deepStrictEqual(mixed.body.errors.map((x) => x.index), [1, 2]);
  assert.strictEqual(s.count(), 10);
  assert.strictEqual((await s.save(HRA, [])).status, 400);
  assert.strictEqual((await s.save(HRA, Array(101).fill(0).map((_, i) => s.w(a, D(7 + (i % 60)), '09:00', '10:00')))).status, 400, 'more than 100 rows');
  assert.strictEqual((await s.save(HRA, 'x')).status, 400);
  // 100 rows in ONE request is one write for the limiter and one transaction
  const e = await s.emp({ fullName: 'Ccc Usher' });
  const big = await s.save(HRA, Array(60).fill(0).map((_, i) => s.w(e, R.addDays(D(0), i), '09:00', '17:00')));
  assert.strictEqual(big.status, 201, big.text.slice(0, 200));
  assert.strictEqual(s.count(`employee_id = ${e}`), 60);
  // a note is never copied to the audit log
  await s.save(HRA, [s.w(e, R.addDays(D(0), 70), '09:00', '17:00', { note: 'doctor appointment, secret' })]);
  assert.ok(!JSON.stringify(s.raw.prepare('SELECT detail_json FROM audit_log').all()).includes('doctor'), 'no note in any audit row');
  assert.strictEqual(s.raw.prepare("SELECT note FROM shifts WHERE note IS NOT NULL").get().note, 'doctor appointment, secret');
});

test('concurrent saves for one person: the second loses cleanly (trigger floor), nothing half-saved', async (t) => {
  const s = await setup(t);
  const e = await s.emp();
  const body = [s.w(e, D(0), '09:00', '17:00')];
  const results = await Promise.all([s.save(HRA, body), s.save(HRB, body), s.save(HRA, [s.w(e, D(0), '12:00', '20:00')])]);
  const wins = results.filter((r) => r.status === 201).length;
  assert.strictEqual(wins, 1, `exactly one wins: ${results.map((r) => r.status)}`);
  assert.ok(results.filter((r) => r.status !== 201).every((r) => r.status === 409 && ['SHIFT_OVERLAP', 'SHIFT_CONFLICT', 'CONFLICT'].includes(r.body.code)), results.map((r) => r.text.slice(0, 120)).join(' | '));
  assert.strictEqual(s.count(), 1);
  // two people in two batches that list them in opposite order: both sorted by person, no deadlock, both saved
  const [p, q] = [await s.emp({ fullName: 'Ppp Usher' }), await s.emp({ fullName: 'Qqq Usher' })];
  const two = await Promise.all([s.save(HRA, [s.w(p, D(1), '09:00', '17:00'), s.w(q, D(1), '09:00', '17:00')]), s.save(HRB, [s.w(q, D(2), '09:00', '17:00'), s.w(p, D(2), '09:00', '17:00')])]);
  assert.deepStrictEqual(two.map((r) => r.status), [201, 201]);
});

test('branch permissions: who may read and plan which roster; the roster carries no private data', async (t) => {
  const s = await setup(t);
  const a = await s.emp({ fullName: 'Aaa Aeon', cinemaId: 1 }), b = await s.emp({ fullName: 'Bbb Chip', cinemaId: 2 }), ho = await s.emp({ fullName: 'Ccc Office', cinemaId: null, department: 'HEAD_OFFICE' });
  assert.strictEqual((await s.save(HRA, [s.w(a, D(0), '09:00', '17:00'), s.w(b, D(0), '09:00', '17:00', { cinemaId: 2 })])).status, 201);
  // roster read
  for (const who of [null, CUST, POS1, TICKET]) assert.ok([401, 403].includes((await s.roster(who, 'cinemaId=1')).status), `who ${who}`);
  for (const who of [HRA, HRB, SUPER, HEAD, MGR1]) assert.strictEqual((await s.roster(who, `cinemaId=1&week=${D(0)}`)).status, 200, `who ${who}`);
  assert.strictEqual((await s.roster(MGR1, `cinemaId=2&week=${D(0)}`)).status, 404, 'a branch manager asking for another branch: 404, not 403 and not an empty 200');
  assert.strictEqual((await s.roster(MGR2, `cinemaId=1&week=${D(0)}`)).status, 404);
  assert.strictEqual((await s.roster(MGR1, `week=${D(0)}`)).body.branch.cinemaId, 1, 'no cinemaId: the manager own branch');
  assert.strictEqual((await s.roster(HEAD, `cinemaId=2&week=${D(0)}`)).status, 200, 'a head manager reads any branch');
  assert.strictEqual((await s.roster(HRA, 'cinemaId=999')).status, 404);
  const rm = await s.roster(MGR1, `cinemaId=1&week=${D(0)}`);
  assert.deepStrictEqual(rm.body.employees.map((x) => x.id), [a], 'only people assigned to this branch; not the other branch, not head office');
  assert.ok(!rm.text.includes(PHONE) && PRIVATE_KEYS.filter((k) => k !== 'endDate').every((k) => !rm.text.includes(`"${k}"`)), 'no private tier field in a manager roster');
  assert.strictEqual(rm.body.canEdit, true);
  assert.strictEqual((await s.roster(HEAD, `cinemaId=2&week=${D(0)}`)).body.employees.length, 1);
  // planning
  assert.strictEqual((await s.save(MGR1, [s.w(a, D(1), '09:00', '17:00')])).status, 201, 'a branch manager plans their own branch');
  assert.strictEqual((await s.save(MGR1, [s.w(b, D(1), '09:00', '17:00', { cinemaId: 2 })])).status, 404, 'not another branch');
  assert.strictEqual((await s.save(MGR2, [s.w(a, D(2), '09:00', '17:00')])).status, 404);
  assert.deepStrictEqual(codes(await s.save(MGR1, [s.w(b, D(2), '09:00', '17:00')])), ['NOT_ASSIGNED_THERE'], 'a person of another branch cannot be put on this roster');
  assert.deepStrictEqual(codes(await s.save(HRA, [s.w(ho, D(2), '09:00', '17:00')])), ['NOT_ASSIGNED_THERE'], 'head-office staff have no roster in HR-2');
  assert.strictEqual((await s.save(HEAD, [s.w(b, D(2), '09:00', '17:00', { cinemaId: 2 })])).status, 201, 'a head manager plans any branch');
  for (const who of [null, CUST, POS1, TICKET]) assert.ok([401, 403].includes((await s.save(who, [s.w(a, D(3), '09:00', '17:00')])).status));
  assert.strictEqual(s.count(), 4);
  // a person who moves branch in the middle of the week: the shift at the OTHER branch shows as a bare block; its branch name is for HR only
  const m = await s.emp({ fullName: 'Mmm Mover' });
  s.raw.prepare("UPDATE employee_assignments SET end_date = ?, closed_by = 11, closed_at = 'now' WHERE employee_id = ?").run(D(2), m);
  s.raw.prepare("INSERT INTO employee_assignments (employee_id, cinema_id, start_date, reason, created_by, created_at) VALUES (?, 2, ?, 'Moved to Chip', 11, 'now')").run(m, D(3));
  assert.strictEqual((await s.save(HRA, [s.w(m, D(1), '09:00', '17:00'), s.w(m, D(4), '09:00', '17:00', { cinemaId: 2 })])).status, 201);
  const mine = (r) => r.body.employees.find((e) => e.id === m);
  const mgrView = mine(await s.roster(MGR1, `cinemaId=1&week=${D(0)}`)), hrView = mine(await s.roster(HRA, `cinemaId=1&week=${D(0)}`));
  assert.deepStrictEqual(mgrView.days[D(1)].shifts.map((x) => x.elsewhere || false), [false]);
  const elseM = mgrView.days[D(4)].shifts[0], elseH = hrView.days[D(4)].shifts[0];
  assert.ok(elseM.elsewhere && !('cinemaId' in elseM) && !('branch' in elseM) && !('id' in elseM) && !('note' in elseM), 'the manager sees only that the person is busy: ' + JSON.stringify(elseM));
  assert.ok(elseH.elsewhere && elseH.cinemaId === 2 && elseH.branch, 'HR sees where');
  assert.strictEqual(mgrView.days[D(4)].assigned, false, 'not assigned to this branch on that day');
  assert.strictEqual(mgrView.weeklyMinutes, 960, 'both shifts count for the week of the person');
  // ended employees are invisible to managers, visible to HR
  await s.call(HRA, 'POST', `/api/hr/employees/${b}/end`, { endDate: today(), reason: 'Left the company', cancelFutureShifts: true });
  assert.ok(!(await s.roster(MGR2, `cinemaId=2&week=${D(0)}`)).body.employees.some((e) => e.id === b));
});

test('transfer, correction and ending need an explicit confirmation before future shifts are cancelled', async (t) => {
  const s = await setup(t);
  const e = await s.emp({ hireDate: R.addDays(today(), -30) });
  await s.save(HRA, [s.w(e, D(0), '09:00', '17:00'), s.w(e, D(1), '22:00', '06:00')]);
  const before = () => JSON.stringify([s.raw.prepare('SELECT shift_id, status FROM shifts ORDER BY 1').all(), s.raw.prepare('SELECT assignment_id, cinema_id, end_date FROM employee_assignments ORDER BY 1').all()]);
  const snap = before();
  for (const flag of [undefined, false, 'true', 1, 'yes']) {
    const r = await s.call(HRA, 'POST', `/api/hr/employees/${e}/assignments`, { cinemaId: 2, effectiveDate: today(), reason: 'Moved to Chip', ...(flag === undefined ? {} : { cancelFutureShifts: flag }) });
    assert.deepStrictEqual([r.status, r.body.code, r.body.count], [409, 'HAS_FUTURE_SHIFTS', 2], `flag ${String(flag)}`);
    assert.strictEqual(before(), snap, 'nothing changed: the whole transfer was rolled back');
  }
  assert.strictEqual((await s.call(HRA, 'POST', `/api/hr/employees/${e}/end`, { endDate: today(), reason: 'Left the company' })).body.code, 'HAS_FUTURE_SHIFTS');
  assert.strictEqual(before(), snap);
  assert.strictEqual((await s.call(HRA, 'POST', `/api/hr/employees/${e}/assignments/correct`, { cinemaId: 2, reason: 'Entered at the wrong branch' })).body.code, 'HAS_FUTURE_SHIFTS');
  assert.strictEqual(before(), snap);
  const ok = await s.call(HRA, 'POST', `/api/hr/employees/${e}/assignments`, { cinemaId: 2, effectiveDate: today(), reason: 'Moved to Chip', cancelFutureShifts: true });
  assert.strictEqual(ok.status, 201, ok.text);
  assert.strictEqual(ok.body.cancelledShifts, 2);
  const rows = s.raw.prepare('SELECT status, cancel_reason, cancelled_by FROM shifts').all();
  assert.ok(rows.every((r) => r.status === 'CANCELLED' && r.cancel_reason === 'Employee transferred' && r.cancelled_by === HRA), JSON.stringify(rows));
  assert.strictEqual(s.audits('HR_SHIFTS_CANCELLED').length, 1);
  assert.strictEqual(JSON.parse(s.audits('HR_TRANSFERRED')[0].detail_json).cancelledShifts, 2);
  // ending: shifts after the end date go; the confirmation is explicit here too
  await s.save(HRA, [s.w(e, D(2), '09:00', '17:00', { cinemaId: 2 })]);
  assert.strictEqual((await s.call(HRA, 'POST', `/api/hr/employees/${e}/end`, { endDate: today(), reason: 'Left the company' })).status, 409);
  const end = await s.call(HRA, 'POST', `/api/hr/employees/${e}/end`, { endDate: today(), reason: 'Left the company', cancelFutureShifts: true });
  assert.deepStrictEqual([end.status, end.body.cancelledShifts], [200, 1]);
  assert.strictEqual(s.raw.prepare("SELECT cancel_reason FROM shifts WHERE shift_id = 3").get().cancel_reason, 'Employment ended');
  // an ended person gets no shifts and shifts cannot be edited back
  assert.deepStrictEqual(codes(await s.save(HRA, [s.w(e, D(3), '09:00', '17:00', { cinemaId: 2 })])), ['ALREADY_ENDED']);
  // same-day correction
  const f = await s.emp({ fullName: 'Fff Usher', hireDate: today() });
  await s.save(HRA, [s.w(f, D(0), '09:00', '17:00')]);
  assert.strictEqual((await s.call(HRA, 'POST', `/api/hr/employees/${f}/assignments/correct`, { cinemaId: 2, reason: 'Entered at the wrong branch' })).body.code, 'HAS_FUTURE_SHIFTS');
  const fix = await s.call(HRA, 'POST', `/api/hr/employees/${f}/assignments/correct`, { cinemaId: 2, reason: 'Entered at the wrong branch', cancelFutureShifts: true });
  assert.deepStrictEqual([fix.status, fix.body.cancelledShifts], [201, 1]);
  // a person with NO future shifts is not asked anything
  const g = await s.emp({ fullName: 'Ggg Usher' });
  assert.strictEqual((await s.call(HRA, 'POST', `/api/hr/employees/${g}/assignments`, { cinemaId: 2, effectiveDate: today(), reason: 'Moved to Chip' })).status, 201);
});

test('before the HR-2 SQL is run: transfer and end behave exactly as in HR-1, shift routes answer 503', async (t) => {
  const s = await setup(t, { shifts: false });
  const e = await s.emp();
  assert.strictEqual((await s.call(HRA, 'POST', `/api/hr/employees/${e}/assignments`, { cinemaId: 2, effectiveDate: today(), reason: 'Moved to Chip' })).status, 201);
  assert.strictEqual((await s.call(HRA, 'POST', `/api/hr/employees/${e}/end`, { endDate: today(), reason: 'Left the company' })).status, 200);
  for (const [m, p, b] of [['GET', `/api/hr/roster?cinemaId=1&week=${D(0)}`], ['POST', '/api/hr/roster/shifts', { shifts: [s.w(e, D(0), '09:00', '17:00')] }]]) {
    const r = await s.call(HRA, m, p, b);
    assert.ok([503, 409].includes(r.status) && (r.status === 503 ? r.body.code === 'SHIFTS_NOT_SET_UP' : true), `${m} ${p} -> ${r.status} ${r.text.slice(0, 100)}`);
  }
});

test('edit, stale version, cancel (all or nothing), locked shifts, horizon, assignment coverage', async (t) => {
  const s = await setup(t);
  const e = await s.emp(), other = await s.emp({ fullName: 'Ooo Chip', cinemaId: 2 });
  const c = await s.save(HRA, [s.w(e, D(0), '09:00', '17:00', { note: 'first' }), { employeeId: e, cinemaId: 1, kind: 'OFF', date: D(1) }, s.w(e, D(2), '09:00', '17:00')]);
  const [sh, off, third] = c.body.created.map((x) => x.id);
  const get = () => s.raw.prepare('SELECT * FROM shifts WHERE shift_id = ?').get(sh);
  assert.strictEqual(get().version, 1);
  const up = await s.call(HRA, 'PUT', `/api/hr/shifts/${sh}`, { version: 1, startTime: '10:00', endTime: '19:00' });
  assert.deepStrictEqual([up.status, up.body.version, get().start_time, get().version], [200, 2, '10:00', 2]);
  assert.strictEqual(JSON.parse(s.audits('HR_SHIFT_UPDATED')[0].detail_json).from.startTime, '09:00', 'old and new times audited');
  assert.strictEqual((await s.call(HRB, 'PUT', `/api/hr/shifts/${sh}`, { version: 1, startTime: '11:00' })).body.code, 'STALE', 'a second planner with the old version');
  assert.strictEqual(get().start_time, '10:00');
  assert.strictEqual((await s.call(HRA, 'PUT', `/api/hr/shifts/${sh}`, { startTime: '11:00' })).status, 400, 'version is required');
  const toNight = await s.call(HRA, 'PUT', `/api/hr/shifts/${sh}`, { version: 2, startTime: '22:00', endTime: '06:00' });
  assert.deepStrictEqual([toNight.status, toNight.body.code, get().version], [409, 'SHIFT_OVERLAP', 2], 'edited into a night shift it would run into the day off: refused, unchanged');
  await s.call(HRA, 'POST', '/api/hr/roster/shifts/cancel', { ids: [off], reason: 'Plan changed' });
  const night = await s.call(HRA, 'PUT', `/api/hr/shifts/${sh}`, { version: 2, startTime: '22:00', endTime: '06:00' });
  assert.deepStrictEqual([night.status, night.body.shift.overnight, night.body.shift.endDate, get().end_date], [200, true, D(1), D(1)], 'with the day off cancelled the edit becomes an overnight shift ending the next day');
  assert.strictEqual((await s.call(HRA, 'PUT', `/api/hr/shifts/${off}`, { version: 2, note: 'x' })).body.code, 'ALREADY_CANCELLED', 'a cancelled shift cannot be edited');
  assert.strictEqual((await s.call(HRA, 'PUT', `/api/hr/shifts/${third}`, { version: 1, startTime: '09:00', endTime: '09:00' })).body.code, 'BAD_LENGTH');
  assert.strictEqual((await s.call(HRA, 'PUT', `/api/hr/shifts/${third}`, { version: 1, date: D(1), startTime: '09:00', endTime: '17:00' })).status, 200, 'move to another day');
  assert.strictEqual((await s.call(HRA, 'PUT', '/api/hr/shifts/99999', { version: 1, note: 'x' })).status, 404);
  assert.strictEqual((await s.call(MGR2, 'PUT', `/api/hr/shifts/${third}`, { version: 2, note: 'x' })).status, 404, 'another branch manager');
  assert.strictEqual((await s.call(MGR1, 'PUT', `/api/hr/shifts/${third}`, { version: 2, note: 'mine' })).status, 200, 'own branch manager');
  const offId = (await s.save(HRA, [{ employeeId: e, cinemaId: 1, kind: 'OFF', date: D(5) }])).body.created[0].id;
  assert.strictEqual((await s.call(HRA, 'PUT', `/api/hr/shifts/${offId}`, { version: 1, date: D(6) })).status, 400, 'a day off cannot be moved');
});

test('database floor: the trigger refuses what the application would refuse, even for hand-run SQL', async (t) => {
  const s = await setup(t);
  const e = await s.emp(), ended = await s.emp({ fullName: 'Eee Gone' });
  const ins = (employee, cinema, date, st, endD, et, kind = 'WORK') => s.raw.prepare("INSERT INTO shifts (employee_id, cinema_id, kind, shift_date, start_time, end_date, end_time, created_by, created_at) VALUES (?,?,?,?,?,?,?,11,'now')").run(employee, cinema, kind, date, st, endD, et);
  const throws = (fn, re, label) => assert.throws(fn, (err) => re.test(err.message), label);
  ins(e, 1, D(0), '09:00', D(0), '17:00');
  throws(() => ins(e, 1, D(0), '16:59', D(0), '20:00'), /overlaps/, 'overlap');
  throws(() => ins(e, 1, D(0), '08:00', D(0), '09:01'), /overlaps/);
  ins(e, 1, D(0), '17:00', D(0), '20:00');
  throws(() => ins(e, 2, D(1), '09:00', D(1), '17:00'), /not assigned to that branch/, 'another branch');
  throws(() => ins(e, 1, '2020-01-01', '09:00', '2020-01-01', '17:00'), /not yet hired|not assigned/, 'before hire');
  throws(() => ins(e, 1, D(1), '17:00', D(1), '09:00'), /CHECK|constraint/i, 'end before start');
  throws(() => ins(e, 1, D(1), '25:00', D(1), '26:00'), /CHECK|constraint/i, 'not a time');
  throws(() => ins(e, 1, D(1), '09:00', D(1), '17:00', 'OFF'), /CHECK|constraint/i, 'a day off is the whole day');
  s.raw.prepare("UPDATE employee_assignments SET end_date = ?, closed_by = 11, closed_at = 'now' WHERE employee_id = ?").run(today(), ended); // HR-1 guard: close first, then end
  s.raw.prepare("UPDATE employees SET status = 'ENDED', end_date = ? WHERE employee_id = ?").run(today(), ended);
  throws(() => ins(ended, 1, D(1), '09:00', D(1), '17:00'), /ended|not assigned/, 'ended person');
  throws(() => s.raw.prepare('DELETE FROM shifts WHERE shift_id = 1').run(), /never deleted/);
  throws(() => s.raw.prepare('UPDATE shifts SET employee_id = ? WHERE shift_id = 1').run(ended), /never rewritten/);
  throws(() => s.raw.prepare('UPDATE shifts SET kind = ? WHERE shift_id = 1').run('OFF'), /never rewritten|CHECK/i);
  throws(() => s.raw.prepare("UPDATE shifts SET end_time = '18:00' WHERE shift_id = 1").run(), /version/, 'an edit must raise the version');
  s.raw.prepare("UPDATE shifts SET end_time = '16:00', version = 2 WHERE shift_id = 1").run();
  throws(() => s.raw.prepare("UPDATE shifts SET end_time = '18:00', version = 3 WHERE shift_id = 1").run(), /overlaps/, 'an edit that now overlaps');
  throws(() => s.raw.prepare("UPDATE shifts SET status = 'CANCELLED', end_time = '15:00' WHERE shift_id = 1").run(), /CHECK|constraint|cancelling does not change/i);
  s.raw.prepare("UPDATE shifts SET status = 'CANCELLED', cancelled_by = 11, cancelled_at = 'now', cancel_reason = 'Plan changed' WHERE shift_id = 1").run();
  throws(() => s.raw.prepare("UPDATE shifts SET note = 'x' WHERE shift_id = 1").run(), /cancelled shift never changes/, 'cancelled is final');
  ins(e, 1, D(0), '09:00', D(0), '16:00'); // a cancelled shift no longer blocks
});

test('copy week: preview equals result, skips are explained, never overwrites, traceable', async (t) => {
  const s = await setup(t);
  const a = await s.emp({ fullName: 'Aaa Usher' }), b = await s.emp({ fullName: 'Bbb Usher' }), c = await s.emp({ fullName: 'Ccc Usher' });
  await s.save(HRA, [s.w(a, D(0), '09:00', '17:00'), s.w(a, D(1), '22:00', '06:00'), s.w(b, D(0), '09:00', '17:00'), { employeeId: c, cinemaId: 1, kind: 'OFF', date: D(2) }]);
  // next week: b already has a clashing shift on Monday; c has ended; a is free
  await s.save(HRA, [s.w(b, D(7), '12:00', '20:00')]);
  await s.call(HRA, 'POST', `/api/hr/employees/${c}/end`, { endDate: today(), reason: 'Left the company', cancelFutureShifts: true });
  const body = { cinemaId: 1, fromWeek: D(0), toWeek: D(7) };
  const before = s.count();
  const pv = await s.call(HRA, 'POST', '/api/hr/roster/copy', { ...body, preview: true });
  assert.strictEqual(pv.status, 200, pv.text);
  assert.strictEqual(s.count(), before, 'a preview writes nothing');
  assert.deepStrictEqual(pv.body.skipped.map((x) => [x.employeeId, x.reason]), [[b, 'SHIFT_OVERLAP']]);
  assert.strictEqual(s.raw.prepare("SELECT COUNT(*) AS n FROM shifts WHERE employee_id = ? AND status = 'PLANNED'").get(c).n, 0, 'the ended person shifts were cancelled by the end, so there is nothing of theirs to copy');
  const real = await s.call(HRA, 'POST', '/api/hr/roster/copy', body);
  assert.strictEqual(real.status, 201);
  assert.deepStrictEqual([real.body.created, real.body.skipped.length], [pv.body.created, pv.body.skipped.length], 'the preview told the truth');
  assert.strictEqual(s.count(), before + real.body.created);
  const night = s.raw.prepare('SELECT * FROM shifts WHERE employee_id = ? AND shift_date = ? AND status = ?').get(a, D(8), 'PLANNED');
  assert.deepStrictEqual([night.end_date, night.end_time, night.copied_from !== null], [D(9), '06:00', true], 'the overnight shift is copied with its end on the next day');
  assert.strictEqual(s.audits('HR_ROSTER_COPIED').length, 1);
  const again = await s.call(HRA, 'POST', '/api/hr/roster/copy', body);
  assert.ok(again.body.skipped.length >= real.body.created, 'running it again copies nothing twice');
  assert.strictEqual(again.body.created, 0);
  assert.strictEqual((await s.call(HRA, 'POST', '/api/hr/roster/copy', { ...body, toWeek: D(8) })).status, 400, 'weeks must be Mondays');
  assert.strictEqual((await s.call(MGR2, 'POST', '/api/hr/roster/copy', body)).status, 404, 'another branch manager');
  assert.strictEqual((await s.call(MGR1, 'POST', '/api/hr/roster/copy', { ...body, preview: true })).status, 200);
});

test('lock, horizon, hire date and cancel rules', async (t) => {
  const s = await setup(t);
  const e = await s.emp({ hireDate: R.addDays(today(), -5) });
  assert.deepStrictEqual(codes(await s.save(HRA, [s.w(e, R.addDays(today(), -2), '09:00', '17:00')])), ['SHIFT_LOCKED'], 'a shift that already ended');
  assert.deepStrictEqual(codes(await s.save(HRA, [s.w(e, R.addDays(today(), -6), '09:00', '17:00')])), ['NOT_ASSIGNED_THERE'], 'before the hire date there is no assignment either');
  assert.deepStrictEqual(codes(await s.save(HRA, [s.w(e, R.addDays(today(), 91), '09:00', '17:00')])), ['TOO_FAR']);
  assert.strictEqual((await s.save(HRA, [s.w(e, R.addDays(today(), 90), '09:00', '17:00')])).status, 201, 'day 90 is the last');
  const mk = await s.save(HRA, [s.w(e, D(0), '09:00', '17:00'), s.w(e, D(1), '09:00', '17:00')]);
  const ids = mk.body.created.map((x) => x.id);
  assert.strictEqual((await s.call(HRA, 'POST', '/api/hr/roster/shifts/cancel', { ids: [...ids, 9999], reason: 'Plan changed' })).status, 404, 'one unknown id: nothing is cancelled');
  assert.strictEqual(s.count("status = 'CANCELLED'"), 0);
  assert.strictEqual((await s.call(HRA, 'POST', '/api/hr/roster/shifts/cancel', { ids, reason: 'x' })).status, 400, 'a reason is required');
  assert.strictEqual((await s.call(MGR2, 'POST', '/api/hr/roster/shifts/cancel', { ids, reason: 'Plan changed' })).status, 404, 'another branch manager: not found');
  const done = await s.call(MGR1, 'POST', '/api/hr/roster/shifts/cancel', { ids, reason: 'Plan changed' });
  assert.deepStrictEqual([done.status, done.body.cancelled], [200, 2]);
  assert.strictEqual((await s.call(HRA, 'POST', '/api/hr/roster/shifts/cancel', { ids, reason: 'Plan changed' })).body.code, 'ALREADY_CANCELLED');
  assert.strictEqual(s.audits('HR_SHIFTS_CANCELLED').length, 1);
  assert.strictEqual((await s.save(HRA, [s.w(e, D(0), '09:00', '17:00')])).status, 201, 'a cancelled shift frees the time');
  const hist = await s.call(HRA, 'GET', `/api/hr/employees/${e}/shifts?from=${D(0)}&to=${D(7)}`);
  assert.strictEqual(hist.status, 200);
  assert.ok(hist.body.shifts.some((x) => x.status === 'CANCELLED' && x.cancelReason === 'Plan changed'), 'cancelled shifts stay in the history');
  assert.strictEqual((await s.call(MGR1, 'GET', `/api/hr/employees/${e}/shifts`)).status, 403, 'managers do not read a person history');
});
