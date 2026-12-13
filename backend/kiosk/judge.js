// Pure kiosk rules: no database, no network, "now" is always passed in.
const EARLY_MS = 2 * 3600_000;
const GRACE_MIN = 30;
const FALLBACK_RUNTIME_MIN = 240;

const dayFormat = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Phnom_Penh', year: 'numeric', month: '2-digit', day: '2-digit' });
const phnomPenhDate = (ms) => dayFormat.format(new Date(ms));

// "3h 2m", "2h 30mn", "1h", "45m", "182 min", "182". 30..480 minutes, else fallback.
function parseRuntime(text) {
  const s = String(text ?? '').trim().toLowerCase();
  const m = /^(?:(\d+)\s*h)?\s*(?:(\d+)\s*(?:mn|min|m))?$/.exec(s);
  let minutes = null;
  if (/^\d+$/.test(s)) minutes = Number(s);
  else if (s && m && (m[1] || m[2])) minutes = Number(m[1] || 0) * 60 + Number(m[2] || 0);
  return minutes >= 30 && minutes <= 480
    ? { minutes, fallbackUsed: false }
    : { minutes: FALLBACK_RUNTIME_MIN, fallbackUsed: true };
}

// show_date "YYYY-MM-DD" + start_time "HH:MM" in Phnom Penh (UTC+7, no DST). null if unusable.
function showStart(showDate, startTime) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(showDate) || !/^\d{2}:\d{2}$/.test(startTime)) return null;
  const ms = Date.parse(`${showDate}T${startTime}:00+07:00`);
  return Number.isNaN(ms) ? null : ms;
}

// Ticket expiry = start + runtime + 30 minutes.
function expiry(startMs, runtimeText) {
  const r = parseRuntime(runtimeText);
  return { expiresAtMs: startMs + (r.minutes + GRACE_MIN) * 60_000, fallbackUsed: r.fallbackUsed };
}

// Scanning opens at the later of start - 2 h and 00:00 of the show date.
function scanOpens(startMs) {
  return Math.max(startMs - EARLY_MS, Date.parse(`${phnomPenhDate(startMs)}T00:00:00+07:00`));
}

// Order: REVIEW_REQUIRED, UNCERTAIN, UNPAID, EXPIRED, ALREADY_PRINTED, NOT_TODAY, TOO_EARLY, VALID.
// FAILED_NEEDS_STAFF sits with UNCERTAIN; CANCELLED sits with UNPAID; BUSY is checked just before VALID.
function judge(t, now) {
  if (t.reviewRequired || t.printStatus === 'REVIEW_REQUIRED') return 'REVIEW_REQUIRED';
  if (t.printStatus === 'UNCERTAIN' || t.printStatus === 'FAILED_NEEDS_STAFF') return t.printStatus;
  if (t.bookingStatus === 'CANCELLED') return 'CANCELLED';
  if (t.bookingStatus === 'EXPIRED') return 'EXPIRED';
  if (t.bookingStatus !== 'CONFIRMED' || t.paymentStatus !== 'PAID') return 'UNPAID';
  if (t.tokenStatus === 'EXPIRED' || t.tokenStatus === 'REVOKED' || !(now <= t.expiresAtMs)) return 'EXPIRED';
  if (t.printStatus === 'PRINTED') return 'ALREADY_PRINTED';
  if (t.startMs == null) return 'EXPIRED'; // no usable showtime: never print
  if (phnomPenhDate(t.startMs) !== phnomPenhDate(now)) return 'NOT_TODAY';
  if (now < scanOpens(t.startMs)) return 'TOO_EARLY';
  if (t.printStatus === 'PRINTING') return 'BUSY';
  return t.printStatus === 'ISSUED' ? 'VALID' : 'REVIEW_REQUIRED';
}

module.exports = { parseRuntime, showStart, expiry, scanOpens, judge, phnomPenhDate };
