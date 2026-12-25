// HR-4b: the decision a valid card scan leads to, as a table. The HR-3 windows are the ones the manual buttons use (hr/attendanceRules.js).
const test = require('node:test');
const assert = require('node:assert');
const S = require('./shiftRules');
const { pickAction, SCAN_DUPLICATE_SECONDS } = require('./scanRules');

const shift = (id, date, st, et) => S.fromRow({ shift_id: id, kind: 'WORK', shift_date: date, start_time: st, end_date: et <= st ? S.addDays(date, 1) : date, end_time: et });
const day = '2027-03-01';
const planned = (...ps) => ps.map((plan) => ({ plan }));
const open = (cinemaId, plan, clockIn) => ({ cinemaId, plan, rec: { clockIn, clockOut: null } });

test('check-in: opens 60 minutes before the start, closes at the end; the nearest eligible shift wins', () => {
  const day1 = shift(1, day, '09:00', '17:00'), eve = shift(2, day, '18:00', '23:00');
  const at = (hm) => `${day}T${hm}`;
  const r = (hm, p) => pickAction({ now: at(hm), cinemaId: 1, open: [], planned: planned(...p) });
  assert.deepStrictEqual(r('07:59', [day1]), { reason: 'TOO_EARLY' });
  assert.deepStrictEqual(r('08:00', [day1]), { action: 'IN', shiftId: 1 });
  assert.deepStrictEqual(r('16:59', [day1]), { action: 'IN', shiftId: 1 });
  assert.deepStrictEqual(r('17:00', [day1]), { reason: 'SHIFT_ENDED' });
  assert.deepStrictEqual(r('17:30', [day1, eve]), { action: 'IN', shiftId: 2 }, 'the evening shift is open, the day shift is over');
  assert.deepStrictEqual(r('12:00', []), { reason: 'NO_SHIFT' });
});

test('check-out: the open record at THIS branch, until the end + 2 h; an open record elsewhere blocks everything', () => {
  const p = shift(7, day, '09:00', '17:00');
  const out = (hm, o, pl = []) => pickAction({ now: `${day}T${hm}`, cinemaId: 1, open: o, planned: planned(...pl) });
  assert.deepStrictEqual(out('12:00', [open(1, p, `${day}T09:00`)]), { action: 'OUT', shiftId: 7 });
  assert.deepStrictEqual(out('09:00', [open(1, p, `${day}T09:00`)]), { reason: 'TOO_SOON' }, 'not in the same minute');
  assert.deepStrictEqual(out('19:00', [open(1, p, `${day}T09:00`)]), { action: 'OUT', shiftId: 7 }, 'exactly 2 h after the end');
  assert.deepStrictEqual(out('19:01', [open(1, p, `${day}T09:00`)]), { reason: 'CHECKOUT_CLOSED' });
  assert.deepStrictEqual(out('12:00', [open(2, p, `${day}T09:00`)]), { reason: 'OPEN_ELSEWHERE' });
  assert.deepStrictEqual(out('12:00', [open(2, p, `${day}T09:00`)], [shift(8, day, '11:00', '15:00')]), { reason: 'OPEN_ELSEWHERE' }, 'no second check-in while one is open elsewhere');
  assert.strictEqual(out('12:00', [open(1, p, `${day}T09:00`)], [shift(8, day, '11:00', '15:00')]).action, 'OUT', 'closing comes first');
});

test('a night shift is found by its start day', () => {
  const night = shift(3, day, '22:00', '06:00');
  assert.deepStrictEqual(pickAction({ now: `${day}T21:00`, cinemaId: 1, open: [], planned: planned(night) }), { action: 'IN', shiftId: 3 });
  assert.deepStrictEqual(pickAction({ now: `${S.addDays(day, 1)}T06:10`, cinemaId: 1, open: [open(1, night, `${day}T22:05`)], planned: [] }), { action: 'OUT', shiftId: 3 });
  assert.strictEqual(SCAN_DUPLICATE_SECONDS, 60);
});
