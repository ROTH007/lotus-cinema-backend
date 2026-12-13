// Kiosk Phase 2 API. Mounted by server.js only when KIOSK_ENABLED_SERVER === 'true'.
const express = require('express');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const { getDb } = require('../db');
const { auth } = require('../config/auth');
const { customerOnly } = require('../utils/bookingRole');
const { rateLimit } = require('../utils/rateLimit');
const { asyncRouter } = require('../utils/asyncHandler');
const { matches } = require('../utils/bookingHolds');
const bakong = require('../bakong');
const K = require('./crypto');
const { judge, showStart, expiry } = require('./judge');
const state = require('./printState');

const PEPPER = process.env.KIOSK_TOKEN_PEPPER;
// Test-only switches. Both stay off in production.
const sandbox = () => process.env.BAKONG_MODE === 'sandbox' && process.env.BAKONG_ENV !== 'production';
const allowMockPrinter = () => process.env.KIOSK_ALLOW_MOCK_PRINTER === 'true';

const router = asyncRouter(express.Router());
const nowIso = () => new Date().toISOString();
const fail = (res, status, code, error) => res.status(status).json({ error, code });
const STAFF_MESSAGE = 'Please see our staff.';

async function audit(db, actorType, actorId, action, entity, entityId, detail, severity = 'INFO') {
  await db
    .prepare('INSERT INTO audit_log (actor_type,actor_id,action,entity,entity_id,severity,detail_json,created_at) VALUES (?,?,?,?,?,?,?,?)')
    .run(actorType, actorId, action, entity, entityId, severity, JSON.stringify(detail || {}), nowIso());
}

// Role from the users table (not the token), so a demotion takes effect at once.
const role = (...allowed) => async (req, res, next) => {
  const user = await getDb().prepare('SELECT role FROM users WHERE user_id = ?').get(req.user.id);
  if (!user || !allowed.includes(user.role)) return fail(res, 403, 'FORBIDDEN', 'You do not have access to this.');
  req.userRole = user.role;
  next();
};

/* ---------------- booking data ---------------- */

function loadBooking(db, bookingId) {
  return db
    .prepare(
      `SELECT b.booking_id, b.booking_ref, b.user_id, b.status, b.total_price,
              m.title, m.title_km, m.poster_url, m.runtime,
              st.show_date, st.start_time, h.hall_name, c.name AS cinema,
              p.payment_id, p.method, p.amount, p.khqr_string, p.payment_status
       FROM bookings b
       JOIN showtimes st ON st.showtime_id = b.showtime_id
       JOIN movies m ON m.movie_id = st.movie_id
       JOIN halls h ON h.hall_id = st.hall_id
       JOIN cinemas c ON c.cinema_id = h.cinema_id
       JOIN payments p ON p.booking_id = b.booking_id
       WHERE b.booking_id = ?`
    )
    .get(bookingId);
}

// Film, date, hall, seats. No amounts, no email.
async function ticketView(db, b) {
  const seats = await db
    .prepare(
      `SELECT s.seat_row, s.seat_col FROM booking_seats bs
       JOIN show_seats ss ON ss.show_seat_id = bs.show_seat_id
       JOIN seats s ON s.seat_id = ss.seat_id
       WHERE bs.booking_id = ? ORDER BY s.seat_row, s.seat_col`
    )
    .all(b.booking_id);
  return {
    reference: b.booking_ref,
    movieTitle: b.title,
    movieTitleKm: b.title_km,
    poster: b.poster_url,
    date: b.show_date,
    showtime: b.start_time,
    startsAt: `${b.show_date}T${b.start_time}:00+07:00`,
    cinema: b.cinema,
    hall: b.hall_name,
    seats: seats.map((s) => `${s.seat_row}${s.seat_col}`),
    quantity: seats.length,
  };
}

const flagged = async (db, bookingId) =>
  !!(await db.prepare("SELECT verification_id FROM payment_verifications WHERE booking_id = ? AND review_status = 'REVIEW_REQUIRED'").get(bookingId));

