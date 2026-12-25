// HR-5a workforce figures on the real HR schema (in-memory SQLite, same schema code as the Postgres migrations). No network, no .env.
// What matters: on duty comes from OPEN attendance records, a person is counted once, a night shift is on duty once and belongs to the day it starts, an open record
// whose shift ended long ago is "incomplete" (not on duty), a branch only sees its own people, a missing table is an error (the caller says "not available") and
// never a zero, and every figure comes from a bounded number of queries.
const test = require('node:test');
const assert = require('node:assert');

process.env.JWT_SECRET ||= 'test-only-secret';
const { freshDb } = require('../routes/posTestKit');
const hrSchema = require('./schema');
const shiftSchema = require('./shiftSchema');
const attSchema = require('./attendanceSchema');
const scanSchema = require('./scanSchema');
const cardSchema = require('./cardSchema');
const W = require('./workforceStats');

const NOW = '2030-06-02T10:00', TODAY = '2030-06-02', YDAY = '2030-06-01', SUPER = 6;
const T0 = '2030-01-01T00:00:00.000Z';

function world({ attendance = true, cards = true, scans = true } = {}) {
  let queries = 0;
  const db = freshDb();
  const raw = db.raw;
  raw.exec(hrSchema.tables('INTEGER PRIMARY KEY AUTOINCREMENT') + hrSchema.SQLITE_TRIGGERS);
  raw.exec(shiftSchema.tables('INTEGER PRIMARY KEY AUTOINCREMENT') + shiftSchema.SQLITE_TRIGGERS);
  if (attendance) raw.exec(attSchema.tables('INTEGER PRIMARY KEY AUTOINCREMENT') + attSchema.SQLITE_TRIGGERS);
  if (cards) raw.exec(cardSchema.tables('INTEGER PRIMARY KEY AUTOINCREMENT') + cardSchema.SQLITE_TRIGGERS);
  if (cards && attendance && scans) raw.exec(scanSchema.tables('INTEGER PRIMARY KEY AUTOINCREMENT') + scanSchema.SQLITE_TRIGGERS);
  const counted = new Proxy(db, { get: (t, k) => (k === 'prepare' ? (sql) => { queries++; return t.prepare(sql); } : t[k]) });
  let emps = 0, shifts = 0;
  const w = {
    db: counted, raw, queries: () => queries, reset: () => { queries = 0; },
    // the real lifecycle: hired ACTIVE with an open assignment; ON_LEAVE and ENDED come after (an ended employment closes its assignment first)
    emp: (o = {}) => {
      const id = ++emps;
      raw.prepare('INSERT INTO employees (employee_id, full_name, position, department, employment_type, hire_date, created_by, created_at) VALUES (?,?,?,?,?,?,?,?)')
        .run(id, `Person ${id}`, 'Usher', o.dept || 'FRONT_OF_HOUSE', o.type || 'FULL_TIME', o.hire || '2029-01-01', SUPER, T0);
      raw.prepare('INSERT INTO employee_assignments (employee_id, cinema_id, start_date, reason, created_by, created_at) VALUES (?,?,?,?,?,?)').run(id, o.cinema === undefined ? 1 : o.cinema, o.hire || '2029-01-01', 'Hired', SUPER, T0);
      if (o.status === 'ON_LEAVE') raw.prepare("UPDATE employees SET status = 'ON_LEAVE' WHERE employee_id = ?").run(id);
      if (o.status === 'ENDED') {
        raw.prepare('UPDATE employee_assignments SET end_date = ?, closed_by = ?, closed_at = ? WHERE employee_id = ? AND end_date IS NULL').run(o.end, SUPER, T0, id);
        raw.prepare("UPDATE employees SET status = 'ENDED', end_date = ? WHERE employee_id = ?").run(o.end, id);
      }
      return id;
    },
    shift: (emp, date, st, et, o = {}) => {
      const id = ++shifts;
      raw.prepare("INSERT INTO shifts (shift_id, employee_id, cinema_id, kind, shift_date, start_time, end_date, end_time, created_by, created_at) VALUES (?,?,?,'WORK',?,?,?,?,?,?)")
        .run(id, emp, o.cinema ?? 1, date, st, o.endDate || date, et, SUPER, T0);
      return id;
    },
    att: (shiftId, o = {}) => {
      const s = raw.prepare('SELECT * FROM shifts WHERE shift_id = ?').get(shiftId);
      raw.prepare('INSERT INTO attendance (shift_id, employee_id, cinema_id, clock_in_at, clock_out_at, mark, excuse_reason, in_by, created_by, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)')
        .run(shiftId, s.employee_id, s.cinema_id, o.in ?? null, o.out ?? null, o.mark ?? null, o.mark ? 'Sick, doctor note' : null, SUPER, SUPER, T0);
    },
  };
  return w;
}

