// Phase 4 HR-4b: QR attendance scanning, STAFF-operated (a signed-in HR / Superadmin / head manager / branch manager at a phone or tablet). Never an unattended device:
// a photographed card is a bearer credential for attendance only, so a person compares the face on the preview with the person in front of them.
//   POST /api/hr/attendance/scan          { token, cinemaId }   PREVIEW: finds the card, decides the ONE action that is allowed at this branch now, writes NOTHING to attendance
//   POST /api/hr/attendance/scan/confirm  { ticket }            CONFIRM: re-checks everything and records through the SAME code as the manual buttons (the server clock)
// The QR token travels only in the preview request body. It is hashed (keyed, see hr/cardCrypto.js) and forgotten: it is not logged, not audited, not stored, not returned.
// The preview answer carries a single-use TICKET (a random string, stored only as its SHA-256) bound to this signed-in session, the card, the person, the branch, the shift and
// the action; it dies after 60 seconds, and a unique index (plus the per-person lock) lets exactly one confirmation through even when two arrive at the same instant.
// Unknown, revoked and ended cards all answer the same generic "not valid"; the real reason is only in card_scans. A person with nothing to record at THIS branch now is
// answered "nothing to record here" without a name or a photo, so a branch manager never learns who another branch's staff are.
const express = require('express');
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const { getDb } = require('../db');
const { auth } = require('../config/auth');
const { ROLES } = require('../config/roles');
const { scopedRole } = require('../utils/managerScope');
const { asyncRouter } = require('../utils/asyncHandler');
const { auditUser } = require('../utils/audit');
const { rateLimit } = require('../utils/rateLimit');
const { isMissingTable, isUniqueViolation } = require('../utils/dbErrors');
const shopTime = require('../utils/shopTime');
const S = require('../hr/shiftRules');
const { SCAN_DUPLICATE_SECONDS, pickAction } = require('../hr/scanRules');
const cardCrypto = require('../hr/cardCrypto');
const telegram = require('../utils/telegram'); // HR-5b: LotusBot alert on repeated unknown cards (the same point that writes the WARN audit row)
const hr = require('./hr');
const att = require('./hrAttendance');
const { ShiftError } = require('./hrShifts');
const { oneView, clash, canPlan, recordCheckIn, recordCheckOut } = att.shared;

const shopNow = () => shopTime.shopNow();
const TICKET_SECONDS = 60;
const TICKET_RE = /^ST1\.[A-Za-z0-9_-]{43}$/;
const clock = { now: () => Date.now() }; // the tests move it
const iso = (ms) => new Date(ms).toISOString();
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const toId = (v) => { const n = Number(v); return Number.isInteger(n) && n > 0 ? n : null; };
const number = (id) => `LC-${String(id).padStart(4, '0')}`;
const fail = (status, code, error, extra) => { throw new ShiftError(status, code, error, extra); };
const NO_STORE = (res) => res.set('Cache-Control', 'no-store');

// the same answer for every card that is not good: nothing tells an unknown token from a revoked or an ended one
const NOT_VALID = { status: 422, code: 'CARD_NOT_VALID', error: 'Card not valid.' };
function answer(res, e) {
  if (e instanceof ShiftError) return res.status(e.status).json(e.body);
  if (isMissingTable(e)) return res.status(503).json({ error: 'Card scanning is not set up on this database yet. Run the HR-4a and HR-4b SQL first.', code: 'SCANS_NOT_SET_UP' });
  return att.answer(res, e);
}
const wrap = (fn) => async (req, res) => { try { await fn(req, res); } catch (e) { answer(res, e); } };

const gate = [auth, scopedRole(ROLES.HR, ROLES.SUPERADMIN, ROLES.MANAGER)];
const scanLimit = rateLimit({ max: Number(process.env.HR_SCAN_LIMIT_PER_MIN) || 30, windowMs: 60_000, key: (req) => `hr:scan:${req.user && req.user.id}`, message: 'Too many scans. Wait a moment.' });

// the signed-in SESSION, not just the account: user, session version and the moment this login was issued (the token itself is never stored)
const sessionRef = (req) => {
  const c = jwt.decode((req.headers.authorization || '').slice(7)) || {};
  return sha(`${req.user.id}:${Number(c.tv) || 0}:${Number(c.iat) || 0}`);
};