async function addVerification(db, b, row) {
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

// A SANDBOX verification counts only while the server itself is in sandbox mode.
const binding = async (db, bookingId) => {
  const row = await db
    .prepare("SELECT verification_id, source FROM payment_verifications WHERE booking_id = ? AND is_binding = 1 AND result = 'VERIFIED'")
    .get(bookingId);
  return row && (row.source !== 'SANDBOX' || sandbox()) ? row : null;
};

// Eligibility, fail closed. -> { id } or { status, code }
async function verifyPayment(db, b) {
  if (await flagged(db, b.booking_id)) return { status: 409, code: 'REVIEW_REQUIRED' };
  if (!(Number(b.total_price) > 0) || b.method !== 'KHQR') return { status: 422, code: 'KIOSK_NOT_ELIGIBLE' };
  if (b.status !== 'CONFIRMED' || b.payment_status !== 'PAID') return { status: 402, code: 'UNPAID' };
  const known = await binding(db, b.booking_id);
  if (known) return { id: known.verification_id };
  if (!bakong.enabled()) return { status: 503, code: 'KIOSK_DISABLED' };
  let found;
  try {
    found = await bakong.checkTransactionByMd5(b.khqr_string);
  } catch {
    return { status: 503, code: 'PAYMENT_UNVERIFIED' };
  }
  if (!found || !found.found) return { status: 503, code: 'PAYMENT_UNVERIFIED' };
  const tx = found.data || {};
  const md5 = crypto.createHash('md5').update(String(b.khqr_string)).digest('hex');
  if (!matches(found.data, b)) {
    await addVerification(db, b, { result: 'MISMATCH', observed: Number(tx.amount) || null, md5, review: 'REVIEW_REQUIRED', trigger: 'AMOUNT_MISMATCH' });
    return { status: 409, code: 'REVIEW_REQUIRED' };
  }
  return { id: await addVerification(db, b, { observed: Number(tx.amount), md5, tx: tx.hash || null, binding: 1 }) };
}

// A PRINTING job with no result within the deadline becomes UNCERTAIN.
async function sweep(db) {
  const cutoff = new Date(Date.now() - state.PRINT_DEADLINE_MS).toISOString();
  await db.prepare("UPDATE kiosk_tickets SET print_status = 'UNCERTAIN' WHERE print_status = 'PRINTING' AND print_started_at < ?").run(cutoff);
}

/* ---------------- customer: get the QR (a new one invalidates the old) ---------------- */

router.post('/api/bookings/:id/kiosk-ticket/:op(issue|reissue)', rateLimit({ max: 5, windowMs: 10 * 60_000 }), auth, customerOnly, async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const db = getDb();
  const b = await loadBooking(db, req.params.id);
  if (!b || b.user_id !== req.user.id) return fail(res, 404, 'NOT_FOUND', 'Booking not found');
  const paid = await verifyPayment(db, b);
  if (!paid.id) return fail(res, paid.status, paid.code, STAFF_MESSAGE);
  const start = showStart(b.show_date, b.start_time);
  if (start === null) return fail(res, 422, 'BAD_SHOWTIME', STAFF_MESSAGE);
  const { expiresAtMs, fallbackUsed } = expiry(start, b.runtime);
  if (Date.now() > expiresAtMs) return fail(res, 410, 'EXPIRED', 'This ticket has expired.');

  const token = K.newToken();
  const hash = K.hmac(PEPPER, token);
  const existing = await db.prepare('SELECT * FROM kiosk_tickets WHERE booking_id = ?').get(b.booking_id);
  if (!existing) {
    const info = await db
      .prepare('INSERT INTO kiosk_tickets (booking_id,verification_id,token_hash,expires_at,expiry_basis,fallback_used,created_at) VALUES (?,?,?,?,?,?,?)')
      .run(b.booking_id, paid.id, hash, new Date(expiresAtMs).toISOString(), fallbackUsed ? 'FALLBACK' : 'RUNTIME', fallbackUsed ? 1 : 0, nowIso());
    if (fallbackUsed) await audit(db, 'SYSTEM', null, 'FALLBACK_RUNTIME', 'kiosk_ticket', info.lastInsertRowid, { runtime: b.runtime }, 'WARN');
  } else {
    const r = await db
      .prepare(
        `UPDATE kiosk_tickets SET prev_token_hash = token_hash, token_hash = ?, token_version = token_version + 1, rotated_at = ?
         WHERE booking_id = ? AND print_status = 'ISSUED' AND token_status = 'ISSUED' AND expires_at > ?`
      )
      .run(hash, nowIso(), b.booking_id, nowIso());
    if (r.changes !== 1) {
      const code = existing.print_status === 'PRINTED' ? 'ALREADY_PRINTED' : existing.print_status === 'REVIEW_REQUIRED' ? 'REVIEW_REQUIRED' : 'BUSY_OR_STAFF';
      return fail(res, 409, code, STAFF_MESSAGE);
    }
  }
  res.json({
    token,
    expiresAt: new Date(expiresAtMs).toISOString(),
    notice: existing ? 'Your previous QR code no longer works. Use this new one.' : undefined,
  });
});

