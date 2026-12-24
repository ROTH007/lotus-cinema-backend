// HR-3 attendance on the real routes and the real schema (in-memory SQLite, same schema code as the Postgres migration). No network, no .env.
// Server-stamped times, duplicate and overlap prevention (route AND trigger floor), overnight shifts, a check-in after the shift has ended, audited corrections,
// planned versus actual hours, branch permissions, the HR-1 / HR-2 hooks, and the "no HR-3 SQL yet" case. Postgres dialect and migration: routes/hrAttendancePg.test.js,
// hr/hrAttendanceMigration.test.js. The clock is the one the routes read (utils/shopTime), set by the test; HR-2 planning still uses the real day (shifts are 14+ days ahead).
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
const attSchema = require('../hr/attendanceSchema');
const R = require('../hr/shiftRules');
const shopTime = require('../utils/shopTime');
const { shopDay } = shopTime;

const MGR1 = 4, HEAD = 5, SUPER = 6, TICKET = 9, MGR2 = 10, HRA = 11;
const ROLE = { 4: 'MANAGER', 5: 'MANAGER', 6: 'SUPERADMIN', 9: 'TICKET_STAFF', 10: 'MANAGER', 11: 'HR' };
const PHONE = '+855 12 345 678';
const today = () => shopDay(new Date());
const W = () => R.mondayOf(R.addDays(today(), 14)); // a Monday safely in the future for HR-2 planning
const D = (n) => R.addDays(W(), n);
const at = (day, hm) => `${day}T${hm}`;

async function setup(t, { attendance = true } = {}) {
  db = freshDb();
  db.raw.pragma('foreign_keys = ON');
  for (const [c, type] of [['email', 'TEXT'], ['password_hash', 'TEXT'], ['phone', 'TEXT'], ['password_expires_at', 'TEXT'], ['password_changed_at', 'TEXT']]) if (!db.raw.prepare('PRAGMA table_info(users)').all().some((x) => x.name === c)) db.raw.exec(`ALTER TABLE users ADD COLUMN ${c} ${type}`);
  db.raw.exec(hrSchema.tables('INTEGER PRIMARY KEY AUTOINCREMENT') + hrSchema.SQLITE_TRIGGERS);
  db.raw.exec(shiftSchema.tables('INTEGER PRIMARY KEY AUTOINCREMENT') + shiftSchema.SQLITE_TRIGGERS);
  if (attendance) db.raw.exec(attSchema.tables('INTEGER PRIMARY KEY AUTOINCREMENT') + attSchema.SQLITE_TRIGGERS);
  db.raw.exec("INSERT INTO users (user_id, username, role, cinema_id, status) VALUES (11,'hrA','HR',NULL,'ACTIVE')");
  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json());
  app.use('/api/hr', require('./hrAttendance'));
  app.use('/api/hr', require('./hrShifts'));
  app.use('/api/hr', require('./hr'));
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  const realNow = shopTime.shopNow;
  t.after(() => { server.close(); shopTime.shopNow = realNow; });
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (who, method, p, body) => {
    const res = await fetch(base + p, { method, headers: { 'Content-Type': 'application/json', ...(who ? { Authorization: `Bearer ${sign({ user_id: who, username: 'x', role: ROLE[who] })}` } : {}) }, body: method === 'GET' ? undefined : JSON.stringify(body || {}) });
    const text = await res.text(); let json = null; try { json = JSON.parse(text); } catch { /* not json */ }
    return { status: res.status, body: json, text };
  };
  const s = {
    raw: db.raw, call,
    clock: (stamp) => { shopTime.shopNow = () => stamp; },
    emp: async (over = {}) => { const r = await call(HRA, 'POST', '/api/hr/employees', { fullName: 'Chan Dara', position: 'Usher', department: 'FRONT_OF_HOUSE', hireDate: R.addDays(today(), -30), cinemaId: 1, phone: PHONE, ...over }); assert.strictEqual(r.status, 201, r.text); return r.body.id; },
    shift: async (employeeId, date, st, et, over = {}) => { const r = await call(HRA, 'POST', '/api/hr/roster/shifts', { shifts: [{ employeeId, cinemaId: 1, kind: 'WORK', date, startTime: st, endTime: et, ...over }] }); assert.strictEqual(r.status, 201, r.text); return r.body.created[0].id; },
    ci: (who, shiftId, extra) => call(who, 'POST', '/api/hr/attendance/check-in', { shiftId, ...extra }),
    co: (who, shiftId, extra) => call(who, 'POST', '/api/hr/attendance/check-out', { shiftId, ...extra }),
    excuse: (who, shiftId, reason = 'Sick, doctor note') => call(who, 'POST', '/api/hr/attendance/excuse', { shiftId, reason }),
    corr: (who, shiftId, body) => call(who, 'PUT', `/api/hr/attendance/shifts/${shiftId}`, body),
    void: (who, id, body) => call(who, 'POST', `/api/hr/attendance/${id}/void`, body),
    board: (who, q = '') => call(who, 'GET', `/api/hr/attendance?${q}`),
    rec: (shiftId) => s.raw.prepare('SELECT * FROM attendance WHERE shift_id = ? ORDER BY attendance_id').all(shiftId),
    audits: (action) => s.raw.prepare('SELECT * FROM audit_log WHERE action = ? ORDER BY audit_id').all(action),
  };
  return s;
}
const item = (r, shiftId) => ((r.body && r.body.items) || []).find((i) => i.shiftId === shiftId);

