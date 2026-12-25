// Phase 4 HR-3: attendance (what actually happened on the HR-2 shifts). Design: lotus-private-docs/phase4-hr3-attendance-design (not in this repo).
//   GET  /api/hr/attendance?cinemaId&from&to        HR, SUPERADMIN, MANAGER   the board / week report of one branch (range up to 7 days, default today)
//   POST /api/hr/attendance/check-in  { shiftId }                              same, writes by planners; the SERVER stamps the time
//   POST /api/hr/attendance/check-out { shiftId, version? }                    same; the SERVER stamps the time
//   POST /api/hr/attendance/excuse    { shiftId, reason }                      excused absence (sick, leave); no balances kept
//   PUT  /api/hr/attendance/shifts/:shiftId { version?, clockIn, clockOut, reason, note? }   CORRECTION (creates the record when none exists)
//   POST /api/hr/attendance/:id/void  { version, reason }                      a wrong record: kept, marked, excluded; the shift can be recorded again
//   GET  /api/hr/employees/:id/attendance?from&to   HR, SUPERADMIN            one person's records, voided ones included
//
// Who: HR and SUPERADMIN any branch, a head manager any branch, a branch manager their own cinema (read from the database per request, like HR-2). Another
// branch is 404, never 403 and never an empty 200. A record keeps the branch of its SHIFT, so after a transfer the old branch's manager can still check out
// a night shift that began there. Managers see names, positions and times only (the HR-1 roster tier). A branch manager corrects only shifts that ended at most
// 3 days ago; HR, Superadmin and the head manager any age. The audit log gets corrections, voids and excuses (old and new values, the reason, never a note);
// a routine check-in / check-out is kept ON the record (who, when) so the History tab is not flooded.
const express = require('express');
const { getDb } = require('../db');
const { auth } = require('../config/auth');
const { ROLES } = require('../config/roles');
const { requireRoleFromDb } = require('../utils/roleFromDb');
const { scopedRole } = require('../utils/managerScope');
const { asyncRouter } = require('../utils/asyncHandler');
const { auditUser } = require('../utils/audit');
const shopTime = require('../utils/shopTime');
const shopNow = () => shopTime.shopNow(); // looked up at call time: the tests set the clock, production reads the real one
const { branchesByCinema } = require('../utils/showtimeBranch');
const { isMissingTable, isUniqueViolation } = require('../utils/dbErrors');
const S = require('../hr/shiftRules');
const A = require('../hr/attendanceRules');
const shiftHook = require('../hr/shiftHook');
const hr = require('./hr'); // the same rate-limit counters as every HR route
const { ShiftError } = require('./hrShifts');

const fail = (status, code, error, extra) => { throw new ShiftError(status, code, error, extra); };
function answer(res, e) {
  if (e instanceof ShiftError) return res.status(e.status).json(e.body);
  if (isMissingTable(e)) return res.status(503).json({ error: 'Attendance is not set up on this database yet. Run the HR-3 SQL first.', code: 'ATTENDANCE_NOT_SET_UP' });
  const m = String((e && e.message) || '');
  if (/^attendance: .*still open/.test(m)) return res.status(409).json({ error: 'An earlier record of this person is still open. Check them out first.', code: 'PREVIOUS_OPEN' });
  if (/^attendance: .*overlaps/.test(m)) return res.status(409).json({ error: 'That overlaps another attendance record of this person.', code: 'ATTENDANCE_OVERLAP' });
  if (/^(attendance|shift|employee): /.test(m) || (e && e.code === 'ATT_RACE') || isUniqueViolation(e) || (e && ['40P01', '40001'].includes(String(e.code))))
    return res.status(409).json({ error: 'Another change got there first. Refresh and try again.', code: 'CONFLICT' });
  throw e;
}
const wrap = (fn) => async (req, res) => { try { await fn(req, res); } catch (e) { answer(res, e); } };

