// POST /api/kiosk/staff-unlock: one shared staff password opens the /kiosk screen.
// KIOSK_STAFF_PASSWORD_HASH holds its bcrypt hash; without it nobody gets in.
const express = require('express');
const bcrypt = require('bcryptjs');
const { signKioskStaff, KIOSK_STAFF_SECONDS } = require('../config/auth');
const { rateLimit } = require('../utils/rateLimit');

// A factory, so each test starts with an empty rate limiter.
module.exports = function staffGate() {
  const router = express.Router();
  const limit = rateLimit({ max: 5, windowMs: 15 * 60_000, countStatus: 401, message: 'TOO_MANY_ATTEMPTS' });
  router.post('/api/kiosk/staff-unlock', limit, (req, res) => {
    res.set('Cache-Control', 'no-store');
    const hash = (process.env.KIOSK_STAFF_PASSWORD_HASH || '').trim();
    if (!hash) return res.status(503).json({ error: 'KIOSK_GATE_NOT_CONFIGURED' });
    if (!bcrypt.compareSync(String(req.body?.password || ''), hash)) return res.status(401).json({ error: 'INVALID_PASSWORD' });
    res.json({ token: signKioskStaff(), expiresIn: KIOSK_STAFF_SECONDS });
  });
  return router;
};
