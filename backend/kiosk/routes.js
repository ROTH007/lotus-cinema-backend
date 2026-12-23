// Kiosk Phase 2 API. Mounted by server.js only when KIOSK_ENABLED_SERVER === 'true'.
const express = require('express');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const { getDb } = require('../db');
const { auth, requireKioskStaff } = require('../config/auth');
const { customerOnly } = require('../utils/bookingRole');
const { rateLimit } = require('../utils/rateLimit');
const { asyncRouter } = require('../utils/asyncHandler');
const { matches } = require('../utils/bookingHolds');
const { branchesByCinema } = require('../utils/showtimeBranch');
const { managerScope, scopedRole, inScope } = require('../utils/managerScope');
const bakong = require('../bakong');
const K = require('./crypto');
const { sandbox, insertVerification: addVerification } = require('./verification');
const { judge, showStart, expiry } = require('./judge');
const state = require('./printState');
const { kioskState, lastContactSeconds } = require('../utils/kioskState');

const PEPPER = process.env.KIOSK_TOKEN_PEPPER;
// Test-only switches. Both stay off in production.
const allowMockPrinter = () => process.env.KIOSK_ALLOW_MOCK_PRINTER === 'true';

const router = asyncRouter(express.Router());
router.use(require('./staffGate')());
const nowIso = () => new Date().toISOString();
const fail = (res, status, code, error) => res.status(status).json({ error, code });
const STAFF_MESSAGE = 'Please see our staff.';

async function audit(db, actorType, actorId, action, entity, entityId, detail, severity = 'INFO', ip = null) {
  await db
    .prepare('INSERT INTO audit_log (actor_type,actor_id,action,entity,entity_id,severity,detail_json,ip,created_at) VALUES (?,?,?,?,?,?,?,?,?)')
    .run(actorType, actorId, action, entity, entityId, severity, JSON.stringify(detail || {}), ip, nowIso());
}

const locked = (device) => !!device?.locked_until && device.locked_until > nowIso();

// Bad signatures are counted per IP address, never per device: forged requests naming a kiosk must not
// stop that kiosk. Only failed requests are counted, so a correctly signed one is never refused here.
// shortcut: in memory, per server process.
const FORGED_MAX = 10;
const FORGED_WINDOW_MS = 15 * 60_000;
const forged = new Map(); // ip -> { count, start }
function countForged(ip) {
  const now = Date.now();
  if (forged.size > 1000) for (const [k, h] of forged) if (now - h.start >= FORGED_WINDOW_MS) forged.delete(k);
  let h = forged.get(ip);
  if (!h || now - h.start >= FORGED_WINDOW_MS) forged.set(ip, (h = { count: 0, start: now }));
  return ++h.count;
}

// Role from the users table (not the token), so a demotion takes effect at once.
const role = (...allowed) => async (req, res, next) => {
  const user = req.account; // read by `auth` in the same request
  if (!user || Number(user.user_id) !== req.user?.id || !allowed.includes(user.role)) return fail(res, 403, 'FORBIDDEN', 'You do not have access to this.');
  req.userRole = user.role;
  next();
};

/* ---------------- booking data ---------------- */