const gate = [auth, scopedRole(ROLES.HR, ROLES.SUPERADMIN, ROLES.MANAGER)];
const reads = [...gate, hr.readLimit];
const writes = [...gate, hr.writeLimit];
const privateReads = [auth, requireRoleFromDb(ROLES.HR, ROLES.SUPERADMIN), hr.readLimit];
const isPrivate = (req) => req.userRole === ROLES.HR || req.userRole === ROLES.SUPERADMIN;
const canPlan = (req, cinemaId) => isPrivate(req) || req.scope.cinemaId === null || req.scope.cinemaId === Number(cinemaId);
const broad = (req) => isPrivate(req) || req.scope.cinemaId === null; // may correct any age
const toId = (v) => { const n = Number(v); return Number.isInteger(n) && n > 0 ? n : null; };
const number = (id) => `LC-${String(id).padStart(4, '0')}`;
const placeholders = (a) => a.map(() => '?').join(',');
const NO_STORE = (res) => res.set('Cache-Control', 'no-store');
const reasonText = (v, min) => { if (typeof v !== 'string') return null; const t = v.trim(); return t.length >= min && t.length <= 300 ? t : null; };
const MAX_DAYS = 7;

const SHIFT_COLS = 's.shift_id, s.employee_id, s.cinema_id, s.kind, s.shift_date, s.start_time, s.end_date, s.end_time, s.status';
const EMP_COLS = 'e.full_name, e.full_name_km, e.position, e.department, e.status AS emp_status';
const REC_COLS = 'a.attendance_id, a.clock_in_at, a.clock_out_at, a.mark, a.excuse_reason, a.note, a.version AS att_version, a.corrected_at, a.correction_reason, a.created_at AS att_created_at, a.in_by, a.out_by';

const recOf = (r) => (r.attendance_id == null ? null : { id: Number(r.attendance_id), version: Number(r.att_version), clockIn: r.clock_in_at || null, clockOut: r.clock_out_at || null, mark: r.mark || null });

// One shift + its live record as the screens need them: the derived state, minutes, flags and what the viewer may do next.
function view(req, row, now, names) {
  const plan = S.fromRow(row), rec = recOf(row);
  const d = A.derive(plan, rec, now, { employeeStatus: row.emp_status });
  const ended = row.emp_status === 'ENDED';
  const nowAbs = A.abs(now);
  const win = A.inCorrectionWindow(plan, now, broad(req));
  const live = !!rec;
  const ci = A.checkInDecision(plan, now);
  const priv = isPrivate(req);
  return {
    shiftId: plan.id, cinemaId: Number(row.cinema_id), date: plan.date, startTime: plan.startTime, endDate: plan.endDate, endTime: plan.endTime, overnight: plan.overnight,
    employee: { id: Number(row.employee_id), number: number(Number(row.employee_id)), fullName: row.full_name, fullNameKm: row.full_name_km || null, position: row.position, department: row.department, status: row.emp_status },
    state: d.state, plannedMinutes: d.plannedMinutes, actualMinutes: d.actualMinutes, varianceMinutes: d.varianceMinutes, lateMinutes: d.lateMinutes, earlyLeaveMinutes: d.earlyLeaveMinutes, flags: d.flags, open: d.open,
    attendance: rec && {
      id: rec.id, version: rec.version, clockIn: rec.clockIn, clockOut: rec.clockOut, excused: rec.mark === 'EXCUSED' ? row.excuse_reason : null, note: row.note || null,
      corrected: !!row.corrected_at, correctedAt: row.corrected_at || null, correctionReason: row.correction_reason || null,
      ...(priv ? { inBy: row.in_by_name || null, outBy: row.out_by_name || null } : {}),
    },
    can: {
      checkIn: !ended && !live && ci.ok, checkOut: !ended && !!rec && !!rec.clockIn && !rec.clockOut && ['TOO_SOON', undefined].includes(A.checkOutDecision(plan, rec, now).code), // within the first minute the button stays and the click says "wait a minute"
      excuse: !ended && !live && win, correct: win && (!ended || priv) && !(rec && rec.mark === 'EXCUSED') && (rec ? nowAbs >= plan.startAbs - A.RULES.correctBeforeStartMinutes : nowAbs >= plan.startAbs), // nothing to record before a shift has started: that is a live check-in
      void: win && live && (!ended || priv),
    },
    whyNot: !live && !ci.ok ? ci.code : null, // TOO_EARLY / SHIFT_ENDED: the screen says why the button is not there
  };
}

