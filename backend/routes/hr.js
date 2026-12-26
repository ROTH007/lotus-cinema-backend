// Phase 4 HR-1: employee profiles and branch assignments. Design: lotus-private-docs/phase4-hr1-design (not in this repo); summary: docs/hr-portal.md.
//   GET  /api/hr/meta                                  HR, SUPERADMIN, MANAGER   departments, types, branches, today (Phnom Penh)
//   GET  /api/hr/employees                             same                      list (HR/SUPERADMIN: private tier; MANAGER: roster tier, own cinema)
//   GET  /api/hr/employees/:id                         same
//   POST /api/hr/employees                             HR, SUPERADMIN            profile + first assignment (+ optional account link)
//   PUT  /api/hr/employees/:id                         HR, SUPERADMIN            profile fields only (not status, branch, account or hire date)
//   POST /api/hr/employees/:id/status                  HR, SUPERADMIN            ACTIVE | ON_LEAVE
//   POST /api/hr/employees/:id/end                     HR, SUPERADMIN            end employment (final)
//   POST /api/hr/employees/:id/assignments             HR, SUPERADMIN            transfer to another branch (or head office) from a date
//   POST /api/hr/employees/:id/assignments/correct     HR (the day it was entered), SUPERADMIN   replace the CURRENT assignment's branch; the wrong one is voided, never deleted
//   GET  /api/hr/employees/:id/assignments             HR, SUPERADMIN            full history, corrections included
//   GET  /api/hr/employees/link-candidates             HR, SUPERADMIN            staff accounts not linked to anyone
//   POST /api/hr/employees/:id/account-link | account-unlink
//   GET  /api/hr/employees/:id/history                 HR, SUPERADMIN            audit events
//
// Rules that matter (the database repeats the structural ones, see hr/schema.js):
//  - Linking writes ONLY employees.user_id. Nothing here changes users (role, cinema, status, password, sessions) and nothing in the system
//    authorizes anyone from these tables: a transfer changes where a person WORKS, never what their login may see. Password, status, sessions
//    and role stay in the account lifecycle (Superadmin only).
//  - Two tiers, chosen by the SQL column list (never SELECT *): ROSTER (name, position, department, status, current branch, has-account) for
//    managers of that cinema, PRIVATE (phone, emergency contact, dates, history, account details) for HR and SUPERADMIN only.
//    A manager gets 404 for anyone outside their cinema, for head-office staff and for ended employees. Nothing here is cached.
//  - Audit (audit_log, entity 'employee'): who and what, field NAMES for profile edits, never a phone number.
const express = require('express');
const { getDb } = require('../db');
const { auth } = require('../config/auth');
const { ROLES } = require('../config/roles');
const { requireRoleFromDb } = require('../utils/roleFromDb');
const { scopedRole } = require('../utils/managerScope');
const { asyncRouter } = require('../utils/asyncHandler');
const { rateLimit } = require('../utils/rateLimit');
const { auditUser } = require('../utils/audit');
const { shopDay } = require('../utils/shopTime');
const { branchesByCinema } = require('../utils/showtimeBranch');
const { isMissingTable, isUniqueViolation } = require('../utils/dbErrors');
const cardHook = require('../hr/cardHook'); // HR-4a: ID cards (no effect until the cards table exists; the database revokes the card itself when employment ends)
const attendanceHook = require('../hr/attendanceHook'); // HR-3: attendance (no effect until the attendance table exists)
const telegram = require('../utils/telegram'); // HR-5b: LotusBot alert when a person leaves but the account stays active (after the answer, best effort)
const shiftHook = require('../hr/shiftHook'); // HR-2: future shifts when a person is transferred or leaves (no effect until the shifts table exists)

const DEPARTMENTS = ['FRONT_OF_HOUSE', 'CONCESSIONS', 'PROJECTION', 'CLEANING', 'SECURITY', 'MANAGEMENT', 'HEAD_OFFICE'];
const TYPES = ['FULL_TIME', 'PART_TIME', 'CONTRACT'];
const STATUSES = ['ACTIVE', 'ON_LEAVE', 'ENDED'];
const LINKABLE_BY_HR = [ROLES.MANAGER, ROLES.TICKET_STAFF, ROLES.POS_STAFF];
const PAGE = 25;

class HrError extends Error {
  constructor(status, code, error, extra) { super(code); this.status = status; this.body = { error, code, ...(extra || {}) }; }
}
const fail = (status, code, error, extra) => { throw new HrError(status, code, error, extra); };
function answer(res, e) {
  if (e instanceof HrError) return res.status(e.status).json(e.body);
  if (isMissingTable(e)) return res.status(503).json({ error: 'HR is not set up on this database yet. Run the HR SQL first.', code: 'HR_NOT_SET_UP' });
  if (isUniqueViolation(e)) return res.status(409).json({ error: 'Another change got there first. Refresh and try again.', code: 'CONFLICT' });
  if (/^(employee|assignment): /.test(String((e && e.message) || ''))) return res.status(409).json({ error: 'The HR rules do not allow this change.', code: 'HR_RULE' });
  throw e;
}
const wrap = (fn) => async (req, res) => { try { await fn(req, res); } catch (e) { answer(res, e); } };