/* ---------------- kiosk device ---------------- */

router.post('/api/kiosk/enroll', rateLimit({ max: 10 }), async (req, res) => {
  const { setupCode, publicKey, agentVersion } = req.body || {};
  if (!setupCode || !K.isEd25519(publicKey)) return fail(res, 400, 'BAD_REQUEST', 'Invalid enrollment request');
  const db = getDb();
  const hash = K.hmac(PEPPER, String(setupCode));
  const device = await db.prepare('SELECT device_id FROM kiosk_devices WHERE setup_code_hash = ?').get(hash);
  if (!device) return fail(res, 404, 'BAD_CODE', 'Enrollment failed');
  const r = await db
    .prepare(
      `UPDATE kiosk_devices SET public_key = ?, status = 'ACTIVE', setup_code_used_at = ?, setup_code_hash = NULL, agent_version = ?
       WHERE device_id = ? AND status = 'PENDING' AND setup_code_expires_at > ?`
    )
    .run(publicKey, nowIso(), String(agentVersion || ''), device.device_id, nowIso());
  if (r.changes !== 1) return fail(res, 410, 'CODE_EXPIRED', 'Enrollment failed');
  await audit(db, 'DEVICE', device.device_id, 'ENROLL', 'kiosk_device', device.device_id);
  res.json({ deviceId: device.device_id });
});

async function deviceAuth(req, res, next) {
  const db = getDb();
  const deviceId = Number(req.get('X-Kiosk-Device'));
  const device = Number.isInteger(deviceId) ? await db.prepare('SELECT * FROM kiosk_devices WHERE device_id = ?').get(deviceId) : null;
  if (device?.status === 'REVOKED') return fail(res, 403, 'DEVICE_REVOKED', 'Device not allowed');
  if (device?.locked_until && device.locked_until > nowIso()) return fail(res, 423, 'DEVICE_LOCKED', 'Device locked');
  const signed = {
    deviceId,
    counter: Number(req.get('X-Kiosk-Counter')),
    ts: req.get('X-Kiosk-Ts'),
    method: req.method,
    path: req.originalUrl.split('?')[0],
    body: req.body,
  };
  let ok = K.verifyDeviceRequest(device, signed, req.get('X-Kiosk-Signature'));
  if (ok) {
    // atomic: a replayed counter changes no row
    const r = await db
      .prepare('UPDATE kiosk_devices SET last_counter = ?, last_seen_at = ?, failed_count = 0 WHERE device_id = ? AND last_counter < ?')
      .run(signed.counter, nowIso(), deviceId, signed.counter);
    ok = r.changes === 1;
  }
  if (!ok) {
    if (device) {
      const failed = Number(device.failed_count) + 1;
      await db
        .prepare('UPDATE kiosk_devices SET failed_count = ?, locked_until = ? WHERE device_id = ?')
        .run(failed % 5, failed >= 5 ? new Date(Date.now() + 15 * 60_000).toISOString() : null, deviceId);
    }
    return fail(res, 401, 'DEVICE_AUTH_FAILED', 'Device not recognised');
  }
  req.device = device;
  next();
}

