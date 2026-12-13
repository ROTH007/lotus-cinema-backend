// The one writer for payment_verifications: the kiosk routes and the places a payment is saved.
const nowIso = () => new Date().toISOString();

// Test-only switches, read on each call. Both must hold for anything SANDBOX.
const sandbox = () => process.env.BAKONG_MODE === 'sandbox' && process.env.BAKONG_ENV !== 'production';
// Same condition server.js uses to mount the kiosk routes.
const kioskOn = () => process.env.KIOSK_ENABLED_SERVER === 'true' && !!process.env.KIOSK_TOKEN_PEPPER;

// b: { booking_id, payment_id, amount }. Throws on a database error.
async function insertVerification(db, b, row) {
  const v = { source: 'BAKONG', result: 'VERIFIED', observed: null, md5: null, tx: null, for: 'ISSUE', binding: 0, review: 'NONE', trigger: null, ...row };
  const info = await db
    .prepare(
      `INSERT INTO payment_verifications (booking_id,payment_id,source,result,expected_amount,observed_amount,currency,bakong_md5,tx_hash,checked_at,checked_for,is_binding,review_status,review_flagged_at,review_trigger)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
    )
    .run(b.booking_id, b.payment_id, v.source, v.result, b.amount, v.observed, 'USD', v.md5, v.tx, nowIso(), v.for, v.binding, v.review,
      v.review === 'REVIEW_REQUIRED' ? nowIso() : null, v.trigger);
  return info.lastInsertRowid;
}

// For the payment paths, after the payment is committed. Never throws, so it cannot break a payment.
// A missed row is not fatal for Bakong: the kiosk issue endpoint checks again.
async function recordPayment(db, bookingId, row = {}) {
  if (!kioskOn() || (row.source === 'SANDBOX' && !sandbox())) return;
  try {
    const b = await db
      .prepare(
        `SELECT p.booking_id, p.payment_id, p.amount FROM payments p JOIN bookings b ON b.booking_id = p.booking_id
         WHERE p.booking_id = ? AND p.method = 'KHQR' AND p.amount > 0 AND p.payment_status = 'PAID' AND b.status = 'CONFIRMED'`
      )
      .get(bookingId);
    if (b) await insertVerification(db, b, { observed: Number(b.amount), ...row, binding: 1 });
  } catch (e) {
    console.error(`Kiosk: no payment verification recorded for booking ${bookingId}: ${e.message}`);
  }
}

module.exports = { sandbox, kioskOn, insertVerification, recordPayment };