async function loadShift(db, req, shiftId) {
  const row = shiftId && await db.prepare(`SELECT ${SHIFT_COLS}, e.status AS emp_status, e.hire_date FROM shifts s JOIN employees e ON e.employee_id = s.employee_id WHERE s.shift_id = ?`).get(shiftId);
  if (!row || !canPlan(req, row.cinema_id) || (row.emp_status === 'ENDED' && !isPrivate(req))) fail(404, 'NOT_FOUND', 'Shift not found');
  if (row.kind !== 'WORK') fail(409, 'NOT_WORK_SHIFT', 'A day off has no attendance.');
  if (row.status !== 'PLANNED') fail(409, 'SHIFT_CANCELLED', 'This shift was cancelled.');
  return row;
}
const liveRecord = (db, shiftId) => db.prepare(`SELECT a.attendance_id, a.shift_id, a.employee_id, a.cinema_id, a.clock_in_at, a.clock_out_at, a.mark, a.excuse_reason, a.version, a.note, a.in_by, a.out_by FROM attendance a WHERE a.shift_id = ? AND a.status = 'ACTIVE'`).get(shiftId);
const asRec = (a) => a && { id: Number(a.attendance_id), version: Number(a.version), clockIn: a.clock_in_at || null, clockOut: a.clock_out_at || null, mark: a.mark || null };

// The other record that would clash with these times (the database trigger is the floor under this; here the answer names it).
async function clash(db, employeeId, exceptId, clockIn, clockOut) {
  const end = clockOut || '9999-12-31T23:59';
  const open = await db.prepare(`SELECT a.shift_id, a.clock_in_at FROM attendance a WHERE a.employee_id = ? AND a.status = 'ACTIVE' AND a.attendance_id <> ? AND a.clock_in_at IS NOT NULL AND a.clock_out_at IS NULL AND a.clock_in_at < ? ORDER BY a.clock_in_at LIMIT 1`).get(employeeId, exceptId, end);
  if (open) return { code: 'PREVIOUS_OPEN', error: 'An earlier record of this person is still open. Check them out first.', with: { shiftId: Number(open.shift_id), clockIn: open.clock_in_at } };
  const span = await db.prepare(`SELECT a.shift_id, a.clock_in_at, a.clock_out_at FROM attendance a WHERE a.employee_id = ? AND a.status = 'ACTIVE' AND a.attendance_id <> ? AND a.clock_out_at IS NOT NULL AND a.clock_in_at < ? AND ? < a.clock_out_at ORDER BY a.clock_in_at LIMIT 1`).get(employeeId, exceptId, end, clockIn);
  if (span) return { code: 'ATTENDANCE_OVERLAP', error: 'That overlaps another attendance record of this person.', with: { shiftId: Number(span.shift_id), clockIn: span.clock_in_at, clockOut: span.clock_out_at } };
  return null;
}

async function oneView(db, req, shiftId, now) {
  const row = await db.prepare(`SELECT ${SHIFT_COLS}, ${EMP_COLS}, ${REC_COLS}, iu.username AS in_by_name, ou.username AS out_by_name FROM shifts s JOIN employees e ON e.employee_id = s.employee_id
    LEFT JOIN attendance a ON a.shift_id = s.shift_id AND a.status = 'ACTIVE' LEFT JOIN users iu ON iu.user_id = a.in_by LEFT JOIN users ou ON ou.user_id = a.out_by WHERE s.shift_id = ?`).get(shiftId);
  return view(req, row, now || shopNow());
}
const cinemaNames = async (db) => { try { return await branchesByCinema(db); } catch { return new Map(); } };

// ================= the board / week report
const router = asyncRouter(express.Router());

