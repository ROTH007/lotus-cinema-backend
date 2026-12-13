// Customer cancel guard (no-refund policy). Local data only: it never calls Bakong.
const CANCEL_BLOCKED = 'CANCEL_BLOCKED_PAID';
const CANCEL_BLOCKED_MESSAGE = 'This booking cannot be cancelled. Please see our staff.';

// data = { booking: {status,total_price}, payment: {amount,payment_status} | undefined,
//          hasPaymentRecord: boolean, printStatus?: string }
function canCancel({ booking, payment, hasPaymentRecord, printStatus } = {}) {
  if (!booking || !payment || typeof hasPaymentRecord !== 'boolean') return false; // unclear -> block
  if (printStatus === 'PRINTING') return false;
  // genuine $0 booking with no payment transaction (checked first)
  if (Number(booking.total_price) === 0 && Number(payment.amount) === 0 && !hasPaymentRecord) return true;
  if (booking.status !== 'PENDING' || payment.payment_status !== 'PENDING') return false;
  return !hasPaymentRecord; // unpaid hold
}

async function loadCancelData(db, booking) {
  const payments = await db.prepare('SELECT amount, payment_status FROM payments WHERE booking_id = ?').all(booking.booking_id);
  const record = await db
    .prepare(
      `SELECT verification_id FROM payment_verifications
       WHERE booking_id = ? AND (tx_hash IS NOT NULL OR bakong_md5 IS NOT NULL OR result = 'VERIFIED')`
    )
    .get(booking.booking_id);
  const ticket = await db.prepare('SELECT print_status FROM kiosk_tickets WHERE booking_id = ?').get(booking.booking_id);
  return {
    booking,
    payment: payments.length === 1 ? payments[0] : undefined,
    hasPaymentRecord: !!record,
    printStatus: ticket?.print_status,
  };
}

module.exports = { canCancel, loadCancelData, CANCEL_BLOCKED, CANCEL_BLOCKED_MESSAGE };
