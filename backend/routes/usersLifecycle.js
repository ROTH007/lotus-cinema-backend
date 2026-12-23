// Staff account lifecycle over HTTP. SUPERADMIN only (role read from the database). All logic is in accounts/lifecycle.js.
//   GET  /api/users/:id/lifecycle-impact   open void requests, what is blocked, what needs your password
//   GET  /api/users/:id/history            the account's last 50 audit events
//   POST /api/users/:id/suspend | reactivate | deactivate | reset-password | revoke-sessions
const express = require('express');
const { auth } = require('../config/auth');
const { ROLES } = require('../config/roles');
const { requireRoleFromDb } = require('../utils/roleFromDb');
const { asyncRouter } = require('../utils/asyncHandler');
const { rateLimit } = require('../utils/rateLimit');
const { perform, impactOf, historyOf, LifecycleError } = require('../accounts/lifecycle');
const { isMissingColumn } = require('../utils/dbErrors');

const router = asyncRouter(express.Router());
const gate = [auth, requireRoleFromDb(ROLES.SUPERADMIN)];
// Per signed-in Superadmin, per server process; the env var exists so the test suite can change it.
const limit = rateLimit({ max: Number(process.env.LIFECYCLE_LIMIT_PER_MIN) || 30, windowMs: 60_000, key: (req) => `lifecycle:${req.user.id}`, message: 'Too many account actions too quickly. Wait a moment and try again.' });
const toId = (v) => { const n = Number(v); return Number.isInteger(n) && n > 0 ? n : null; };
const actorOf = (req) => ({ id: req.user.id, role: req.account.role });

// A LifecycleError carries its own answer; the database's last-Superadmin floor (a race the application check missed) is the same answer.
function answer(res, e) {
  if (e instanceof LifecycleError) {
    if (e.body.retryAfter) res.set('Retry-After', String(e.body.retryAfter));
    return res.status(e.status).json(e.body);
  }
  if (/account: the last active SUPERADMIN/.test(String((e && e.message) || ''))) return res.status(409).json({ error: 'This is the last active Superadmin. Make another Superadmin active first.', code: 'LAST_SUPERADMIN' });
  if (isMissingColumn(e)) return res.status(503).json({ error: 'Account lifecycle is not set up on this database yet.', code: 'ACCOUNT_CHECK_UNAVAILABLE' });
  throw e;
}

router.get('/:id/lifecycle-impact', ...gate, async (req, res) => {
  const id = toId(req.params.id);
  if (!id) return res.status(400).json({ error: 'Invalid user id', code: 'BAD_ID' });
  try { res.json(await impactOf(actorOf(req), id)); } catch (e) { answer(res, e); }
});

router.get('/:id/history', ...gate, async (req, res) => {
  const id = toId(req.params.id);
  if (!id) return res.status(400).json({ error: 'Invalid user id', code: 'BAD_ID' });
  try { res.json({ events: await historyOf(actorOf(req), id) }); } catch (e) { answer(res, e); }
});

for (const action of ['suspend', 'reactivate', 'deactivate', 'reset-password', 'revoke-sessions']) {
  router.post(`/:id/${action}`, ...gate, limit, async (req, res) => {
    res.set('Cache-Control', 'no-store'); // a reply may hold a temporary password
    const id = toId(req.params.id);
    if (!id) return res.status(400).json({ error: 'Invalid user id', code: 'BAD_ID' });
    try {
      res.json({ ok: true, ...(await perform(action, actorOf(req), id, req.body || {}, { ip: req.ip })) });
    } catch (e) { answer(res, e); }
  });
}

module.exports = router;
