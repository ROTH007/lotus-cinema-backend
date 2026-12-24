// POS void: a cashier asks, a manager approves, the cashier hands the cash back and confirms, and only then is it a void.
//
//   POST /api/pos/sales/:id/void-requests      POS_STAFF (own sale)   { reason }      ask for a void
//   POST /api/pos/void-requests/:id/cancel     POS_STAFF (requester)                  withdraw it while PENDING
//   GET  /api/pos/void-requests                POS_STAFF (own), MANAGER (own cinema), SUPERADMIN (all)   ?status&cinemaId&limit&offset
//   POST /api/pos/void-requests/:id/approve    MANAGER (own cinema), SUPERADMIN    { note? }   authorizes the refund
//   POST /api/pos/void-requests/:id/reject     MANAGER (own cinema), SUPERADMIN    { note }    the cashier sees the reason
//   POST /api/pos/void-requests/:id/revoke     MANAGER (own cinema), SUPERADMIN    { note? }   withdraws an approval not yet used
//   POST /api/pos/void-requests/:id/withdraw   MANAGER (own cinema), SUPERADMIN    { note } closes a request whose cashier is no longer POS_STAFF here
//   POST /api/pos/void-requests/:id/reassign   MANAGER (own cinema), SUPERADMIN    { assignTo, note, cashNotReturned: true } hands an approved refund to another cashier
//   GET  /api/pos/staff                        MANAGER (own cinema), SUPERADMIN    ?cinemaId   the POS_STAFF who can take a refund over
//   POST /api/pos/void-requests/:id/complete   POS_STAFF (whoever holds the refund)  the cash has been handed back: records the void
//   GET  /api/pos/voids/:id                    requester, MANAGER (own cinema), SUPERADMIN    the void slip
//
// Roles and cinemas come from the users table on every call. The approval only authorizes; the money moves, and the void is
// recorded, when the cashier confirms. The sale and its lines are never edited: the reversal is a new append-only row, and the
// database itself checks that sale, request, approval and reversal agree (see pos/voidSchema.js).
const express = require('express');
const { getDb } = require('../db');
const { ROLES } = require('../config/roles');
const { asyncRouter } = require('../utils/asyncHandler');
const { isUniqueViolation, isMissingTable } = require('../utils/dbErrors');
const { rateLimit } = require('../utils/rateLimit');
const { auditUser, auditSystem } = require('../utils/audit');
const { shopDay, endOfShopDay } = require('../utils/shopTime');
const telegram = require('../utils/telegram');
const { bad, gate, checkCinemaQuery } = require('../pos/access');
const { NAME, REQUEST_SQL, requestView, VOID_SQL, voidSlip } = require('../pos/voidData');

const router = asyncRouter(express.Router());

const REASON_MIN = 10;
const REASON_MAX = 500;
const NOTE_MAX = 500;
const REJECT_NOTE_MIN = 5;
const REQUEST_WINDOW_MS = 24 * 3600 * 1000; // a cashier can ask within a day of the sale; an approver is never limited
const STATUSES = ['PENDING', 'APPROVED', 'REJECTED', 'CANCELLED', 'REVOKED', 'EXPIRED', 'COMPLETED', 'WITHDRAWN'];

const toId = (v) => {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : null;
};
const nowIso = () => new Date().toISOString();
// An error that carries the HTTP answer. Thrown inside a transaction so everything rolls back.
const fail = (httpStatus, body) => Object.assign(new Error(body.error), { httpStatus, body });
const clean = (v, min, max) => {
  const s = typeof v === 'string' ? v.trim() : '';
  return s.length >= min && s.length <= max ? s : null;
};
// The database refuses an impossible change with a message that starts with one of these.
const isGuardError = (e) => /void request:|void:|pos_sales is append-only|pos_voids is append-only/i.test(String((e && e.message) || ''));