router.get('/attendance', ...reads, wrap(async (req, res) => {
  const db = getDb(); const q = req.query;
  let cinemaId = q.cinemaId === undefined || q.cinemaId === '' ? null : toId(q.cinemaId);
  if (q.cinemaId !== undefined && q.cinemaId !== '' && !cinemaId) fail(400, 'BAD_INPUT', 'cinemaId must be a branch id.');
  const [names, cinemas] = await Promise.all([cinemaNames(db), db.prepare('SELECT cinema_id FROM cinemas ORDER BY cinema_id').all()]);
  const known = new Set(cinemas.map((c) => Number(c.cinema_id)));
  if (!cinemaId) cinemaId = !isPrivate(req) && req.scope.cinemaId !== null ? req.scope.cinemaId : (cinemas[0] ? Number(cinemas[0].cinema_id) : null);
  if (!cinemaId || !known.has(cinemaId) || !canPlan(req, cinemaId)) fail(404, 'NOT_FOUND', 'Branch not found');
  const today = shopNow().slice(0, 10);
  const from = q.from === undefined || q.from === '' ? today : q.from, to = q.to === undefined || q.to === '' ? from : q.to;
  if (!S.isDay(from) || !S.isDay(to) || to < from || S.dayIndex(to) - S.dayIndex(from) > MAX_DAYS - 1) fail(400, 'BAD_INPUT', `from and to must be real days, YYYY-MM-DD, at most ${MAX_DAYS} days apart.`);
  const now = shopNow();
  // shifts starting in the range, a night shift that began the day before and runs into it, and any shift whose record is still open (needs a correction)
  const rows = await db.prepare(`SELECT ${SHIFT_COLS}, ${EMP_COLS}, ${REC_COLS}, iu.username AS in_by_name, ou.username AS out_by_name
      FROM shifts s JOIN employees e ON e.employee_id = s.employee_id
      LEFT JOIN attendance a ON a.shift_id = s.shift_id AND a.status = 'ACTIVE' LEFT JOIN users iu ON iu.user_id = a.in_by LEFT JOIN users ou ON ou.user_id = a.out_by
      WHERE s.cinema_id = ? AND s.kind = 'WORK' AND s.status = 'PLANNED'
        AND ((s.shift_date >= ? AND s.shift_date <= ?) OR (s.shift_date = ? AND s.end_date >= ?) OR (a.clock_in_at IS NOT NULL AND a.clock_out_at IS NULL))
      ORDER BY s.shift_date, s.start_time, e.full_name, s.shift_id`).all(cinemaId, from, to, S.addDays(from, -1), from);
  const priv = isPrivate(req);
  const items = rows.filter((r) => priv || r.emp_status !== 'ENDED').map((r) => view(req, r, now));
  const t = A.tally(items.filter((i) => i.date >= from && i.date <= to).map((i) => ({ employeeId: i.employee.id, date: i.date, state: i.state, plannedMinutes: i.plannedMinutes, actualMinutes: i.actualMinutes, counted: i.actualMinutes !== null })));
  const people = [...t.people].map(([id, x]) => ({ employeeId: id, ...x }));
  const days = {}; for (let d = from; d <= to; d = S.addDays(d, 1)) days[d] = t.days.get(d) || { counts: Object.fromEntries(A.STATES.map((s) => [s, 0])), plannedMinutes: 0, plannedCountedMinutes: 0, actualMinutes: 0, varianceMinutes: 0 };
  const branch = names.get(cinemaId) || {};
  NO_STORE(res).json({ branch: { cinemaId, name: branch.name || `Cinema ${cinemaId}`, nameKm: branch.nameKm || null, status: branch.status || 'ACTIVE' }, from, to, today, now, canEdit: canPlan(req, cinemaId), rules: A.RULES, items, people, days, total: t.total });
}));