test('the server stamps the time: a time sent by the browser is ignored, check-in then check-out, hours planned vs actual', async (t) => {
  const s = await setup(t);
  const e = await s.emp(); const sh = await s.shift(e, D(1), '09:00', '17:00');
  s.clock(at(D(1), '08:30'));
  const ci = await s.ci(MGR1, sh, { clockIn: at(D(1), '03:00'), clock_in_at: '1999-01-01T00:00', now: '2000-01-01T00:00' });
  assert.strictEqual(ci.status, 201, ci.text);
  assert.strictEqual(ci.body.item.attendance.clockIn, at(D(1), '08:30'), 'the server clock, not the browser\'s');
  assert.strictEqual(ci.body.item.state, 'PRESENT');
  const row = s.rec(sh)[0]; assert.strictEqual(row.clock_in_at, at(D(1), '08:30')); assert.strictEqual(row.in_by, MGR1); assert.ok(/^\d{4}-\d\d-\d\dT.*Z$/.test(row.created_at));
  s.clock(at(D(1), '17:05'));
  const co = await s.co(MGR1, sh, { clockOut: at(D(1), '23:00') });
  assert.strictEqual(co.status, 200, co.text);
  const x = co.body.item;
  assert.deepStrictEqual([x.attendance.clockOut, x.plannedMinutes, x.actualMinutes, x.varianceMinutes, x.state], [at(D(1), '17:05'), 480, 515, 35, 'PRESENT']);
  assert.strictEqual(s.rec(sh)[0].out_by, MGR1);
  assert.strictEqual(s.audits('HR_ATTENDANCE_CORRECTED').length + s.audits('HR_ATTENDANCE_CHECKED_IN').length, 0, 'routine check-in and check-out are kept on the record, not in the audit log');
  assert.strictEqual((await s.call(MGR1, 'GET', '/api/hr/attendance')).status, 200);
});

test('duplicates: a second check-in, a second check-out, a check-out without check-in, check-in over an excuse; and two simultaneous check-ins make ONE record', async (t) => {
  const s = await setup(t);
  const e = await s.emp(); const sh = await s.shift(e, D(1), '09:00', '17:00');
  s.clock(at(D(1), '09:00'));
  const [a, b] = await Promise.all([s.ci(MGR1, sh), s.ci(HRA, sh)]);
  assert.deepStrictEqual([a.status, b.status].sort(), [201, 409], 'exactly one wins');
  assert.strictEqual([a, b].find((r) => r.status === 409).body.code, 'ALREADY_CHECKED_IN');
  assert.strictEqual(s.rec(sh).length, 1);
  assert.strictEqual((await s.ci(MGR1, sh)).body.code, 'ALREADY_CHECKED_IN');
  assert.strictEqual((await s.co(MGR1, sh)).body.code, 'TOO_SOON', 'out in the same minute as in');
  s.clock(at(D(1), '12:00'));
  assert.strictEqual((await s.co(MGR1, sh)).status, 200);
  assert.strictEqual((await s.co(MGR1, sh)).body.code, 'ALREADY_CHECKED_OUT');
  const sh2 = await s.shift(e, D(2), '09:00', '17:00');
  s.clock(at(D(2), '09:30'));
  assert.strictEqual((await s.co(MGR1, sh2)).body.code, 'NOT_CHECKED_IN');
  assert.strictEqual((await s.excuse(MGR1, sh2)).status, 201);
  assert.strictEqual((await s.ci(MGR1, sh2)).body.code, 'EXCUSED_SHIFT');
  assert.strictEqual((await s.co(MGR1, sh2)).body.code, 'NOT_CHECKED_IN');
  assert.strictEqual((await s.excuse(MGR1, sh2)).body.code, 'EXCUSED_SHIFT');
});

