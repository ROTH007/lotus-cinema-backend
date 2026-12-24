// HR-3 attendance rules, pure (no database, no network): every boundary to the minute, overnight and New Year, planned versus actual hours.
const test = require('node:test');
const assert = require('node:assert');
const S = require('./shiftRules');
const A = require('./attendanceRules');

const shift = (date, st, et) => { const p = S.plan('WORK', date, st, et); return { id: 1, kind: 'WORK', ...p }; };
const day = shift('2026-12-28', '09:00', '17:00'), night = shift('2026-12-28', '22:00', '06:00'), ny = shift('2026-12-31', '22:00', '06:00');
const st = (sh, rec, now, o) => A.derive(sh, rec, now, o);
const T = (d, hm) => `${d}T${hm}`;

test('no record: SCHEDULED until start + 10 min, NOT_ARRIVED until the end, ABSENT from the end (to the minute)', () => {
  assert.strictEqual(st(day, null, T('2026-12-28', '07:00')).state, 'SCHEDULED');
  assert.strictEqual(st(day, null, T('2026-12-28', '09:09')).state, 'SCHEDULED');
  assert.strictEqual(st(day, null, T('2026-12-28', '09:10')).state, 'NOT_ARRIVED');
  assert.strictEqual(st(day, null, T('2026-12-28', '16:59')).state, 'NOT_ARRIVED');
  assert.strictEqual(st(day, null, T('2026-12-28', '17:00')).state, 'ABSENT');
  assert.strictEqual(st(day, null, T('2026-12-29', '10:00')).state, 'ABSENT');
});

test('check-in: PRESENT up to start + 10 min, LATE after it (minutes counted from the START), still late when forgotten to check out', () => {
  const rec = (i, o) => ({ clockIn: T('2026-12-28', i), clockOut: o ? T('2026-12-28', o) : null });
  assert.strictEqual(st(day, rec('08:40'), T('2026-12-28', '12:00')).state, 'PRESENT');
  assert.strictEqual(st(day, rec('09:10'), T('2026-12-28', '12:00')).state, 'PRESENT');
  const late = st(day, rec('09:11'), T('2026-12-28', '12:00'));
  assert.strictEqual(late.state, 'LATE'); assert.strictEqual(late.lateMinutes, 11);
  assert.strictEqual(st(day, rec('09:00'), T('2026-12-28', '12:00')).lateMinutes, 0);
  const done = st(day, rec('09:30', '17:00'), T('2026-12-28', '18:00'));
  assert.strictEqual(done.state, 'LATE'); assert.strictEqual(done.lateMinutes, 30); assert.strictEqual(done.actualMinutes, 450); assert.strictEqual(done.varianceMinutes, -30);
});

test('open record: in progress until end + 2 h, INCOMPLETE after it, and an incomplete record counts no hours', () => {
  const open = { clockIn: T('2026-12-28', '09:00'), clockOut: null };
  assert.strictEqual(st(day, open, T('2026-12-28', '17:30')).state, 'PRESENT');
  assert.strictEqual(st(day, open, T('2026-12-28', '19:00')).state, 'PRESENT');
  const inc = st(day, open, T('2026-12-28', '19:01'));
  assert.strictEqual(inc.state, 'INCOMPLETE'); assert.strictEqual(inc.actualMinutes, null); assert.strictEqual(inc.counted, false); assert.strictEqual(inc.open, true);
  assert.strictEqual(st(day, { clockIn: T('2026-12-28', '09:20'), clockOut: null }, T('2026-12-29', '09:00')).state, 'INCOMPLETE');
});

test('planned versus actual hours, early leave, over plan, over 12 h, on leave', () => {
  const r = (i, o) => ({ clockIn: T('2026-12-28', i), clockOut: T('2026-12-28', o) });
  const exact = st(day, r('09:00', '17:00'), T('2026-12-28', '18:00'));
  assert.deepStrictEqual([exact.plannedMinutes, exact.actualMinutes, exact.varianceMinutes, exact.flags.length], [480, 480, 0, 0]);
  assert.ok(st(day, r('09:00', '16:44'), T('2026-12-28', '18:00')).flags.includes('EARLY_LEAVE'));
  assert.ok(!st(day, r('09:00', '16:45'), T('2026-12-28', '18:00')).flags.includes('EARLY_LEAVE'));
  assert.strictEqual(st(day, r('09:00', '16:44'), T('2026-12-28', '18:00')).earlyLeaveMinutes, 16);
  assert.ok(!st(day, r('09:00', '18:00'), T('2026-12-28', '19:00')).flags.includes('OVER_PLAN'));
  assert.ok(st(day, r('09:00', '18:01'), T('2026-12-28', '19:00')).flags.includes('OVER_PLAN'));
  assert.ok(st(day, r('06:00', '18:01'), T('2026-12-28', '19:00')).flags.includes('OVER_12H'));
  assert.ok(!st(day, r('06:00', '18:00'), T('2026-12-28', '19:00')).flags.includes('OVER_12H'));
  assert.ok(st(day, r('09:00', '17:00'), T('2026-12-28', '18:00'), { employeeStatus: 'ON_LEAVE' }).flags.includes('ON_LEAVE_BUT_WORKED'));
  assert.strictEqual(st(day, { mark: 'EXCUSED' }, T('2026-12-28', '18:00')).state, 'EXCUSED');
  assert.strictEqual(st(day, { mark: 'EXCUSED' }, T('2026-12-28', '18:00')).counted, false);
});

