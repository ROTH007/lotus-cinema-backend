const express = require('express');
const { getDb } = require('../db');
const { auth } = require('../config/auth');
const { customerOnly } = require('../utils/bookingRole');
const { buildKHQR, DEFAULT_TTL_MS } = require('../khqr');
const bakong = require('../bakong');
const { canCancel, loadCancelData, CANCEL_BLOCKED, CANCEL_BLOCKED_MESSAGE } = require('../kiosk/cancelGuard');
const { priceBooking } = require('../utils/pricing');
const { hasStarted, SHOWTIME_STARTED, SHOWTIME_STARTED_MESSAGE } = require('../utils/showtimeStart');
const { recordPayment } = require('../kiosk/verification');
const { branchesByCinema, closedCinemas } = require('../utils/showtimeBranch');

const { asyncRouter } = require('../utils/asyncHandler');
const router = asyncRouter(express.Router());

const rand = (p) => p + Math.random().toString(36).slice(2, 10).toUpperCase();

// POST /api/bookings/quote  (public)
//   { showtimeId, showSeatIds[], food?[{itemId, quantity}], couponCode? }
//   -> { seatTotal, foodTotal, subtotal, discountPct, discount, total,
//        coupon: { code, valid, reason? } | null }
// Same calculation as POST /api/bookings (utils/pricing.js). A bad coupon
// is reported here (no discount + reason) instead of rejected.
router.post('/quote', async (req, res) => {
  try {
    const p = await priceBooking(getDb(), req.body || {}, { onBadCoupon: 'report' });
    res.json({
      seatTotal: p.seatTotal,
      foodTotal: p.foodTotal,
      subtotal: p.subtotal,
      discountPct: p.discountPct,
      discount: p.discount,
      total: p.total,
      coupon: p.coupon
        ? { code: p.coupon.code, valid: p.coupon.valid, ...(p.coupon.valid ? {} : { reason: p.coupon.reason }) }
        : null,
    });
  } catch (e) {
    if (e && Number.isInteger(e.code) && e.code >= 400 && e.code < 500)
      return res.status(e.code).json({ error: e.msg });
    throw e;
  }
});