test('overlap: an earlier open record blocks the next shift (PREVIOUS_OPEN), a correction cannot overlap a record, and the TRIGGER holds without the routes', async (t) => {
  const s = await setup(t);
  const e = await s.emp(); const a = await s.shift(e, D(1), '06:00', '14:00'), b = await s.shift(e, D(1), '14:00', '22:00');
  s.clock(at(D(1), '06:00')); assert.strictEqual((await s.ci(MGR1, a)).status, 201);
  s.clock(at(D(1), '14:00'));
  const blocked = await s.ci(MGR1, b);
  assert.strictEqual(blocked.status, 409); assert.strictEqual(blocked.body.code, 'PREVIOUS_OPEN'); assert.strictEqual(blocked.body.with.shiftId, a);
  assert.strictEqual(s.rec(b).length, 0);
  assert.strictEqual((await s.co(MGR1, a)).status, 200);
  s.clock(at(D(1), '14:05'));
  assert.strictEqual((await s.ci(MGR1, b)).status, 201, 'back-to-back is fine once the first is closed');
  // a correction that would overlap the other record is refused with the clash named
  s.clock(at(D(1), '20:00'));
  const bad = await s.corr(HRA, b, { version: 1, clockIn: at(D(1), '13:00'), clockOut: null, reason: 'Arrived early, entered wrongly' });
  assert.strictEqual(bad.status, 409); assert.strictEqual(bad.body.code, 'ATTENDANCE_OVERLAP'); assert.strictEqual(bad.body.with.shiftId, a);
  s.clock(at(D(1), '20:30')); assert.strictEqual((await s.co(MGR1, b)).status, 200); // an OPEN record blocks every later one, so close it before the raw inserts
  // the trigger floor, with the routes out of the way
  const row = s.rec(a)[0];
  const sql = (q, ...p) => { try { s.raw.prepare(q).run(...p); return null; } catch (x) { return x.message; } };
  const mk = (shiftId, i, o) => sql("INSERT INTO attendance (shift_id, employee_id, cinema_id, clock_in_at, clock_out_at, created_by, created_at) VALUES (?,?,?,?,?,1,'now')", shiftId, e, 1, i, o);
  const c = await s.shift(e, D(3), '09:00', '17:00'), d = await s.shift(e, D(3), '17:00', '23:00');
  assert.strictEqual(mk(c, at(D(3), '09:00'), at(D(3), '17:00')), null);
  assert.match(mk(d, at(D(3), '16:59'), at(D(3), '20:00')), /overlaps/, 'one minute of overlap');
  assert.strictEqual(mk(d, at(D(3), '17:00'), at(D(3), '20:00')), null, 'back to back');
  assert.match(sql('DELETE FROM attendance WHERE attendance_id = ?', row.attendance_id), /never deleted/);
  assert.match(sql("UPDATE attendance SET clock_in_at = ?, version = ? WHERE attendance_id = ?", at(D(1), '05:00'), row.version + 1, row.attendance_id), /correction with a reason/, 'times cannot be changed without a correction');
  assert.match(sql("UPDATE attendance SET shift_id = ?, version = 2 WHERE attendance_id = ?", c, row.attendance_id), /never rewritten/);
  assert.match(sql("UPDATE attendance SET note = 'x' WHERE attendance_id = ?", row.attendance_id), /version/);
  assert.match(mk(c, at(D(4), '09:00'), null), /UNIQUE|constraint/i, 'one live record per shift');
  const off = s.raw.prepare("INSERT INTO shifts (employee_id, cinema_id, kind, shift_date, start_time, end_date, end_time, created_by, created_at) VALUES (?,1,'OFF',?,'00:00',?,'00:00',1,'now')").run(e, D(6), D(7)).lastInsertRowid;
  assert.match(mk(off, at(D(6), '10:00'), null), /planned work shift/, 'a day off has no attendance');
  assert.match(mk(99999, at(D(6), '10:00'), null), /planned work shift|FOREIGN/i, 'no shift, no record');
});

test('overnight: one record across midnight belongs to the start day; the board shows it on both days; hours count on the start day', async (t) => {
  const s = await setup(t);
  const e = await s.emp(); const sh = await s.shift(e, D(1), '22:00', '06:00');
  s.clock(at(D(1), '20:30'));
  assert.strictEqual((await s.ci(MGR1, sh)).body.code, 'TOO_EARLY');
  s.clock(at(D(1), '21:00')); assert.strictEqual((await s.ci(MGR1, sh)).status, 201);
  s.clock(at(D(2), '01:30'));
  const mid = await s.board(MGR1, `from=${D(2)}`);
  const m = item(mid, sh);
  assert.ok(m, 'still on the board after midnight');
  assert.strictEqual(m.state, 'PRESENT'); assert.strictEqual(m.date, D(1)); assert.strictEqual(m.endDate, D(2)); assert.strictEqual(m.overnight, true); assert.strictEqual(m.can.checkOut, true);
  assert.strictEqual(mid.body.days[D(2)].counts.PRESENT, 0, 'not counted again on the next day');
  s.clock(at(D(2), '06:10'));
  const out = await s.co(MGR1, sh);
  assert.strictEqual(out.status, 200, out.text);
  assert.deepStrictEqual([out.body.item.attendance.clockIn, out.body.item.attendance.clockOut, out.body.item.actualMinutes, out.body.item.plannedMinutes], [at(D(1), '21:00'), at(D(2), '06:10'), 550, 480]);
  const day1 = await s.board(MGR1, `from=${D(1)}`);
  assert.strictEqual(day1.body.days[D(1)].counts.PRESENT, 1); assert.strictEqual(day1.body.days[D(1)].actualMinutes, 550);
  assert.strictEqual(R.fromRow(s.raw.prepare('SELECT * FROM shifts WHERE shift_id = ?').get(sh)).endDate, D(2));
  s.clock(at(D(2), '06:00'));
  const noshow = await s.shift(e, D(4), '22:00', '06:00');
  s.clock(at(D(5), '05:59')); assert.strictEqual(item(await s.board(MGR1, `from=${D(5)}`), noshow).state, 'NOT_ARRIVED');
  s.clock(at(D(5), '06:00')); assert.strictEqual(item(await s.board(MGR1, `from=${D(4)}`), noshow).state, 'ABSENT');
});