// Per signed-in user, per server process; the env var exists so the test suite can change it.
const voidLimit = rateLimit({ max: Number(process.env.POS_VOID_LIMIT_PER_MIN) || 30, windowMs: 60_000, key: (req) => `void:${req.user.id}`, message: 'Too many void actions too quickly. Wait a moment and try again.' });

const inScope = (req, cinemaId) => req.pos.cinemaId === null || Number(cinemaId) === req.pos.cinemaId;
const requestById = async (db, id) => {
  const r = await db.prepare(`${REQUEST_SQL} WHERE r.request_id = ?`).get(id);
  return r ? requestView(r) : null;
};
const refuse = (db, req, entity, entityId, code, detail) =>
  auditUser(db, req.pos.userId, 'POS_VOID_REFUSED', entity, entityId, { code, ...detail }, 'WARN', req.ip).catch(() => {});

// An approval is good until the end of that shop day. Nobody has to run a job: a stale one is closed the next time it is touched.
async function expireStale(db, { requestId, saleId } = {}) {
  const now = nowIso();
  const w = ["status = 'APPROVED'", 'approval_expires_at < ?'];
  const p = [now];
  if (requestId) { w.push('request_id = ?'); p.push(requestId); }
  if (saleId) { w.push('sale_id = ?'); p.push(saleId); }
  const rows = await db.prepare(`SELECT request_id, sale_id, cinema_id FROM pos_void_requests WHERE ${w.join(' AND ')} LIMIT 50`).all(...p);
  for (const r of rows) {
    await db.transaction(async () => {
      const done = await db
        .prepare("UPDATE pos_void_requests SET status = 'EXPIRED', closed_at = ? WHERE request_id = ? AND status = 'APPROVED' AND approval_expires_at < ?")
        .run(now, r.request_id, now);
      if (done.changes === 1) await auditSystem(db, 'POS_VOID_EXPIRED', 'pos_sale', Number(r.sale_id), { requestId: Number(r.request_id), cinemaId: Number(r.cinema_id) });
    })();
  }
}

/* ---------------- the cashier asks ---------------- */

router.post('/sales/:id/void-requests', ...gate(ROLES.POS_STAFF), voidLimit, async (req, res) => {
  const saleId = toId(req.params.id);
  const { userId, cinemaId } = req.pos;
  if (!saleId) return bad(res, 404, 'NOT_FOUND', 'Sale not found');
  const reason = clean(req.body && req.body.reason, REASON_MIN, REASON_MAX);
  if (!reason) return bad(res, 400, 'BAD_REASON', `Give a reason of ${REASON_MIN} to ${REASON_MAX} characters.`);
  const db = getDb();

  await expireStale(db, { saleId });
  const sale = await db.prepare('SELECT sale_id, cinema_id, receipt_no, total_cents, status, created_at FROM pos_sales WHERE sale_id = ? AND cashier_id = ? AND cinema_id = ?').get(saleId, userId, cinemaId);
  if (!sale) return bad(res, 404, 'NOT_FOUND', 'Sale not found'); // not yours looks the same as missing
  if (sale.status === 'VOIDED') {
    await refuse(db, req, 'pos_sale', saleId, 'ALREADY_VOIDED');
    return bad(res, 409, 'ALREADY_VOIDED', 'This sale was already voided and refunded.');
  }
  if (Date.now() - Date.parse(sale.created_at) > REQUEST_WINDOW_MS) return bad(res, 409, 'TOO_OLD', 'A void can only be requested within 24 hours of the sale. Ask a manager.');
  const open = await db.prepare("SELECT request_id, status FROM pos_void_requests WHERE sale_id = ? AND status IN ('PENDING','APPROVED')").get(saleId);
  if (open) return bad(res, 409, 'VOID_PENDING', 'This sale already has an open void request.', { requestId: Number(open.request_id), status: open.status });

  let requestId;
  try {
    requestId = await db.transaction(async () => {
      const info = await db
        .prepare('INSERT INTO pos_void_requests (sale_id, cinema_id, requested_by, reason, status, created_at) VALUES (?,?,?,?,?,?)')
        .run(saleId, cinemaId, userId, reason, 'PENDING', nowIso());
      const id = Number(info.lastInsertRowid);
      await auditUser(db, userId, 'POS_VOID_REQUESTED', 'pos_sale', saleId, { requestId: id, receiptNo: sale.receipt_no, totalCents: Number(sale.total_cents), reason }, 'INFO', req.ip);
      return id;
    })();
  } catch (e) {
    if (isUniqueViolation(e)) {
      // two requests raced: the database let one in
      const now = await db.prepare("SELECT request_id, status FROM pos_void_requests WHERE sale_id = ? AND status IN ('PENDING','APPROVED')").get(saleId);
      return bad(res, 409, 'VOID_PENDING', 'This sale already has an open void request.', now && { requestId: Number(now.request_id), status: now.status });
    }
    if (isGuardError(e)) return bad(res, 409, 'VOID_NOT_ALLOWED', 'This sale cannot be voided.');
    throw e;
  }
  res.status(201).json({ request: await requestById(db, requestId) });
  // Telegram (admin chat), after the answer; best effort, same key as the in-app notification, never able to fail this request
  if (telegram.status().configured) telegram.after(async () => {
    const c = await db.prepare('SELECT name FROM cinemas WHERE cinema_id = ?').get(cinemaId);
    const m = telegram.text.voidPending({ requestId, branch: c && c.name });
    await telegram.alert(m.key, m.text);
  });
});