test('overnight: the record belongs to the start day, clock-out the next morning is the same record, midnight and New Year', () => {
  assert.strictEqual(night.endDate, '2026-12-29');
  const mid = { clockIn: T('2026-12-28', '22:05'), clockOut: null };
  assert.strictEqual(st(night, mid, T('2026-12-29', '01:30')).state, 'PRESENT', 'at 01:30 the night worker is still in progress, not absent or incomplete');
  assert.strictEqual(st(night, mid, T('2026-12-29', '08:00')).state, 'PRESENT');
  assert.strictEqual(st(night, mid, T('2026-12-29', '08:01')).state, 'INCOMPLETE');
  const done = st(night, { clockIn: T('2026-12-28', '22:05'), clockOut: T('2026-12-29', '06:00') }, T('2026-12-29', '07:00'));
  assert.deepStrictEqual([done.state, done.plannedMinutes, done.actualMinutes, done.varianceMinutes, done.lateMinutes], ['PRESENT', 480, 475, -5, 0]);
  assert.strictEqual(st(night, null, T('2026-12-29', '05:59')).state, 'NOT_ARRIVED');
  assert.strictEqual(st(night, null, T('2026-12-29', '06:00')).state, 'ABSENT');
  const y = st(ny, { clockIn: T('2026-12-31', '22:00'), clockOut: T('2027-01-01', '06:30') }, T('2027-01-01', '08:00'));
  assert.deepStrictEqual([y.actualMinutes, y.varianceMinutes, y.flags.join()], [510, 30, '']); // 30 min over plan is under the 60 min flag
  const leap = shift('2028-02-28', '22:00', '06:00');
  assert.strictEqual(st(leap, { clockIn: T('2028-02-28', '22:00'), clockOut: T('2028-02-29', '06:00') }, T('2028-02-29', '07:00')).actualMinutes, 480);
});

test('live check-in: opens 60 min before the start and closes WITH the shift; after it, a clear SHIFT_ENDED', () => {
  const dec = (sh, now) => A.checkInDecision(sh, now);
  assert.strictEqual(dec(day, T('2026-12-28', '07:59')).code, 'TOO_EARLY');
  assert.strictEqual(dec(day, T('2026-12-28', '08:00')).ok, true);
  assert.strictEqual(dec(day, T('2026-12-28', '16:59')).ok, true);
  const ended = dec(day, T('2026-12-28', '17:00'));
  assert.strictEqual(ended.code, 'SHIFT_ENDED'); assert.match(ended.error, /correction/);
  assert.strictEqual(dec(day, T('2026-12-28', '19:30')).code, 'SHIFT_ENDED');
  assert.strictEqual(dec(night, T('2026-12-28', '20:59')).code, 'TOO_EARLY');
  assert.strictEqual(dec(night, T('2026-12-29', '05:59')).ok, true, 'a night worker may check in after midnight, before the shift ends');
  assert.strictEqual(dec(night, T('2026-12-29', '06:00')).code, 'SHIFT_ENDED');
});

test('live check-out: needs a check-in, once, after it, until end + 2 h', () => {
  const rec = { clockIn: T('2026-12-28', '09:00'), clockOut: null };
  const out = (r, now) => A.checkOutDecision(day, r, now);
  assert.strictEqual(out(null, T('2026-12-28', '12:00')).code, 'NOT_CHECKED_IN');
  assert.strictEqual(out({ mark: 'EXCUSED' }, T('2026-12-28', '12:00')).code, 'NOT_CHECKED_IN');
  assert.strictEqual(out({ ...rec, clockOut: T('2026-12-28', '17:00') }, T('2026-12-28', '17:05')).code, 'ALREADY_CHECKED_OUT');
  assert.strictEqual(out(rec, T('2026-12-28', '09:00')).code, 'TOO_SOON');
  assert.strictEqual(out(rec, T('2026-12-28', '09:01')).ok, true);
  assert.strictEqual(out(rec, T('2026-12-28', '19:00')).ok, true);
  assert.strictEqual(out(rec, T('2026-12-28', '19:01')).code, 'CHECKOUT_CLOSED');
  assert.strictEqual(A.checkOutDecision(night, { clockIn: T('2026-12-28', '22:00'), clockOut: null }, T('2026-12-29', '08:00')).ok, true);
  assert.strictEqual(A.checkOutDecision(night, { clockIn: T('2026-12-28', '22:00'), clockOut: null }, T('2026-12-29', '08:01')).code, 'CHECKOUT_CLOSED');
});

