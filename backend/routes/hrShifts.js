// Phase 4 HR-2: weekly rosters, shifts and days off. Design: lotus-private-docs/phase4-hr2-shifts-design (not in this repo); summary: docs/hr-portal.md.
//   GET  /api/hr/roster?cinemaId&week=YYYY-MM-DD            HR, SUPERADMIN, MANAGER   one week (Monday to Sunday) of one branch
//   POST /api/hr/roster/shifts   { shifts:[...] }            same, writes by planners  save 1 to 100 shifts / days off: ALL OR NOTHING
//   PUT  /api/hr/shifts/:id      { version, ... }            same                      edit one planned shift (stale version -> 409 STALE)
//   POST /api/hr/roster/shifts/cancel { ids, reason }        same                      cancel 1 to 100 (never deleted), ALL OR NOTHING
//   POST /api/hr/roster/copy     { cinemaId, fromWeek, toWeek, preview }   same        copy a week; preview writes nothing
//   GET  /api/hr/employees/:id/shifts?from&to                HR, SUPERADMIN            one person's shifts, cancelled included
//
// Who plans: HR and SUPERADMIN any branch; a head manager any branch; a branch manager their own cinema only (read from the database per request, like
// every manager route). Another branch is 404, never 403 and never an empty 200. The roster carries names, positions and times only: none of the
// private tier of HR-1 (no phone, emergency contact, hire date, account). A shift of the same person at ANOTHER branch shows as a bare time block
// ("elsewhere") so the planner sees the person is busy; its branch is shown to HR and Superadmin only.
//
// Hard rules: real date and HH:MM, 1 to 12 hours, overnight allowed (end <= start means the next day), no overlap with any planned shift or day off of
// the same person, the person must be assigned to that branch on that day, not ended, hired, not beyond 90 days ahead, and a shift that has already
// ended is locked. Warnings (rest under 8 h, over 48 h a week, no rest day, on leave, branch closed) are PROVISIONAL operational rules, not legal
// compliance: they never block and the answer says so. The database repeats the structural rules (hr/shiftSchema.js) and serializes concurrent saves
// for one person with an advisory lock; this file sorts every write by person so two batches cannot deadlock.
const express = require('express');
const { getDb } = require('../db');
const { auth } = require('../config/auth');
const { ROLES } = require('../config/roles');
const { requireRoleFromDb } = require('../utils/roleFromDb');
const { scopedRole } = require('../utils/managerScope');
const { asyncRouter } = require('../utils/asyncHandler');
const { auditUser } = require('../utils/audit');
const { shopDay, shopNow } = require('../utils/shopTime');
const { branchesByCinema } = require('../utils/showtimeBranch');
const { isMissingTable, isUniqueViolation } = require('../utils/dbErrors');
const R = require('../hr/shiftRules');
const hook = require('../hr/shiftHook');
const attendanceHook = require('../hr/attendanceHook'); // HR-3: a shift someone has checked in to is not edited or cancelled
const hr = require('./hr'); // the same rate-limit counters as the other HR routes: planning is not a way around them