router.post('/void-requests/:id/cancel', ...gate(ROLES.POS_STAFF), voidLimit, async (req, res) => {
  const id = toId(req.params.id);
  if (!id) return bad(res, 404, 'NOT_FOUND', 'Request not found');
  const db = getDb();
  const { userId } = req.pos;
  try {
    await db.transaction(async () => {
      const row = await db.prepare('SELECT request_id, sale_id, status FROM pos_void_requests WHERE request_id = ? AND requested_by = ?').get(id, userId);
      if (!row) throw fail(404, { error: 'Request not found', code: 'NOT_FOUND' });
      const done = await db
        .prepare("UPDATE pos_void_requests SET status = 'CANCELLED', closed_by = ?, closed_at = ? WHERE request_id = ? AND requested_by = ? AND status = 'PENDING'")
        .run(userId, nowIso(), id, userId);
      if (done.changes !== 1) throw fail(409, { error: 'Only a request still waiting for approval can be cancelled.', code: 'NOT_PENDING', status: row.status });
      await auditUser(db, userId, 'POS_VOID_CANCELLED', 'pos_sale', Number(row.sale_id), { requestId: id }, 'INFO', req.ip);
    })();
  } catch (e) {
    if (e.httpStatus) return res.status(e.httpStatus).json(e.body);
    throw e;
  }
  res.json({ request: await requestById(db, id) });
});

/* ---------------- lists ---------------- */

router.get('/void-requests', ...gate(ROLES.POS_STAFF, ROLES.MANAGER, ROLES.SUPERADMIN), async (req, res) => {
  if (!checkCinemaQuery(req, res)) return;
  const w = [];
  const p = [];
  const { role, cinemaId, userId } = req.pos;
  // a cashier sees what they asked for and what was handed to them
  if (role === ROLES.POS_STAFF) { w.push('(r.requested_by = ? OR r.assigned_to = ?)'); p.push(userId, userId); }
  if (cinemaId !== null) { w.push('r.cinema_id = ?'); p.push(cinemaId); }
  else if (req.query.cinemaId !== undefined) { w.push('r.cinema_id = ?'); p.push(Number(req.query.cinemaId)); }
  if (req.query.status !== undefined) {
    const want = String(req.query.status).split(',').map((x) => x.trim().toUpperCase());
    if (!want.length || !want.every((x) => STATUSES.includes(x))) return bad(res, 400, 'BAD_STATUS', `status must be one or more of ${STATUSES.join(', ')}`);
    w.push(`r.status IN (${want.map(() => '?').join(',')})`);
    p.push(...want);
  }
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 50, 1), 200);
  const offset = Math.max(parseInt(req.query.offset, 10) || 0, 0);
  const where = w.length ? ` WHERE ${w.join(' AND ')}` : '';
  const db = getDb();
  await expireStale(db);
  const total = await db.prepare(`SELECT COUNT(*) AS n FROM pos_void_requests r${where}`).get(...p);
  const rows = await db.prepare(`${REQUEST_SQL}${where} ORDER BY r.request_id DESC LIMIT ${limit} OFFSET ${offset}`).all(...p);
  res.json({ total: Number(total.n), limit, offset, requests: rows.map(requestView) });
});