test('a check-in after the shift has ended is refused with a clear answer; the way in is an audited correction', async (t) => {
  const s = await setup(t);
  const e = await s.emp(); const sh = await s.shift(e, D(1), '09:00', '17:00');
  s.clock(at(D(1), '17:30'));
  const late = await s.ci(MGR1, sh);
  assert.strictEqual(late.status, 409); assert.strictEqual(late.body.code, 'SHIFT_ENDED'); assert.match(late.body.error, /correction/);
  assert.strictEqual(s.rec(sh).length, 0, 'nothing was recorded');
  let it = item(await s.board(MGR1, `from=${D(1)}`), sh);
  assert.strictEqual(it.state, 'ABSENT'); assert.strictEqual(it.can.checkIn, false); assert.strictEqual(it.whyNot, 'SHIFT_ENDED'); assert.strictEqual(it.can.correct, true);
  const fix = await s.corr(MGR1, sh, { clockIn: at(D(1), '09:25'), clockOut: at(D(1), '17:00'), reason: 'Arrived late, the manager forgot to check in' });
  assert.strictEqual(fix.status, 200, fix.text);
  it = fix.body.item;
  assert.deepStrictEqual([it.state, it.lateMinutes, it.actualMinutes, it.attendance.corrected], ['LATE', 25, 455, true]);
  const au = s.audits('HR_ATTENDANCE_CORRECTED');
  assert.strictEqual(au.length, 1);
  const d = JSON.parse(au[0].detail_json);
  assert.deepStrictEqual([d.created, d.from, d.to.clockIn, d.to.clockOut, d.reason], [true, null, at(D(1), '09:25'), at(D(1), '17:00'), 'Arrived late, the manager forgot to check in']);
  assert.strictEqual(au[0].severity, 'WARN'); assert.strictEqual(au[0].actor_id, MGR1);
});

test('corrections: old and new values and the reason are audited, versions, bad times, no note in the audit; a still-open record is INCOMPLETE until corrected', async (t) => {
  const s = await setup(t);
  const e = await s.emp(); const sh = await s.shift(e, D(1), '09:00', '17:00');
  s.clock(at(D(1), '09:00')); await s.ci(MGR1, sh);
  s.clock(at(D(1), '19:01'));
  let it = item(await s.board(MGR1, `from=${D(1)}`), sh);
  assert.strictEqual(it.state, 'INCOMPLETE'); assert.strictEqual(it.actualMinutes, null, 'no hours until it is corrected');
  assert.strictEqual((await s.co(MGR1, sh)).body.code, 'CHECKOUT_CLOSED');
  assert.strictEqual((await s.board(MGR1, `from=${D(1)}`)).body.total.actualMinutes, 0);
  const NOTE = 'private note about bus delay 0912345678';
  const v = it.attendance.version;
  assert.strictEqual((await s.corr(MGR1, sh, { clockIn: at(D(1), '09:00'), clockOut: at(D(1), '17:00'), reason: 'short' })).status, 400, 'reason of at least 10 characters');
  assert.strictEqual((await s.corr(MGR1, sh, { clockIn: at(D(1), '09:00'), clockOut: at(D(1), '17:00'), reason: 'Left on time, forgot to check out' })).body.code, 'BAD_INPUT', 'an existing record needs its version');
  assert.strictEqual((await s.corr(MGR1, sh, { version: v + 7, clockIn: at(D(1), '09:00'), clockOut: at(D(1), '17:00'), reason: 'Left on time, forgot to check out' })).body.code, 'STALE');
  assert.strictEqual((await s.corr(MGR1, sh, { version: v, clockIn: at(D(1), '09:00'), clockOut: at(D(1), '08:00'), reason: 'Left on time, forgot to check out' })).body.code, 'BAD_ORDER');
  assert.strictEqual((await s.corr(MGR1, sh, { version: v, clockIn: at(D(1), '09:00'), clockOut: at(D(1), '19:30'), reason: 'Left on time, forgot to check out' })).body.code, 'IN_FUTURE');
  assert.strictEqual((await s.corr(MGR1, sh, { version: v, clockIn: at(D(1), '09:00'), clockOut: null, reason: 'Left on time, forgot to check out' })).body.code, 'NOTHING_TO_CHANGE');
  const ok = await s.corr(MGR1, sh, { version: v, clockIn: at(D(1), '09:00'), clockOut: at(D(1), '17:10'), reason: 'Left on time, forgot to check out', note: NOTE });
  assert.strictEqual(ok.status, 200, ok.text);
  assert.deepStrictEqual([ok.body.item.state, ok.body.item.actualMinutes, ok.body.item.varianceMinutes, ok.body.item.attendance.version, ok.body.item.attendance.correctionReason], ['PRESENT', 490, 10, v + 1, 'Left on time, forgot to check out']);
  const row = s.rec(sh)[0]; assert.strictEqual(row.out_by, MGR1); assert.strictEqual(row.corrected_by, MGR1);
  const au = s.audits('HR_ATTENDANCE_CORRECTED'); assert.strictEqual(au.length, 1);
  const d = JSON.parse(au[0].detail_json);
  assert.deepStrictEqual([d.created, d.from, d.to], [false, { clockIn: at(D(1), '09:00'), clockOut: null }, { clockIn: at(D(1), '09:00'), clockOut: at(D(1), '17:10') }]);
  assert.ok(!au[0].detail_json.includes(NOTE) && !au[0].detail_json.includes('0912345678'), 'the note never goes to the audit log');
  const again = await s.corr(HRA, sh, { version: v + 1, clockIn: at(D(1), '09:05'), clockOut: at(D(1), '17:10'), reason: 'HR checked the door log' });
  assert.strictEqual(again.status, 200); assert.strictEqual(s.audits('HR_ATTENDANCE_CORRECTED').length, 2);
  assert.deepStrictEqual(JSON.parse(s.audits('HR_ATTENDANCE_CORRECTED')[1].detail_json).from, { clockIn: at(D(1), '09:00'), clockOut: at(D(1), '17:10') }, 'the chain of old values is complete');
  // the hours are counted now, like for like
  const b = await s.board(MGR1, `from=${D(1)}`);
  assert.deepStrictEqual([b.body.total.plannedMinutes, b.body.total.plannedCountedMinutes, b.body.total.actualMinutes, b.body.total.varianceMinutes], [480, 480, 485, 5]);
});