// Customers only: any other role gets 403 (see utils/bookingRole.js).
// POST /api/bookings  { showtimeId, showSeatIds[], couponCode?, paymentMethod, food? }
// An invalid, inactive or expired coupon is rejected (400), not ignored.
router.post('/', auth, customerOnly, async (req, res) => {
  const { showtimeId, showSeatIds, couponCode, paymentMethod, food } = req.body || {};
  const db = getDb();

  try {
    // Before the transaction: on Postgres a failed query (no branches table) would poison it.
    const closed = await closedCinemas(db);
    if (closed.size && showtimeId) {
      const hall = await db
        .prepare('SELECT h.cinema_id FROM showtimes st JOIN halls h ON h.hall_id = st.hall_id WHERE st.showtime_id = ?')
        .get(showtimeId);
      if (hall && closed.has(Number(hall.cinema_id)))
        return res.status(409).json({ error: 'សាខានេះមិនបើកសម្រាប់កក់ទេ', code: 'BRANCH_INACTIVE' });
    }

    const result = await db.transaction(async () => {
      // No new booking or seat hold once the show has started. Payments already held are not re-checked.
      const show = showtimeId && (await db.prepare('SELECT show_date, start_time FROM showtimes WHERE showtime_id = ?').get(showtimeId));
      if (show && hasStarted(show)) throw { code: 409, reason: SHOWTIME_STARTED, msg: SHOWTIME_STARTED_MESSAGE };

      // seats, snacks and coupon: the shared calculation (utils/pricing.js)
      const { seatTotal, foodLines, foodTotal, subtotal, couponId, discount, total } = await priceBooking(
        db,
        { showtimeId, showSeatIds, food, couponCode },
        { onBadCoupon: 'reject' }
      );

      // Bakong live mode: a KHQR booking waits for a real payment.
      // It starts PENDING and holds its seats for 10 minutes; only a
      // matching Bakong payment confirms it (utils/bookingHolds.js).
      // Other methods, demo mode and $0 bookings keep the old behaviour.
      const method = (paymentMethod || 'KHQR').toUpperCase();
      const awaitPayment = bakong.enabled() && (method === 'KHQR' || method === 'ABA') && total > 0;
      const expiresAtMs = Date.now() + DEFAULT_TTL_MS;
      const bookingStatus = awaitPayment ? 'PENDING' : 'CONFIRMED';
      const paymentStatus = awaitPayment ? 'PENDING' : 'PAID';
      const expiresAt = awaitPayment ? new Date(expiresAtMs).toISOString() : null;

      // booking
      const ref = rand('LC');
      const bInfo = await db
    .prepare(
          `INSERT INTO bookings (booking_ref,user_id,showtime_id,coupon_id,subtotal,discount,total_price,status)
           VALUES (?,?,?,?,?,?,?,?)`
        )
        .run(ref, req.user.id, showtimeId, couponId, subtotal, discount, total, bookingStatus);
      const bookingId = bInfo.lastInsertRowid;

      // seats -> BOOKED, booking_seats, tickets
      const markSeat = await db
    .prepare("UPDATE show_seats SET status='BOOKED' WHERE show_seat_id=?");
      const insBS = await db
    .prepare(
        'INSERT INTO booking_seats (booking_id, show_seat_id) VALUES (?,?)'
      );
      const insTk = await db
    .prepare(
        'INSERT INTO tickets (booking_id, booking_seat_id, qr_code) VALUES (?,?,?)'
      );
      for (const ssId of showSeatIds) {
        await markSeat.run(ssId);
        const bs = await insBS.run(bookingId, ssId);
        await insTk.run(bookingId, bs.lastInsertRowid, rand('TK'));
      }

      // food lines (priced from the DB above, not from the client)
      if (foodLines.length) {
        const insFood = db.prepare(
          'INSERT INTO booking_concessions (booking_id, item_id, quantity, unit_price) VALUES (?,?,?,?)'
        );
        for (const f of foodLines) {
          await insFood.run(bookingId, f.itemId, f.qty, f.unitPrice);
        }
      }

      // KHQR payment string with the real amount (USD)
      const khqrString = buildKHQR({
        amount: total,
        currency: 'USD',
        merchant: 'LOTUS CINEMA',
        city: 'PHNOM PENH',
        billNumber: ref,
        expiresAt: expiresAtMs,
      });

      // payment
      await db
        .prepare(
          'INSERT INTO payments (booking_id, method, txn_ref, amount, khqr_string, payment_status, expires_at) VALUES (?,?,?,?,?,?,?)'
        )
        .run(
          bookingId,
          method,
          rand('TXN'),
          total,
          khqrString,
          paymentStatus,
          expiresAt
        );

      return {
        bookingId, bookingRef: ref, seatTotal, foodTotal, subtotal, discount, total, khqrString,
        status: bookingStatus, paymentStatus, expiresAt,
      };
    })();

    // Bakong off: saved as paid at once. Recorded on test (sandbox) servers only.
    if (!bakong.enabled() && result.paymentStatus === 'PAID') await recordPayment(db, result.bookingId, { source: 'SANDBOX' });

    // Display only, from the showtime's own hall. The booking is saved, so a failure here must not fail it.
    let branch = null;
    try {
      const hall = await db
        .prepare('SELECT h.cinema_id FROM showtimes st JOIN halls h ON h.hall_id = st.hall_id WHERE st.showtime_id = ?')
        .get(showtimeId);
      branch = (await branchesByCinema(db)).get(Number(hall?.cinema_id)) || null;
    } catch (e) {
      console.error('booking branch lookup:', e.message);
    }
    res.json({ ...result, branch });
  } catch (e) {
    // Our own checks throw { code: <HTTP status>, msg }. Database errors
    // carry string codes (e.g. SQLITE_CONSTRAINT_UNIQUE) and must never be
    // used as an HTTP status.
    if (e && Number.isInteger(e.code) && e.code >= 400 && e.code < 500)
      return res.status(e.code).json({ error: e.msg, ...(e.reason && { code: e.reason }) });
    // a seat taken by someone else at the same moment (unique constraint)
    const code = e && String(e.code || '');
    if (code === 'SQLITE_CONSTRAINT_UNIQUE' || code === '23505' || /ORA-00001/.test(String(e && e.message)))
      return res.status(409).json({ error: 'Sorry, a seat was just taken. Please pick again.' });
    console.error(e);
    res.status(500).json({ error: 'Booking failed, please try again' });
  }
});

