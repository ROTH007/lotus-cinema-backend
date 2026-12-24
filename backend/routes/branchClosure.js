// Branch closure and reopening requests (Phase B).
//   POST /api/branches/:id/closure-requests                  MANAGER     submit CLOSE_TEMP or REOPEN
//   GET  /api/branch-closure-requests                        MANAGER (own) and SUPERADMIN (all)
//   POST /api/branch-closure-requests/:requestId/approve     SUPERADMIN  applies the status change
//   POST /api/branch-closure-requests/:requestId/reject      SUPERADMIN  branch is not changed
//
// Every route checks the role in the database (requireRoleFromDb), never the JWT role.
// Tables: sql/branch_closure_requests.postgres.sql. Until that is run, these routes answer 503.
const express = require('express');
const { getDb } = require('../db');
const { auth } = require('../config/auth');
const { ROLES } = require('../config/roles');
const { requireRoleFromDb } = require('../utils/roleFromDb');
const { managerScope, inScope, OUT_OF_SCOPE } = require('../utils/managerScope');
const { asyncRouter } = require('../utils/asyncHandler');
const telegram = require('../utils/telegram');
const { isMissingTable, isMissingColumn, isUniqueViolation } = require('../utils/dbErrors');

const router = asyncRouter(express.Router());

const NOT_SET_UP = { error: 'Branch closure is not set up on this database yet. Run the branch closure SQL first.' };
const REASON_MIN = 10;
const REASON_MAX = 500;

// What each request type needs before it can apply, and what it sets.
const ACTIONS = {
  CLOSE_TEMP: { from: 'ACTIVE', to: 'TEMPORARILY_CLOSED' },
  REOPEN: { from: 'TEMPORARILY_CLOSED', to: 'ACTIVE' },
};

const toId = (v) => {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : null;
};

// An error that carries the HTTP answer. Thrown inside a transaction so it rolls back.
const fail = (httpStatus, body) => Object.assign(new Error(body.error), { httpStatus, body });

// Table or column missing (not migrated yet, or the SQLite demo): answer 503, not 500.
function answerIfNotSetUp(res, e) {
  if (!isMissingTable(e) && !isMissingColumn(e)) return false;
  res.status(503).json(NOT_SET_UP);
  return true;
}

const toView = (r) => ({
  id: Number(r.request_id),
  branchId: Number(r.branch_id),
  branchName: r.branch_name,
  requestedBy: Number(r.requested_by),
  action: r.action,
  reason: r.reason,
  status: r.status,
  decidedBy: r.decided_by == null ? null : Number(r.decided_by),
  decidedAt: r.decided_at || null,
  createdAt: r.created_at,
});

// POST /api/branches/:id/closure-requests   (manager submits)
router.post('/branches/:id/closure-requests', auth, managerScope, async (req, res) => {
  const branchId = toId(req.params.id);
  const action = req.body?.action;
  const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : '';

  if (!branchId) return res.status(400).json({ error: 'Invalid branch id' });
  if (!Object.prototype.hasOwnProperty.call(ACTIONS, action))
    return res.status(400).json({ error: 'action must be CLOSE_TEMP or REOPEN' });
  if (reason.length < REASON_MIN || reason.length > REASON_MAX)
    return res.status(400).json({ error: `Reason must be ${REASON_MIN} to ${REASON_MAX} characters` });

  const db = getDb();
  let requestId = null;
  try {
    const branch = await db.prepare('SELECT branch_id, status, cinema_id FROM branches WHERE branch_id = ?').get(branchId);
    // A branch manager may only ask for their own cinema's branch; an unknown id answers the same, so ids reveal nothing.
    if (req.scope.cinemaId !== null && (!branch || !inScope(req, branch.cinema_id))) return res.status(403).json(OUT_OF_SCOPE);
    if (!branch) return res.status(404).json({ error: 'Branch not found' });
    if (branch.status !== ACTIONS[action].from)
      return res.status(409).json({ error: 'The branch is not in the right state for this request.', code: 'BRANCH_STATE' });

    const info = await db
      .prepare(`INSERT INTO branch_closure_requests (branch_id, requested_by, action, reason, status)
                VALUES (?, ?, ?, ?, 'PENDING')`)
      .run(branchId, req.user.id, action, reason);
    requestId = Number(info && info.lastInsertRowid) || null;
  } catch (e) {
    if (isUniqueViolation(e))
      return res.status(409).json({ error: 'This branch already has an open request.', code: 'REQUEST_PENDING' });
    if (answerIfNotSetUp(res, e)) return;
    throw e;
  }
  res.status(201).json({ ok: true, branchId, action, status: 'PENDING' });
  // Telegram (admin chat), after the answer; best effort, same key as the in-app notification
  if (requestId && telegram.status().configured) telegram.after(async () => {
    const b = await db.prepare('SELECT name FROM branches WHERE branch_id = ?').get(branchId);
    const m = telegram.text.closurePending({ requestId, branch: b && b.name, action });
    await telegram.alert(m.key, m.text);
  });
});