class ShiftError extends Error {
  constructor(status, code, error, extra) { super(code); this.status = status; this.body = { error, code, ...(extra || {}) }; }
}
const fail = (status, code, error, extra) => { throw new ShiftError(status, code, error, extra); };
function answer(res, e) {
  if (e instanceof ShiftError) return res.status(e.status).json(e.body);
  if (isMissingTable(e)) return res.status(503).json({ error: 'Shifts are not set up on this database yet. Run the HR-2 SQL first.', code: 'SHIFTS_NOT_SET_UP' });
  const m = String((e && e.message) || '');
  if (/^shift: .*overlaps/.test(m)) return res.status(409).json({ error: 'That overlaps another planned shift or day off of this person.', code: 'SHIFT_OVERLAP' });
  if (/^shift: .*not assigned/.test(m)) return res.status(409).json({ error: 'That person is not assigned to this branch on that day.', code: 'NOT_ASSIGNED_THERE' });
  if (/^(shift|employee|assignment): /.test(m) || (e && e.code === 'SHIFT_RACE') || isUniqueViolation(e) || (e && ['40P01', '40001'].includes(String(e.code))))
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
const toId = (v) => { const n = Number(v); return Number.isInteger(n) && n > 0 ? n : null; };
const number = (id) => `LC-${String(id).padStart(4, '0')}`;
const MAX_BATCH = 100, MAX_COPY = 1000;
const NO_STORE = (res) => res.set('Cache-Control', 'no-store');
const placeholders = (a) => a.map(() => '?').join(',');
const reasonText = (v) => { if (typeof v !== 'string') return null; const t = v.trim(); return t.length >= 3 && t.length <= 300 ? t : null; };

const COLS = 's.shift_id, s.employee_id, s.cinema_id, s.kind, s.shift_date, s.start_time, s.end_date, s.end_time, s.note, s.version, s.status';

// ---- what the validators need about a few people, loaded once: status, hire date, assignment history, planned shifts around the dates
async function loadContext(db, employeeIds, minDate, maxDate) {
  const ids = [...new Set(employeeIds)];
  const ctx = { emps: new Map(), asg: new Map(), working: new Map() };
  if (!ids.length) return ctx;
  const ph = placeholders(ids);
  const [emps, asg, sh] = await Promise.all([
    db.prepare(`SELECT employee_id, status, hire_date FROM employees WHERE employee_id IN (${ph})`).all(...ids),
    db.prepare(`SELECT employee_id, cinema_id, start_date, end_date FROM employee_assignments WHERE voided_at IS NULL AND employee_id IN (${ph})`).all(...ids),
    db.prepare(`SELECT ${COLS} FROM shifts s WHERE s.status = 'PLANNED' AND s.employee_id IN (${ph}) AND s.shift_date >= ? AND s.shift_date <= ?`).all(...ids, R.addDays(minDate, -1), R.addDays(maxDate, 1)),
  ]);
  for (const e of emps) ctx.emps.set(Number(e.employee_id), e);
  for (const a of asg) { const k = Number(a.employee_id); (ctx.asg.get(k) || ctx.asg.set(k, []).get(k)).push(a); }
  for (const id of ids) ctx.working.set(id, []);
  for (const r of sh) ctx.working.get(Number(r.employee_id)).push(R.fromRow(r));
  return ctx;
}
const covered = (ctx, empId, cinemaId, date) => (ctx.asg.get(empId) || []).some((a) => Number(a.cinema_id) === Number(cinemaId) && a.start_date <= date && (a.end_date == null || a.end_date >= date));

// One row against the rules. On success the plan is added to the person's working list, so the NEXT row of the same batch sees it (overlap inside a batch).
function checkRow(ctx, row, now, horizonLast) {
  const p = R.plan(row.kind, row.date, row.startTime, row.endTime);
  if (!p.ok) return { code: p.code, error: p.error };
  const emp = ctx.emps.get(row.employeeId);
  if (emp && emp.status === 'ENDED') return { code: 'ALREADY_ENDED', error: 'This employment has ended. An ended employment gets no shifts.' };
  if (!emp || !covered(ctx, row.employeeId, row.cinemaId, row.date)) return { code: 'NOT_ASSIGNED_THERE', error: 'That person is not assigned to this branch on that day.' };
  if (row.date < emp.hire_date) return { code: 'BEFORE_HIRE', error: 'That is before the hire date.' };
  if (row.date > horizonLast) return { code: 'TOO_FAR', error: `Shifts can be planned up to ${R.RULES.horizonDays} days ahead.` };
  if (p.endText <= now) return { code: 'SHIFT_LOCKED', error: 'That shift has already ended: what happened is recorded in attendance, not in the plan.' };
  const list = ctx.working.get(row.employeeId);
  const o = R.firstOverlap(list, p);
  if (o) return { code: 'SHIFT_OVERLAP', error: 'That overlaps another planned shift or day off of this person.', with: R.clash(o) };
  list.push({ ...p, id: null, cinemaId: row.cinemaId, employeeId: row.employeeId });
  return { plan: p };
}

function warningsFor(ctx, touched, names, cinemaOf) {
  const out = [];
  const seen = new Set();
  for (const { employeeId, date } of touched) {
    const week = R.mondayOf(date), key = `${employeeId}|${week}`;
    if (seen.has(key)) continue; seen.add(key);
    const emp = ctx.emps.get(employeeId) || {};
    const { weeklyMinutes, warnings } = R.analyze(ctx.working.get(employeeId) || [], week, { employeeStatus: emp.status, branchStatus: (names.get(cinemaOf(employeeId, week)) || {}).status });
    for (const w of warnings) out.push({ employeeId, week, weeklyMinutes, ...w });
  }
  return out;
}

const shapeRow = (r) => {
  const b = (r && typeof r === 'object') ? r : {};
  const note = b.note === undefined || b.note === null || b.note === '' ? null : (typeof b.note === 'string' ? b.note.trim() : false);
  return { employeeId: toId(b.employeeId), cinemaId: toId(b.cinemaId), kind: b.kind === undefined ? 'WORK' : b.kind, date: b.date, startTime: b.startTime, endTime: b.endTime, note };
};
const shapeError = (row) => {
  if (!row.employeeId) return 'employeeId must be an employee id.';
  if (!row.cinemaId) return 'cinemaId must be a branch id.';
  if (row.note === false || (row.note && row.note.length > 200)) return 'The note is too long (200 characters at most).';
  return null;
};
const sorted = (items) => [...items].sort((a, b) => a.row.employeeId - b.row.employeeId || (a.plan.startAbs - b.plan.startAbs)); // lock order = person order

// ---- audit: ONE row per person per request, so the employee History tab stays readable and a 100-shift save is not 100 rows
async function auditCreated(db, req, byEmployee, extra) {
  for (const [employeeId, items] of byEmployee) {
    const one = items.length === 1;
    await auditUser(db, req.user.id, one ? 'HR_SHIFT_CREATED' : 'HR_SHIFTS_CREATED', 'employee', employeeId,
      one ? { shiftId: items[0].id, kind: items[0].plan.kind, cinemaId: items[0].row.cinemaId, date: items[0].plan.date, startTime: items[0].plan.startTime, endDate: items[0].plan.endDate, endTime: items[0].plan.endTime, ...extra }
        : { count: items.length, cinemaId: items[0].row.cinemaId, shifts: items.map((i) => ({ id: i.id, kind: i.plan.kind, date: i.plan.date, startTime: i.plan.startTime, endTime: i.plan.endTime })), ...extra }, 'INFO', req.ip); // never the note
  }
}
const insertShift = (db, req, it, at) => db.prepare('INSERT INTO shifts (employee_id, cinema_id, kind, shift_date, start_time, end_date, end_time, note, copied_from, created_by, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
  .run(it.row.employeeId, it.row.cinemaId, it.plan.kind, it.plan.date, it.plan.startTime, it.plan.endDate, it.plan.endTime, it.row.note, it.row.copiedFrom || null, req.user.id, at);
const cinemaStatuses = async (db) => { try { return await branchesByCinema(db); } catch { return new Map(); } };

// ================= roster (read)
const router = asyncRouter(express.Router());

router.get('/roster', ...reads, wrap(async (req, res) => {
  const db = getDb();
  const q = req.query;
  let cinemaId = q.cinemaId === undefined || q.cinemaId === '' ? null : toId(q.cinemaId);
  if (q.cinemaId !== undefined && q.cinemaId !== '' && !cinemaId) fail(400, 'BAD_INPUT', 'cinemaId must be a branch id.');
  const [names, cinemas] = await Promise.all([cinemaStatuses(db), db.prepare('SELECT cinema_id FROM cinemas ORDER BY cinema_id').all()]);
  const known = new Set(cinemas.map((c) => Number(c.cinema_id)));
  if (!cinemaId) cinemaId = !isPrivate(req) && req.scope.cinemaId !== null ? req.scope.cinemaId : (cinemas[0] ? Number(cinemas[0].cinema_id) : null);
  if (!cinemaId || !known.has(cinemaId) || !canPlan(req, cinemaId)) fail(404, 'NOT_FOUND', 'Branch not found');
  const today = shopDay(new Date());
  const weekStart = R.mondayOf(R.isDay(q.week) ? q.week : today), weekEnd = R.addDays(weekStart, 6);
  const days = [...Array(7)].map((_, i) => R.addDays(weekStart, i));
  const winStart = R.addDays(weekStart, -1), winEnd = R.addDays(weekEnd, 1);
  const here = 'a.cinema_id = ? AND a.voided_at IS NULL AND a.start_date <= ? AND (a.end_date IS NULL OR a.end_date >= ?)';

  const [asg, shiftRows] = await Promise.all([
    db.prepare(`SELECT a.employee_id, a.start_date, a.end_date FROM employee_assignments a WHERE ${here}`).all(cinemaId, weekEnd, weekStart),
    db.prepare(`SELECT ${COLS} FROM shifts s WHERE s.status = 'PLANNED' AND s.shift_date >= ? AND s.shift_date <= ?
        AND (s.cinema_id = ? OR s.employee_id IN (SELECT a.employee_id FROM employee_assignments a WHERE ${here})) ORDER BY s.employee_id, s.shift_date, s.start_time`)
      .all(winStart, winEnd, cinemaId, cinemaId, weekEnd, weekStart),
  ]);
  const ids = [...new Set([...asg.map((a) => Number(a.employee_id)), ...shiftRows.filter((s) => Number(s.cinema_id) === cinemaId).map((s) => Number(s.employee_id))])];
  const emps = ids.length ? await db.prepare(`SELECT employee_id, full_name, full_name_km, position, department, status FROM employees WHERE employee_id IN (${placeholders(ids)}) ORDER BY full_name, employee_id`).all(...ids) : [];
  const ranges = new Map(); for (const a of asg) (ranges.get(Number(a.employee_id)) || ranges.set(Number(a.employee_id), []).get(Number(a.employee_id))).push(a);
  const byEmp = new Map(); for (const r of shiftRows) (byEmp.get(Number(r.employee_id)) || byEmp.set(Number(r.employee_id), []).get(Number(r.employee_id))).push(r);
  const priv = isPrivate(req);
  const branch = names.get(cinemaId) || {};
  const dayTotals = Object.fromEntries(days.map((d) => [d, { people: 0, minutes: 0 }]));

  const employees = [];
  for (const e of emps) {
    const id = Number(e.employee_id);
    if (!priv && e.status === 'ENDED') continue; // an ended employee is invisible to managers, as in HR-1
    const mine = (byEmp.get(id) || []).map(R.fromRow);
    const { weeklyMinutes, warnings } = R.analyze(mine, weekStart, { employeeStatus: e.status, branchStatus: branch.status });
    const cov = (d) => (ranges.get(id) || []).some((a) => a.start_date <= d && (a.end_date == null || a.end_date >= d));
    const cells = {};
    for (const d of days) cells[d] = { assigned: cov(d), shifts: [] };
    const noteOf = new Map((byEmp.get(id) || []).map((r) => [Number(r.shift_id), r]));
    for (const s of mine) {
      if (!cells[s.date]) continue;
      const raw = noteOf.get(s.id);
      if (s.cinemaId === cinemaId) {
        cells[s.date].shifts.push({ id: s.id, kind: s.kind, date: s.date, startTime: s.startTime, endDate: s.endDate, endTime: s.endTime, overnight: s.overnight, minutes: s.minutes, note: raw.note || null, version: Number(raw.version) });
        if (s.kind === 'WORK') { dayTotals[s.date].people += 1; dayTotals[s.date].minutes += s.minutes; }
        if (!cov(s.date)) warnings.push({ code: 'NOT_ASSIGNED_ON_DATE', date: s.date });
      } else {
        cells[s.date].shifts.push({ elsewhere: true, kind: s.kind, date: s.date, startTime: s.startTime, endDate: s.endDate, endTime: s.endTime, overnight: s.overnight, minutes: s.minutes, ...(priv ? { cinemaId: s.cinemaId, branch: (names.get(s.cinemaId) || {}).name || `Cinema ${s.cinemaId}` } : {}) });
      }
    }
    employees.push({ id, number: number(id), fullName: e.full_name, fullNameKm: e.full_name_km || null, position: e.position, department: e.department, status: e.status, weeklyMinutes, warnings, days: cells });
  }
  NO_STORE(res).json({
    branch: { cinemaId, name: branch.name || `Cinema ${cinemaId}`, nameKm: branch.nameKm || null, status: branch.status || 'ACTIVE' },
    week: weekStart, weekEnd, days, today, now: shopNow(), canEdit: canPlan(req, cinemaId), rules: R.RULES, employees, dayTotals,
  });
}));

// ================= save shifts (write, all or nothing)
router.post('/roster/shifts', ...writes, wrap(async (req, res) => {
  const db = getDb();
  const input = req.body && req.body.shifts;
  if (!Array.isArray(input) || input.length < 1 || input.length > MAX_BATCH) fail(400, 'BAD_INPUT', `Send 1 to ${MAX_BATCH} shifts.`);
  const rows = input.map(shapeRow);
  const errors = [];
  rows.forEach((r, index) => { const m = shapeError(r); if (m) errors.push({ index, code: 'BAD_INPUT', error: m }); });
  for (const r of rows) if (r.cinemaId && !canPlan(req, r.cinemaId)) fail(404, 'NOT_FOUND', 'Branch not found'); // out of scope: nothing is revealed
  const cinIds = [...new Set(rows.map((r) => r.cinemaId).filter(Boolean))];
  const cin = new Set(cinIds.length ? (await db.prepare(`SELECT cinema_id FROM cinemas WHERE cinema_id IN (${placeholders(cinIds)})`).all(...cinIds)).map((c) => Number(c.cinema_id)) : []);
  rows.forEach((r, index) => { if (r.cinemaId && !cin.has(r.cinemaId)) errors.push({ index, code: 'BRANCH_NOT_FOUND', error: 'Choose an existing branch.' }); });
  const dates = rows.map((r) => r.date).filter((d) => R.isDay(d)).sort();
  const ctx = await loadContext(db, rows.map((r) => r.employeeId).filter(Boolean), dates[0] || shopDay(), dates[dates.length - 1] || shopDay());
  const now = shopNow(), horizonLast = R.addDays(shopDay(), R.RULES.horizonDays);
  const accepted = [];
  rows.forEach((row, index) => {
    if (errors.some((e) => e.index === index)) return;
    const r = checkRow(ctx, row, now, horizonLast);
    if (r.plan) accepted.push({ index, row, plan: r.plan }); else errors.push({ index, ...r });
  });
  if (errors.length) {
    const shape = errors.every((e) => ['BAD_INPUT', 'BAD_LENGTH', 'BRANCH_NOT_FOUND'].includes(e.code));
    fail(shape ? 400 : 409, shape ? 'BAD_INPUT' : 'SHIFT_CONFLICT', 'Nothing was saved: some shifts cannot be planned.', { errors: errors.sort((a, b) => a.index - b.index) });
  }
  const names = await cinemaStatuses(db);
  const created = await db.transaction(async () => {
    const at = new Date().toISOString(), byEmployee = new Map();
    for (const it of sorted(accepted)) {
      it.id = Number((await insertShift(db, req, it, at)).lastInsertRowid);
      (byEmployee.get(it.row.employeeId) || byEmployee.set(it.row.employeeId, []).get(it.row.employeeId)).push(it);
    }
    await auditCreated(db, req, byEmployee, {});
    return accepted;
  })();
  const warnings = warningsFor(ctx, created.map((c) => ({ employeeId: c.row.employeeId, date: c.plan.date })), names, (empId, week) => (created.find((c) => c.row.employeeId === empId) || {}).row.cinemaId);
  res.status(201).json({ ok: true, created: created.map((c) => ({ index: c.index, id: c.id, kind: c.plan.kind, date: c.plan.date, startTime: c.plan.startTime, endDate: c.plan.endDate, endTime: c.plan.endTime, overnight: c.plan.overnight, minutes: c.plan.minutes })), warnings, rules: R.RULES });
}));

// ================= edit one shift
router.put('/shifts/:id', ...writes, wrap(async (req, res) => {
  const db = getDb(); const b = req.body || {};
  const id = toId(req.params.id);
  const cur = id && await db.prepare(`SELECT ${COLS}, s.cancelled_at FROM shifts s WHERE s.shift_id = ?`).get(id);
  if (!cur || !canPlan(req, cur.cinema_id)) fail(404, 'NOT_FOUND', 'Shift not found');
  if (cur.status === 'CANCELLED') fail(409, 'ALREADY_CANCELLED', 'This shift was cancelled.');
  if (!Number.isInteger(b.version)) fail(400, 'BAD_INPUT', 'Send the version you are editing.');
  if (Number(cur.version) !== b.version) fail(409, 'STALE', 'Someone changed this shift. Refresh and try again.');
  const now = shopNow();
  if (`${cur.end_date}T${cur.end_time}` <= now) fail(409, 'SHIFT_LOCKED', 'That shift has already ended.');
  let note = cur.note;
  if (b.note !== undefined) { if (b.note !== null && (typeof b.note !== 'string' || b.note.trim().length > 200)) fail(400, 'BAD_INPUT', 'The note is too long (200 characters at most).'); note = b.note === null || b.note === '' ? null : b.note.trim(); }
  const timesGiven = ['date', 'startTime', 'endTime'].some((k) => b[k] !== undefined);
  if (cur.kind === 'OFF' && timesGiven) fail(400, 'BAD_INPUT', 'A day off cannot be moved: cancel it and plan another.');
  const date = b.date === undefined ? cur.shift_date : b.date, startTime = b.startTime === undefined ? cur.start_time : b.startTime, endTime = b.endTime === undefined ? cur.end_time : b.endTime;
  const employeeId = Number(cur.employee_id), cinemaId = Number(cur.cinema_id);
  const ctx = await loadContext(db, [employeeId], date && R.isDay(date) ? date : cur.shift_date, date && R.isDay(date) ? date : cur.shift_date);
  ctx.working.set(employeeId, ctx.working.get(employeeId).filter((s) => s.id !== id)); // a shift never clashes with itself
  const check = checkRow(ctx, { employeeId, cinemaId, kind: cur.kind, date, startTime, endTime }, now, R.addDays(shopDay(), R.RULES.horizonDays));
  if (!check.plan) fail(check.code === 'BAD_INPUT' || check.code === 'BAD_LENGTH' ? 400 : 409, check.code, check.error, check.with ? { with: check.with } : undefined);
  const p = check.plan;
  const attOn = await attendanceHook.attendanceAvailable(db);
  const changed = await db.transaction(async () => {
    if (attOn) { await hook.lockEmployee(db, employeeId); if (await attendanceHook.shiftsWithCheckIn(db, [id])) fail(409, 'HAS_ATTENDANCE', 'Someone has already checked in to this shift. Correct the attendance instead of changing the plan.'); }
    const info = await db.prepare('UPDATE shifts SET shift_date = ?, start_time = ?, end_date = ?, end_time = ?, note = ?, version = version + 1, updated_by = ?, updated_at = ? WHERE shift_id = ? AND version = ? AND status = \'PLANNED\'')
      .run(p.date, p.startTime, p.endDate, p.endTime, note, req.user.id, new Date().toISOString(), id, b.version);
    if (!info.changes) fail(409, 'STALE', 'Someone changed this shift. Refresh and try again.');
    await auditUser(db, req.user.id, 'HR_SHIFT_UPDATED', 'employee', employeeId, { shiftId: id, kind: cur.kind, cinemaId, from: { date: cur.shift_date, startTime: cur.start_time, endDate: cur.end_date, endTime: cur.end_time }, to: { date: p.date, startTime: p.startTime, endDate: p.endDate, endTime: p.endTime }, noteChanged: note !== cur.note }, 'INFO', req.ip);
    return true;
  })();
  const names = await cinemaStatuses(db);
  const mine = ctx.working.get(employeeId); mine[mine.length - 1].id = id; // checkRow already added the new times
  const warnings = changed ? warningsFor(ctx, [{ employeeId, date: p.date }], names, () => cinemaId) : [];
  res.json({ ok: true, version: b.version + 1, shift: { id, kind: cur.kind, date: p.date, startTime: p.startTime, endDate: p.endDate, endTime: p.endTime, overnight: p.overnight, minutes: p.minutes }, warnings, rules: R.RULES });
}));

// ================= cancel (all or nothing)
router.post('/roster/shifts/cancel', ...writes, wrap(async (req, res) => {
  const db = getDb(); const b = req.body || {};
  const ids = Array.isArray(b.ids) ? [...new Set(b.ids.map(toId))] : null;
  if (!ids || ids.length < 1 || ids.length > MAX_BATCH || ids.includes(null)) fail(400, 'BAD_INPUT', `Send 1 to ${MAX_BATCH} shift ids.`);
  const reason = reasonText(b.reason); if (!reason) fail(400, 'BAD_INPUT', 'Give a reason of 3 to 300 characters.');
  const rows = await db.prepare(`SELECT ${COLS} FROM shifts s WHERE s.shift_id IN (${placeholders(ids)}) ORDER BY s.employee_id, s.shift_date, s.start_time`).all(...ids);
  if (rows.length !== ids.length || rows.some((r) => !canPlan(req, r.cinema_id))) fail(404, 'NOT_FOUND', 'Shift not found');
  if (rows.some((r) => r.status === 'CANCELLED')) fail(409, 'ALREADY_CANCELLED', 'One of these shifts was already cancelled.');
  const now = shopNow();
  if (rows.some((r) => `${r.end_date}T${r.end_time}` <= now)) fail(409, 'SHIFT_LOCKED', 'A shift that has already ended cannot be cancelled.');
  const attOn = await attendanceHook.attendanceAvailable(db);
  await db.transaction(async () => {
    if (attOn) {
      for (const employeeId of new Set(rows.map((r) => Number(r.employee_id)))) await hook.lockEmployee(db, employeeId);
      if (await attendanceHook.shiftsWithCheckIn(db, ids)) fail(409, 'HAS_ATTENDANCE', 'Someone has already checked in to one of these shifts. Correct the attendance instead of cancelling the plan.');
    }
    const byEmp = new Map(); for (const r of rows) (byEmp.get(Number(r.employee_id)) || byEmp.set(Number(r.employee_id), []).get(Number(r.employee_id))).push(r);
    for (const [employeeId, list] of byEmp) await hook.cancelShifts(db, list, { actorId: req.user.id, reason, ip: req.ip, employeeId });
  })();
  res.json({ ok: true, cancelled: rows.length });
}));

// ================= copy a week
router.post('/roster/copy', ...writes, wrap(async (req, res) => {
  const db = getDb(); const b = req.body || {};
  const cinemaId = toId(b.cinemaId);
  if (!cinemaId) fail(400, 'BAD_INPUT', 'cinemaId must be a branch id.');
  if (!canPlan(req, cinemaId)) fail(404, 'NOT_FOUND', 'Branch not found');
  if (!R.isMonday(b.fromWeek) || !R.isMonday(b.toWeek)) fail(400, 'BAD_INPUT', 'fromWeek and toWeek must be Mondays, YYYY-MM-DD.');
  if (b.fromWeek === b.toWeek) fail(400, 'BAD_INPUT', 'Choose a different week to copy into.');
  if (!(await db.prepare('SELECT cinema_id FROM cinemas WHERE cinema_id = ?').get(cinemaId))) fail(404, 'NOT_FOUND', 'Branch not found');
  const preview = b.preview === true;
  const shift = R.dayIndex(b.toWeek) - R.dayIndex(b.fromWeek);
  const src = await db.prepare(`SELECT ${COLS} FROM shifts s WHERE s.status = 'PLANNED' AND s.cinema_id = ? AND s.shift_date >= ? AND s.shift_date <= ? ORDER BY s.employee_id, s.shift_date, s.start_time`)
    .all(cinemaId, b.fromWeek, R.addDays(b.fromWeek, 6));
  if (src.length > MAX_COPY) fail(400, 'BAD_INPUT', `That week has more than ${MAX_COPY} shifts.`);
  const now = shopNow(), horizonLast = R.addDays(shopDay(), R.RULES.horizonDays);
  const rows = src.map((s) => ({ employeeId: Number(s.employee_id), cinemaId, kind: s.kind, date: R.addDays(s.shift_date, shift), startTime: s.start_time, endTime: s.end_time, note: s.note, copiedFrom: Number(s.shift_id) }));
  const ctx = await loadContext(db, rows.map((r) => r.employeeId), R.addDays(b.toWeek, 0), R.addDays(b.toWeek, 6));
  const ok = [], skipped = [];
  rows.forEach((row, i) => {
    const r = checkRow(ctx, row, now, horizonLast);
    if (r.plan) ok.push({ index: i, row, plan: r.plan }); else skipped.push({ employeeId: row.employeeId, date: row.date, startTime: row.startTime, endTime: row.endTime, kind: row.kind, reason: r.code });
  });
  let created = ok.length;
  if (!preview && ok.length) {
    await db.transaction(async () => {
      const at = new Date().toISOString(), byEmployee = new Map();
      for (const it of sorted(ok)) { it.id = Number((await insertShift(db, req, it, at)).lastInsertRowid); (byEmployee.get(it.row.employeeId) || byEmployee.set(it.row.employeeId, []).get(it.row.employeeId)).push(it); }
      await auditCreated(db, req, byEmployee, { copiedFromWeek: b.fromWeek });
      await auditUser(db, req.user.id, 'HR_ROSTER_COPIED', 'cinema', cinemaId, { fromWeek: b.fromWeek, toWeek: b.toWeek, created: ok.length, skipped: skipped.length }, 'INFO', req.ip);
    })();
  }
  const names = await cinemaStatuses(db);
  const warnings = warningsFor(ctx, ok.map((c) => ({ employeeId: c.row.employeeId, date: c.plan.date })), names, () => cinemaId);
  res.status(preview ? 200 : 201).json({ ok: true, preview, created, skipped, source: src.length, warnings, rules: R.RULES });
}));

// ================= one person's shifts
router.get('/employees/:id/shifts', ...privateReads, wrap(async (req, res) => {
  const db = getDb();
  const id = toId(req.params.id);
  if (!id || !(await db.prepare('SELECT employee_id FROM employees WHERE employee_id = ?').get(id))) fail(404, 'NOT_FOUND', 'Employee not found');
  const today = shopDay();
  const from = R.isDay(req.query.from) ? req.query.from : R.addDays(today, -7), to = R.isDay(req.query.to) ? req.query.to : R.addDays(today, 60);
  const rows = await db.prepare(`SELECT ${COLS}, s.cancel_reason, s.cancelled_at FROM shifts s WHERE s.employee_id = ? AND s.shift_date >= ? AND s.shift_date <= ? ORDER BY s.shift_date, s.start_time LIMIT 200`).all(id, from, to);
  NO_STORE(res).json({ shifts: rows.map((r) => ({ ...R.fromRow(r), startAbs: undefined, endAbs: undefined, startText: undefined, endText: undefined, status: r.status, note: r.note || null, version: Number(r.version), cancelReason: r.cancel_reason || null, cancelledAt: r.cancelled_at || null })) });
}));

module.exports = router;
module.exports.checkRow = checkRow;
module.exports.ShiftError = ShiftError; // HR-3 answers with the same error type