// ================= live buttons (the server's clock, never the browser's)
// The two writes are plain functions so the QR scan (HR-4b) records through EXACTLY this code. `tx` is optional: { before(sh) } runs inside the transaction after the per-person
// lock and before anything is written (the scan re-checks its ticket and the card there); { after({ attendanceId, now }) } runs in the same transaction after the write.
async function recordCheckIn(db, req, shiftId, tx = {}) {
  const sh = await loadShift(db, req, shiftId);
  if (sh.emp_status === 'ENDED') fail(409, 'ALREADY_ENDED', 'This employment has ended.');
  let stamped, attendanceId;
  try {
    await db.transaction(async () => {
      await shiftHook.lockEmployee(db, Number(sh.employee_id));
      if (tx.before) await tx.before(sh);
      const now = shopNow(); stamped = now;
      const d = A.checkInDecision(S.fromRow(sh), now); if (!d.ok) fail(409, d.code, d.error);
      const cur = await liveRecord(db, shiftId);
      if (cur) fail(409, cur.mark ? 'EXCUSED_SHIFT' : 'ALREADY_CHECKED_IN', cur.mark ? 'This shift was marked as an excused absence. Void the excuse first.' : 'This person has already checked in for this shift.', { record: { clockIn: cur.clock_in_at, version: Number(cur.version) } });
      const c = await clash(db, Number(sh.employee_id), 0, now, null); if (c) fail(409, c.code, c.error, { with: c.with });
      const ins = await db.prepare('INSERT INTO attendance (shift_id, employee_id, cinema_id, clock_in_at, in_by, created_by, created_at) VALUES (?,?,?,?,?,?,?)')
        .run(shiftId, Number(sh.employee_id), Number(sh.cinema_id), now, req.user.id, req.user.id, new Date().toISOString());
      attendanceId = Number(ins.lastInsertRowid);
      if (tx.after) await tx.after({ attendanceId, now });
    })();
  } catch (e) {
    if (isUniqueViolation(e)) { const cur = await liveRecord(db, shiftId); fail(409, 'ALREADY_CHECKED_IN', 'This person has already checked in for this shift.', { record: cur ? { clockIn: cur.clock_in_at, version: Number(cur.version) } : null }); }
    throw e;
  }
  return { stamped, attendanceId, sh };
}
router.post('/attendance/check-in', ...writes, wrap(async (req, res) => {
  const db = getDb();
  const shiftId = toId(req.body && req.body.shiftId); if (!shiftId) fail(400, 'BAD_INPUT', 'shiftId must be a shift id.');
  const { stamped } = await recordCheckIn(db, req, shiftId);
  res.status(201).json({ ok: true, item: await oneView(db, req, shiftId, stamped) });
}));

async function recordCheckOut(db, req, shiftId, version, tx = {}) {
  const sh = await loadShift(db, req, shiftId);
  let stamped, attendanceId;
  await db.transaction(async () => {
    await shiftHook.lockEmployee(db, Number(sh.employee_id));
    if (tx.before) await tx.before(sh);
    const now = shopNow(); stamped = now;
    const cur = await liveRecord(db, shiftId);
    if (cur && cur.mark) fail(409, 'NOT_CHECKED_IN', 'This person has not checked in for this shift.');
    const d = A.checkOutDecision(S.fromRow(sh), asRec(cur), now); if (!d.ok) fail(409, d.code, d.error);
    if (version !== undefined && Number(cur.version) !== version) fail(409, 'STALE', 'Someone changed this record. Refresh and try again.');
    const info = await db.prepare("UPDATE attendance SET clock_out_at = ?, out_by = ?, version = version + 1 WHERE attendance_id = ? AND status = 'ACTIVE' AND clock_out_at IS NULL AND version = ?")
      .run(now, req.user.id, Number(cur.attendance_id), Number(cur.version));
    if (!info.changes) fail(409, 'STALE', 'Someone changed this record. Refresh and try again.');
    attendanceId = Number(cur.attendance_id);
    if (tx.after) await tx.after({ attendanceId, now });
  })();
  return { stamped, attendanceId, sh };
}
router.post('/attendance/check-out', ...writes, wrap(async (req, res) => {
  const db = getDb(); const b = req.body || {};
  const shiftId = toId(b.shiftId); if (!shiftId) fail(400, 'BAD_INPUT', 'shiftId must be a shift id.');
  if (b.version !== undefined && !Number.isInteger(b.version)) fail(400, 'BAD_INPUT', 'version must be a whole number.');
  const { stamped } = await recordCheckOut(db, req, shiftId, b.version);
  res.json({ ok: true, item: await oneView(db, req, shiftId, stamped) });
}));