// -> { db, kt, b, result }, or null after an HTTP failure was already sent
async function resolveToken(req, res) {
  const token = String(req.body?.token || '').trim();
  if (!K.TOKEN_SHAPE.test(token)) {
    fail(res, 400, 'INVALID_TOKEN', 'This QR code is not valid');
    return null;
  }
  const db = getDb();
  await sweep(db);
  const hash = K.hmac(PEPPER, token);
  const kt = await db.prepare('SELECT * FROM kiosk_tickets WHERE token_hash = ?').get(hash);
  if (!kt) {
    const old = await db.prepare('SELECT kiosk_ticket_id FROM kiosk_tickets WHERE prev_token_hash = ?').get(hash);
    fail(res, old ? 410 : 404, old ? 'TOKEN_ROTATED' : 'NOT_FOUND', 'This QR code cannot be used');
    return null;
  }
  const b = await loadBooking(db, kt.booking_id);
  if (!b) {
    fail(res, 404, 'NOT_FOUND', 'This QR code cannot be used');
    return null;
  }

  let reviewRequired = await flagged(db, b.booking_id);
  // payment recorded on a booking that was already cancelled or expired -> review
  if (!reviewRequired && ['CANCELLED', 'EXPIRED'].includes(b.status) && b.payment_status === 'PAID') {
    await addVerification(db, b, { observed: Number(b.amount), for: 'VERIFY', review: 'REVIEW_REQUIRED', trigger: 'LATE_PAYMENT' });
    await db.prepare("UPDATE kiosk_tickets SET print_status = 'REVIEW_REQUIRED' WHERE kiosk_ticket_id = ? AND print_status <> 'PRINTED'").run(kt.kiosk_ticket_id);
    reviewRequired = true;
  }
  let result = judge(
    {
      reviewRequired,
      printStatus: kt.print_status,
      tokenStatus: kt.token_status,
      bookingStatus: b.status,
      paymentStatus: b.payment_status,
      startMs: showStart(b.show_date, b.start_time),
      expiresAtMs: Date.parse(kt.expires_at),
    },
    Date.now()
  );
  // VALID also needs a binding payment verification (payment_status alone is never trusted)
  if (result === 'VALID' && !(await binding(db, b.booking_id))) result = 'UNPAID';
  return { db, kt, b, result };
}

router.post('/api/kiosk/verify', rateLimit({ max: 60 }), deviceAuth, async (req, res) => {
  const r = await resolveToken(req, res);
  if (!r) return;
  res.json({ result: r.result, ticket: r.result === 'REVIEW_REQUIRED' ? undefined : await ticketView(r.db, r.b) });
});

const storedEvent = (db, ticketId, action, key) =>
  db.prepare('SELECT response_status, response_json FROM kiosk_print_events WHERE kiosk_ticket_id = ? AND action = ? AND idempotency_key = ?').get(ticketId, action, key);

function saveEvent(db, e) {
  return db
    .prepare(
      `INSERT INTO kiosk_print_events (kiosk_ticket_id,device_id,print_session_id,action,idempotency_key,response_status,response_json,outcome,evidence_json,created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?)`
    )
    .run(e.ticketId, e.deviceId, e.sessionId, e.action, e.key, e.status, JSON.stringify(e.body), e.outcome || null,
      e.evidence ? JSON.stringify(e.evidence) : null, nowIso());
}