test('correction times: real stamps, not in the future, near the shift, in before out, at most 16 h; a night shift out on the next day', () => {
  const now = T('2026-12-30', '12:00');
  const v = (sh, i, o, n = now) => A.validateCorrection(sh, i, o, n);
  assert.deepStrictEqual(v(day, T('2026-12-28', '09:05'), T('2026-12-28', '17:10')), { ok: true, clockIn: T('2026-12-28', '09:05'), clockOut: T('2026-12-28', '17:10') });
  assert.strictEqual(v(day, T('2026-12-28', '09:05'), null).clockOut, null, 'an open record is allowed');
  assert.strictEqual(v(day, T('2026-12-28', '09:05'), '').clockOut, null);
  assert.strictEqual(v(night, T('2026-12-28', '22:00'), T('2026-12-29', '06:10')).ok, true);
  for (const [i, o] of [['2026-12-28 09:00', null], ['2026-12-28T9:00', null], ['2026-02-30T09:00', null], ['2026-12-28T24:00', null], [undefined, null], [null, null], [20261228, null]]) assert.strictEqual(v(day, i, o).code, 'BAD_INPUT', String(i));
  assert.strictEqual(v(day, T('2026-12-28', '09:00'), 'noon').code, 'BAD_INPUT');
  assert.strictEqual(v(day, T('2026-12-28', '17:00'), T('2026-12-28', '09:00')).code, 'BAD_ORDER');
  assert.strictEqual(v(day, T('2026-12-28', '09:00'), T('2026-12-28', '09:00')).code, 'BAD_ORDER');
  assert.strictEqual(v(day, T('2026-12-31', '09:00'), null).code, 'IN_FUTURE');
  assert.strictEqual(v(day, T('2026-12-28', '09:00'), T('2026-12-30', '12:01')).code, 'IN_FUTURE');
  assert.strictEqual(v(day, T('2026-12-28', '02:59'), null).code, 'OUT_OF_RANGE'); // more than 6 h before the start
  assert.strictEqual(v(day, T('2026-12-28', '03:00'), null).ok, true);
  assert.strictEqual(v(day, T('2026-12-28', '09:00'), T('2026-12-29', '05:01')).code, 'OUT_OF_RANGE'); // more than 12 h after the end
  assert.strictEqual(v(day, T('2026-12-28', '09:00'), T('2026-12-29', '05:00')).code, 'TOO_LONG', '20 h is over the 16 h limit');
  assert.strictEqual(v(day, T('2026-12-28', '03:00'), T('2026-12-28', '19:00')).ok, true, 'exactly 16 h');
  assert.strictEqual(v(day, T('2026-12-28', '03:00'), T('2026-12-28', '19:01')).code, 'TOO_LONG');
});

test('who may correct: HR, Superadmin and the head manager at any age; a branch manager within 3 days of the shift end', () => {
  const e = day.endAbs; // 2026-12-28 17:00
  const at = (mins) => { const x = e + mins; const d = new Date(x * 60000); return d.toISOString().slice(0, 16); };
  assert.strictEqual(A.inCorrectionWindow(day, at(3 * 1440), false), true);
  assert.strictEqual(A.inCorrectionWindow(day, at(3 * 1440 + 1), false), false);
  assert.strictEqual(A.inCorrectionWindow(day, at(30 * 1440), true), true);
  assert.strictEqual(A.inCorrectionWindow(day, at(-600), false), true, 'a shift that has not ended yet');
});

test('tally: planned minutes of every shift, actual only from complete records, variance like for like, counts per state', () => {
  const rows = [
    { employeeId: 1, date: '2026-12-28', state: 'PRESENT', plannedMinutes: 480, actualMinutes: 490, counted: true },
    { employeeId: 1, date: '2026-12-29', state: 'LATE', plannedMinutes: 480, actualMinutes: 450, counted: true },
    { employeeId: 1, date: '2026-12-30', state: 'INCOMPLETE', plannedMinutes: 480, actualMinutes: null, counted: false },
    { employeeId: 2, date: '2026-12-28', state: 'ABSENT', plannedMinutes: 480, actualMinutes: null, counted: false },
    { employeeId: 2, date: '2026-12-29', state: 'EXCUSED', plannedMinutes: 480, actualMinutes: null, counted: false },
  ];
  const t = A.tally(rows);
  const p1 = t.people.get(1);
  assert.deepStrictEqual([p1.plannedMinutes, p1.plannedCountedMinutes, p1.actualMinutes, p1.varianceMinutes], [1440, 960, 940, -20]);
  assert.deepStrictEqual([p1.counts.PRESENT, p1.counts.LATE, p1.counts.INCOMPLETE, p1.counts.ABSENT], [1, 1, 1, 0]);
  assert.deepStrictEqual([t.people.get(2).counts.ABSENT, t.people.get(2).counts.EXCUSED, t.people.get(2).actualMinutes], [1, 1, 0]);
  assert.deepStrictEqual([t.total.plannedMinutes, t.total.actualMinutes, t.total.varianceMinutes], [2400, 940, -20]);
  assert.strictEqual(t.days.get('2026-12-28').counts.PRESENT, 1);
  assert.strictEqual(t.days.get('2026-12-28').counts.ABSENT, 1);
});