router.post('/attendance/excuse', ...writes, wrap(async (req, res) => {
  const db = getDb(); const b = req.body || {};
  const shiftId = toId(b.shiftId); if (!shiftId) fail(400, 'BAD_INPUT', 'shiftId must be a shift id.');
  const reason = reasonText(b.reason, 3); if (!reason) fail(400, 'BAD_INPUT', 'Give a reason of 3 to 300 characters.');
  const sh = await loadShift(db, req, shiftId);
  if (sh.emp_status === 'ENDED') fail(409, 'ALREADY_ENDED', 'This employment has ended.');
  try {
    await db.transaction(async () => {
      await shiftHook.lockEmployee(db, Number(sh.employee_id));
      const now = shopNow();
      if (!A.inCorrectionWindow(S.fromRow(sh), now, broad(req))) fail(403, 'CORRECTION_WINDOW', 'A branch manager can change records of shifts that ended in the last 3 days. Ask HR.');
      const cur = await liveRecord(db, shiftId);
      if (cur) fail(409, cur.mark ? 'EXCUSED_SHIFT' : 'ALREADY_CHECKED_IN', cur.mark ? 'This shift is already marked as an excused absence.' : 'This person already has a record for this shift.');
      const info = await db.prepare('INSERT INTO attendance (shift_id, employee_id, cinema_id, mark, excuse_reason, created_by, created_at) VALUES (?,?,?,?,?,?,?)')
        .run(shiftId, Number(sh.employee_id), Number(sh.cinema_id), 'EXCUSED', reason, req.user.id, new Date().toISOString());
      await auditUser(db, req.user.id, 'HR_ATTENDANCE_EXCUSED', 'employee', Number(sh.employee_id), { attendanceId: Number(info.lastInsertRowid), shiftId, cinemaId: Number(sh.cinema_id), date: sh.shift_date, reason }, 'INFO', req.ip);
    })();
  } catch (e) {
    if (isUniqueViolation(e)) fail(409, 'ALREADY_CHECKED_IN', 'This person already has a record for this shift.');
    throw e;
  }
  res.status(201).json({ ok: true, item: await oneView(db, req, shiftId) });
}));