const SCAN_COLS = ['kind', 'result', 'reason', 'scanned_by', 'cinema_id', 'card_id', 'employee_id', 'shift_id', 'action', 'attendance_id', 'ticket_hash', 'session_ref', 'expires_at', 'ticket_ref', 'created_at'];
async function logScan(db, f) {
  const row = { reason: null, card_id: null, employee_id: null, shift_id: null, action: null, attendance_id: null, ticket_hash: null, session_ref: null, expires_at: null, ticket_ref: null, ...f, created_at: iso(clock.now()) };
  const info = await db.prepare(`INSERT INTO card_scans (${SCAN_COLS.join(',')}) VALUES (${SCAN_COLS.map(() => '?').join(',')})`).run(...SCAN_COLS.map((c) => row[c]));
  return Number(info.lastInsertRowid);
}
const countSince = async (db, userId, results, ms) => Number((await db.prepare(`SELECT COUNT(*) AS n FROM card_scans WHERE scanned_by = ? AND result IN (${results.map(() => '?').join(',')}) AND created_at >= ?`).get(userId, ...results, iso(clock.now() - ms))).n);

const SHIFT_COLS = 's.shift_id, s.employee_id, s.cinema_id, s.kind, s.shift_date, s.start_time, s.end_date, s.end_time, s.status';
// what the person can do at `cinemaId` now: open records (anywhere) and planned shifts here without a live record
async function decide(db, employeeId, cinemaId, now) {
  const today = now.slice(0, 10);
  const openRows = await db.prepare(`SELECT ${SHIFT_COLS}, a.clock_in_at, a.clock_out_at FROM attendance a JOIN shifts s ON s.shift_id = a.shift_id
    WHERE a.employee_id = ? AND a.status = 'ACTIVE' AND a.clock_in_at IS NOT NULL AND a.clock_out_at IS NULL AND a.mark IS NULL`).all(employeeId);
  const plannedRows = await db.prepare(`SELECT ${SHIFT_COLS} FROM shifts s WHERE s.employee_id = ? AND s.cinema_id = ? AND s.kind = 'WORK' AND s.status = 'PLANNED'
    AND s.shift_date >= ? AND s.shift_date <= ? AND NOT EXISTS (SELECT 1 FROM attendance a WHERE a.shift_id = s.shift_id AND a.status = 'ACTIVE')`).all(employeeId, cinemaId, S.addDays(today, -1), S.addDays(today, 1));
  const open = openRows.map((r) => ({ cinemaId: Number(r.cinema_id), plan: S.fromRow(r), rec: { clockIn: r.clock_in_at, clockOut: null } }));
  const planned = plannedRows.map((r) => ({ plan: S.fromRow(r) }));
  const pick = pickAction({ now, cinemaId, open, planned });
  if (pick.action === 'IN') { const c = await clash(db, employeeId, 0, now, null); if (c) return { reason: c.code }; }
  return pick;
}

async function branchOf(db, req, cinemaId) {
  const known = cinemaId && await db.prepare('SELECT cinema_id FROM cinemas WHERE cinema_id = ?').get(cinemaId);
  if (!known || !canPlan(req, cinemaId)) fail(404, 'NOT_FOUND', 'Branch not found');
}

const router = asyncRouter(express.Router());