router.post('/api/kiosk/print-start', deviceAuth, async (req, res) => {
  const key = req.get('Idempotency-Key');
  if (!key) return fail(res, 400, 'BAD_REQUEST', 'Missing idempotency key');
  const r = await resolveToken(req, res);
  if (!r) return;
  const { db, kt, b, result } = r;
  const seen = await storedEvent(db, kt.kiosk_ticket_id, 'PRINT_START', key);
  if (seen) return res.status(seen.response_status).json(JSON.parse(seen.response_json));
  if (result !== 'VALID') return fail(res, 409, result, STAFF_MESSAGE);
  const sessionId = `ps_${crypto.randomBytes(12).toString('hex')}`;
  const changed = await db
    .prepare(
      `UPDATE kiosk_tickets SET print_status = 'PRINTING', print_session_id = ?, print_started_at = ?, device_id = ?
       WHERE kiosk_ticket_id = ? AND print_status = 'ISSUED' AND token_status = 'ISSUED' AND expires_at > ?`
    )
    .run(sessionId, nowIso(), req.device.device_id, kt.kiosk_ticket_id, nowIso());
  if (changed.changes !== 1) return fail(res, 409, 'BUSY', STAFF_MESSAGE);
  const body = { printSessionId: sessionId, deadlineMs: state.PRINT_DEADLINE_MS, ticket: await ticketView(db, b) };
  await saveEvent(db, { ticketId: kt.kiosk_ticket_id, deviceId: req.device.device_id, sessionId, action: 'PRINT_START', key, status: 200, body });
  res.json(body);
});

router.post('/api/kiosk/print-result', deviceAuth, async (req, res) => {
  const key = req.get('Idempotency-Key');
  const { printSessionId, outcome, evidence } = req.body || {};
  if (!key || !['COMPLETED', 'NOT_STARTED', 'UNKNOWN', 'FAILED'].includes(outcome)) return fail(res, 400, 'BAD_REQUEST', 'Invalid print result');
  const db = getDb();
  await sweep(db);
  const kt = await db.prepare('SELECT * FROM kiosk_tickets WHERE print_session_id = ?').get(String(printSessionId));
  if (!kt || kt.device_id !== req.device.device_id) return fail(res, 404, 'UNKNOWN_SESSION', STAFF_MESSAGE);
  const seen = await storedEvent(db, kt.kiosk_ticket_id, 'PRINT_RESULT', key);
  if (seen) return res.status(seen.response_status).json(JSON.parse(seen.response_json));
  if (outcome === 'COMPLETED') {
    const good = evidence && evidence.printSessionId === printSessionId && evidence.state === 'COMPLETED' && (evidence.mock !== true || allowMockPrinter());
    if (!good) return fail(res, 422, 'EVIDENCE_REJECTED', STAFF_MESSAGE);
  }
  // a late result never changes the state by itself
  const to = kt.print_status === 'PRINTING' ? state.next('PRINTING', outcome, kt.print_attempts) : null;
  let status = 409;
  let body = { error: STAFF_MESSAGE, code: 'STATE_CONFLICT' };
  if (to) {
    const printed = to === 'PRINTED';
    const changed = await db
      .prepare(
        `UPDATE kiosk_tickets SET print_status = ?, print_attempts = print_attempts + ?, printed_at = ?, token_status = ?
         WHERE kiosk_ticket_id = ? AND print_status = 'PRINTING' AND print_session_id = ?`
      )
      .run(to, outcome === 'NOT_STARTED' ? 1 : 0, printed ? nowIso() : null, printed ? 'USED' : kt.token_status, kt.kiosk_ticket_id, printSessionId);
    if (changed.changes === 1) {
      status = 200;
      body = { printStatus: to };
    }
  }
  await saveEvent(db, { ticketId: kt.kiosk_ticket_id, deviceId: req.device.device_id, sessionId: printSessionId, action: 'PRINT_RESULT', key, status, body, outcome, evidence });
  res.status(status).json(body);
});

/* ---------------- TEST ONLY: sandbox payment confirm ---------------- */