/* ---------------- the approver decides ---------------- */

// approve, reject and revoke share one shape: find the request in scope, change it only from the expected status, audit it.
async function approverAction(req, res, kind) {
  const id = toId(req.params.id);
  if (!id) return bad(res, 404, 'NOT_FOUND', 'Request not found');
  const note = clean(req.body && req.body.note, kind === 'reject' ? REJECT_NOTE_MIN : 0, NOTE_MAX);
  if (kind === 'reject' && !note) return bad(res, 400, 'NOTE_REQUIRED', `Tell the cashier why: a note of ${REJECT_NOTE_MIN} to ${NOTE_MAX} characters.`);
  if (req.body && req.body.note != null && typeof req.body.note !== 'string') return bad(res, 400, 'BAD_NOTE', 'The note must be text.');
  if (kind !== 'reject' && req.body && typeof req.body.note === 'string' && req.body.note.trim().length > NOTE_MAX) return bad(res, 400, 'BAD_NOTE', `The note can be up to ${NOTE_MAX} characters.`);
  const db = getDb();
  const { userId } = req.pos;
  await expireStale(db, { requestId: id });
  try {
    await db.transaction(async () => {
      const row = await db.prepare('SELECT request_id, sale_id, cinema_id, requested_by, status FROM pos_void_requests WHERE request_id = ?').get(id);
      if (!row || !inScope(req, row.cinema_id)) throw fail(404, { error: 'Request not found', code: 'NOT_FOUND', refused: !!row }); // another cinema's looks the same as missing
      const expected = kind === 'revoke' ? 'APPROVED' : 'PENDING';
      if (row.status !== expected)
        throw fail(409, { error: kind === 'revoke' ? 'Only an approval that is still unused can be revoked.' : 'This request was already decided.', code: kind === 'revoke' ? 'NOT_APPROVED' : 'ALREADY_DECIDED', status: row.status });
      if (Number(row.requested_by) === userId) throw fail(403, { error: 'You cannot decide your own request.', code: 'SELF_DECISION' });
      if (kind === 'approve') {
        const sale = await db.prepare('SELECT status FROM pos_sales WHERE sale_id = ?').get(row.sale_id);
        if (!sale || sale.status === 'VOIDED') throw fail(409, { error: 'This sale was already voided.', code: 'ALREADY_VOIDED' });
        // An approval is handed to the cashier to complete. A suspended or deactivated cashier cannot, so it would be stranded.
        if (!(await activeCashierHere(db, row.requested_by, row.cinema_id))) throw fail(409, { error: 'The cashier who asked cannot act now (suspended, deactivated or moved). Reject this request, or wait until the account is active again.', code: 'CASHIER_NOT_ACTIVE' });
      }
      const at = nowIso();
      const sql =
        kind === 'approve'
          ? ["UPDATE pos_void_requests SET status = 'APPROVED', decided_by = ?, decided_at = ?, decision_note = ?, approval_expires_at = ? WHERE request_id = ? AND status = 'PENDING'", [userId, at, note, endOfShopDay(new Date(at)), id]]
          : kind === 'reject'
            ? ["UPDATE pos_void_requests SET status = 'REJECTED', decided_by = ?, decided_at = ?, decision_note = ? WHERE request_id = ? AND status = 'PENDING'", [userId, at, note, id]]
            : ["UPDATE pos_void_requests SET status = 'REVOKED', closed_by = ?, closed_at = ?, closed_note = ? WHERE request_id = ? AND status = 'APPROVED'", [userId, at, note, id]];
      const done = await db.prepare(sql[0]).run(...sql[1]);
      if (done.changes !== 1) throw fail(409, { error: 'This request was already decided.', code: 'ALREADY_DECIDED' });
      await auditUser(db, userId, { approve: 'POS_VOID_APPROVED', reject: 'POS_VOID_REJECTED', revoke: 'POS_VOID_REVOKED' }[kind], 'pos_sale', Number(row.sale_id),
        { requestId: id, requestedBy: Number(row.requested_by), note, ...(kind === 'approve' ? { expiresAt: sql[1][3] } : {}) }, 'INFO', req.ip);
    })();
  } catch (e) {
    if (e.httpStatus) {
      if (e.body.refused) await refuse(db, req, 'pos_void_request', id, 'OUT_OF_SCOPE');
      const { refused, ...body } = e.body;
      return res.status(e.httpStatus).json(body);
    }
    if (isGuardError(e)) return bad(res, 403, 'NOT_ALLOWED', 'You are not allowed to decide this request.');
    throw e;
  }
  res.json({ request: await requestById(db, id) });
}