// GET /api/bookings/mine
router.get('/mine', auth, async (req, res) => {
  const db = getDb();
  const rows = await db
    .prepare(
      `SELECT b.booking_id, b.booking_ref, b.total_price, b.status, b.created_at,
              m.title, m.poster_url, st.show_date, st.start_time,
              h.hall_name, c.name AS cinema
       FROM bookings b
       JOIN showtimes st ON st.showtime_id = b.showtime_id
       JOIN movies m ON m.movie_id = st.movie_id
       JOIN halls h ON h.hall_id = st.hall_id
       JOIN cinemas c ON c.cinema_id = h.cinema_id
       WHERE b.user_id = ?
       ORDER BY b.created_at DESC`
    )
    .all(req.user.id);
  res.json(rows);
});

// GET /api/bookings/:id  (full ticket)
router.get('/:id', auth, async (req, res) => {
  const db = getDb();
  const b = await db
    .prepare(
      `SELECT b.*, m.title, m.title_km, m.poster_url, m.rating, m.runtime,
              st.show_date, st.start_time, h.hall_name, h.hall_type, h.cinema_id,
              c.name AS cinema, ci.city_name AS city,
              p.method, p.txn_ref, p.khqr_string, p.payment_status
       FROM bookings b
       JOIN showtimes st ON st.showtime_id = b.showtime_id
       JOIN movies m ON m.movie_id = st.movie_id
       JOIN halls h ON h.hall_id = st.hall_id
       JOIN cinemas c ON c.cinema_id = h.cinema_id
       JOIN cities ci ON ci.city_id = c.city_id
       LEFT JOIN payments p ON p.booking_id = b.booking_id
       WHERE b.booking_id = ? AND b.user_id = ?`
    )
    .get(req.params.id, req.user.id);
  if (!b) return res.status(404).json({ error: 'Booking not found' });

  const seats = await db
    .prepare(
      `SELECT s.seat_row, s.seat_col, s.seat_type, t.qr_code
       FROM booking_seats bs
       JOIN show_seats ss ON ss.show_seat_id = bs.show_seat_id
       JOIN seats s ON s.seat_id = ss.seat_id
       JOIN tickets t ON t.booking_seat_id = bs.booking_seat_id
       WHERE bs.booking_id = ?
       ORDER BY s.seat_row, s.seat_col`
    )
    .all(req.params.id);

  const food = await db
    .prepare(
      `SELECT c.name, c.name_km, c.item_size AS "size", bc.quantity, bc.unit_price
       FROM booking_concessions bc
       JOIN concessions c ON c.item_id = bc.item_id
       WHERE bc.booking_id = ?`
    )
    .all(req.params.id);

  const branch = (await branchesByCinema(db)).get(Number(b.cinema_id)) || null;
  res.json({ ...b, branch, seats, food });
});

// POST /api/bookings/:id/cancel
router.post('/:id/cancel', auth, async (req, res) => {
  const db = getDb();
  const b = await db
    .prepare('SELECT * FROM bookings WHERE booking_id=? AND user_id=?')
    .get(req.params.id, req.user.id);
  if (!b) return res.status(404).json({ error: 'Booking not found' });
  if (b.status === 'CANCELLED') return res.json({ ok: true });

  const blocked = () => res.status(409).json({ error: CANCEL_BLOCKED_MESSAGE, code: CANCEL_BLOCKED });
  let data;
  try {
    data = await loadCancelData(db, b);
  } catch (e) {
    console.error('Cancel check failed:', e.message); // unverifiable -> blocked
    return blocked();
  }
  if (!canCancel(data)) return blocked();

  let cancelled = false;
  await db.transaction(async () => {
    // only if the status is still the one just checked (a payment may land in between)
    const r = await db
      .prepare("UPDATE bookings SET status='CANCELLED' WHERE booking_id=? AND status=?")
      .run(b.booking_id, b.status);
    if (r.changes !== 1) return;
    cancelled = true;
    // free the seats
    await db
      .prepare(
        `UPDATE show_seats SET status='AVAILABLE'
         WHERE show_seat_id IN (SELECT show_seat_id FROM booking_seats WHERE booking_id=?)`
      )
      .run(b.booking_id);
    // booking_seats has UNIQUE(show_seat_id): remove this booking's rows
    // (tickets first) so the freed seats can be booked again.
    await db.prepare('DELETE FROM tickets WHERE booking_id=?').run(b.booking_id);
    await db.prepare('DELETE FROM booking_seats WHERE booking_id=?').run(b.booking_id);
  })();
  if (!cancelled) return blocked();
  res.json({ ok: true });
});

module.exports = router;