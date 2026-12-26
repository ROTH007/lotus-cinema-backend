// In-app notifications, DERIVED from rows that already exist (void requests, branch closure requests, the monitoring figures).
// Nothing is stored: no table, no write. Read state lives in the browser, per signed-in user and per event `key`.
//   GET /api/notifications   POS_STAFF, MANAGER, SUPERADMIN, HR   what needs this person's action, and what changed for them lately
//
// Who gets what (role, cinema and status are read from the users table on every request by `auth`; a cached answer is keyed by
// user + role + cinema, so a demotion or a move to another branch can never be served the old answer):
//   SUPERADMIN  closure requests waiting; void requests waiting (any cinema, never their own); system warnings; HR items (below, every branch)
//   MANAGER     void requests waiting in their own cinema (a head manager: all), never their own; the decision on their closure requests;
//               HR items for their own branch only, at the roster tier (see below)
//   HR          HR items only, every branch (HR-5b)
//   POS_STAFF   an approved refund they now hold to hand over (the requester, or whoever it was reassigned to);
//               their own request rejected, revoked, expired or withdrawn; "handed to another cashier"
//   others      refused
// HR items (HR-5b, all derived, nothing stored; each key is stable, so the browser's read mark and LotusBot's once-only alert use the same key):
//   action  HR_ACCOUNT_STILL_ACTIVE (employment ended, account active), HR_ACCOUNT_NOT_ACTIVE, HR_ACCOUNT_BRANCH_DIFFERS   HR, SUPERADMIN
//           HR_ATTENDANCE_INCOMPLETE (open record, the shift ended long ago: needs a correction)                         HR, SUPERADMIN, MANAGER (own branch)
//   info    HR_HIRED, HR_TRANSFERRED, HR_LEAVE_STARTED, HR_LEAVE_ENDED (last 7 days, from the audit trail), HR_ENDED (HR, SUPERADMIN only:
//           a manager's roster tier never shows ended staff)
//   Only the employee NUMBER and branch names: never a name, phone, reason, note or photo. Authorization never reads these tables.
// The answer carries ids, receipt numbers, branch names and status codes only: no reason, note, amount, e-mail or customer data.
// The wording (English and Khmer) is the screen's job.
const express = require('express');
const { getDb } = require('../db');
const { auth } = require('../config/auth');
const { ROLES } = require('../config/roles');
const { asyncRouter } = require('../utils/asyncHandler');
const { rateLimit } = require('../utils/rateLimit');
const { isMissingTable, isMissingColumn } = require('../utils/dbErrors');
const { shopNow } = require('../utils/shopTime');
const { branchesByCinema } = require('../utils/showtimeBranch');
const W = require('../hr/workforceStats');
const hr = require('./hr');

const CACHE_MS = 15_000;
const CACHE_MAX = 500;
const INFO_DAYS = 7;
const PER_SOURCE = 21; // one more than shown, to know there is more
const SHOWN = 20;
const EVENTS_MAX = 200; // newest HR audit rows read per answer; 7 days of HR changes is far fewer, and `truncated` says when it is not