const approvers = gate(ROLES.MANAGER, ROLES.SUPERADMIN);
router.post('/void-requests/:id/approve', ...approvers, voidLimit, (req, res) => approverAction(req, res, 'approve'));
router.post('/void-requests/:id/reject', ...approvers, voidLimit, (req, res) => approverAction(req, res, 'reject'));
router.post('/void-requests/:id/revoke', ...approvers, voidLimit, (req, res) => approverAction(req, res, 'revoke'));

/* ---------------- recovery: a stranded request, or a refund nobody can hand over ---------------- */

// A POS_STAFF member of this cinema (what the database triggers check), and separately whether the account may act at all.
const cashierHere = async (db, userId, cinemaId) => {
  const u = await db.prepare('SELECT user_id, role, cinema_id FROM users WHERE user_id = ?').get(userId);
  return !!u && u.role === ROLES.POS_STAFF && Number(u.cinema_id) === Number(cinemaId);
};
const activeCashierHere = async (db, userId, cinemaId) => {
  const u = await db.prepare('SELECT user_id, role, cinema_id, status FROM users WHERE user_id = ?').get(userId);
  return !!u && u.role === ROLES.POS_STAFF && Number(u.cinema_id) === Number(cinemaId) && u.status === 'ACTIVE';
};

// The cashiers an approver may hand a refund to.
router.get('/staff', ...approvers, async (req, res) => {
  if (!checkCinemaQuery(req, res)) return;
  const cinemaId = req.pos.cinemaId !== null ? req.pos.cinemaId : req.query.cinemaId !== undefined ? Number(req.query.cinemaId) : null;
  const db = getDb();
  const rows = await db
    .prepare(`SELECT user_id, ${NAME('users')} AS name, cinema_id FROM users WHERE role = 'POS_STAFF' AND status = 'ACTIVE' AND cinema_id IS NOT NULL${cinemaId !== null ? ' AND cinema_id = ?' : ''} ORDER BY name`)
    .all(...(cinemaId !== null ? [cinemaId] : []));
  res.json({ staff: rows.map((r) => ({ id: Number(r.user_id), name: r.name, cinemaId: Number(r.cinema_id) })) });
});