function loadBooking(db, bookingId) {
  return db
    .prepare(
      `SELECT b.booking_id, b.booking_ref, b.user_id, b.status, b.total_price,
              m.title, m.title_km, m.poster_url, m.runtime,
              st.show_date, st.start_time, h.hall_name, h.cinema_id, c.name AS cinema,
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
  const device = await db.prepare('SELECT * FROM kiosk_devices WHERE setup_code_hash = ?').get(hash);
  const refuse = async (status, code) => {
    await audit(db, 'SYSTEM', null, 'ENROLL_FAILED', 'kiosk_device', device?.device_id ?? null, { code }, 'WARN', req.ip);
    return fail(res, status, code, 'Enrollment failed');
  };
  if (!device) return refuse(404, 'BAD_CODE');
  if (!device.cinema_id) return refuse(409, 'DEVICE_NEEDS_BRANCH');
  if (locked(device)) return refuse(423, 'DEVICE_LOCKED');
  // The counter, failure count and lock are left as they are: enrolling again clears nothing.
  const r = await db
    .prepare(
      `UPDATE kiosk_devices SET public_key = ?, status = 'ACTIVE', setup_code_used_at = ?, setup_code_hash = NULL, agent_version = ?
       WHERE device_id = ? AND setup_code_hash = ? AND status <> 'REVOKED' AND cinema_id IS NOT NULL AND setup_code_expires_at > ?
         AND (locked_until IS NULL OR locked_until <= ?)`
    )
    .run(publicKey, nowIso(), String(agentVersion || ''), device.device_id, hash, nowIso(), nowIso());
  if (r.changes !== 1) return refuse(410, 'CODE_EXPIRED');
  await audit(db, 'DEVICE', device.device_id, device.public_key ? 'RE_ENROLL' : 'ENROLL', 'kiosk_device', device.device_id, {}, 'INFO', req.ip);
  res.json({ deviceId: device.device_id, counter: Number(device.last_counter) });
});

async function deviceAuth(req, res, next) {
  const db = getDb();
  const deviceId = Number(req.get('X-Kiosk-Device'));
  const device = Number.isInteger(deviceId) ? await db.prepare('SELECT * FROM kiosk_devices WHERE device_id = ?').get(deviceId) : null;
  const signed = {
    deviceId,
    counter: Number(req.get('X-Kiosk-Counter')),
    ts: req.get('X-Kiosk-Ts'),
    method: req.method,
    path: req.originalUrl.split('?')[0],
    body: req.body,
  };
  // Signature first, whatever the status, so only the real device learns that it is revoked or unassigned.
  let ok = !!device && K.verifyDeviceRequest({ ...device, status: 'ACTIVE' }, signed, req.get('X-Kiosk-Signature'));
  if (ok && device.status === 'REVOKED') return fail(res, 403, 'DEVICE_REVOKED', 'Device not allowed');
  // Only a manager sets a lock; forged requests never do.
  if (ok && locked(device)) return fail(res, 423, 'DEVICE_LOCKED', 'Device not allowed');
  if (ok) ok = device.status === 'ACTIVE' || device.status === 'NEEDS_BRANCH';
  if (ok) {
    // atomic: a replayed counter changes no row
    const r = await db
      .prepare('UPDATE kiosk_devices SET last_counter = ?, last_seen_at = ?, failed_count = 0 WHERE device_id = ? AND last_counter < ?')
      .run(signed.counter, nowIso(), deviceId, signed.counter);
    ok = r.changes === 1;
  }
  if (!ok) {
    const count = countForged(req.ip);
    // the audit log cannot be emptied, so a flood is recorded once per window, not once per request
    if (count <= FORGED_MAX + 1) {
      if (device)
        await db.prepare('UPDATE kiosk_devices SET failed_count = failed_count + 1, last_failed_at = ? WHERE device_id = ?').run(nowIso(), deviceId);
      await audit(db, 'SYSTEM', null, count > FORGED_MAX ? 'DEVICE_AUTH_RATE_LIMITED' : 'DEVICE_AUTH_FAILED', 'kiosk_device', device?.device_id ?? null, {}, 'WARN', req.ip);
    }
    if (count > FORGED_MAX) return fail(res, 429, 'TOO_MANY_ATTEMPTS', 'Too many attempts');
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
  if (req.device.status !== 'ACTIVE' || !req.device.cinema_id) {
    fail(res, 403, 'DEVICE_NEEDS_BRANCH', STAFF_MESSAGE);
    return null;
  }
  const db = getDb();
  const hash = K.hmac(PEPPER, token);
  let kt = await db.prepare('SELECT * FROM kiosk_tickets WHERE token_hash = ?').get(hash);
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
  // Another cinema's ticket: no details go back and nothing about the ticket changes.
  // Branch activity is deliberately not checked here: a ticket already sold stays printable.
  if (Number(b.cinema_id) !== Number(req.device.cinema_id)) {
    await audit(db, 'DEVICE', req.device.device_id, 'WRONG_CINEMA', 'kiosk_ticket', kt.kiosk_ticket_id, {}, 'WARN', req.ip);
    fail(res, 403, 'WRONG_CINEMA', STAFF_MESSAGE);
    return null;
  }
  await sweep(db);
  kt = await db.prepare('SELECT * FROM kiosk_tickets WHERE kiosk_ticket_id = ?').get(kt.kiosk_ticket_id);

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

// The limit comes after the signature check, so unsigned traffic cannot use up a kiosk's allowance.
// Heartbeat: a signed no-op sent by the kiosk agent every 60 seconds. deviceAuth does all the work (signature, counter, lock, revoke) and
// records last_seen_at; this route only answers. Same authentication as every other kiosk call: an unsigned or replayed one is refused.
router.post('/api/kiosk/heartbeat', rateLimit({ max: 20 }), deviceAuth, async (req, res) => {
  const version = String(req.body?.agentVersion || '').slice(0, 20);
  if (version && version !== req.device.agent_version) await getDb().prepare('UPDATE kiosk_devices SET agent_version = ? WHERE device_id = ?').run(version, req.device.device_id);
  res.set('Cache-Control', 'no-store').json({ ok: true, serverTime: nowIso(), status: req.device.status });
});

router.post('/api/kiosk/verify', deviceAuth, requireKioskStaff, rateLimit({ max: 60 }), async (req, res) => {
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

// Paid tickets print at inactive branches; entry gate is separate and not built yet.
router.post('/api/kiosk/print-start', deviceAuth, requireKioskStaff, async (req, res) => {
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

router.post('/api/kiosk/print-result', deviceAuth, requireKioskStaff, async (req, res) => {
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

// Role and cinema come from the users table (utils/managerScope.js). A branch manager (req.scope.cinemaId set)
// reaches only the devices of their own cinema; a head manager reaches all of them.
const manager = [auth, managerScope];
const OTHER_CINEMA = ['FORBIDDEN', 'This belongs to another cinema.'];
// For a branch manager an unknown device and another cinema's device answer the same, so ids reveal nothing.
const deviceDenied = (req, device) => req.scope.cinemaId !== null && (!device || !inScope(req, device.cinema_id));
const headOnly = (req, res) => req.scope.cinemaId === null || (fail(res, 403, 'HEAD_MANAGER_ONLY', 'Head manager access only.'), false);

const cinemaExists = async (db, id) => Number.isInteger(id) && id > 0 && !!(await db.prepare('SELECT cinema_id FROM cinemas WHERE cinema_id = ?').get(id));
const findDevice = (db, id) => db.prepare('SELECT * FROM kiosk_devices WHERE device_id = ?').get(Number(id) || 0);
const CODE_MINUTES = 15;
const newCode = () => ({ setupCode: K.newSetupCode(), expiresAt: new Date(Date.now() + CODE_MINUTES * 60_000).toISOString() });

router.post('/api/manager/kiosks', ...manager, async (req, res) => {
  const label = String(req.body?.label || '').trim();
  if (!label) return fail(res, 400, 'BAD_REQUEST', 'A label is required');
  const db = getDb();
  const cinemaId = Number(req.body?.cinemaId);
  if (!(await cinemaExists(db, cinemaId))) return fail(res, 400, 'BAD_CINEMA', 'Choose a cinema');
  if (!inScope(req, cinemaId)) return fail(res, 403, ...OTHER_CINEMA);
  if (await db.prepare('SELECT device_id FROM kiosk_devices WHERE label = ?').get(label)) return fail(res, 409, 'LABEL_TAKEN', 'That label is already used');
  const { setupCode, expiresAt } = newCode();
  const info = await db
    .prepare('INSERT INTO kiosk_devices (label,location,cinema_id,setup_code_hash,setup_code_expires_at,created_by,created_at) VALUES (?,?,?,?,?,?,?)')
    .run(label, String(req.body?.location || ''), cinemaId, K.hmac(PEPPER, setupCode), expiresAt, req.user.id, nowIso());
  await audit(db, 'USER', req.user.id, 'CREATE_DEVICE', 'kiosk_device', info.lastInsertRowid, { cinemaId });
  res.set('Cache-Control', 'no-store').json({ deviceId: info.lastInsertRowid, setupCode, expiresAt });
});

// No keys or hashes leave the server.
router.get('/api/manager/kiosks', ...manager, async (req, res) => {
  const db = getDb();
  const rows = await db
    .prepare(
      `SELECT d.device_id, d.label, d.location, d.status, d.cinema_id, c.name AS cinema, d.last_seen_at, d.locked_until,
              d.failed_count, d.last_failed_at, d.agent_version
       FROM kiosk_devices d LEFT JOIN cinemas c ON c.cinema_id = d.cinema_id
       WHERE 1 = 1${req.scope.cinemaId === null ? '' : ' AND d.cinema_id = ?'}
       ORDER BY d.device_id`
    )
    .all(...(req.scope.cinemaId === null ? [] : [req.scope.cinemaId]));
  const branches = await branchesByCinema(db);
  const t = Date.now();
  res.json(rows.map((d) => ({ ...d, locked: locked(d), branch: branches.get(Number(d.cinema_id)) || null, state: kioskState(d, t), lastContactSeconds: lastContactSeconds(d, t) })));
});

// A new one-time code for the same device, to set its PC up again. The old key works until the code is used.
router.post('/api/manager/kiosks/:id/setup-code', ...manager, async (req, res) => {
  const db = getDb();
  const device = await findDevice(db, req.params.id);
  if (deviceDenied(req, device)) return fail(res, 403, ...OTHER_CINEMA);
  if (!device) return fail(res, 404, 'NOT_FOUND', 'Device not found');
  if (device.status === 'REVOKED') return fail(res, 409, 'DEVICE_REVOKED', 'This kiosk was revoked');
  if (!device.cinema_id) return fail(res, 409, 'DEVICE_NEEDS_BRANCH', 'Assign a cinema first');
  if (locked(device)) return fail(res, 423, 'DEVICE_LOCKED', 'Unlock this kiosk first');
  const { setupCode, expiresAt } = newCode();
  await db
    .prepare('UPDATE kiosk_devices SET setup_code_hash = ?, setup_code_expires_at = ?, setup_code_used_at = NULL WHERE device_id = ?')
    .run(K.hmac(PEPPER, setupCode), expiresAt, device.device_id);
  await audit(db, 'USER', req.user.id, 'ISSUE_SETUP_CODE', 'kiosk_device', device.device_id);
  res.set('Cache-Control', 'no-store').json({ deviceId: device.device_id, setupCode, expiresAt });
});

router.post('/api/manager/kiosks/:id/cinema', ...manager, async (req, res) => {
  const db = getDb();
  const cinemaId = Number(req.body?.cinemaId);
  if (!(await cinemaExists(db, cinemaId))) return fail(res, 400, 'BAD_CINEMA', 'Choose a cinema');
  const device = await findDevice(db, req.params.id);
  // Both the device and the target cinema must be the manager's own: a branch manager cannot move a kiosk away or in.
  if (deviceDenied(req, device) || !inScope(req, cinemaId)) return fail(res, 403, ...OTHER_CINEMA);
  if (!device) return fail(res, 404, 'NOT_FOUND', 'Device not found');
  const r = await db
    .prepare(
      `UPDATE kiosk_devices SET cinema_id = ?, status = CASE WHEN status = 'NEEDS_BRANCH' THEN 'ACTIVE' ELSE status END
       WHERE device_id = ? AND status <> 'REVOKED'`
    )
    .run(cinemaId, device.device_id);
  if (r.changes !== 1) return fail(res, 409, 'DEVICE_REVOKED', 'This kiosk was revoked');
  await audit(db, 'USER', req.user.id, 'ASSIGN_CINEMA', 'kiosk_device', device.device_id, { from: device.cinema_id ?? null, to: cinemaId }, 'WARN');
  res.json({ ok: true });
});

// For a kiosk that looks tampered with: it is refused until lockedUntil passes or a manager unlocks it.
router.post('/api/manager/kiosks/:id/lock', ...manager, async (req, res) => {
  const reason = String(req.body?.reason || '').trim();
  if (!reason || reason.length > 200) return fail(res, 400, 'BAD_REQUEST', 'A reason of up to 200 characters is required');
  // Stored times are compared as text, so keep one format. A time zone is required.
  const given = String(req.body?.lockedUntil || '');
  const ms = /^\d{4}-\d\d-\d\dT[\d:.]+(Z|[+-]\d\d:\d\d)$/.test(given) ? Date.parse(given) : NaN;
  const lockedUntil = Number.isNaN(ms) ? '' : new Date(ms).toISOString();
  if (!(lockedUntil > nowIso())) return fail(res, 400, 'BAD_LOCK_TIME', 'lockedUntil must be a future time with a time zone');
  const db = getDb();
  const device = await findDevice(db, req.params.id);
  if (deviceDenied(req, device)) return fail(res, 403, ...OTHER_CINEMA);
  if (!device) return fail(res, 404, 'NOT_FOUND', 'Device not found');
  if (device.status === 'REVOKED') return fail(res, 409, 'DEVICE_REVOKED', 'This kiosk was revoked');
  const r = await db
    .prepare(
      `UPDATE kiosk_devices SET locked_until = ?, lock_count = lock_count + 1
       WHERE device_id = ? AND status <> 'REVOKED' AND (locked_until IS NULL OR locked_until <= ?)`
    )
    .run(lockedUntil, device.device_id, nowIso());
  if (r.changes !== 1) {
    const current = await findDevice(db, device.device_id);
    return res.status(409).json({ error: 'This kiosk is already locked', code: 'ALREADY_LOCKED', deviceId: device.device_id, locked: locked(current), lockedUntil: current.locked_until });
  }
  await audit(db, 'USER', req.user.id, 'LOCK_DEVICE', 'kiosk_device', device.device_id, { reason, lockedUntil }, 'WARN', req.ip);
  res.json({ deviceId: device.device_id, locked: true, lockedUntil });
});

router.post('/api/manager/kiosks/:id/unlock',...manager, async (req, res) => {
  const db = getDb();
  if (req.scope.cinemaId !== null && deviceDenied(req, await findDevice(db, req.params.id))) return fail(res, 403, ...OTHER_CINEMA);
  const r = await db
    .prepare('UPDATE kiosk_devices SET locked_until = NULL, failed_count = 0, lock_count = 0 WHERE device_id = ?')
    .run(Number(req.params.id) || 0);
  if (r.changes !== 1) return fail(res, 404, 'NOT_FOUND', 'Device not found');
  await audit(db, 'USER', req.user.id, 'UNLOCK_DEVICE', 'kiosk_device', Number(req.params.id), {}, 'WARN');
  res.json({ ok: true });
});

router.post('/api/manager/kiosks/:id/revoke', ...manager, async (req, res) => {
  const db = getDb();
  if (req.scope.cinemaId !== null && deviceDenied(req, await findDevice(db, req.params.id))) return fail(res, 403, ...OTHER_CINEMA);
  const r = await db
    .prepare("UPDATE kiosk_devices SET status = 'REVOKED', revoked_at = ?, revoked_by = ?, revoke_reason = ? WHERE device_id = ?")
    .run(nowIso(), req.user.id, String(req.body?.reason || ''), req.params.id);
  if (r.changes !== 1) return fail(res, 404, 'NOT_FOUND', 'Device not found');
  await audit(db, 'USER', req.user.id, 'REVOKE_DEVICE', 'kiosk_device', Number(req.params.id), {}, 'WARN');
  res.json({ ok: true });
});

router.post('/api/manager/staff', ...manager, async (req, res) => {
  if (!headOnly(req, res)) return; // staff accounts are not tied to one cinema, so only the head manager creates them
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
         ${req.scope.cinemaId === null ? '' : 'JOIN halls h ON h.hall_id = st.hall_id AND h.cinema_id = ?'}
         JOIN movies m ON m.movie_id = st.movie_id
         WHERE k.fallback_used = 1 ORDER BY k.kiosk_ticket_id DESC`
      )
      .all(...(req.scope.cinemaId === null ? [] : [req.scope.cinemaId]))
  );
});