test('void: a wrong record is kept, marked and final; the shift can then be recorded again; an excuse is voided, not edited', async (t) => {
  const s = await setup(t);
  const e = await s.emp(); const sh = await s.shift(e, D(1), '09:00', '17:00');
  s.clock(at(D(1), '09:00')); const first = (await s.ci(MGR1, sh)).body.item.attendance;
  assert.strictEqual((await s.void(MGR1, first.id, { version: first.version, reason: 'short' })).status, 400);
  assert.strictEqual((await s.void(MGR1, first.id, { version: 99, reason: 'Wrong person was checked in' })).body.code, 'STALE');
  const v = await s.void(MGR1, first.id, { version: first.version, reason: 'Wrong person was checked in' });
  assert.strictEqual(v.status, 200, v.text); assert.strictEqual(v.body.item.attendance, null); assert.strictEqual(v.body.item.state, 'SCHEDULED');
  const row = s.rec(sh)[0]; assert.deepStrictEqual([row.status, row.void_reason, row.voided_by, row.clock_in_at], ['VOIDED', 'Wrong person was checked in', MGR1, at(D(1), '09:00')]);
  const au = JSON.parse(s.audits('HR_ATTENDANCE_VOIDED')[0].detail_json); assert.deepStrictEqual([au.was, au.reason], [{ clockIn: at(D(1), '09:00'), clockOut: null }, 'Wrong person was checked in']);
  assert.strictEqual((await s.void(MGR1, first.id, { version: first.version + 1, reason: 'Wrong person was checked in' })).body.code, 'ALREADY_VOIDED');
  s.clock(at(D(1), '09:20'));
  const again = await s.ci(MGR1, sh); assert.strictEqual(again.status, 201); assert.strictEqual(again.body.item.state, 'LATE');
  assert.strictEqual(s.rec(sh).length, 2); assert.strictEqual(s.rec(sh).filter((r) => r.status === 'ACTIVE').length, 1);
  assert.match((() => { try { s.raw.prepare("UPDATE attendance SET note = 'x', version = 3 WHERE attendance_id = ?").run(first.id); return ''; } catch (x) { return x.message; } })(), /voided record never changes/);
  s.clock(at(D(1), '17:00')); assert.strictEqual((await s.co(MGR1, sh)).status, 200); // an open record would block the next shift
  // an excuse
  const sh2 = await s.shift(e, D(2), '09:00', '17:00');
  const ex = await s.excuse(MGR1, sh2, 'Sick, doctor note'); assert.strictEqual(ex.body.item.state, 'EXCUSED'); assert.strictEqual(ex.body.item.attendance.excused, 'Sick, doctor note');
  s.clock(at(D(2), '12:00'));
  assert.strictEqual((await s.corr(MGR1, sh2, { version: 1, clockIn: at(D(2), '09:00'), clockOut: null, reason: 'Actually came in after all' })).body.code, 'EXCUSED_SHIFT');
  const exAudit = JSON.parse(s.audits('HR_ATTENDANCE_EXCUSED')[0].detail_json); assert.strictEqual(exAudit.reason, 'Sick, doctor note');
  assert.strictEqual((await s.void(MGR1, ex.body.item.attendance.id, { version: 1, reason: 'Excused by mistake, was at work' })).status, 200);
  s.clock(at(D(2), '09:05')); assert.strictEqual((await s.ci(MGR1, sh2)).status, 201);
});