// GET /api/branch-closure-requests   (manager sees own; superadmin sees all)
router.get('/branch-closure-requests', auth, requireRoleFromDb(ROLES.MANAGER, ROLES.SUPERADMIN), async (req, res) => {
  const select = `SELECT r.request_id, r.branch_id, b.name AS branch_name, r.requested_by, r.action,
                         r.reason, r.status, r.decided_by, r.decided_at, r.created_at
                    FROM branch_closure_requests r
                    JOIN branches b ON b.branch_id = r.branch_id`;
  const db = getDb();
  try {
    const rows =
      req.userRole === ROLES.SUPERADMIN
        ? await db.prepare(`${select} ORDER BY r.request_id DESC LIMIT 200`).all()
        : await db.prepare(`${select} WHERE r.requested_by = ? ORDER BY r.request_id DESC LIMIT 200`).all(req.user.id);
    res.json({ requests: rows.map(toView) });
  } catch (e) {
    if (answerIfNotSetUp(res, e)) return;
    throw e;
  }
});

// Shared by approve and reject. Both are conditional on PENDING, so a request is decided once.
async function decide(req, res, outcome) {
  const requestId = toId(req.params.requestId);
  if (!requestId) return res.status(400).json({ error: 'Invalid request id' });

  const approverId = req.user.id;
  const db = getDb();
  try {
    const result = await db.transaction(async () => {
      const row = await db
        .prepare('SELECT request_id, branch_id, requested_by, action, status FROM branch_closure_requests WHERE request_id = ?')
        .get(requestId);
      if (!row) throw fail(404, { error: 'Request not found' });
      if (row.status !== 'PENDING') throw fail(409, { error: 'This request was already decided.', code: 'ALREADY_DECIDED' });
      if (Number(row.requested_by) === approverId)
        throw fail(403, { error: 'You cannot decide your own request.', code: 'SELF_DECISION' });

      const moved = await db
        .prepare(`UPDATE branch_closure_requests
                     SET status = ?, decided_by = ?, decided_at = CURRENT_TIMESTAMP
                   WHERE request_id = ? AND status = 'PENDING'`)
        .run(outcome, approverId, requestId);
      if (moved.changes !== 1) throw fail(409, { error: 'This request was already decided.', code: 'ALREADY_DECIDED' });

      if (outcome === 'APPROVED') {
        const step = ACTIONS[row.action];
        const changed = await db
          .prepare('UPDATE branches SET status = ? WHERE branch_id = ? AND status = ?')
          .run(step.to, row.branch_id, step.from);
        if (changed.changes !== 1)
          throw fail(409, { error: 'The branch changed since this request was made. Nothing was changed.', code: 'BRANCH_STATE' });
      }

      return { requestId, branchId: Number(row.branch_id), status: outcome };
    })();
    res.json({ ok: true, ...result });
  } catch (e) {
    if (e.httpStatus) return res.status(e.httpStatus).json(e.body);
    if (answerIfNotSetUp(res, e)) return;
    throw e;
  }
}

// POST /api/branch-closure-requests/:requestId/approve   (superadmin)
router.post('/branch-closure-requests/:requestId/approve', auth, requireRoleFromDb(ROLES.SUPERADMIN), (req, res) =>
  decide(req, res, 'APPROVED')
);

// POST /api/branch-closure-requests/:requestId/reject   (superadmin)
router.post('/branch-closure-requests/:requestId/reject', auth, requireRoleFromDb(ROLES.SUPERADMIN), (req, res) =>
  decide(req, res, 'REJECTED')
);

module.exports = router;