router.post(
  '/api/kiosk/sandbox/confirm-payment',
  (req, res, next) => (sandbox() ? next() : fail(res, 404, 'NOT_FOUND', 'Not found')),
  auth,
  role('MANAGER'),
  async (req, res) => {
    const db = getDb();
    const b = await loadBooking(db, req.body?.bookingId);
    if (!b) return fail(res, 404, 'NOT_FOUND', 'Booking not found');
    if (!['PENDING', 'CONFIRMED'].includes(b.status) || b.method !== 'KHQR' || !(Number(b.total_price) > 0))
      return fail(res, 409, 'NOT_CONFIRMABLE', 'This booking cannot be confirmed');
    await db.transaction(async () => {
      await db.prepare("UPDATE payments SET payment_status = 'PAID' WHERE booking_id = ? AND payment_status = 'PENDING'").run(b.booking_id);
      await db.prepare("UPDATE bookings SET status = 'CONFIRMED' WHERE booking_id = ? AND status = 'PENDING'").run(b.booking_id);
      if (!(await binding(db, b.booking_id))) await addVerification(db, b, { source: 'SANDBOX', observed: Number(b.amount), binding: 1 });
      await audit(db, 'USER', req.user.id, 'SANDBOX_CONFIRM', 'booking', b.booking_id, {}, 'WARN');
    })();
    res.json({ ok: true });
  }
);

/* ---------------- manager ---------------- */

const manager = [auth, role('MANAGER')];

router.post('/api/manager/kiosks', ...manager, async (req, res) => {
  const label = String(req.body?.label || '').trim();
  if (!label) return fail(res, 400, 'BAD_REQUEST', 'A label is required');
  const db = getDb();
  if (await db.prepare('SELECT device_id FROM kiosk_devices WHERE label = ?').get(label)) return fail(res, 409, 'LABEL_TAKEN', 'That label is already used');
  const setupCode = K.newSetupCode();
  const expiresAt = new Date(Date.now() + 15 * 60_000).toISOString();
  const info = await db
    .prepare('INSERT INTO kiosk_devices (label,location,setup_code_hash,setup_code_expires_at,created_by,created_at) VALUES (?,?,?,?,?,?)')
    .run(label, String(req.body?.location || ''), K.hmac(PEPPER, setupCode), expiresAt, req.user.id, nowIso());
  await audit(db, 'USER', req.user.id, 'CREATE_DEVICE', 'kiosk_device', info.lastInsertRowid);
  res.set('Cache-Control', 'no-store').json({ deviceId: info.lastInsertRowid, setupCode, expiresAt });
});

router.post('/api/manager/kiosks/:id/revoke', ...manager, async (req, res) => {
  const db = getDb();
  const r = await db
    .prepare("UPDATE kiosk_devices SET status = 'REVOKED', revoked_at = ?, revoked_by = ?, revoke_reason = ? WHERE device_id = ?")
    .run(nowIso(), req.user.id, String(req.body?.reason || ''), req.params.id);
  if (r.changes !== 1) return fail(res, 404, 'NOT_FOUND', 'Device not found');
  await audit(db, 'USER', req.user.id, 'REVOKE_DEVICE', 'kiosk_device', Number(req.params.id), {}, 'WARN');
  res.json({ ok: true });
});

router.post('/api/manager/staff', ...manager, async (req, res) => {
  const { username, email, password, fullName } = req.body || {};
  if (!username || !email || String(password || '').length < 8)
    return fail(res, 400, 'BAD_REQUEST', 'Username, email and a password of 8+ characters are required');
  const db = getDb();
  if (await db.prepare('SELECT user_id FROM users WHERE email = ? OR username = ?').get(email, username))
    return fail(res, 409, 'TAKEN', 'Email or username already used');
  const info = await db
    .prepare('INSERT INTO users (username,email,password_hash,role,full_name,phone) VALUES (?,?,?,?,?,?)')
    .run(username, email, bcrypt.hashSync(String(password), 10), 'TICKET_STAFF', fullName || null, null);
  await audit(db, 'USER', req.user.id, 'CREATE_STAFF', 'user', info.lastInsertRowid);
  res.json({ userId: info.lastInsertRowid });
});