test('planned versus actual, per person and per day: absent, late, incomplete, excused and present all appear; incomplete adds no hours', async (t) => {
  const s = await setup(t);
  const [p, q, r, u, w] = [await s.emp({ fullName: 'P One' }), await s.emp({ fullName: 'Q Two' }), await s.emp({ fullName: 'R Three' }), await s.emp({ fullName: 'U Four' }), await s.emp({ fullName: 'W Five' })];
  const sp = await s.shift(p, D(1), '09:00', '17:00'), sq = await s.shift(q, D(1), '09:00', '17:00'), sr = await s.shift(r, D(1), '09:00', '17:00'), su = await s.shift(u, D(1), '09:00', '17:00'), sw = await s.shift(w, D(1), '09:00', '17:00');
  s.clock(at(D(1), '09:00')); await s.ci(MGR1, sp); await s.ci(MGR1, sr);
  s.clock(at(D(1), '09:30')); await s.ci(MGR1, sq);
  await s.excuse(MGR1, su);
  s.clock(at(D(1), '17:00')); await s.co(MGR1, sp); s.clock(at(D(1), '16:50')); // p out 17:00 exact below; q leaves early
  s.clock(at(D(1), '16:30')); await s.co(MGR1, sq);
  s.clock(at(D(1), '19:30'));
  const b = await s.board(MGR1, `from=${D(1)}`);
  const state = (id) => item(b, id).state;
  assert.deepStrictEqual([state(sp), state(sq), state(sr), state(su), state(sw)], ['PRESENT', 'LATE', 'INCOMPLETE', 'EXCUSED', 'ABSENT']);
  assert.ok(item(b, sq).flags.includes('EARLY_LEAVE'));
  const cnt = b.body.days[D(1)].counts; assert.deepStrictEqual([cnt.PRESENT, cnt.LATE, cnt.INCOMPLETE, cnt.EXCUSED, cnt.ABSENT], [1, 1, 1, 1, 1]);
  const person = (id) => b.body.people.find((x) => x.employeeId === id);
  assert.deepStrictEqual([person(p).plannedMinutes, person(p).actualMinutes, person(p).varianceMinutes], [480, 480, 0]);
  assert.deepStrictEqual([person(q).actualMinutes, person(q).varianceMinutes], [420, -60]);
  assert.deepStrictEqual([person(r).actualMinutes, person(r).plannedCountedMinutes], [0, 0]);
  assert.deepStrictEqual([b.body.total.plannedMinutes, b.body.total.plannedCountedMinutes, b.body.total.actualMinutes, b.body.total.varianceMinutes], [2400, 960, 900, -60]);
  // range rules
  assert.strictEqual((await s.board(MGR1, `from=${D(1)}&to=${D(8)}`)).status, 400, 'more than 7 days');
  assert.strictEqual((await s.board(MGR1, `from=${D(2)}&to=${D(1)}`)).status, 400);
  assert.strictEqual((await s.board(MGR1, 'from=2026-02-30')).status, 400);
  assert.strictEqual((await s.board(MGR1, `from=${D(0)}&to=${D(6)}`)).status, 200);
});

test('branch permissions: another branch is 404 everywhere, managers see roster-tier fields only, ended people are hidden from managers, HR sees all', async (t) => {
  const s = await setup(t);
  const e = await s.emp({ fullName: 'Chan Dara' }); const sh = await s.shift(e, D(1), '09:00', '17:00');
  s.clock(at(D(1), '09:00'));
  assert.strictEqual((await s.ci(null, sh)).status, 401);
  assert.strictEqual((await s.ci(TICKET, sh)).status, 403);
  for (const r of [await s.ci(MGR2, sh), await s.co(MGR2, sh), await s.excuse(MGR2, sh), await s.corr(MGR2, sh, { clockIn: at(D(1), '09:00'), clockOut: null, reason: 'Trying another branch' })]) assert.strictEqual(r.status, 404, r.text);
  assert.strictEqual((await s.board(MGR2, 'cinemaId=1')).status, 404);
  assert.strictEqual((await s.board(MGR2, `from=${D(1)}`)).body.items.length, 0, 'their own branch has nothing: an empty list, not a leak');
  assert.strictEqual(s.rec(sh).length, 0, 'nothing was written by the refused calls');
  const mine = await s.ci(MGR1, sh); assert.strictEqual(mine.status, 201);
  assert.strictEqual((await s.void(MGR2, mine.body.item.attendance.id, { version: 1, reason: 'Trying another branch' })).status, 404);
  assert.strictEqual((await s.ci(HEAD, sh)).body.code, 'ALREADY_CHECKED_IN', 'a head manager reaches any branch');
  const raw = JSON.stringify((await s.board(MGR1, `from=${D(1)}`)).body);
  assert.ok(!raw.includes(PHONE) && !/phone|emergency|hireDate|userId|account/i.test(raw), 'no private tier for managers');
  assert.strictEqual((await s.call(MGR1, 'GET', `/api/hr/employees/${e}/attendance`)).status, 403, 'the per-person history is HR / Superadmin only');
  const mineList = (await s.call(HRA, 'GET', `/api/hr/employees/${e}/attendance?from=${D(0)}&to=${D(3)}`)).body.records;
  assert.strictEqual(mineList.length, 1);
  assert.strictEqual(mineList[0].status, 'ACTIVE', 'the record\'s own status (ACTIVE / VOIDED), not the shift\'s');
  assert.strictEqual((await s.call(SUPER, 'GET', `/api/hr/employees/${e}/attendance?from=${D(0)}&to=${D(3)}`)).status, 200);
  const hrView = item(await s.board(HRA, `from=${D(1)}`), sh); assert.strictEqual(hrView.attendance.inBy !== undefined, true, 'HR sees who pressed the button');
  assert.strictEqual(item(await s.board(MGR1, `from=${D(1)}`), sh).attendance.inBy, undefined);
  // not a shift: unknown, day off, cancelled
  assert.strictEqual((await s.ci(MGR1, 99999)).status, 404);
  assert.strictEqual((await s.ci(MGR1, 'x')).status, 400);
  const cancelled = await s.shift(e, D(2), '09:00', '17:00');
  await s.call(HRA, 'POST', '/api/hr/roster/shifts/cancel', { ids: [cancelled], reason: 'Plan changed' });
  assert.strictEqual((await s.ci(MGR1, cancelled)).body.code, 'SHIFT_CANCELLED');
  const off = await s.call(HRA, 'POST', '/api/hr/roster/shifts', { shifts: [{ employeeId: e, cinemaId: 1, kind: 'OFF', date: D(3) }] });
  assert.strictEqual((await s.ci(MGR1, off.body.created[0].id)).body.code, 'NOT_WORK_SHIFT');
});