// ================= correction (creates the record when none exists), with old and new values in the audit log
router.put('/attendance/shifts/:shiftId', ...writes, wrap(async (req, res) => {
  const db = getDb(); const b = req.body || {};
  const shiftId = toId(req.params.shiftId);
  const sh = await loadShift(db, req, shiftId);
  const reason = reasonText(b.reason, 10); if (!reason) fail(400, 'BAD_INPUT', 'Say what was wrong, 10 to 300 characters.');
  if (b.version !== undefined && !Number.isInteger(b.version)) fail(400, 'BAD_INPUT', 'version must be a whole number.');
  let note;
  if (b.note !== undefined) { if (b.note !== null && (typeof b.note !== 'string' || b.note.trim().length > 200)) fail(400, 'BAD_INPUT', 'The note is too long (200 characters at most).'); note = b.note === null || b.note === '' ? null : b.note.trim(); }
  const employeeId = Number(sh.employee_id);
  let stamped;
  try {
    await db.transaction(async () => {
      await shiftHook.lockEmployee(db, employeeId);
      const now = shopNow(); stamped = now;
      const plan = S.fromRow(sh);
      if (!A.inCorrectionWindow(plan, now, broad(req))) fail(403, 'CORRECTION_WINDOW', 'A branch manager can change records of shifts that ended in the last 3 days. Ask HR.');
      const t = A.validateCorrection(plan, b.clockIn, b.clockOut, now);
      if (!t.ok) fail(t.code === 'BAD_INPUT' ? 400 : 409, t.code, t.error);
      const cur = await liveRecord(db, shiftId);
      if (cur && cur.mark) fail(409, 'EXCUSED_SHIFT', 'This shift is marked as an excused absence. Void the excuse first.');
      if (cur && b.version === undefined) fail(400, 'BAD_INPUT', 'Send the version of the record you are correcting.');
      if (cur && Number(cur.version) !== b.version) fail(409, 'STALE', 'Someone changed this record. Refresh and try again.');
      if (cur && cur.clock_in_at === t.clockIn && (cur.clock_out_at || null) === t.clockOut && note === undefined) fail(400, 'NOTHING_TO_CHANGE', 'These are the times already recorded.');
      const c = await clash(db, employeeId, cur ? Number(cur.attendance_id) : 0, t.clockIn, t.clockOut); if (c) fail(409, c.code, c.error, { with: c.with });
      const at = new Date().toISOString();
      let id;
      if (cur) {
        const inBy = cur.in_by == null ? req.user.id : Number(cur.in_by), outBy = t.clockOut ? (cur.out_by == null ? req.user.id : Number(cur.out_by)) : (cur.out_by == null ? null : Number(cur.out_by));
        const info = await db.prepare("UPDATE attendance SET clock_in_at = ?, clock_out_at = ?, note = ?, in_by = ?, out_by = ?, corrected_by = ?, corrected_at = ?, correction_reason = ?, version = version + 1 WHERE attendance_id = ? AND status = 'ACTIVE' AND version = ?")
          .run(t.clockIn, t.clockOut, note === undefined ? (cur.note || null) : note, inBy, outBy, req.user.id, at, reason, Number(cur.attendance_id), Number(cur.version));
        if (!info.changes) fail(409, 'STALE', 'Someone changed this record. Refresh and try again.');
        id = Number(cur.attendance_id);
      } else {
        const info = await db.prepare('INSERT INTO attendance (shift_id, employee_id, cinema_id, clock_in_at, clock_out_at, note, in_by, out_by, corrected_by, corrected_at, correction_reason, created_by, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)')
          .run(shiftId, employeeId, Number(sh.cinema_id), t.clockIn, t.clockOut, note === undefined ? null : note, req.user.id, t.clockOut ? req.user.id : null, req.user.id, at, reason, req.user.id, at);
        id = Number(info.lastInsertRowid);
      }
      await auditUser(db, req.user.id, 'HR_ATTENDANCE_CORRECTED', 'employee', employeeId, {
        attendanceId: id, shiftId, cinemaId: Number(sh.cinema_id), date: sh.shift_date, created: !cur,
        from: cur ? { clockIn: cur.clock_in_at, clockOut: cur.clock_out_at || null } : null, to: { clockIn: t.clockIn, clockOut: t.clockOut }, reason,
      }, 'WARN', req.ip);
    })();
  } catch (e) {
    if (isUniqueViolation(e)) fail(409, 'CONFLICT', 'Another change got there first. Refresh and try again.');
    throw e;
  }
  res.json({ ok: true, item: await oneView(db, req, shiftId, stamped) });
}));