const readLimit = rateLimit({ max: Number(process.env.HR_READ_LIMIT_PER_MIN) || 120, windowMs: 60_000, key: (req) => `hr:r:${req.user && req.user.id}`, message: 'Too many requests. Wait a moment.' });
const writeLimit = rateLimit({ max: Number(process.env.HR_WRITE_LIMIT_PER_MIN) || 30, windowMs: 60_000, key: (req) => `hr:w:${req.user && req.user.id}`, message: 'Too many changes too quickly. Wait a moment.' });
const reads = [auth, scopedRole(ROLES.HR, ROLES.SUPERADMIN, ROLES.MANAGER), readLimit];
const hrReads = [auth, requireRoleFromDb(ROLES.HR, ROLES.SUPERADMIN), readLimit];
const writes = [auth, requireRoleFromDb(ROLES.HR, ROLES.SUPERADMIN), writeLimit];
const isPrivate = (req) => req.userRole === ROLES.HR || req.userRole === ROLES.SUPERADMIN;

const toId = (v) => { const n = Number(v); return Number.isInteger(n) && n > 0 ? n : null; };
const realDay = (s) => {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const t = Date.parse(`${s}T00:00:00Z`); // NaN for month 13, day 32 ...; a day that rolls over (30 February) is caught by the round trip
  return !Number.isNaN(t) && new Date(t).toISOString().slice(0, 10) === s;
};
const addDays = (day, n) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86400e3).toISOString().slice(0, 10);
const today = () => shopDay(new Date());
const text = (v, min, max) => { if (typeof v !== 'string') return null; const t = v.trim(); return t.length >= min && t.length <= max ? t : null; };
const optText = (v, max) => (v === undefined || v === null || v === '' ? { ok: true, value: null } : typeof v === 'string' && v.trim().length <= max ? { ok: true, value: v.trim() } : { ok: false });
const phoneOk = (s) => /^[0-9+()\-. ]{6,30}$/.test(s);
const number = (id) => `LC-${String(id).padStart(4, '0')}`;
const idFromNumber = (q) => { const m = /^(?:lc-?)?0*(\d{1,9})$/i.exec(String(q).trim()); return m ? Number(m[1]) : null; };
const nowIso = () => new Date().toISOString();

// ---- reading: the two tiers
const BASE = `FROM employees e
  LEFT JOIN users u ON u.user_id = e.user_id
  LEFT JOIN employee_assignments a ON a.employee_id = e.employee_id AND a.end_date IS NULL AND a.voided_at IS NULL`;
const ROSTER_COLS = `e.employee_id, e.full_name, e.full_name_km, e.position, e.department, e.status, a.cinema_id AS cinema_id,
  CASE WHEN u.user_id IS NULL THEN 0 ELSE 1 END AS has_account`;
const PRIVATE_COLS = `${ROSTER_COLS}, e.user_id, e.employment_type, e.hire_date, e.end_date, e.phone, e.emergency_name, e.emergency_phone, e.created_at,
  a.assignment_id, a.start_date AS assignment_start, u.username AS account_username, u.role AS account_role, u.status AS account_status, u.cinema_id AS account_cinema_id`;
// the same three "needs attention" conditions, once in SQL (filter) and once in shape() (badges); a test keeps them equal
const ATTENTION_SQL = `((e.status = 'ENDED' AND u.status = 'ACTIVE')
  OR (e.status <> 'ENDED' AND u.status IS NOT NULL AND u.status <> 'ACTIVE')
  OR (e.status <> 'ENDED' AND u.role IN ('POS_STAFF','MANAGER') AND u.cinema_id IS NOT NULL AND (a.cinema_id IS NULL OR a.cinema_id <> u.cinema_id)))`;

function warningsOf(r) {
  const out = [];
  if (r.user_id == null) return out;
  if (r.status === 'ENDED' && r.account_status === 'ACTIVE') out.push({ code: 'ACCOUNT_STILL_ACTIVE' });
  if (r.status !== 'ENDED' && r.account_status && r.account_status !== 'ACTIVE') out.push({ code: 'ACCOUNT_NOT_ACTIVE', accountStatus: r.account_status });
  if (r.status !== 'ENDED' && ['POS_STAFF', 'MANAGER'].includes(r.account_role) && r.account_cinema_id != null && (r.cinema_id == null || Number(r.cinema_id) !== Number(r.account_cinema_id)))
    out.push({ code: 'ACCOUNT_BRANCH_DIFFERS', accountCinemaId: Number(r.account_cinema_id), assignmentCinemaId: r.cinema_id == null ? null : Number(r.cinema_id) });
  return out;
}

function shape(r, priv, names) {
  const branchOf = (id) => (id == null ? null : { cinemaId: Number(id), name: (names.get(Number(id)) || {}).name || `Cinema ${id}`, nameKm: (names.get(Number(id)) || {}).nameKm || null });
  const base = {
    id: Number(r.employee_id), number: number(r.employee_id), fullName: r.full_name, fullNameKm: r.full_name_km || null, position: r.position, department: r.department,
    status: r.status, branch: branchOf(r.cinema_id), headOffice: r.status !== 'ENDED' && r.cinema_id == null, hasAccount: Number(r.has_account) === 1,
  };
  if (!priv) return base;
  return {
    ...base, userId: r.user_id == null ? null : Number(r.user_id), employmentType: r.employment_type, hireDate: r.hire_date, endDate: r.end_date || null,
    phone: r.phone || null, emergencyName: r.emergency_name || null, emergencyPhone: r.emergency_phone || null, createdAt: r.created_at,
    assignmentId: r.assignment_id == null ? null : Number(r.assignment_id), assignmentStart: r.assignment_start || null,
    account: r.user_id == null ? null : { username: r.account_username, role: r.account_role, status: r.account_status, cinemaId: r.account_cinema_id == null ? null : Number(r.account_cinema_id) },
    warnings: warningsOf(r),
  };
}