test('who may correct what: a branch manager within 3 days of the shift end, HR and Superadmin and the head manager at any age', async (t) => {
  const s = await setup(t);
  const e = await s.emp(); const sh = await s.shift(e, D(1), '09:00', '17:00');
  s.clock(at(R.addDays(D(1), 3), '16:59'));
  const early = await s.corr(MGR1, sh, { clockIn: at(D(1), '09:00'), clockOut: at(D(1), '17:00'), reason: 'Within three days, entered late' });
  assert.strictEqual(early.status, 200, early.text);
  s.clock(at(R.addDays(D(1), 4), '17:01'));
  const sh2 = await s.shift(e, D(7), '09:00', '17:00'); // a second shift, recorded later by someone else
  const old = await s.corr(MGR1, sh, { version: 2, clockIn: at(D(1), '09:05'), clockOut: at(D(1), '17:00'), reason: 'Too old for the branch manager' });
  assert.strictEqual(old.status, 403); assert.strictEqual(old.body.code, 'CORRECTION_WINDOW');
  assert.strictEqual((await s.excuse(MGR1, sh)).body.code, 'CORRECTION_WINDOW');
  assert.strictEqual((await s.void(MGR1, early.body.item.attendance.id, { version: 2, reason: 'Too old for the branch manager' })).body.code, 'CORRECTION_WINDOW');
  for (const [i, who] of [HRA, SUPER, HEAD].entries()) {
    const r = await s.corr(who, sh, { version: s.rec(sh)[0].version, clockIn: at(D(1), `09:0${5 + i}`), clockOut: at(D(1), '17:00'), reason: `Allowed at any age ${who}` });
    assert.strictEqual(r.status, 200, `${who}: ${r.text}`);
  }
  assert.ok(sh2);
});

