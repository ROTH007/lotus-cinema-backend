// Bakong KHQR payment status.
//   GET /api/bakong/status              public -> { enabled, env }
//   GET /api/bakong/check/:bookingId    owner  -> { status: PENDING | PAID | EXPIRED, expiresAt }
// A booking is confirmed only when Bakong reports a matching payment
// (see utils/bookingHolds.js). Errors from Bakong are logged on the
// server; the customer gets a generic message.
const express = require('express');
const { getDb } = require('../db');
const { auth } = require('../config/auth');
const bakong = require('../bakong');
const { settle } = require('../utils/bookingHolds');
const { asyncRouter } = require('../utils/asyncHandler');

const router = asyncRouter(express.Router());

router.get('/status', (req, res) => {
  res.json({ enabled: bakong.enabled(), env: bakong.envName() });
});

router.get('/check/:bookingId', auth, async (req, res) => {
  const db = getDb();
  const row = await db
    .prepare(
      `SELECT p.booking_id, p.khqr_string, p.amount, p.expires_at, p.payment_status, b.status AS booking_status
       FROM payments p JOIN bookings b ON b.booking_id = p.booking_id
       WHERE p.booking_id = ? AND b.user_id = ?`
    )
    .get(req.params.bookingId, req.user.id);
  if (!row) return res.status(404).json({ error: 'Booking not found.' });

  // already settled: no need to ask Bakong
  if (row.payment_status === 'PAID' || row.booking_status === 'CONFIRMED')
    return res.json({ status: 'PAID' });
  if (row.booking_status === 'EXPIRED' || row.booking_status === 'CANCELLED')
    return res.json({ status: 'EXPIRED' });

  if (!bakong.enabled())
    return res.status(400).json({ error: 'Bakong payment is not set up on this server.' });
  if (!row.khqr_string) return res.status(400).json({ error: 'This booking has no KHQR payment.' });

  try {
    const status = await settle(db, row);
    res.json({ status, expiresAt: row.expires_at || null });
  } catch (e) {
    console.error(`Bakong check failed for booking ${row.booking_id}: ${e.message}`);
    res.status(502).json({
      error: 'Payment check is unavailable right now. Please try again in a moment.',
      status: 'PENDING',
      expiresAt: row.expires_at || null,
    });
  }
});

module.exports = router;