test('on duty comes from OPEN records: planned-only is "not arrived", a stale open record is incomplete, a night shift is on duty once, a person is counted once', async () => {
  const w = world();
  const e = {}; for (const k of ['day', 'night', 'late', 'absentNow', 'later', 'stale', 'done', 'twice', 'other', 'gone', 'excused', 'noShow']) e[k] = w.emp({ cinema: k === 'other' ? 2 : 1 });
  w.att(w.shift(e.day, TODAY, '08:00', '16:00'), { in: `${TODAY}T07:55` });                      // on duty
  w.att(w.shift(e.night, YDAY, '23:00', '11:00', { endDate: TODAY }), { in: `${YDAY}T22:55` });   // night shift that began yesterday, still working: on duty, ONCE
  w.att(w.shift(e.late, TODAY, '08:00', '16:00'), { in: `${TODAY}T08:30` });                      // on duty and late
  w.shift(e.absentNow, TODAY, '09:00', '17:00');                                                  // planned, started, nobody checked in: not arrived (NOT on duty)
  w.shift(e.later, TODAY, '14:00', '22:00');                                                      // starts later today
  w.att(w.shift(e.stale, YDAY, '08:00', '16:00'), { in: `${YDAY}T08:00` });                       // open since yesterday, 2 h after the end long gone: incomplete
  w.att(w.shift(e.done, TODAY, '06:00', '09:30'), { in: `${TODAY}T06:00`, out: `${TODAY}T09:30` }); // finished today
  w.att(w.shift(e.twice, TODAY, '07:00', '09:00'), { in: `${TODAY}T07:00`, out: `${TODAY}T09:00` });
  w.att(w.shift(e.twice, TODAY, '09:30', '17:00'), { in: `${TODAY}T09:30` });                      // two shifts today, one is open: on duty once, finished once
  w.att(w.shift(e.other, TODAY, '08:00', '16:00', { cinema: 2 }), { in: `${TODAY}T08:00` });      // another branch
  w.att(w.shift(e.excused, TODAY, '08:00', '16:00'), { mark: 'EXCUSED' });                        // excused: neither on duty nor absent
  w.shift(e.noShow, TODAY, '06:00', '09:00');                                                     // ended without a record: absent so far
  w.raw.prepare("UPDATE employees SET status = 'ON_LEAVE' WHERE employee_id = ?").run(e.day);      // on leave but checked in: still physically on duty

  {
    const all = await W.staffOnDuty(w.db, { cinemaId: null, now: NOW });
    assert.strictEqual(all.onDuty, 5, 'day, night, late and twice (once) at branch 1, plus the other branch; done has left');
    assert.strictEqual(all.late, 1); assert.strictEqual(all.notArrived, 1); assert.strictEqual(all.later, 1);
    assert.strictEqual(all.finished, 2, 'done + twice (their first shift)'); assert.strictEqual(all.absent, 1); assert.strictEqual(all.incomplete, 1);
    const b1 = all.byBranch.find((b) => b.cinemaId === 1), b2 = all.byBranch.find((b) => b.cinemaId === 2);
    assert.deepStrictEqual([b1.onDuty, b1.late, b1.notArrived, b1.later, b1.finished, b1.absent, b1.incomplete], [4, 1, 1, 1, 2, 1, 1]);
    assert.deepStrictEqual([b2.onDuty, b2.notArrived], [1, 0]);
    const one = await W.staffOnDuty(w.db, { cinemaId: 1, now: NOW });
    assert.strictEqual(one.onDuty, 4, 'a branch sees only its own people'); assert.deepStrictEqual(one.byBranch.map((b) => b.cinemaId), [1]);
  }
});

test('a person is in ONE "now" bucket: working a night shift now, their later shift today is not also "later"; checking in moves them out of "not arrived"', async () => {
  const w = world();
  const a = w.emp(), b = w.emp();
  w.att(w.shift(a, YDAY, '23:00', '11:00', { endDate: TODAY }), { in: `${YDAY}T23:00` });
  w.shift(a, TODAY, '12:00', '20:00'); // starts after the night shift ends
  const miss = w.shift(b, TODAY, '09:00', '17:00');
  let r = await W.staffOnDuty(w.db, { cinemaId: null, now: NOW });
  assert.deepStrictEqual([r.onDuty, r.later, r.notArrived], [1, 0, 1]);
  w.att(miss, { in: `${TODAY}T09:20` });
  r = await W.staffOnDuty(w.db, { cinemaId: null, now: NOW });
  assert.deepStrictEqual([r.onDuty, r.notArrived, r.late], [2, 0, 1], 'b checked in 20 min late: on duty, late, no longer not-arrived');
});