// Withdraw: the cashier who asked is no longer a POS_STAFF member of this cinema (moved, deactivated), so nobody can ever
// confirm or cancel it. An approver closes it with a note. The sale stays PAID and no money moves. Revoke and reject stay
// for cashiers who are still here.
router.post('/void-requests/:id/withdraw', ...approvers, voidLimit, async (req, res) => {
  const id = toId(req.params.id);
  if (!id) return bad(res, 404, 'NOT_FOUND', 'Request not found');
  const note = clean(req.body && req.body.note, REJECT_NOTE_MIN, NOTE_MAX);
  if (!note) return bad(res, 400, 'NOTE_REQUIRED', `Say why: a note of ${REJECT_NOTE_MIN} to ${NOTE_MAX} characters.`);
  const db = getDb();
  const { userId } = req.pos;
  await expireStale(db, { requestId: id });
  try {
    await db.transaction(async () => {
      const row = await db.prepare('SELECT request_id, sale_id, cinema_id, requested_by, status FROM pos_void_requests WHERE request_id = ?').get(id);
      if (!row || !inScope(req, row.cinema_id)) throw fail(404, { error: 'Request not found', code: 'NOT_FOUND', refused: !!row });
      if (row.status !== 'PENDING' && row.status !== 'APPROVED') throw fail(409, { error: 'Only a request that is still open can be withdrawn.', code: 'NOT_OPEN', status: row.status });
      if (await cashierHere(db, row.requested_by, row.cinema_id)) {
        const suspended = !(await activeCashierHere(db, row.requested_by, row.cinema_id));
        throw fail(409, suspended
          ? { error: 'The cashier is suspended or deactivated, but still belongs to this cinema: reject, revoke or reassign instead.', code: 'CASHIER_NOT_ACTIVE' }
          : { error: 'The cashier is still here: reject, revoke or reassign instead.', code: 'NOT_STRANDED' });
      }
      const done = await db
        .prepare("UPDATE pos_void_requests SET status = 'WITHDRAWN', closed_by = ?, closed_at = ?, closed_note = ? WHERE request_id = ? AND status IN ('PENDING','APPROVED')")
        .run(userId, nowIso(), note, id);
      if (done.changes !== 1) throw fail(409, { error: 'This request changed at the same moment.', code: 'CHANGED' });
      await auditUser(db, userId, 'POS_VOID_WITHDRAWN', 'pos_sale', Number(row.sale_id), { requestId: id, requestedBy: Number(row.requested_by), previousStatus: row.status, note }, 'WARN', req.ip);
    })();
  } catch (e) {
    if (e.httpStatus) {
      if (e.body.refused) await refuse(db, req, 'pos_void_request', id, 'OUT_OF_SCOPE');
      const { refused, ...body } = e.body;
      return res.status(e.httpStatus).json(body);
    }
    if (isGuardError(e)) return bad(res, 403, 'NOT_ALLOWED', 'You are not allowed to withdraw this request.');
    throw e;
  }
  res.json({ request: await requestById(db, id) });
});