// ================= PREVIEW
router.post('/attendance/scan', ...gate, scanLimit, wrap(async (req, res) => {
  const db = getDb(); const b = req.body || {};
  const cinemaId = toId(b.cinemaId); if (!cinemaId) fail(400, 'BAD_INPUT', 'cinemaId must be a branch id.');
  await branchOf(db, req, cinemaId);
  if (!cardCrypto.configured()) fail(503, 'CARD_NOT_CONFIGURED', 'Cards are not set up on this server yet (the card secret is missing).');
  const me = req.user.id;
  if (await countSince(db, me, ['NOT_VALID_UNKNOWN', 'NOT_VALID_REVOKED', 'NOT_VALID_ENDED'], 60_000) >= 10) { res.set('Retry-After', '60'); return res.status(429).json({ error: 'Too many cards that are not valid. Wait a minute.', code: 'TOO_MANY_INVALID' }); }

  const cands = typeof b.token === 'string' && b.token.length <= 80 ? cardCrypto.hashCandidates(b.token) : []; // anything not shaped like a token: no candidates
  const card = cands.length ? await db.prepare(`SELECT card_id, employee_id, status, revoke_kind FROM employee_cards WHERE token_hash IN (${cands.map(() => '?').join(',')})`).get(...cands.map((c) => c.hash)) : null;
  const invalid = async (result, reason, f = {}) => {
    await logScan(db, { kind: 'PREVIEW', result, reason, scanned_by: me, cinema_id: cinemaId, ...f });
    if (result === 'NOT_VALID_UNKNOWN') { const n = await countSince(db, me, ['NOT_VALID_UNKNOWN'], 600_000); if (n >= 5 && n % 5 === 0) await auditUser(db, me, 'HR_CARD_SCAN_DENIED', 'user', me, { reason: 'UNKNOWN_REPEATED', count: n, cinemaId }, 'WARN', req.ip); if (n >= 5 && n % 5 === 0 && telegram.status().configured) telegram.after(async () => { const c = await db.prepare('SELECT name FROM cinemas WHERE cinema_id = ?').get(cinemaId); const m = telegram.text.hrScanUnknown({ key: `hr-scan-unknown:${me}:${Math.floor(Date.now() / 600000)}:${n}`, branch: c && c.name, count: n }); await telegram.alert(m.key, m.text); }); }
    else await auditUser(db, me, 'HR_CARD_SCAN_DENIED', 'employee', f.employee_id, { cardId: f.card_id, reason: result === 'NOT_VALID_ENDED' ? 'EMPLOYMENT_ENDED' : 'REVOKED', cinemaId }, 'WARN', req.ip);
    return NO_STORE(res).status(NOT_VALID.status).json({ error: NOT_VALID.error, code: NOT_VALID.code });
  };
  if (!card) return invalid('NOT_VALID_UNKNOWN', null);
  const cardId = Number(card.card_id), employeeId = Number(card.employee_id);
  const emp = await db.prepare('SELECT employee_id, full_name, full_name_km, position, department, status FROM employees WHERE employee_id = ?').get(employeeId);
  if (card.status !== 'ISSUED') return invalid(card.revoke_kind === 'EMPLOYMENT_ENDED' ? 'NOT_VALID_ENDED' : 'NOT_VALID_REVOKED', null, { card_id: cardId, employee_id: employeeId });
  if (!emp || emp.status === 'ENDED') return invalid('NOT_VALID_ENDED', null, { card_id: cardId, employee_id: employeeId });

  // the same card was recorded here a moment ago: show that, offer nothing
  const last = await db.prepare("SELECT created_at, action FROM card_scans WHERE card_id = ? AND cinema_id = ? AND result IN ('RECORDED_IN','RECORDED_OUT') ORDER BY scan_id DESC LIMIT 1").get(cardId, cinemaId);
  if (last && clock.now() - Date.parse(last.created_at) < SCAN_DUPLICATE_SECONDS * 1000) {
    await logScan(db, { kind: 'PREVIEW', result: 'DUPLICATE', reason: 'RECENT_RECORD', scanned_by: me, cinema_id: cinemaId, card_id: cardId, employee_id: employeeId, action: last.action });
    return NO_STORE(res).status(409).json({ error: 'This card was just recorded.', code: 'DUPLICATE_SCAN', action: last.action, secondsAgo: Math.floor((clock.now() - Date.parse(last.created_at)) / 1000), person: { fullName: emp.full_name, fullNameKm: emp.full_name_km || null } });
  }

  const now = shopNow();
  const pick = await decide(db, employeeId, cinemaId, now);
  if (!pick.action) {
    await logScan(db, { kind: 'PREVIEW', result: 'NO_ACTION', reason: String(pick.reason).slice(0, 40), scanned_by: me, cinema_id: cinemaId, card_id: cardId, employee_id: employeeId });
    return NO_STORE(res).status(409).json({ error: 'Nothing to record for this card at this branch right now.', code: 'NOTHING_TO_RECORD' }); // no name, no photo, no reason
  }

  const photo = await db.prepare("SELECT mime, data FROM employee_photos WHERE employee_id = ? AND status = 'ACTIVE'").get(employeeId);
  const shiftRow = await db.prepare(`SELECT ${SHIFT_COLS} FROM shifts s WHERE s.shift_id = ?`).get(pick.shiftId);
  const ticket = 'ST1.' + crypto.randomBytes(32).toString('base64url');
  const expiresMs = clock.now() + TICKET_SECONDS * 1000;
  await logScan(db, { kind: 'PREVIEW', result: 'PREVIEW_ALLOWED', scanned_by: me, cinema_id: cinemaId, card_id: cardId, employee_id: employeeId, shift_id: pick.shiftId, action: pick.action, ticket_hash: sha(ticket), session_ref: sessionRef(req), expires_at: iso(expiresMs) });
  const plan = S.fromRow(shiftRow);
  NO_STORE(res).json({
    ok: true, ticket, expiresAt: iso(expiresMs), expiresInSeconds: TICKET_SECONDS, action: pick.action,
    person: { number: number(employeeId), fullName: emp.full_name, fullNameKm: emp.full_name_km || null, position: emp.position, department: emp.department, onLeave: emp.status === 'ON_LEAVE' },
    shift: { id: plan.id, date: plan.date, startTime: plan.startTime, endDate: plan.endDate, endTime: plan.endTime, overnight: plan.overnight },
    photo: photo ? `data:${photo.mime};base64,${photo.data}` : null,
  });
}));