/* ---------------- staff (TICKET_STAFF or MANAGER): print state only ---------------- */

// A branch manager sees and acts on their own cinema's print problems only; TICKET_STAFF is not tied to a cinema.
const staff = [auth, scopedRole('TICKET_STAFF', 'MANAGER')];

router.get('/api/staff/kiosk/tickets', ...staff, async (req, res) => {
  const db = getDb();
  await sweep(db);
  res.json(
    await db
      .prepare(
        `SELECT k.kiosk_ticket_id, b.booking_ref, k.print_status, k.print_attempts, k.print_started_at FROM kiosk_tickets k
         JOIN bookings b ON b.booking_id = k.booking_id
         ${req.scope.cinemaId === null ? '' : 'JOIN showtimes st ON st.showtime_id = b.showtime_id JOIN halls h ON h.hall_id = st.hall_id AND h.cinema_id = ?'}
         WHERE k.print_status IN ('UNCERTAIN','FAILED_NEEDS_STAFF','REVIEW_REQUIRED') ORDER BY k.kiosk_ticket_id DESC`
      )
      .all(...(req.scope.cinemaId === null ? [] : [req.scope.cinemaId]))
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
  if (req.scope.cinemaId !== null) {
    const own = kt && (await loadBooking(db, kt.booking_id));
    if (!own || !inScope(req, own.cinema_id)) return fail(res, 403, ...OTHER_CINEMA);
  }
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
