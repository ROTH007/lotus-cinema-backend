/*
 * KHQR seat holds (Bakong live mode).
 * ------------------------------------------------------------
 * A KHQR booking starts as bookings.status = 'PENDING' and
 * payments.payment_status = 'PENDING', with payments.expires_at set
 * (ISO time). Its seats are held (show_seats.status = 'BOOKED').
 *
 *   - Bakong confirms a matching payment -> CONFIRMED / PAID
 *   - expires_at passes with no payment  -> EXPIRED / EXPIRED, seats freed
 *
 * A booking is never marked PAID without Bakong's confirmation that the
 * amount, currency and receiving account match.
 */
const bakong = require('../bakong');
const { recordPayment } = require('../kiosk/verification');

const nowIso = () => new Date().toISOString();

// Does Bakong's transaction data match this payment?
function matches(tx, payment) {
  if (!tx) return false;
  const amountOk = Math.abs(Number(tx.amount) - Number(payment.amount)) < 0.005;
  const currencyOk = !tx.currency || String(tx.currency).toUpperCase() === 'USD';
  const accountOk = !tx.toAccountId || tx.toAccountId === bakong.accountId();
  return amountOk && currencyOk && accountOk;
}

async function confirm(db, bookingId) {
  await db.transaction(async () => {
    await db
      .prepare("UPDATE payments SET payment_status = 'PAID' WHERE booking_id = ? AND payment_status = 'PENDING'")
      .run(bookingId);
    await db
      .prepare("UPDATE bookings SET status = 'CONFIRMED' WHERE booking_id = ? AND status = 'PENDING'")
      .run(bookingId);
  })();
}

async function expire(db, bookingId) {
  await db.transaction(async () => {
    const r = await db
      .prepare("UPDATE bookings SET status = 'EXPIRED' WHERE booking_id = ? AND status = 'PENDING'")
      .run(bookingId);
    if (!r.changes) return; // already confirmed or cancelled
    await db
      .prepare("UPDATE payments SET payment_status = 'EXPIRED' WHERE booking_id = ? AND payment_status = 'PENDING'")
      .run(bookingId);
    await db
      .prepare(
        `UPDATE show_seats SET status = 'AVAILABLE'
         WHERE show_seat_id IN (SELECT show_seat_id FROM booking_seats WHERE booking_id = ?)`
      )
      .run(bookingId);
    // booking_seats has UNIQUE(show_seat_id): remove this booking's rows
    // (tickets first) so the freed seats can be booked again.
    await db.prepare('DELETE FROM tickets WHERE booking_id = ?').run(bookingId);
    await db.prepare('DELETE FROM booking_seats WHERE booking_id = ?').run(bookingId);
  })();
}

/*
 * Ask Bakong about one pending payment and act on the answer.
 * Returns 'PAID' | 'PENDING' | 'EXPIRED'. Throws if Bakong can't be reached
 * (the caller decides what to tell the customer); in that case nothing is
 * changed, so a payment that is in flight is never thrown away.
 */
async function settle(db, row) {
  const result = await bakong.checkTransactionByMd5(row.khqr_string);
  if (result.found) {
    if (matches(result.data, row)) {
      await confirm(db, row.booking_id);
      await recordPayment(db, row.booking_id, {
        observed: Number(result.data.amount), md5: result.md5 || null, tx: result.data.hash || null,
      });
      return 'PAID';
    }
    console.warn(`Bakong: payment found for booking ${row.booking_id} but amount/currency/account did not match; left PENDING.`);
  }
  if (row.expires_at && row.expires_at < nowIso()) {
    await expire(db, row.booking_id);
    return 'EXPIRED';
  }
  return 'PENDING';
}

// Background sweep: settle every pending KHQR booking whose hold has ended.
// One last Bakong check first, so a payment made just before expiry still counts.
async function releaseExpiredHolds(db) {
  if (!bakong.enabled()) return;
  const rows = await db
    .prepare(
      `SELECT p.booking_id, p.khqr_string, p.amount, p.expires_at
       FROM payments p JOIN bookings b ON b.booking_id = p.booking_id
       WHERE b.status = 'PENDING' AND p.payment_status = 'PENDING'
         AND p.expires_at IS NOT NULL AND p.expires_at < ?`
    )
    .all(nowIso());
  for (const row of rows) {
    try {
      await settle(db, row);
    } catch (e) {
      console.error(`Bakong sweep: booking ${row.booking_id} not settled (${e.status || 'network'}); will retry.`);
    }
  }
}

module.exports = { settle, releaseExpiredHolds, matches };