// WHERE for who is asking. A branch manager: their cinema, not ended. A head manager: any cinema, never head office, not ended. HR/SUPERADMIN: all.
function scopeWhere(req) {
  if (isPrivate(req)) return { w: [], p: [] };
  if (req.scope.cinemaId !== null) return { w: ['a.cinema_id = ?', "e.status <> 'ENDED'"], p: [req.scope.cinemaId] };
  return { w: ['a.cinema_id IS NOT NULL', "e.status <> 'ENDED'"], p: [] };
}

const router = asyncRouter(express.Router());
const like = (q) => `%${String(q).toLowerCase().replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

router.get('/meta', ...reads, wrap(async (req, res) => {
  const names = await branchesByCinema(getDb());
  let branches = [...names.entries()].map(([id, b]) => ({ cinemaId: Number(id), name: b.name, nameKm: b.nameKm || null, status: b.status }));
  if (!isPrivate(req) && req.scope.cinemaId !== null) branches = branches.filter((b) => b.cinemaId === req.scope.cinemaId);
  res.set('Cache-Control', 'no-store').json({ departments: DEPARTMENTS, employmentTypes: TYPES, statuses: STATUSES, branches, today: today(), canEdit: isPrivate(req), canSeePrivate: isPrivate(req) });
}));

router.get('/employees', ...reads, wrap(async (req, res) => {
  const priv = isPrivate(req);
  const sc = scopeWhere(req);
  const w = [...sc.w], p = [...sc.p];
  const q = req.query;
  if (q.cinemaId !== undefined && q.cinemaId !== '') {
    if (q.cinemaId === 'head') { if (!priv) return res.status(403).json({ error: 'Not allowed for your role.', code: 'OUT_OF_SCOPE' }); w.push("a.cinema_id IS NULL AND e.status <> 'ENDED'"); }
    else {
      const c = toId(q.cinemaId);
      if (!c) return res.status(400).json({ error: 'cinemaId must be a cinema id', code: 'BAD_INPUT' });
      if (!priv && req.scope.cinemaId !== null && c !== req.scope.cinemaId) return res.status(403).json({ error: 'Not allowed for your role.', code: 'OUT_OF_SCOPE' });
      if (priv || req.scope.cinemaId === null) { w.push('a.cinema_id = ?'); p.push(c); }
    }
  }
  if (q.status !== undefined && q.status !== '') {
    if (!STATUSES.includes(q.status)) return res.status(400).json({ error: 'Unknown status', code: 'BAD_INPUT' });
    w.push('e.status = ?'); p.push(q.status);
  }
  if (q.department !== undefined && q.department !== '') {
    if (!DEPARTMENTS.includes(q.department)) return res.status(400).json({ error: 'Unknown department', code: 'BAD_INPUT' });
    w.push('e.department = ?'); p.push(q.department);
  }
  if (q.account === 'linked') w.push('e.user_id IS NOT NULL'); else if (q.account === 'none') w.push('e.user_id IS NULL');
  if (priv && q.attention === '1') w.push(ATTENTION_SQL);
  if (q.q !== undefined && String(q.q).trim()) {
    const term = String(q.q).trim().slice(0, 60), id = idFromNumber(term);
    w.push(`(LOWER(e.full_name) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(e.full_name_km, '')) LIKE ? ESCAPE '\\'${id ? ' OR e.employee_id = ?' : ''})`);
    p.push(like(term), like(term)); if (id) p.push(id);
  }
  const page = Math.max(1, Number.parseInt(q.page, 10) || 1);
  const where = w.length ? ` WHERE ${w.join(' AND ')}` : '';
  const db = getDb();
  const [rows, total, names] = await Promise.all([
    db.prepare(`SELECT ${priv ? PRIVATE_COLS : ROSTER_COLS} ${BASE}${where} ORDER BY e.full_name, e.employee_id LIMIT ${PAGE} OFFSET ${(page - 1) * PAGE}`).all(...p),
    db.prepare(`SELECT COUNT(*) AS n ${BASE}${where}`).get(...p),
    branchesByCinema(db),
  ]);
  res.set('Cache-Control', 'no-store').json({ employees: rows.map((r) => shape(r, priv, names)), total: Number(total.n), page, pageSize: PAGE });
}));

router.get('/employees/link-candidates', ...hrReads, wrap(async (req, res) => {
  const roles = req.userRole === ROLES.SUPERADMIN ? [...LINKABLE_BY_HR, ROLES.HR, ROLES.SUPERADMIN] : LINKABLE_BY_HR;
  const w = [`u.role IN (${roles.map(() => '?').join(',')})`, "u.status <> 'DEACTIVATED'", 'NOT EXISTS (SELECT 1 FROM employees e WHERE e.user_id = u.user_id)'];
  const p = [...roles];
  const term = String(req.query.q || '').trim().slice(0, 60);
  if (term) { w.push("(LOWER(u.username) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(u.full_name, '')) LIKE ? ESCAPE '\\')"); p.push(like(term), like(term)); }
  const rows = await getDb().prepare(`SELECT u.user_id, u.username, u.full_name, u.role, u.status FROM users u WHERE ${w.join(' AND ')} ORDER BY u.username LIMIT 20`).all(...p);
  res.set('Cache-Control', 'no-store').json({ accounts: rows.map((r) => ({ userId: Number(r.user_id), username: r.username, fullName: r.full_name || '', role: r.role, status: r.status })) });
}));

async function readOne(req, id) {
  const priv = isPrivate(req);
  const sc = scopeWhere(req);
  const db = getDb();
  const [row, names] = await Promise.all([
    db.prepare(`SELECT ${priv ? PRIVATE_COLS : ROSTER_COLS} ${BASE} WHERE e.employee_id = ?${sc.w.length ? ` AND ${sc.w.join(' AND ')}` : ''}`).get(id, ...sc.p),
    branchesByCinema(db),
  ]);
  return row ? shape(row, priv, names) : null;
}

router.get('/employees/:id', ...reads, wrap(async (req, res) => {
  const id = toId(req.params.id);
  const one = id && (await readOne(req, id));
  if (!one) return res.status(404).json({ error: 'Employee not found', code: 'NOT_FOUND' }); // out of scope looks the same as missing
  if (isPrivate(req)) auditUser(getDb(), req.user.id, 'HR_PRIVATE_VIEWED', 'employee', id, {}, 'INFO', req.ip).catch(() => {});
  res.set('Cache-Control', 'no-store').json({ employee: one });
}));

// ---- writing
async function loadEmployee(db, id) {
  const e = id && (await db.prepare('SELECT employee_id, user_id, status, hire_date FROM employees WHERE employee_id = ?').get(id));
  if (!e) fail(404, 'NOT_FOUND', 'Employee not found');
  return e;
}
const currentAssignment = (db, employeeId) => db.prepare('SELECT assignment_id, cinema_id, start_date, created_at FROM employee_assignments WHERE employee_id = ? AND end_date IS NULL AND voided_at IS NULL').get(employeeId);
// An HR officer never changes the record linked to their own account (a Superadmin does that for HR staff).
const notOwnRecord = (req, emp) => { if (req.userRole === ROLES.HR && emp.user_id != null && Number(emp.user_id) === req.user.id) fail(409, 'SELF_RECORD', 'You cannot change the employee record linked to your own account. Ask a Superadmin.'); };
const notEnded = (emp) => { if (emp.status === 'ENDED') fail(409, 'ALREADY_ENDED', 'This employment has ended. An ended employment is final; a rehire is a new record.'); };

// HR-2: shifts that would be left behind. Run INSIDE the transaction, after the person is locked. Nothing is cancelled unless the caller said so
// explicitly (cancelFutureShifts: true); otherwise the answer is 409 HAS_FUTURE_SHIFTS with the count, and the whole change is rolled back.
async function futureShifts(db, req, employeeId, { available, cinemaId, fromDay, reason, attendance }) {
  if (!available) return 0;
  await shiftHook.lockEmployee(db, employeeId);
  const rows = await shiftHook.pendingShifts(db, { employeeId, cinemaId, fromDay, attendance });
  if (!rows.length) return 0;
  if (!req.body || req.body.cancelFutureShifts !== true)
    fail(409, 'HAS_FUTURE_SHIFTS', 'This person still has planned shifts that this change would leave behind. Confirm to cancel them.', { count: rows.length, shifts: rows.slice(0, 10).map(shiftHook.brief) });
  return shiftHook.cancelShifts(db, rows, { actorId: req.user.id, reason, ip: req.ip, employeeId });
}

async function checkCinema(db, raw) {
  if (raw === null) return null; // head office
  const id = toId(raw);
  if (!id || !(await db.prepare('SELECT cinema_id FROM cinemas WHERE cinema_id = ?').get(id))) fail(400, 'BRANCH_NOT_FOUND', 'Choose an existing branch, or head office.');
  return id;
}

// Who may be linked, and the account is only READ here.
async function linkable(db, req, userId) {
  const u = await db.prepare('SELECT user_id, role, status FROM users WHERE user_id = ?').get(userId);
  if (!u) fail(404, 'ACCOUNT_NOT_FOUND', 'Account not found');
  const isSuper = req.userRole === ROLES.SUPERADMIN;
  if (Number(u.user_id) === req.user.id && !isSuper) fail(409, 'SELF_RECORD', 'You cannot link your own account.');
  if (u.status === 'DEACTIVATED') fail(409, 'ACCOUNT_NOT_LINKABLE', 'A deactivated account cannot be linked.');
  if (![...LINKABLE_BY_HR, ROLES.HR, ROLES.SUPERADMIN].includes(u.role)) fail(409, 'ACCOUNT_NOT_LINKABLE', 'Only a staff account can be linked.');
  if ([ROLES.HR, ROLES.SUPERADMIN].includes(u.role) && !isSuper) fail(403, 'ACCOUNT_NEEDS_SUPERADMIN', 'Only a Superadmin can link an HR or Superadmin account.');
  if (await db.prepare('SELECT employee_id FROM employees WHERE user_id = ?').get(userId)) fail(409, 'ACCOUNT_ALREADY_LINKED', 'This account is already linked to an employee.');
  return u;
}

function profileFields(body, { creating }) {
  const out = {}; const bad = (m) => fail(400, 'BAD_INPUT', m);
  const b = body || {};
  if (creating || b.fullName !== undefined) { out.full_name = text(b.fullName, 2, 120); if (!out.full_name) bad('Full name must be 2 to 120 characters.'); }
  if (b.fullNameKm !== undefined) { const t = optText(b.fullNameKm, 120); if (!t.ok) bad('Khmer name is too long.'); out.full_name_km = t.value; }
  if (creating || b.position !== undefined) { out.position = text(b.position, 2, 80); if (!out.position) bad('Position must be 2 to 80 characters.'); }
  if (creating || b.department !== undefined) { if (!DEPARTMENTS.includes(b.department)) bad('Choose a department.'); out.department = b.department; }
  if (b.employmentType !== undefined || creating) { const t = b.employmentType === undefined ? 'FULL_TIME' : b.employmentType; if (!TYPES.includes(t)) bad('Choose an employment type.'); out.employment_type = t; }
  for (const [key, col, max, phone] of [['phone', 'phone', 30, true], ['emergencyName', 'emergency_name', 120, false], ['emergencyPhone', 'emergency_phone', 30, true]]) {
    if (b[key] === undefined) continue;
    const t = optText(b[key], max);
    if (!t.ok || (phone && t.value && !phoneOk(t.value))) bad(phone ? 'A phone number uses digits, spaces, + ( ) - . (6 to 30 characters).' : 'The emergency contact name is too long.');
    out[col] = t.value;
  }
  return out;
}

router.post('/employees', ...writes, wrap(async (req, res) => {
  const b = req.body || {};
  const f = profileFields(b, { creating: true });
  if (!realDay(b.hireDate) || b.hireDate < '2000-01-01') fail(400, 'BAD_INPUT', 'Hire date must be a real day, YYYY-MM-DD.');
  if (b.hireDate > today()) fail(400, 'BAD_INPUT', 'The hire date cannot be in the future.');
  if (b.cinemaId === undefined) fail(400, 'BAD_INPUT', 'Choose a branch, or head office (cinemaId: null).');
  const db = getDb();
  const cinemaId = await checkCinema(db, b.cinemaId);
  const userId = b.userId === undefined || b.userId === null ? null : toId(b.userId);
  if (b.userId !== undefined && b.userId !== null && !userId) fail(400, 'BAD_INPUT', 'userId must be an account id.');
  const id = await db.transaction(async () => {
    if (userId) await linkable(db, req, userId);
    const cols = ['user_id', 'hire_date', 'created_by', 'created_at', ...Object.keys(f)];
    const info = await db.prepare(`INSERT INTO employees (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`).run(userId, b.hireDate, req.user.id, nowIso(), ...Object.values(f));
    const employeeId = Number(info.lastInsertRowid);
    await db.prepare('INSERT INTO employee_assignments (employee_id, cinema_id, start_date, reason, created_by, created_at) VALUES (?,?,?,?,?,?)').run(employeeId, cinemaId, b.hireDate, 'Hired', req.user.id, nowIso());
    await auditUser(db, req.user.id, 'HR_EMPLOYEE_CREATED', 'employee', employeeId, { number: number(employeeId), cinemaId, department: f.department, linkedUserId: userId }, 'INFO', req.ip);
    if (userId) await auditUser(db, req.user.id, 'HR_ACCOUNT_LINKED', 'user', userId, { employeeId, number: number(employeeId) }, 'INFO', req.ip);
    return employeeId;
  })();
  res.status(201).json({ ok: true, id, number: number(id) });
}));

router.put('/employees/:id', ...writes, wrap(async (req, res) => {
  const id = toId(req.params.id); const db = getDb();
  const emp = await loadEmployee(db, id);
  notOwnRecord(req, emp); notEnded(emp);
  const f = profileFields(req.body, { creating: false });
  const keys = Object.keys(f);
  if (!keys.length) fail(400, 'BAD_INPUT', 'Nothing to change.');
  await db.transaction(async () => {
    await db.prepare(`UPDATE employees SET ${keys.map((k) => `${k} = ?`).join(', ')}, updated_by = ?, updated_at = ? WHERE employee_id = ?`).run(...Object.values(f), req.user.id, nowIso(), id);
    await auditUser(db, req.user.id, 'HR_EMPLOYEE_UPDATED', 'employee', id, { fields: keys }, 'INFO', req.ip); // names only, never a phone number
  })();
  res.json({ ok: true });
}));

router.post('/employees/:id/status', ...writes, wrap(async (req, res) => {
  const id = toId(req.params.id); const db = getDb();
  const status = req.body && req.body.status;
  if (status === 'ENDED') fail(409, 'USE_END', 'Use "End employment" to end an employment.');
  if (!['ACTIVE', 'ON_LEAVE'].includes(status)) fail(400, 'BAD_INPUT', 'status must be ACTIVE or ON_LEAVE.');
  const emp = await loadEmployee(db, id);
  notOwnRecord(req, emp); notEnded(emp);
  if (emp.status === status) return res.json({ ok: true, unchanged: true });
  await db.transaction(async () => {
    await db.prepare('UPDATE employees SET status = ?, updated_by = ?, updated_at = ? WHERE employee_id = ?').run(status, req.user.id, nowIso(), id);
    await auditUser(db, req.user.id, 'HR_EMPLOYEE_STATUS_CHANGED', 'employee', id, { from: emp.status, to: status }, 'INFO', req.ip);
  })();
  res.json({ ok: true });
}));

router.post('/employees/:id/end', ...writes, wrap(async (req, res) => {
  const id = toId(req.params.id); const db = getDb(); const b = req.body || {};
  if (!realDay(b.endDate)) fail(400, 'BAD_INPUT', 'End date must be a real day, YYYY-MM-DD.');
  const reason = text(b.reason, 3, 300); if (!reason) fail(400, 'BAD_INPUT', 'Give a reason of 3 to 300 characters.');
  const emp = await loadEmployee(db, id);
  notOwnRecord(req, emp); notEnded(emp);
  const cur = await currentAssignment(db, id);
  if (b.endDate > today()) fail(400, 'BAD_INPUT', 'The end date cannot be in the future.');
  if (b.endDate < emp.hire_date || (cur && b.endDate < cur.start_date)) fail(400, 'BAD_INPUT', 'The end date cannot be before the hire date or the current assignment start.');
  const account = emp.user_id == null ? null : await db.prepare('SELECT status FROM users WHERE user_id = ?').get(emp.user_id);
  const shiftsOn = await shiftHook.shiftsAvailable(db);
  const attOn = shiftsOn && await attendanceHook.attendanceAvailable(db);
  const cardsOn = await cardHook.cardsAvailable(db);
  let cancelledShifts = 0;
  await db.transaction(async () => {
    if (attOn) { // HR-3: someone who is clocked in is checked out first (a correction if they left unrecorded); the person is locked, then looked at
      await shiftHook.lockEmployee(db, id);
      const open = await attendanceHook.openRecord(db, id);
      if (open) fail(409, 'OPEN_ATTENDANCE', 'This person is still checked in. Check them out (or correct the record) before ending the employment.', { open: { shiftId: Number(open.shift_id), clockIn: open.clock_in_at } });
    }
    cancelledShifts = await futureShifts(db, req, id, { available: shiftsOn, fromDay: addDays(b.endDate, 1), reason: 'Employment ended', attendance: attOn });
    if (cur) await db.prepare('UPDATE employee_assignments SET end_date = ?, closed_by = ?, closed_at = ? WHERE assignment_id = ?').run(b.endDate, req.user.id, nowIso(), cur.assignment_id);
    const heldCard = cardsOn ? await cardHook.issuedCard(db, id) : null; // HR-4a: the trigger revokes it in the statement below; this only writes the audit row (never the token)
    await db.prepare("UPDATE employees SET status = 'ENDED', end_date = ?, updated_by = ?, updated_at = ? WHERE employee_id = ?").run(b.endDate, req.user.id, nowIso(), id);
    if (heldCard) await auditUser(db, req.user.id, 'HR_CARD_REVOKED', 'employee', id, { cardId: Number(heldCard.card_id), kind: 'EMPLOYMENT_ENDED' }, 'WARN', req.ip);
    await auditUser(db, req.user.id, 'HR_EMPLOYEE_ENDED', 'employee', id, { endDate: b.endDate, reason, accountStillActive: !!(account && account.status === 'ACTIVE'), ...(cancelledShifts ? { cancelledShifts } : {}) }, 'WARN', req.ip);
  })();
  res.json({ ok: true, accountStillActive: !!(account && account.status === 'ACTIVE'), cancelledShifts });
  // LotusBot, same key as the bell item (hr-account-open:<id>); branch name only, never the person. Never awaited, never able to fail this request.
  if (account && account.status === 'ACTIVE' && telegram.status().configured) telegram.after(async () => {
    const c = cur && cur.cinema_id != null ? await db.prepare('SELECT name FROM cinemas WHERE cinema_id = ?').get(Number(cur.cinema_id)) : null;
    const m = telegram.text.hrAccountOpen({ id, branch: c && c.name });
    await telegram.alert(m.key, m.text);
  });
}));

router.post('/employees/:id/assignments', ...writes, wrap(async (req, res) => {
  const id = toId(req.params.id); const db = getDb(); const b = req.body || {};
  if (b.cinemaId === undefined) fail(400, 'BAD_INPUT', 'Choose a branch, or head office (cinemaId: null).');
  const reason = text(b.reason, 3, 300); if (!reason) fail(400, 'BAD_INPUT', 'Give a reason of 3 to 300 characters.');
  const effective = b.effectiveDate === undefined ? today() : b.effectiveDate;
  if (!realDay(effective)) fail(400, 'BAD_INPUT', 'The effective date must be a real day, YYYY-MM-DD.');
  const emp = await loadEmployee(db, id);
  notOwnRecord(req, emp); notEnded(emp);
  const cinemaId = await checkCinema(db, b.cinemaId);
  const cur = await currentAssignment(db, id);
  if (!cur) fail(409, 'NO_CURRENT_ASSIGNMENT', 'This employee has no current assignment.');
  if (effective > today()) fail(400, 'BAD_INPUT', 'The effective date cannot be in the future.');
  if (effective <= cur.start_date) fail(409, 'SAME_DAY_TRANSFER', effective === cur.start_date
    ? 'The current assignment started that day. To fix a wrong branch, use "Correct current assignment".' : 'The effective date must be after the current assignment started.');
  if ((cur.cinema_id == null ? null : Number(cur.cinema_id)) === cinemaId) fail(400, 'SAME_BRANCH', 'The employee is already assigned there.');
  const shiftsOn = await shiftHook.shiftsAvailable(db);
  const attOn = shiftsOn && await attendanceHook.attendanceAvailable(db);
  let cancelledShifts = 0;
  const newId = await db.transaction(async () => {
    cancelledShifts = await futureShifts(db, req, id, { available: shiftsOn, cinemaId: cur.cinema_id == null ? null : Number(cur.cinema_id), fromDay: effective, reason: 'Employee transferred', attendance: attOn });
    await db.prepare('UPDATE employee_assignments SET end_date = ?, closed_by = ?, closed_at = ? WHERE assignment_id = ?').run(addDays(effective, -1), req.user.id, nowIso(), cur.assignment_id);
    const info = await db.prepare('INSERT INTO employee_assignments (employee_id, cinema_id, start_date, reason, created_by, created_at) VALUES (?,?,?,?,?,?)').run(id, cinemaId, effective, reason, req.user.id, nowIso());
    await auditUser(db, req.user.id, 'HR_TRANSFERRED', 'employee', id, { fromCinemaId: cur.cinema_id == null ? null : Number(cur.cinema_id), toCinemaId: cinemaId, effectiveDate: effective, reason, ...(cancelledShifts ? { cancelledShifts } : {}) }, 'INFO', req.ip);
    return Number(info.lastInsertRowid);
  })();
  res.status(201).json({ ok: true, assignmentId: newId, cancelledShifts });
}));

// Same-day correction: the CURRENT assignment was entered with the wrong branch. The wrong row is voided (kept, marked, with who and why),
// its replacement keeps the same start date, so the previous assignment still ends the day before and nothing overlaps.
router.post('/employees/:id/assignments/correct', ...writes, wrap(async (req, res) => {
  const id = toId(req.params.id); const db = getDb(); const b = req.body || {};
  if (b.cinemaId === undefined) fail(400, 'BAD_INPUT', 'Choose a branch, or head office (cinemaId: null).');
  const reason = text(b.reason, 10, 300); if (!reason) fail(400, 'BAD_INPUT', 'Say what was wrong, 10 to 300 characters.');
  const emp = await loadEmployee(db, id);
  notOwnRecord(req, emp); notEnded(emp);
  const cinemaId = await checkCinema(db, b.cinemaId);
  const cur = await currentAssignment(db, id);
  if (!cur) fail(409, 'NO_CURRENT_ASSIGNMENT', 'This employee has no current assignment.');
  if ((cur.cinema_id == null ? null : Number(cur.cinema_id)) === cinemaId) fail(400, 'SAME_BRANCH', 'That is the branch already recorded.');
  const enteredDay = shopDay(new Date(Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(cur.created_at) ? cur.created_at : `${String(cur.created_at).replace(' ', 'T')}Z`)));
  if (req.userRole !== ROLES.SUPERADMIN && enteredDay !== today()) fail(409, 'CORRECTION_WINDOW', 'An HR officer can correct an assignment only on the day it was entered. Use a transfer, or ask a Superadmin.');
  const shiftsOn = await shiftHook.shiftsAvailable(db);
  const attOn = shiftsOn && await attendanceHook.attendanceAvailable(db);
  let cancelledShifts = 0;
  const newId = await db.transaction(async () => {
    cancelledShifts = await futureShifts(db, req, id, { available: shiftsOn, cinemaId: cur.cinema_id == null ? null : Number(cur.cinema_id), fromDay: cur.start_date, reason: 'Assignment corrected', attendance: attOn });
    await db.prepare('UPDATE employee_assignments SET voided_by = ?, voided_at = ?, void_reason = ? WHERE assignment_id = ?').run(req.user.id, nowIso(), reason, cur.assignment_id);
    const info = await db.prepare('INSERT INTO employee_assignments (employee_id, cinema_id, start_date, reason, created_by, created_at, corrects_assignment_id) VALUES (?,?,?,?,?,?,?)')
      .run(id, cinemaId, cur.start_date, `Correction: ${reason}`.slice(0, 300), req.user.id, nowIso(), cur.assignment_id);
    await auditUser(db, req.user.id, 'HR_ASSIGNMENT_CORRECTED', 'employee', id, { voidedAssignmentId: Number(cur.assignment_id), fromCinemaId: cur.cinema_id == null ? null : Number(cur.cinema_id), toCinemaId: cinemaId, startDate: cur.start_date, reason, ...(cancelledShifts ? { cancelledShifts } : {}) }, 'WARN', req.ip);
    return Number(info.lastInsertRowid);
  })();
  res.status(201).json({ ok: true, assignmentId: newId, cancelledShifts });
}));

router.get('/employees/:id/assignments', ...hrReads, wrap(async (req, res) => {
  const id = toId(req.params.id); const db = getDb();
  await loadEmployee(db, id);
  const [rows, names] = await Promise.all([
    db.prepare(`SELECT a.assignment_id, a.cinema_id, a.start_date, a.end_date, a.reason, a.created_at, a.voided_at, a.void_reason, a.corrects_assignment_id,
        cu.username AS created_by, vu.username AS voided_by
      FROM employee_assignments a LEFT JOIN users cu ON cu.user_id = a.created_by LEFT JOIN users vu ON vu.user_id = a.voided_by
      WHERE a.employee_id = ? ORDER BY a.assignment_id`).all(id),
    branchesByCinema(db),
  ]);
  const branchOf = (c) => (c == null ? null : { cinemaId: Number(c), name: (names.get(Number(c)) || {}).name || `Cinema ${c}` });
  res.set('Cache-Control', 'no-store').json({ assignments: rows.map((r) => ({
    id: Number(r.assignment_id), branch: branchOf(r.cinema_id), headOffice: r.cinema_id == null, startDate: r.start_date, endDate: r.end_date || null, reason: r.reason,
    createdBy: r.created_by || null, createdAt: r.created_at, correctsId: r.corrects_assignment_id == null ? null : Number(r.corrects_assignment_id),
    voided: r.voided_at ? { at: r.voided_at, by: r.voided_by || null, reason: r.void_reason } : null,
  })) });
}));

router.post('/employees/:id/account-link', ...writes, wrap(async (req, res) => {
  const id = toId(req.params.id); const db = getDb();
  const userId = toId(req.body && req.body.userId);
  if (!userId) fail(400, 'BAD_INPUT', 'userId must be an account id.');
  const emp = await loadEmployee(db, id);
  notOwnRecord(req, emp); notEnded(emp);
  if (emp.user_id != null) fail(409, 'EMPLOYEE_ALREADY_LINKED', 'This employee already has an account. Unlink it first.');
  await db.transaction(async () => {
    await linkable(db, req, userId);
    await db.prepare('UPDATE employees SET user_id = ?, updated_by = ?, updated_at = ? WHERE employee_id = ?').run(userId, req.user.id, nowIso(), id); // the only write: not one column of users changes
    await auditUser(db, req.user.id, 'HR_ACCOUNT_LINKED', 'employee', id, { userId }, 'INFO', req.ip);
    await auditUser(db, req.user.id, 'HR_ACCOUNT_LINKED', 'user', userId, { employeeId: id, number: number(id) }, 'INFO', req.ip); // shows in the account's own history
  })();
  res.json({ ok: true });
}));

router.post('/employees/:id/account-unlink', ...writes, wrap(async (req, res) => {
  const id = toId(req.params.id); const db = getDb();
  const emp = await loadEmployee(db, id);
  notOwnRecord(req, emp); notEnded(emp);
  if (emp.user_id == null) fail(409, 'NOT_LINKED', 'This employee has no linked account.');
  const u = await db.prepare('SELECT role FROM users WHERE user_id = ?').get(emp.user_id);
  if (u && [ROLES.HR, ROLES.SUPERADMIN].includes(u.role) && req.userRole !== ROLES.SUPERADMIN) fail(403, 'ACCOUNT_NEEDS_SUPERADMIN', 'Only a Superadmin can unlink an HR or Superadmin account.');
  await db.transaction(async () => {
    await db.prepare('UPDATE employees SET user_id = NULL, updated_by = ?, updated_at = ? WHERE employee_id = ?').run(req.user.id, nowIso(), id);
    await auditUser(db, req.user.id, 'HR_ACCOUNT_UNLINKED', 'employee', id, { userId: Number(emp.user_id) }, 'INFO', req.ip);
    await auditUser(db, req.user.id, 'HR_ACCOUNT_UNLINKED', 'user', Number(emp.user_id), { employeeId: id, number: number(id) }, 'INFO', req.ip);
  })();
  res.json({ ok: true });
}));

router.get('/employees/:id/history', ...hrReads, wrap(async (req, res) => {
  const id = toId(req.params.id); const db = getDb();
  await loadEmployee(db, id);
  const rows = await db.prepare(`SELECT a.action, a.severity, a.detail_json, a.created_at, u.username AS actor FROM audit_log a LEFT JOIN users u ON u.user_id = a.actor_id
    WHERE a.entity = 'employee' AND a.entity_id = ? ORDER BY a.audit_id DESC LIMIT 50`).all(id);
  res.set('Cache-Control', 'no-store').json({ events: rows.map((r) => { let detail = {}; try { detail = JSON.parse(r.detail_json || '{}'); } catch { /* keep {} */ } return { action: r.action, severity: r.severity, at: r.created_at, actor: r.actor || null, detail }; }) });
}));

module.exports = router;
module.exports.readLimit = readLimit; // shared with routes/hrShifts.js: one counter per user for all HR reads, one for all HR writes
module.exports.writeLimit = writeLimit;
module.exports.ATTENTION_SQL = ATTENTION_SQL;
module.exports.warningsOf = warningsOf;
module.exports.BASE = BASE; // the HR-5a overview counts "needs attention" with the very same FROM and WHERE as the employee list
module.exports.ATTENTION_SQL = ATTENTION_SQL;
