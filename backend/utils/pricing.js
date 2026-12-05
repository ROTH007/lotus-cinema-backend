/*
 * Booking price — ONE calculation for POST /api/bookings/quote and
 * POST /api/bookings, so the price a customer is quoted and the price in
 * the booking (and its KHQR) cannot drift apart.
 *
 *   total = round2( round2(seats + snacks) - discount )
 *   discount = round2( subtotal * discount_pct / 100 )
 *
 * Seat and snack prices always come from the database, never the client.
 * Problems with seats or snacks throw { code: <HTTP status>, msg }.
 */

const round2 = (n) => Math.round(n * 100) / 100;

// 'YYYY-MM-DD' for today in Cambodia, whatever the server's time zone.
function todayPhnomPenh() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Phnom_Penh' }).format(new Date());
}

const COUPON_REASONS = {
  empty: 'Enter a promo code.',
  not_found: 'This promo code does not exist.',
  inactive: 'This promo code is no longer active.',
  not_started: 'This promo code is not valid yet.',
  expired: 'This promo code has expired.',
};
const BOOKING_COUPON_ERROR = 'This promo code is not valid or has expired';

/*
 * Is this coupon usable today? Returns
 *   { valid: true,  code, couponId, pct }
 *   { valid: false, code, reason, reasonCode }
 * start_at / end_at are optional (a database without those columns yet,
 * e.g. Neon before sql/coupons_dates.postgres.sql, simply has no dates).
 */
async function checkCoupon(db, rawCode) {
  const code = String(rawCode || '').trim().toUpperCase();
  const no = (reasonCode) => ({ valid: false, code, reasonCode, reason: COUPON_REASONS[reasonCode] });
  if (!code) return no('empty');
  if (!/^[A-Z0-9_-]{1,40}$/.test(code)) return no('not_found');

  const c = await db.prepare('SELECT * FROM coupons WHERE code = ?').get(code);
  if (!c) return no('not_found');
  if (Number(c.active) !== 1) return no('inactive');
  const today = todayPhnomPenh();
  if (c.start_at && today < c.start_at) return no('not_started');
  if (c.end_at && today > c.end_at) return no('expired');
  return { valid: true, code, couponId: c.coupon_id, pct: Number(c.discount_pct) };
}

/*
 * Price a booking.
 *   input:  { showtimeId, showSeatIds[], food[{itemId, quantity}], couponCode }
 *   options.onBadCoupon: 'reject' (booking: throw 400) | 'report' (quote: no discount + reason)
 * Returns { seats, seatTotal, foodLines, foodTotal, subtotal,
 *           couponId, discountPct, discount, total, coupon }
 */
async function priceBooking(db, input, { onBadCoupon = 'reject' } = {}) {
  const { showtimeId, showSeatIds, food, couponCode } = input || {};
  if (!showtimeId || !Array.isArray(showSeatIds) || !showSeatIds.length)
    throw { code: 400, msg: 'Pick at least one seat' };
  if (showSeatIds.length > 10) throw { code: 400, msg: 'Max 10 seats per booking' };

  // all seats must belong to this showtime and still be AVAILABLE
  const placeholders = showSeatIds.map(() => '?').join(',');
  const seats = await db
    .prepare(
      `SELECT ss.show_seat_id, ss.status, ss.price
       FROM show_seats ss
       WHERE ss.showtime_id = ? AND ss.show_seat_id IN (${placeholders})`
    )
    .all(showtimeId, ...showSeatIds);
  if (seats.length !== showSeatIds.length) throw { code: 400, msg: 'Some seats are invalid for this showtime' };
  const taken = seats.find((s) => s.status !== 'AVAILABLE');
  if (taken) throw { code: 409, msg: 'Sorry, a seat was just taken. Please pick again.' };

  const seatTotal = seats.reduce((a, s) => a + Number(s.price), 0);

  // snacks: priced from the database, never from the client
  let foodTotal = 0;
  const foodLines = [];
  if (Array.isArray(food) && food.length) {
    if (food.length > 20) throw { code: 400, msg: 'Too many items' };
    for (const line of food) {
      const qty = parseInt(line.quantity, 10);
      if (!qty || qty < 1 || qty > 20) throw { code: 400, msg: 'Invalid quantity for a menu item' };
      const item = await db
        .prepare('SELECT item_id, price, available FROM concessions WHERE item_id = ?')
        .get(line.itemId);
      if (!item) throw { code: 400, msg: 'Menu item not found' };
      if (!item.available) throw { code: 400, msg: 'A menu item is no longer available' };
      foodTotal += Number(item.price) * qty;
      foodLines.push({ itemId: item.item_id, qty, unitPrice: Number(item.price) });
    }
  }

  const subtotal = round2(seatTotal + foodTotal);

  // coupon
  let coupon = null;
  let couponId = null;
  let discountPct = 0;
  if (couponCode && String(couponCode).trim()) {
    coupon = await checkCoupon(db, couponCode);
    if (coupon.valid) {
      couponId = coupon.couponId;
      discountPct = coupon.pct;
    } else if (onBadCoupon === 'reject') {
      throw { code: 400, msg: BOOKING_COUPON_ERROR };
    }
  }
  const discount = discountPct ? round2(subtotal * (discountPct / 100)) : 0;
  const total = round2(subtotal - discount);

  return { seats, seatTotal, foodLines, foodTotal, subtotal, couponId, discountPct, discount, total, coupon };
}

module.exports = { priceBooking, checkCoupon, todayPhnomPenh, round2, BOOKING_COUPON_ERROR, COUPON_REASONS };