// Reassign: an approved refund goes to another POS_STAFF member of the SAME cinema. The requester and the approver stay on
// the record; the audit log keeps every hand-over. The approver must say that no cash has been handed to the customer yet:
// if that is unknown, this is refused, because two people could otherwise pay the same refund.
router.post('/void-requests/:id/reassign', ...approvers, voidLimit, async (req, res) => {
  const id = toId(req.params.id);
  if (!id) return bad(res, 404, 'NOT_FOUND', 'Request not found');
  const body = req.body || {};
  if (body.cashNotReturned !== true) return bad(res, 400, 'CASH_STATUS_UNCERTAIN', 'Confirm that no cash has been handed to the customer yet. If you are not sure, find out first.');
  const note = clean(body.note, REJECT_NOTE_MIN, NOTE_MAX);
  if (!note) return bad(res, 400, 'NOTE_REQUIRED', `Say why: a note of ${REJECT_NOTE_MIN} to ${NOTE_MAX} characters.`);
  const assignTo = toId(body.assignTo);
  if (!assignTo) return bad(res, 400, 'BAD_ASSIGNEE', 'Choose the cashier who will hand the cash back.');
  const db = getDb();
  const { userId } = req.pos;
  await expireStale(db, { requestId: id });
  try {
    await db.transaction(async () => {
      const row = await db.prepare('SELECT request_id, sale_id, cinema_id, requested_by, decided_by, assigned_to, status FROM pos_void_requests WHERE request_id = ?').get(id);
      if (!row || !inScope(req, row.cinema_id)) throw fail(404, { error: 'Request not found', code: 'NOT_FOUND', refused: !!row });
      if (row.status !== 'APPROVED') throw fail(409, { error: 'Only an approved refund, not yet confirmed, can be reassigned.', code: 'NOT_APPROVED', status: row.status });
      const holder = Number(row.assigned_to == null ? row.requested_by : row.assigned_to);
      if (assignTo === Number(row.requested_by)) throw fail(400, { error: 'The cashier who asked cannot be given it back.', code: 'BAD_ASSIGNEE' });
      if (assignTo === holder) throw fail(409, { error: 'That cashier already holds this refund.', code: 'SAME_ASSIGNEE' });
      if (!(await activeCashierHere(db, assignTo, row.cinema_id))) throw fail(400, { error: 'The refund can only go to an active POS_STAFF member of the same cinema.', code: 'BAD_ASSIGNEE' });
      const at = nowIso();
      // the holder is part of the condition: if someone reassigned or confirmed meanwhile, this changes nothing
      const done = await db
        .prepare("UPDATE pos_void_requests SET assigned_to = ?, assigned_by = ?, assigned_at = ?, assigned_note = ? WHERE request_id = ? AND status = 'APPROVED' AND COALESCE(assigned_to, requested_by) = ?")
        .run(assignTo, userId, at, note, id, holder);
      if (done.changes !== 1) throw fail(409, { error: 'This refund changed at the same moment. Look again.', code: 'CHANGED' });
      await auditUser(db, userId, 'POS_VOID_REASSIGNED', 'pos_sale', Number(row.sale_id),
        { requestId: id, requestedBy: Number(row.requested_by), approvedBy: Number(row.decided_by), from: holder, to: assignTo, note, cashNotReturned: true }, 'WARN', req.ip);
    })();
  } catch (e) {
    if (e.httpStatus) {
      if (e.body.refused) await refuse(db, req, 'pos_void_request', id, 'OUT_OF_SCOPE');
      const { refused, ...b } = e.body;
      return res.status(e.httpStatus).json(b);
    }
    if (isGuardError(e)) return bad(res, 409, 'NOT_ALLOWED', 'This refund cannot be reassigned any more.');
    throw e;
  }
  res.json({ request: await requestById(db, id) });
});

/* ---------------- the cashier hands the cash back ---------------- */