router.get('/api/manager/kiosk/fallback-runtime', ...manager, async (req, res) => {
  res.json(
    await getDb()
      .prepare(
        `SELECT k.kiosk_ticket_id, m.title, m.runtime, st.show_date, st.start_time FROM kiosk_tickets k
         JOIN bookings b ON b.booking_id = k.booking_id
         JOIN showtimes st ON st.showtime_id = b.showtime_id
         JOIN movies m ON m.movie_id = st.movie_id
         WHERE k.fallback_used = 1 ORDER BY k.kiosk_ticket_id DESC`
      )
      .all()
  );
});

/* ---------------- staff (TICKET_STAFF or MANAGER): print state only ---------------- */

const staff = [auth, role('TICKET_STAFF', 'MANAGER')];

router.get('/api/staff/kiosk/tickets', ...staff, async (req, res) => {
  const db = getDb();
  await sweep(db);
  res.json(
    await db
      .prepare(
        `SELECT k.kiosk_ticket_id, b.booking_ref, k.print_status, k.print_attempts, k.print_started_at FROM kiosk_tickets k
         JOIN bookings b ON b.booking_id = k.booking_id
         WHERE k.print_status IN ('UNCERTAIN','FAILED_NEEDS_STAFF','REVIEW_REQUIRED') ORDER BY k.kiosk_ticket_id DESC`
      )
      .all()
  );
});

const STAFF_ACTIONS = { retry: ['RETRY', 'RETRY'], 'mark-printed': ['MARK_PRINTED', 'MARK_PRINTED'], 'flag-investigation': ['FLAG', 'FLAG_INVESTIGATION'] };

router.post('/api/staff/kiosk/tickets/:id/:op(retry|mark-printed|flag-investigation)', ...staff, async (req, res) => {
  const [event, action] = STAFF_ACTIONS[req.params.op];
  const reason = String(req.body?.reason || '').trim();
  const physical = req.body?.physicalCheck === true;
  if (reason.length < 10 || (event !== 'FLAG' && !physical))
    return fail(res, 400, 'STAFF_ACTION_INVALID', 'A reason of 10+ characters and a physical check are required');
  const db = getDb();
  await sweep(db);
  const kt = await db.prepare('SELECT * FROM kiosk_tickets WHERE kiosk_ticket_id = ?').get(req.params.id);
  if (!kt) return fail(res, 404, 'NOT_FOUND', 'Ticket not found');
  const to = state.next(kt.print_status, event);
  if (!to) return fail(res, 409, 'STATE_CONFLICT', 'Not allowed in this state');
  const b = event === 'FLAG' ? await loadBooking(db, kt.booking_id) : null;
  let done = false;
  await db.transaction(async () => {
    const r = await db
      .prepare('UPDATE kiosk_tickets SET print_status = ?, print_attempts = print_attempts + ?, printed_at = ?, token_status = ? WHERE kiosk_ticket_id = ? AND print_status = ?')
      .run(to, event === 'RETRY' ? 1 : 0, to === 'PRINTED' ? nowIso() : null, to === 'PRINTED' ? 'USED' : kt.token_status, kt.kiosk_ticket_id, kt.print_status);
    if (r.changes !== 1) return;
    if (event === 'FLAG') await addVerification(db, b, { for: 'STAFF', review: 'REVIEW_REQUIRED', trigger: 'STAFF_FLAG' });
    await db
      .prepare('INSERT INTO staff_actions (kiosk_ticket_id,actor_user_id,actor_role,action,reason,physical_check,from_print_status,to_print_status,created_at) VALUES (?,?,?,?,?,?,?,?,?)')
      .run(kt.kiosk_ticket_id, req.user.id, req.userRole, action, reason, physical ? 1 : 0, kt.print_status, to, nowIso());
    await audit(db, 'USER', req.user.id, action, 'kiosk_ticket', kt.kiosk_ticket_id, { reason }, 'WARN');
    done = true;
  })();
  if (!done) return fail(res, 409, 'STATE_CONFLICT', 'Not allowed in this state');
  res.json({ printStatus: to });
});

module.exports = router;
