// Telegram for the Superadmin console. Send-only, one private admin chat (see utils/telegram.js). SUPERADMIN only, role read from the database.
//   GET  /api/telegram/status   configured or not, how many recipients (never the token, never a chat id), last send
//   POST /api/telegram/test     send a test message
//   POST /api/telegram/report   send today's POS report (the same buildReport/openItems as the Daily close), labelled with the time it was made
// The recipient is never taken from the request. One manual send at a time (a second one while one is running is refused), 3 per minute per
// person. A Telegram failure is answered as SEND_FAILED with no detail and changes nothing else.
const express = require('express');
const { getDb } = require('../db');
const { auth } = require('../config/auth');
const { ROLES } = require('../config/roles');
const { requireRoleFromDb } = require('../utils/roleFromDb');
const { asyncRouter } = require('../utils/asyncHandler');
const { rateLimit } = require('../utils/rateLimit');
const { auditUser } = require('../utils/audit');
const { shopDay } = require('../utils/shopTime');
const { buildReport, openItems } = require('../pos/report');
const telegram = require('../utils/telegram');

module.exports = function createTelegramRouter({ now = () => new Date() } = {}) {
  const router = asyncRouter(express.Router());
  const limit = rateLimit({ max: 3, windowMs: 60_000, key: (req) => `telegram:${req.user && req.user.id}`, message: 'Too many Telegram sends. Wait a minute.' });
  let busy = false;

  router.get('/status', auth, requireRoleFromDb(ROLES.SUPERADMIN), (req, res) => res.set('Cache-Control', 'no-store').json(telegram.status()));

  async function manual(req, res, kind, build) {
    if (!telegram.status().configured) return res.status(503).json({ error: 'Telegram is not set up on this server.', code: 'NOT_CONFIGURED' });
    if (busy) return res.status(409).json({ error: 'A Telegram message is already being sent. Wait a moment.', code: 'SEND_IN_PROGRESS' });
    busy = true; // claimed before any await: two clicks at once send one message
    try {
      const message = await build();
      const r = await telegram.send(kind, message);
      auditUser(getDb(), req.user.id, kind === 'test' ? 'TELEGRAM_TEST_SENT' : 'TELEGRAM_REPORT_SENT', 'telegram', 0, { ok: r.ok }, r.ok ? 'INFO' : 'WARN', req.ip).catch(() => {});
      if (!r.ok) return res.status(502).json({ error: 'Telegram did not accept the message. Nothing else was changed.', code: 'SEND_FAILED' });
      res.set('Cache-Control', 'no-store').json({ ok: true, sentAt: new Date().toISOString() });
    } finally { busy = false; }
  }

  router.post('/test', auth, requireRoleFromDb(ROLES.SUPERADMIN), limit, (req, res) => manual(req, res, 'test', async () => telegram.text.test(now())));

  router.post('/report', auth, requireRoleFromDb(ROLES.SUPERADMIN), limit, (req, res) => manual(req, res, 'report', async () => {
    const at = now();
    const day = shopDay(at);
    const db = getDb();
    const [report, open] = await Promise.all([buildReport(db, { cinemaId: null, from: day, to: day, byCinema: true }), openItems(db, { cinemaId: null, now: at })]);
    return telegram.text.report({ day, report, open, at });
  }));

  return router;
};