test('an empty working day is a real zero; a missing attendance table is an ERROR (never a zero)', async () => {
  const w = world();
  const z = await W.staffOnDuty(w.db, { cinemaId: null, now: NOW });
  assert.deepStrictEqual([z.onDuty, z.late, z.notArrived, z.later, z.finished, z.absent, z.incomplete, z.byBranch.length], [0, 0, 0, 0, 0, 0, 0, 0]);
  const none = world({ attendance: false });
  await assert.rejects(W.staffOnDuty(none.db, { cinemaId: null, now: NOW }), /no such table/);
  await assert.rejects(W.attendanceDays(none.db, { cinemaId: null, now: NOW, priv: true }), /no such table|no such column/);
});

test('day and week tallies: a night shift counts on the day it STARTS only, the people count is distinct, and the figures are the attendance board\'s own states', async () => {
  const w = world();
  const a = w.emp(), b = w.emp();
  w.att(w.shift(a, YDAY, '23:00', '07:00', { endDate: TODAY }), { in: `${YDAY}T23:00`, out: `${TODAY}T07:00` }); // yesterday's night shift, finished this morning
  w.shift(b, TODAY, '09:00', '17:00');                                                                         // today, nobody came: NOT_ARRIVED
  w.shift(b, '2030-05-30', '09:00', '17:00');                                                                  // three days ago, no record: ABSENT
  w.shift(b, '2030-05-20', '09:00', '17:00');                                                                  // outside the 7 days: not in the week
  const r = await W.attendanceDays(w.db, { cinemaId: null, now: NOW, priv: true });
  assert.strictEqual(r.from, '2030-05-27'); assert.strictEqual(r.to, TODAY);
  assert.deepStrictEqual([r.total.today.shifts, r.total.today.people, r.total.today.counts.NOT_ARRIVED, r.total.today.counts.PRESENT], [1, 1, 1, 0], 'the night shift started yesterday: not a today shift');
  assert.deepStrictEqual([r.total.week.shifts, r.total.week.people, r.total.week.counts.PRESENT, r.total.week.counts.NOT_ARRIVED, r.total.week.counts.ABSENT], [3, 2, 1, 1, 1]);
  assert.deepStrictEqual([r.total.week.plannedMinutes, r.total.week.actualMinutes, r.total.week.varianceMinutes], [480 + 480 + 480, 480, 0], 'planned = every shift, worked only where there is a complete record, variance like for like');
  const one = await W.attendanceDays(w.db, { cinemaId: 2, now: NOW, priv: false });
  assert.deepStrictEqual([one.byBranch.length, one.total.week.shifts], [0, 0], 'another branch sees nothing of branch 1');
});

test('workforce: current staff by branch / department, head office apart, ended staff not current; type and history only for HR; a manager gets the roster tier of their branch', async () => {
  const w = world();
  w.emp({ dept: 'CONCESSIONS', type: 'PART_TIME' }); w.emp({ cinema: 2 }); w.emp({ cinema: null, dept: 'HEAD_OFFICE' });
  w.emp({ status: 'ON_LEAVE' });
  w.emp({ status: 'ENDED', end: '2030-05-20', hire: '2029-01-01' });
  w.emp({ hire: '2030-05-15' });
  const p = await W.workforce(w.db, { priv: true, today: TODAY });
  assert.deepStrictEqual([p.current, p.active, p.onLeave, p.headOffice, p.endedTotal], [5, 4, 1, 1, 1]);
  assert.deepStrictEqual(p.byBranch.map((b) => [b.cinemaId, b.current, b.onLeave]), [[1, 3, 1], [2, 1, 0]]);
  assert.strictEqual(p.byDepartment.CONCESSIONS, 1); assert.ok(p.byType.PART_TIME === 1 && p.byType.FULL_TIME === 4);
  assert.deepStrictEqual(p.lifecycle, { sinceDay: '2030-05-04', hired: 1, ended: 1, transfers: 0 });
  const m = await W.workforce(w.db, { priv: false, cinemaId: 1, today: TODAY });
  assert.deepStrictEqual([m.current, m.byBranch.length], [3, 1]);
  assert.ok(!('byType' in m) && !('lifecycle' in m) && !('endedTotal' in m), 'roster tier: no type, no history, no ended staff');
  const head = await W.workforce(w.db, { priv: false, cinemaId: null, today: TODAY });
  assert.strictEqual(head.current, 4, 'a head manager: every branch, never head office, never ended');
});