// SQLite gives 'YYYY-MM-DD HH:MM:SS' (UTC), Postgres a Date, the void tables an ISO string: one ISO string out.
function iso(v) {
  if (v == null || v === '') return null;
  const d = v instanceof Date ? v : new Date(/[zZ]|[+-]\d\d:?\d\d$/.test(String(v)) ? String(v) : String(v).replace(' ', 'T') + 'Z');
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

module.exports = function createNotificationsRouter({ systemWarnings = async () => [], now = () => Date.now() } = {}) {
  const router = asyncRouter(express.Router());
  const limit = rateLimit({ max: 30, windowMs: 60_000, key: (req) => `notif:${req.user && req.user.id}`, message: 'Too many requests. Wait a moment.' });
  const cache = new Map(); // `${userId}|${role}|${cinemaId}` -> { at, value }
  const inflight = new Map();

  // a source whose table is not there yet (not migrated, or the SQLite demo) is skipped and reported, never a 500
  async function source(name, unavailable, fn) {
    try { return await fn(); } catch (e) {
      if (isMissingTable(e) || isMissingColumn(e)) { if (!unavailable.includes(name)) unavailable.push(name); return []; }
      throw e;
    }
  }

  // HR-5b. A table that is not there yet (HR not migrated) is skipped and named in `unavailable`, never a 500 and never a fake "nothing".
  async function hrItems(me, t, { items, unavailable, take, recent, markTruncated }) {
    const db = getDb();
    const mgr = me.role === ROLES.MANAGER, wide = !mgr; // HR and Superadmin: every branch, private tier; manager: roster tier
    const inScope = (cin) => (wide ? true : me.cinemaId != null ? cin === me.cinemaId : cin != null); // a head manager: every branch, never head office
    const stamp = shopNow(new Date(t));
    const no = (id) => `LC-${String(id).padStart(4, '0')}`;
    const hrSource = (fn) => source('hr', unavailable, fn);

    // three bounded reads at once (a table that is not there yet is skipped and named once in `unavailable`: never a 500, never a fake "nothing")
    const [accounts, inc, ev] = await Promise.all([
      // account warnings: the very same three conditions as the employee list's "needs attention" filter (hr.ATTENTION_SQL / warningsOf)
      wide ? hrSource(() => db.prepare(
        `SELECT e.employee_id, e.user_id, e.status, e.end_date, u.status AS account_status, u.role AS account_role, u.cinema_id AS account_cinema_id, a.cinema_id AS cinema_id
           FROM employees e JOIN users u ON u.user_id = e.user_id
           LEFT JOIN employee_assignments a ON a.employee_id = e.employee_id AND a.end_date IS NULL AND a.voided_at IS NULL
          WHERE ${hr.ATTENTION_SQL} ORDER BY e.employee_id DESC LIMIT ${PER_SOURCE}`).all()) : [],
      // open attendance records that were never closed: they need a correction (the board's INCOMPLETE state)
      hrSource(() => W.incompleteRecords(db, { cinemaId: mgr ? me.cinemaId : null, now: stamp, limit: PER_SOURCE })),
      // what happened lately, from the audit trail: only the action, the employee id and the branch ids are read out of it (never the reason or any other field)
      hrSource(() => db.prepare(
        `SELECT au.audit_id, au.action, au.entity_id, au.detail_json, au.created_at,
                (SELECT x.cinema_id FROM employee_assignments x WHERE x.employee_id = au.entity_id AND x.voided_at IS NULL ORDER BY x.assignment_id DESC LIMIT 1) AS cinema_id
           FROM audit_log au WHERE au.entity = 'employee' AND au.action IN ('HR_EMPLOYEE_CREATED','HR_EMPLOYEE_ENDED','HR_TRANSFERRED','HR_EMPLOYEE_STATUS_CHANGED')
          ORDER BY au.audit_id DESC LIMIT ${EVENTS_MAX}`).all()),
    ]);
    if (!accounts.length && !inc.length && !ev.length) return;
    const names = await branchesByCinema(db).catch(() => new Map());
    const branch = (cin) => { const b = cin == null ? null : names.get(Number(cin)); return { branch: b ? b.name : cin == null ? null : `Cinema ${cin}`, branchKm: b && b.nameKm ? b.nameKm : null }; };

    for (const r of take(accounts)) {
      const id = Number(r.employee_id), p = { employeeId: id, employeeNo: no(id) };
      for (const w of hr.warningsOf(r)) {
        if (w.code === 'ACCOUNT_STILL_ACTIVE') items.push({ key: `hr-account-open:${id}`, type: 'HR_ACCOUNT_STILL_ACTIVE', kind: 'action', severity: 'warn', at: iso(`${r.end_date}T00:00:00Z`), params: p, section: me.role === ROLES.SUPERADMIN ? 'ACCESS' : 'HR_STAFF' });
        else if (w.code === 'ACCOUNT_NOT_ACTIVE') items.push({ key: `hr-account-inactive:${id}`, type: 'HR_ACCOUNT_NOT_ACTIVE', kind: 'action', severity: 'warn', at: new Date(t).toISOString(), params: { ...p, accountStatus: w.accountStatus }, section: 'HR_STAFF' });
        else if (w.code === 'ACCOUNT_BRANCH_DIFFERS') items.push({ key: `hr-account-branch:${id}`, type: 'HR_ACCOUNT_BRANCH_DIFFERS', kind: 'action', severity: 'warn', at: new Date(t).toISOString(), params: { ...p, ...branch(w.assignmentCinemaId), accountBranch: branch(w.accountCinemaId).branch }, section: 'HR_STAFF' });
      }
    }
    for (const r of take(inc)) if (inScope(r.cinemaId)) items.push({ key: `hr-incomplete:${r.shiftId}`, type: 'HR_ATTENDANCE_INCOMPLETE', kind: 'action', severity: 'warn', at: iso(`${r.date}T00:00:00Z`), params: { employeeId: r.employeeId, employeeNo: no(r.employeeId), shiftDate: r.date, ...branch(r.cinemaId) }, section: 'HR_STAFF' });

    if (ev.length >= EVENTS_MAX && recent(iso(ev[ev.length - 1].created_at))) markTruncated();
    const life = [];
    for (const r of ev) {
      const at = iso(r.created_at);
      if (!recent(at)) continue;
      let d = {}; try { d = JSON.parse(r.detail_json || '{}') || {}; } catch { d = {}; }
      const id = Number(r.entity_id), cin = r.cinema_id == null ? null : Number(r.cinema_id);
      const base = { key: `hr-life:${Number(r.audit_id)}`, kind: 'info', severity: 'info', at, section: 'HR_STAFF' };
      const p = { employeeId: id, employeeNo: no(id) };
      if (r.action === 'HR_EMPLOYEE_CREATED' && inScope(d.cinemaId == null ? null : Number(d.cinemaId))) life.push({ ...base, type: 'HR_HIRED', params: { ...p, ...branch(d.cinemaId) } });
      else if (r.action === 'HR_EMPLOYEE_ENDED' && wide) life.push({ ...base, type: 'HR_ENDED', params: { ...p, ...branch(cin) } }); // a manager's roster tier never shows ended staff
      else if (r.action === 'HR_TRANSFERRED') {
        const from = d.fromCinemaId == null ? null : Number(d.fromCinemaId), to = d.toCinemaId == null ? null : Number(d.toCinemaId);
        if (inScope(from) || inScope(to)) life.push({ ...base, type: 'HR_TRANSFERRED', params: { ...p, fromBranch: branch(from).branch, fromBranchKm: branch(from).branchKm, toBranch: branch(to).branch, toBranchKm: branch(to).branchKm } });
      } else if (r.action === 'HR_EMPLOYEE_STATUS_CHANGED' && inScope(cin) && (d.to === 'ON_LEAVE' || d.to === 'ACTIVE')) life.push({ ...base, type: d.to === 'ON_LEAVE' ? 'HR_LEAVE_STARTED' : 'HR_LEAVE_ENDED', params: { ...p, ...branch(cin) } });
    }
    for (const it of take(life)) items.push(it);
  }

  async function build(me, t) {
    const db = getDb();
    const items = [];
    const unavailable = [];
    const since = t - INFO_DAYS * 86400e3;
    const recent = (at) => at && Date.parse(at) >= since;
    let truncated = false;
    const take = (rows) => { if (rows.length >= PER_SOURCE) truncated = true; return rows.slice(0, SHOWN); };

    if (me.role === ROLES.POS_STAFF) {
      // only requests of THIS cinema: a cashier moved to another cinema is not told about the old one
      const rows = await source('void', unavailable, () => db.prepare(
        `SELECT r.request_id, r.cinema_id, r.requested_by, r.status, r.decided_at, r.closed_at, r.approval_expires_at, r.assigned_to, r.assigned_at, s.receipt_no
           FROM pos_void_requests r JOIN pos_sales s ON s.sale_id = r.sale_id
          WHERE (r.requested_by = ? OR r.assigned_to = ?) AND r.cinema_id = ?
          ORDER BY r.request_id DESC LIMIT ${PER_SOURCE}`).all(me.id, me.id, me.cinemaId));
      for (const r of take(rows)) {
        const id = Number(r.request_id);
        const holder = r.assigned_to == null ? Number(r.requested_by) : Number(r.assigned_to);
        const expires = iso(r.approval_expires_at);
        const live = r.status === 'APPROVED' && expires && Date.parse(expires) > t;
        const base = { params: { requestId: id, receiptNo: r.receipt_no }, section: 'POS_VOIDS' };
        if (live && holder === me.id) {
          items.push({ ...base, key: `void-refund:${id}:${iso(r.assigned_at) || iso(r.decided_at)}`, type: 'VOID_REFUND_READY', kind: 'action', severity: 'warn', at: iso(r.assigned_at) || iso(r.decided_at), params: { ...base.params, expiresAt: expires, reassigned: r.assigned_to != null && Number(r.requested_by) !== me.id } });
        } else if (live && Number(r.requested_by) === me.id) { // it was handed to someone else: nothing for this person to do
          items.push({ ...base, key: `void-away:${id}:${iso(r.assigned_at)}`, type: 'VOID_REASSIGNED_AWAY', kind: 'info', severity: 'info', at: iso(r.assigned_at) });
        } else if (Number(r.requested_by) === me.id) {
          const outcome = r.status === 'APPROVED' ? 'EXPIRED' : r.status; // an approval past its time is expired even before anyone touched it
          const at = outcome === 'REJECTED' ? iso(r.decided_at) : outcome === 'EXPIRED' && r.status === 'APPROVED' ? expires : iso(r.closed_at);
          if (['REJECTED', 'REVOKED', 'EXPIRED', 'WITHDRAWN'].includes(outcome) && recent(at))
            items.push({ ...base, key: `void-${outcome.toLowerCase()}:${id}`, type: 'VOID_DECIDED', kind: 'info', severity: outcome === 'REJECTED' ? 'warn' : 'info', at, params: { ...base.params, outcome } });
        }
      }
    }

    if (me.role === ROLES.MANAGER || me.role === ROLES.SUPERADMIN) {
      const w = ["r.status = 'PENDING'", 'r.requested_by <> ?'];
      const p = [me.id];
      if (me.cinemaId !== null) { w.push('r.cinema_id = ?'); p.push(me.cinemaId); }
      const rows = await source('void', unavailable, () => db.prepare(
        `SELECT r.request_id, r.cinema_id, r.created_at, s.receipt_no FROM pos_void_requests r JOIN pos_sales s ON s.sale_id = r.sale_id
          WHERE ${w.join(' AND ')} ORDER BY r.request_id DESC LIMIT ${PER_SOURCE}`).all(...p));
      for (const r of take(rows)) {
        const id = Number(r.request_id);
        items.push({ key: `void-pending:${id}`, type: 'VOID_REQUEST_PENDING', kind: 'action', severity: 'warn', at: iso(r.created_at), params: { requestId: id, receiptNo: r.receipt_no, cinemaId: Number(r.cinema_id) }, section: 'POS_VOIDS' });
      }
    }

    if (me.role === ROLES.SUPERADMIN) {
      const rows = await source('closure', unavailable, () => db.prepare(
        `SELECT r.request_id, r.action, r.created_at, b.name AS branch_name FROM branch_closure_requests r JOIN branches b ON b.branch_id = r.branch_id
          WHERE r.status = 'PENDING' AND r.requested_by <> ? ORDER BY r.request_id DESC LIMIT ${PER_SOURCE}`).all(me.id));
      for (const r of take(rows)) {
        const id = Number(r.request_id);
        items.push({ key: `closure-pending:${id}`, type: 'CLOSURE_REQUEST_PENDING', kind: 'action', severity: 'warn', at: iso(r.created_at), params: { requestId: id, branch: r.branch_name, action: r.action }, section: 'CLOSURES' });
      }
      for (const w of await systemWarnings()) items.push({ key: w.key, type: `SYSTEM_${w.code}`, kind: w.severity === 'info' ? 'info' : 'action', severity: w.severity, at: new Date(t).toISOString(), params: w.params, section: 'SYSTEM_STATUS' });
    }

    if (me.role === ROLES.MANAGER) {
      // the decision on a closure request this manager made, for a branch still in their scope
      const w = ['r.requested_by = ?', "r.status <> 'PENDING'"];
      const p = [me.id];
      if (me.cinemaId !== null) { w.push('b.cinema_id = ?'); p.push(me.cinemaId); }
      const rows = await source('closure', unavailable, () => db.prepare(
        `SELECT r.request_id, r.action, r.status, r.decided_at, b.name AS branch_name FROM branch_closure_requests r JOIN branches b ON b.branch_id = r.branch_id
          WHERE ${w.join(' AND ')} ORDER BY r.request_id DESC LIMIT ${PER_SOURCE}`).all(...p));
      for (const r of take(rows)) {
        const at = iso(r.decided_at);
        if (!recent(at)) continue;
        const id = Number(r.request_id);
        items.push({ key: `closure-${String(r.status).toLowerCase()}:${id}`, type: 'CLOSURE_DECIDED', kind: 'info', severity: r.status === 'REJECTED' ? 'warn' : 'info', at, params: { requestId: id, branch: r.branch_name, action: r.action, outcome: r.status }, section: 'MY_CLOSURES' });
      }
    }

    if (me.role === ROLES.HR || me.role === ROLES.SUPERADMIN || me.role === ROLES.MANAGER) await hrItems(me, t, { items, unavailable, take, recent, markTruncated: () => { truncated = true; } });

    // what needs action first (system warnings by severity), then newest first
    const rank = { critical: 0, warn: 1, info: 2 };
    items.sort((a, b) => (a.kind === b.kind ? 0 : a.kind === 'action' ? -1 : 1) || rank[a.severity] - rank[b.severity] || String(b.at).localeCompare(String(a.at)));
    const shown = items.slice(0, 30);
    return { generatedAt: new Date(t).toISOString(), items: shown, counts: { actionNeeded: shown.filter((i) => i.kind === 'action').length, info: shown.filter((i) => i.kind === 'info').length }, truncated, unavailable };
  }

  router.get('/', auth, limit, async (req, res) => {
    const row = req.account; // read by `auth` in this same request: role, cinema and status are current, a suspended account never gets here
    const id = req.user && req.user.id;
    if (!Number.isInteger(id) || id <= 0 || !row || Number(row.user_id) !== id) return res.status(401).json({ error: 'Not logged in' });
    if (![ROLES.POS_STAFF, ROLES.MANAGER, ROLES.SUPERADMIN, ROLES.HR].includes(row.role)) return res.status(403).json({ error: 'Not allowed for your role.' });
    const me = { id, role: row.role, cinemaId: row.role !== ROLES.SUPERADMIN && row.role !== ROLES.HR && row.cinema_id != null ? Number(row.cinema_id) : null };
    if (me.role === ROLES.POS_STAFF && me.cinemaId === null) return res.json({ generatedAt: new Date(now()).toISOString(), items: [], counts: { actionNeeded: 0, info: 0 }, truncated: false, unavailable: [] });
    const t = now();
    const k = `${me.id}|${me.role}|${me.cinemaId}`;
    const hit = cache.get(k);
    let value;
    if (hit && t - hit.at < CACHE_MS) value = hit.value;
    else {
      if (!inflight.has(k)) inflight.set(k, build(me, t).then((v) => { if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value); cache.set(k, { at: t, value: v }); return v; }).finally(() => inflight.delete(k)));
      value = await inflight.get(k);
    }
    res.set('Cache-Control', 'no-store').json(value);
  });

  return router;
};