test('HR-1 / HR-2 hooks: a checked-in shift is not edited or cancelled; ending someone who is clocked in is refused; a transfer leaves a running night shift alone', async (t) => {
  const s = await setup(t);
  const e = await s.emp(); const sh = await s.shift(e, D(1), '09:00', '17:00'), later = await s.shift(e, D(2), '09:00', '17:00'), excused = await s.shift(e, D(3), '09:00', '17:00');
  s.clock(at(D(1), '09:00')); await s.ci(MGR1, sh); await s.excuse(MGR1, excused);
  const edit = await s.call(HRA, 'PUT', `/api/hr/shifts/${sh}`, { version: 1, endTime: '18:00' });
  assert.strictEqual(edit.status, 409); assert.strictEqual(edit.body.code, 'HAS_ATTENDANCE');
  assert.strictEqual((await s.call(HRA, 'POST', '/api/hr/roster/shifts/cancel', { ids: [sh, later], reason: 'Plan changed' })).body.code, 'HAS_ATTENDANCE');
  assert.strictEqual(s.raw.prepare('SELECT status FROM shifts WHERE shift_id = ?').get(later).status, 'PLANNED', 'all or nothing: the second shift was not cancelled either');
  assert.strictEqual((await s.call(HRA, 'PUT', `/api/hr/shifts/${later}`, { version: 1, endTime: '16:00' })).status, 200, 'a shift nobody checked in to is still editable');
  assert.strictEqual((await s.call(HRA, 'POST', '/api/hr/roster/shifts/cancel', { ids: [excused], reason: 'Plan changed' })).status, 200, 'an excused shift (no check-in) can be cancelled');
  // ending employment while clocked in
  const end = await s.call(HRA, 'POST', `/api/hr/employees/${e}/end`, { endDate: today(), reason: 'Resigned today', cancelFutureShifts: true });
  assert.strictEqual(end.status, 409); assert.strictEqual(end.body.code, 'OPEN_ATTENDANCE'); assert.strictEqual(end.body.open.shiftId, sh);
  assert.strictEqual(s.raw.prepare('SELECT status FROM employees WHERE employee_id = ?').get(e).status, 'ACTIVE');
  assert.strictEqual(s.raw.prepare("SELECT COUNT(*) AS n FROM shifts WHERE employee_id = ? AND status = 'CANCELLED'").get(e).n, 1, 'nothing else was cancelled by the refused ending');
  // hand-run SQL meets the same floors as the routes (the SQLite demo twin of the Postgres triggers)
  assert.throws(() => s.raw.prepare("UPDATE shifts SET status = 'CANCELLED', cancelled_by = 1, cancelled_at = 'now', cancel_reason = 'Plan changed' WHERE shift_id = ?").run(sh), /recorded check-in cannot be cancelled/);
  s.raw.exec('SAVEPOINT floor'); // closing the assignment is undone again below
  s.raw.prepare("UPDATE employee_assignments SET end_date = ?, closed_by = 1, closed_at = 'now' WHERE employee_id = ? AND end_date IS NULL").run(today(), e);
  assert.throws(() => s.raw.prepare("UPDATE employees SET status = 'ENDED', end_date = ? WHERE employee_id = ?").run(today(), e), /still checked in/);
  s.raw.exec('ROLLBACK TO floor; RELEASE floor');
  s.clock(at(D(1), '12:00')); await s.co(MGR1, sh);
  const end2= await s.call(HRA, 'POST', `/api/hr/employees/${e}/end`, { endDate: today(), reason: 'Resigned today', cancelFutureShifts: true });
  assert.strictEqual(end2.status, 200, end2.text);
  assert.strictEqual(s.raw.prepare("SELECT status FROM shifts WHERE shift_id = ?").get(sh).status, 'PLANNED', 'the shift with a record is history, not cancelled');
  // a transfer while a night shift runs: the running shift and its record stay, the old branch can still check out; future shifts need the confirmation
  const n = await s.emp({ fullName: 'Night Worker' });
  const night = await s.shift(n, D(4), '22:00', '06:00'), fut = await s.shift(n, D(6), '09:00', '17:00');
  s.clock(at(D(4), '22:00')); await s.ci(MGR1, night);
  const tr = await s.call(HRA, 'POST', `/api/hr/employees/${n}/assignments`, { cinemaId: 2, reason: 'Moved to the other branch' });
  assert.strictEqual(tr.body.code, 'HAS_FUTURE_SHIFTS'); assert.strictEqual(tr.body.count, 1, 'only the future shift counts: the running night shift is not "left behind"');
  const tr2 = await s.call(HRA, 'POST', `/api/hr/employees/${n}/assignments`, { cinemaId: 2, reason: 'Moved to the other branch', cancelFutureShifts: true });
  assert.strictEqual(tr2.status, 201, tr2.text); assert.strictEqual(tr2.body.cancelledShifts, 1);
  assert.deepStrictEqual([s.raw.prepare('SELECT status FROM shifts WHERE shift_id = ?').get(night).status, s.raw.prepare('SELECT status FROM shifts WHERE shift_id = ?').get(fut).status], ['PLANNED', 'CANCELLED']);
  s.clock(at(D(5), '06:00'));
  const out = await s.co(MGR1, night);
  assert.strictEqual(out.status, 200, 'the old branch\'s manager still checks the night worker out: the record keeps the branch of its shift');
  assert.strictEqual((await s.co(MGR2, night)).status, 404, 'the new branch cannot touch the old branch\'s shift');
});

test('before the HR-3 SQL is run: 503 ATTENDANCE_NOT_SET_UP, and HR-1 and HR-2 behave exactly as before', async (t) => {
  const s = await setup(t, { attendance: false });
  const e = await s.emp(); const sh = await s.shift(e, D(1), '09:00', '17:00');
  s.clock(at(D(1), '09:00'));
  for (const r of [await s.ci(MGR1, sh), await s.board(MGR1), await s.call(HRA, 'GET', `/api/hr/employees/${e}/attendance`)]) { assert.strictEqual(r.status, 503); assert.strictEqual(r.body.code, 'ATTENDANCE_NOT_SET_UP'); }
  assert.strictEqual((await s.call(HRA, 'PUT', `/api/hr/shifts/${sh}`, { version: 1, endTime: '18:00' })).status, 200, 'HR-2 edit works');
  const tr = await s.call(HRA, 'POST', `/api/hr/employees/${e}/assignments`, { cinemaId: 2, reason: 'Moved to the other branch' });
  assert.strictEqual(tr.body.code, 'HAS_FUTURE_SHIFTS', 'HR-2 confirmation works');
  assert.strictEqual((await s.call(HRA, 'POST', `/api/hr/employees/${e}/end`, { endDate: today(), reason: 'Resigned today', cancelFutureShifts: true })).status, 200, 'HR-1 ending works');
});