router.post('/void-requests/:id/complete', ...gate(ROLES.POS_STAFF), voidLimit, async (req, res) => {
  const id = toId(req.params.id);
  if (!id) return bad(res, 404, 'NOT_FOUND', 'Request not found');
  const db = getDb();
  const { userId } = req.pos;
  await expireStale(db, { requestId: id });

  const slipOf = async () => {
    const v = await db.prepare(`${VOID_SQL} WHERE v.request_id = ?`).get(id);
    return v ? voidSlip(db, v) : null;
  };
  // whoever holds the refund (the requester, or the cashier it was reassigned to) can confirm it, and only from its own cinema
  const row = await db.prepare('SELECT request_id, sale_id, cinema_id, requested_by, reason, created_at, decided_by, decided_at, status FROM pos_void_requests WHERE request_id = ? AND COALESCE(assigned_to, requested_by) = ?').get(id, userId);
  if (!row || Number(row.cinema_id) !== req.pos.cinemaId) return bad(res, 404, 'NOT_FOUND', 'Request not found');
  if (row.status === 'COMPLETED') return res.status(200).json({ duplicate: true, void: await slipOf() }); // a retry after a dropped answer
  if (row.status !== 'APPROVED') {
    await refuse(db, req, 'pos_void_request', id, 'NOT_APPROVED', { status: row.status });
    return bad(res, 409, row.status === 'EXPIRED' ? 'APPROVAL_EXPIRED' : 'NOT_APPROVED', row.status === 'EXPIRED' ? 'The approval ran out at the end of the shop day. Ask again.' : 'This void is not approved for a refund.', { status: row.status });
  }

  const refundedAt = nowIso();
  const day = shopDay(new Date(refundedAt));
  let voidId;
  try {
    voidId = await db.transaction(async () => {
      const sale = await db.prepare('SELECT total_cents, currency FROM pos_sales WHERE sale_id = ?').get(row.sale_id);
      const counter = await db
        .prepare(`INSERT INTO pos_void_counters (cinema_id, void_day, last_no) VALUES (?, ?, 1)
                  ON CONFLICT (cinema_id, void_day) DO UPDATE SET last_no = pos_void_counters.last_no + 1
                  RETURNING last_no`)
        .get(row.cinema_id, day);
      const voidNo = `V${row.cinema_id}-${day.replace(/-/g, '')}-${String(counter.last_no).padStart(4, '0')}`;
      // One INSERT does it all: the database checks the request and the sale, then completes the request and marks the sale VOIDED.
      const info = await db
        .prepare(`INSERT INTO pos_voids (void_receipt_no, sale_id, request_id, cinema_id, refund_cents, currency, reason, requested_by, requested_at,
                    approved_by, approved_at, refunded_by, refunded_at, void_day) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(voidNo, row.sale_id, id, row.cinema_id, sale.total_cents, sale.currency, row.reason, row.requested_by, row.created_at, row.decided_by, row.decided_at, userId, refundedAt, day);
      const vid = Number(info.lastInsertRowid);
      await auditUser(db, userId, 'POS_VOID_COMPLETED', 'pos_void', vid,
        { requestId: id, saleId: Number(row.sale_id), voidReceiptNo: voidNo, refundCents: Number(sale.total_cents), requestedBy: Number(row.requested_by), approvedBy: Number(row.decided_by), approvedAt: row.decided_at, refundedAt, reason: row.reason }, 'INFO', req.ip);
      return vid;
    })();
  } catch (e) {
    // Lost a race (a second click, a second till, a revoke at the same moment): the database refused. Answer from what is true now.
    if (!isUniqueViolation(e) && !isGuardError(e)) throw e;
    const now = await db.prepare('SELECT status FROM pos_void_requests WHERE request_id = ?').get(id);
    if (now && now.status === 'COMPLETED') return res.status(200).json({ duplicate: true, void: await slipOf() });
    await refuse(db, req, 'pos_void_request', id, 'COMPLETE_CONFLICT', { status: now && now.status });
    return bad(res, 409, now && now.status === 'EXPIRED' ? 'APPROVAL_EXPIRED' : 'NOT_APPROVED', 'This void can no longer be completed.', { status: now && now.status });
  }
  res.status(201).json({ duplicate: false, void: await slipOf(), voidId });
});

/* ---------------- the void slip ---------------- */

router.get('/voids/:id', ...gate(ROLES.POS_STAFF, ROLES.MANAGER, ROLES.SUPERADMIN), async (req, res) => {
  const id = toId(req.params.id);
  if (!id) return bad(res, 404, 'NOT_FOUND', 'Void not found');
  const w = ['v.void_id = ?'];
  const p = [id];
  if (req.pos.role === ROLES.POS_STAFF) { w.push('(v.requested_by = ? OR v.refunded_by = ?)'); p.push(req.pos.userId, req.pos.userId); }
  if (req.pos.cinemaId !== null) { w.push('v.cinema_id = ?'); p.push(req.pos.cinemaId); }
  const db = getDb();
  const v = await db.prepare(`${VOID_SQL} WHERE ${w.join(' AND ')}`).get(...p);
  if (!v) return bad(res, 404, 'NOT_FOUND', 'Void not found');
  res.json({ void: await voidSlip(db, v) });
});

// The void tables come from sql/pos_phase3c_voids.postgres.sql: until it is run, say so instead of a bare 500.
router.use((err, req, res, next) => {
  if (isMissingTable(err) && /pos_void/.test(String(err.message))) return res.status(503).json({ error: 'POS voids are not set up on this database yet. Run the POS void SQL first.', code: 'VOIDS_NOT_SET_UP' });
  return next(err);
});

module.exports = router;
