/*
 * KHQR generator — Lotus Cinema
 * ------------------------------------------------------------
 * Builds the KHQR payment string with NBC's official SDK
 * (npm "bakong-khqr", source: gitlab.nbc.gov.kh/khqr/sdk-javascript).
 * The SDK puts the Bakong account in tag 29 sub-tag 00 and adds the
 * tag-99 creation/expiry timestamps that a one-time (dynamic) QR needs.
 * Our earlier hand-written builder failed BakongKHQR.verify().
 *
 * The account defaults to BAKONG_ACCOUNT_ID from .env, so a QR built here
 * and a payment check in bakong.js look at the SAME account. Without it,
 * a placeholder account is used that can never receive a real payment
 * (demo mode with no Bakong settings).
 */
const { BakongKHQR, khqrData, IndividualInfo } = require('bakong-khqr');

const DEMO_ACCOUNT = 'lotus_cinema@aclb';
const DEFAULT_TTL_MS = 10 * 60 * 1000; // 10 minutes

/**
 * Build a KHQR string.
 * @param {object} o
 * @param {number} o.amount        e.g. 18.40
 * @param {string} [o.currency]    'USD' or 'KHR' (default USD)
 * @param {string} [o.merchant]    name shown in the bank app (max 25)
 * @param {string} [o.city]        merchant city (max 15)
 * @param {string} [o.account]     Bakong account id (default BAKONG_ACCOUNT_ID)
 * @param {string} [o.billNumber]  booking reference shown to the payer (max 25)
 * @param {number} [o.expiresAt]   expiry time in ms since epoch (default now + 10 min)
 * @returns {string} the KHQR string
 */
function buildKHQR({
  amount,
  currency = 'USD',
  merchant = 'LOTUS CINEMA',
  city = 'PHNOM PENH',
  account = process.env.BAKONG_ACCOUNT_ID || DEMO_ACCOUNT,
  billNumber,
  expiresAt = Date.now() + DEFAULT_TTL_MS,
} = {}) {
  const isKhr = currency === 'KHR';
  const info = new IndividualInfo(account, String(merchant).slice(0, 25), String(city).slice(0, 15), {
    currency: isKhr ? khqrData.currency.khr : khqrData.currency.usd,
    amount: isKhr ? Math.round(amount) : Math.round(Number(amount) * 100) / 100,
    billNumber: billNumber ? String(billNumber).slice(0, 25) : undefined,
    expirationTimestamp: expiresAt,
  });
  const r = new BakongKHQR().generateIndividual(info);
  if (!r || !r.data || !r.data.qr || (r.status && r.status.code !== 0)) {
    const why = (r && r.status && r.status.message) || 'unknown error';
    throw new Error(`KHQR generation failed: ${why}`);
  }
  return r.data.qr;
}

// true if NBC's own validator accepts the string (used by tests/diagnostics)
function isValidKHQR(qr) {
  try {
    return !!BakongKHQR.verify(qr).isValid;
  } catch {
    return false;
  }
}

module.exports = { buildKHQR, isValidKHQR, DEFAULT_TTL_MS };