// ================= CONFIRM
router.post('/attendance/scan/confirm', ...gate, hr.writeLimit, wrap(async (req, res) => {
  const db = getDb(); const b = req.body || {};
  if (typeof b.ticket !== 'string' || !TICKET_RE.test(b.ticket)) fail(404, 'TICKET_INVALID', 'This confirmation is not valid. Scan the card again.');
  const row = await db.prepare("SELECT scan_id, scanned_by, cinema_id, card_id, employee_id, shift_id, action, session_ref, expires_at FROM card_scans WHERE ticket_hash = ? AND result = 'PREVIEW_ALLOWED'").get(sha(b.ticket));
  if (!row) fail(404, 'TICKET_INVALID', 'This confirmation is not valid. Scan the card again.');
  const t = { cinemaId: Number(row.cinema_id), cardId: Number(row.card_id), employeeId: Number(row.employee_id), shiftId: Number(row.shift_id), action: row.action, previewId: Number(row.scan_id) };
  const refuse = async (reason) => { try { await logScan(db, { kind: 'CONFIRM', result: 'CONFIRM_REFUSED', reason: String(reason).slice(0, 40), scanned_by: req.user.id, cinema_id: t.cinemaId, card_id: t.cardId, employee_id: t.employeeId, shift_id: t.shiftId, action: t.action, ticket_ref: t.previewId }); } catch { /* the refusal still goes out */ } };
  const stop = async (status, code, error, reason) => { await refuse(reason || code); fail(status, code, error); };

  // who may use it: this account, this session, a branch they may still work at
  if (Number(row.scanned_by) !== req.user.id || row.session_ref !== sessionRef(req)) await stop(404, 'TICKET_INVALID', 'This confirmation is not valid. Scan the card again.', 'WRONG_SESSION');
  if (!canPlan(req, t.cinemaId)) await stop(404, 'NOT_FOUND', 'Branch not found', 'NO_PERMISSION');
  if (clock.now() > Date.parse(row.expires_at)) await stop(409, 'TICKET_EXPIRED', 'This confirmation expired (60 seconds). Scan the card again.');

  const used = (dbx) => dbx.prepare("SELECT scan_id FROM card_scans WHERE ticket_ref = ? AND result IN ('RECORDED_IN','RECORDED_OUT')").get(t.previewId);
  const before = async (sh) => { // inside the transaction, after the per-person lock
    if (await used(db)) fail(409, 'TICKET_USED', 'This confirmation was already used.');
    if (clock.now() > Date.parse(row.expires_at)) fail(409, 'TICKET_EXPIRED', 'This confirmation expired (60 seconds). Scan the card again.');
    const card = await db.prepare('SELECT status FROM employee_cards WHERE card_id = ?').get(t.cardId);
    const emp = await db.prepare('SELECT status FROM employees WHERE employee_id = ?').get(t.employeeId);
    if (!card || card.status !== 'ISSUED' || !emp || emp.status === 'ENDED') fail(NOT_VALID.status, NOT_VALID.code, NOT_VALID.error); // revoked or ended since the preview
    if (Number(sh.employee_id) !== t.employeeId || Number(sh.cinema_id) !== t.cinemaId || Number(sh.shift_id) !== t.shiftId) fail(409, 'TICKET_STALE', 'Things changed since the scan. Scan the card again.');
    const again = await decide(db, t.employeeId, t.cinemaId, shopNow());
    if (again.action !== t.action || again.shiftId !== t.shiftId) fail(409, 'TICKET_STALE', 'Things changed since the scan. Scan the card again.');
  };
  const after = ({ attendanceId }) => logScan(db, { kind: 'CONFIRM', result: t.action === 'IN' ? 'RECORDED_IN' : 'RECORDED_OUT', scanned_by: req.user.id, cinema_id: t.cinemaId, card_id: t.cardId, employee_id: t.employeeId, shift_id: t.shiftId, action: t.action, attendance_id: attendanceId, session_ref: row.session_ref, ticket_ref: t.previewId });

  let out;
  try {
    out = t.action === 'IN' ? await recordCheckIn(db, req, t.shiftId, { before, after }) : await recordCheckOut(db, req, t.shiftId, undefined, { before, after });
  } catch (e) {
    if (e instanceof ShiftError) { await refuse(e.body && e.body.code); throw e; }
    if (isUniqueViolation(e)) { await refuse('TICKET_USED'); fail(409, 'TICKET_USED', 'This confirmation was already used.'); } // the unique index is the floor under the check above
    throw e;
  }
  NO_STORE(res).status(t.action === 'IN' ? 201 : 200).json({ ok: true, action: t.action, at: out.stamped, item: await oneView(db, req, t.shiftId, out.stamped) });
}));

module.exports = router;
module.exports.clock = clock;
module.exports.TICKET_SECONDS = TICKET_SECONDS;