router.post('/attendance/:id/void', ...writes, wrap(async (req, res) => {
  const db = getDb(); const b = req.body || {};
  const id = toId(req.params.id);
  const reason = reasonText(b.reason, 10); if (!reason) fail(400, 'BAD_INPUT', 'Say what was wrong, 10 to 300 characters.');
  if (!Number.isInteger(b.version)) fail(400, 'BAD_INPUT', 'Send the version of the record you are voiding.');
  const rec = id && await db.prepare('SELECT attendance_id, shift_id, employee_id, cinema_id, clock_in_at, clock_out_at, mark, version, status FROM attendance WHERE attendance_id = ?').get(id);
  if (!rec || !canPlan(req, rec.cinema_id)) fail(404, 'NOT_FOUND', 'Record not found');
  const sh = await db.prepare(`SELECT ${SHIFT_COLS}, e.status AS emp_status FROM shifts s JOIN employees e ON e.employee_id = s.employee_id WHERE s.shift_id = ?`).get(Number(rec.shift_id));
  if (sh.emp_status === 'ENDED' && !isPrivate(req)) fail(404, 'NOT_FOUND', 'Record not found');
  if (rec.status === 'VOIDED') fail(409, 'ALREADY_VOIDED', 'This record was already voided.');
  await db.transaction(async () => {
    await shiftHook.lockEmployee(db, Number(rec.employee_id));
    if (!A.inCorrectionWindow(S.fromRow(sh), shopNow(), broad(req))) fail(403, 'CORRECTION_WINDOW', 'A branch manager can change records of shifts that ended in the last 3 days. Ask HR.');
    const cur = await db.prepare('SELECT version, status FROM attendance WHERE attendance_id = ?').get(id);
    if (cur.status === 'VOIDED') fail(409, 'ALREADY_VOIDED', 'This record was already voided.');
    if (Number(cur.version) !== b.version) fail(409, 'STALE', 'Someone changed this record. Refresh and try again.');
    const info = await db.prepare("UPDATE attendance SET status = 'VOIDED', voided_by = ?, voided_at = ?, void_reason = ?, version = version + 1 WHERE attendance_id = ? AND status = 'ACTIVE' AND version = ?")
      .run(req.user.id, new Date().toISOString(), reason, id, b.version);
    if (!info.changes) fail(409, 'STALE', 'Someone changed this record. Refresh and try again.');
    await auditUser(db, req.user.id, 'HR_ATTENDANCE_VOIDED', 'employee', Number(rec.employee_id), {
      attendanceId: id, shiftId: Number(rec.shift_id), cinemaId: Number(rec.cinema_id), date: sh.shift_date, was: rec.mark ? { excused: true } : { clockIn: rec.clock_in_at, clockOut: rec.clock_out_at || null }, reason,
    }, 'WARN', req.ip);
  })();
  res.json({ ok: true, item: await oneView(db, req, Number(rec.shift_id)) });
}));

// ================= one person's records, voided included (private tier)
router.get('/employees/:id/attendance', ...privateReads, wrap(async (req, res) => {
  const db = getDb();
  const id = toId(req.params.id);
  if (!id || !(await db.prepare('SELECT employee_id FROM employees WHERE employee_id = ?').get(id))) fail(404, 'NOT_FOUND', 'Employee not found');
  const today = shopNow().slice(0, 10);
  const from = S.isDay(req.query.from) ? req.query.from : S.addDays(today, -30), to = S.isDay(req.query.to) ? req.query.to : today;
  const rows = await db.prepare(`SELECT a.attendance_id, a.shift_id, a.cinema_id, a.clock_in_at, a.clock_out_at, a.mark, a.excuse_reason, a.status AS att_status, a.version, a.corrected_at, a.correction_reason, a.voided_at, a.void_reason,
      ${SHIFT_COLS} FROM attendance a JOIN shifts s ON s.shift_id = a.shift_id WHERE a.employee_id = ? AND s.shift_date >= ? AND s.shift_date <= ? ORDER BY s.shift_date DESC, s.start_time DESC, a.attendance_id DESC LIMIT 200`).all(id, from, to);
  NO_STORE(res).json({ records: rows.map((r) => { const p = S.fromRow(r); return {
    id: Number(r.attendance_id), shiftId: Number(r.shift_id), cinemaId: Number(r.cinema_id), date: p.date, startTime: p.startTime, endDate: p.endDate, endTime: p.endTime, plannedMinutes: p.minutes,
    clockIn: r.clock_in_at || null, clockOut: r.clock_out_at || null, excused: r.mark === 'EXCUSED' ? r.excuse_reason : null, status: r.att_status, version: Number(r.version),
    actualMinutes: r.clock_in_at && r.clock_out_at ? A.abs(r.clock_out_at) - A.abs(r.clock_in_at) : null,
    correctedAt: r.corrected_at || null, correctionReason: r.correction_reason || null, voidedAt: r.voided_at || null, voidReason: r.void_reason || null }; }) });
}));

module.exports = router;
// what the QR scan (routes/hrScan.js) shares: it records through these very functions
module.exports.shared = { loadShift, liveRecord, oneView, clash, canPlan, recordCheckIn, recordCheckOut };
module.exports.answer = answer;