test('a transfer in the last 30 days is counted; the hire assignment and a voided one are not', async () => {
  const w = world();
  const e = w.emp({ hire: '2029-01-01' });
  w.raw.prepare("UPDATE employee_assignments SET end_date = '2030-05-24', closed_by = ?, closed_at = ? WHERE employee_id = ?").run(SUPER, T0, e);
  w.raw.prepare("INSERT INTO employee_assignments (employee_id, cinema_id, start_date, reason, created_by, created_at) VALUES (?,2,'2030-05-25','Moved',?,?)").run(e, SUPER, T0);
  const p = await W.workforce(w.db, { priv: true, today: TODAY });
  assert.strictEqual(p.lifecycle.transfers, 1);
  assert.strictEqual(p.byBranch.find((b) => b.cinemaId === 2).current, 1, 'counted at the branch they work at now');
});

test('attention and scanner counts; a missing photo or card table makes only that figure unavailable', async () => {
  const w = world();
  const a = w.emp(), b = w.emp();
  const fails = [];
  const hr = require('../routes/hr');
  let r = await W.attention(w.db, { attentionFrom: hr.BASE, attentionWhere: hr.ATTENTION_SQL, branches: [{ cinemaId: 1, status: 'ACTIVE' }, { cinemaId: 2, status: 'ACTIVE' }, { cinemaId: 3, status: 'CLOSED' }], today: TODAY, incomplete: 2, partFails: fails });
  assert.deepStrictEqual([r.accounts, r.incompleteRecords, r.withoutPhoto, r.withoutCard, r.branchesWithoutShiftTomorrow, fails], [0, 2, 2, 2, [1, 2], []]);
  w.shift(a, '2030-06-03', '09:00', '17:00');
  r = await W.attention(w.db, { attentionFrom: hr.BASE, attentionWhere: hr.ATTENTION_SQL, branches: [{ cinemaId: 1, status: 'ACTIVE' }, { cinemaId: 2, status: 'ACTIVE' }], today: TODAY, incomplete: 0, partFails: fails });
  assert.deepStrictEqual(r.branchesWithoutShiftTomorrow, [2]);
  const nocards = world({ cards: false });
  nocards.emp();
  const f2 = [];
  r = await W.attention(nocards.db, { attentionFrom: hr.BASE, attentionWhere: hr.ATTENTION_SQL, branches: [], today: TODAY, incomplete: 0, partFails: f2 });
  assert.deepStrictEqual([r.withoutPhoto, r.withoutCard, f2.sort()], [null, null, ['withoutCard', 'withoutPhoto']], 'HR-4a tables missing: null, named, not 0');
  assert.strictEqual(r.accounts, 0, 'the rest is intact');
  await assert.rejects(W.scannerToday(nocards.db, { today: TODAY }), /no such table/);
  const s = await W.scannerToday(w.db, { today: TODAY });
  assert.deepStrictEqual(s, { recordedIn: 0, recordedOut: 0, notValid: 0, refused: 0, nothingToRecord: 0 }, 'no scans yet is a real zero');
});

test('every figure comes from a bounded number of queries', async () => {
  const w = world();
  for (let i = 0; i < 30; i++) { const e = w.emp({ cinema: 1 + (i % 2) }); w.att(w.shift(e, TODAY, '08:00', '16:00', { cinema: 1 + (i % 2) }), { in: `${TODAY}T08:00` }); }
  const q = async (fn) => { w.reset(); await fn(); return w.queries(); };
  assert.strictEqual(await q(() => W.staffOnDuty(w.db, { cinemaId: null, now: NOW })), 2, 'open records + today shifts: two queries however many people');
  assert.strictEqual(await q(() => W.attendanceDays(w.db, { cinemaId: null, now: NOW, priv: true })), 1);
  assert.ok(await q(() => W.workforce(w.db, { priv: true, today: TODAY })) <= 4);
  const r = await W.staffOnDuty(w.db, { cinemaId: null, now: NOW });
  assert.strictEqual(r.onDuty, 30);
});

test('over the row cap a part is an ERROR (shown as "not available"), never a partial total', async () => {
  const w = world();
  const fake = { prepare: (sql) => ({ all: async () => (/FROM attendance a JOIN shifts/.test(sql) ? [] : Array.from({ length: W.MAX_ROWS + 1 }, () => ({}))) }) };
  await assert.rejects(W.attendanceDays(fake, { cinemaId: null, now: NOW, priv: true }), /too many rows/);
  await assert.rejects(W.staffOnDuty(fake, { cinemaId: null, now: NOW }), /too many rows/);
  assert.ok(w); // the real database is unaffected
});
