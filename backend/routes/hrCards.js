// Phase 4 HR-4a: employee ID cards and private photos. Design: lotus-private-docs/phase4-hr4-id-cards-design (not in this repo); summary: docs/hr-portal.md.
//   GET  /api/hr/employees/:id/card           HR, SUPERADMIN   the card state: current card, past cards, the photo's details. NEVER a token or a hash.
//   POST /api/hr/employees/:id/card           HR, SUPERADMIN   issue the first card (needs a photo)           -> the ONLY answer that ever carries the QR token
//   POST /api/hr/employees/:id/card/reissue   HR, SUPERADMIN   { reason }: revoke the current card and issue a new one, ATOMICALLY -> the new token, once
//   POST /api/hr/employees/:id/card/revoke    HR, SUPERADMIN, MANAGER (own branch's staff)   { reason }: the card stops working at once
//   POST /api/hr/employees/:id/card/printed   HR, SUPERADMIN   { layout: CR80 | A4 }: audit that the card was printed (no token in it)
//   PUT  /api/hr/employees/:id/photo          HR, SUPERADMIN   the image bytes as the body (JPG, PNG, WebP): validated, REBUILT without metadata, stored privately
//   GET  /api/hr/employees/:id/photo          HR, SUPERADMIN   the current photo (private, never cached)
//
// Rules that matter:
//  - The token (`LC1.` + 43 random characters) is generated here, only its keyed hash is stored (hr/cardCrypto.js), and the plain token leaves the server ONCE, in the
//    answer to issue / reissue (Cache-Control: no-store). It is in no later answer, no audit row, no log line, no error message. Nothing derived from the person is in it.
//  - Reissue = revoke + insert in ONE transaction under the per-person lock: there is never a moment with two live cards or none after a successful call, and a failure
//    changes nothing. Employment ending revokes the card automatically (trigger on employees; the end route writes the audit row).
//  - The HR-1 rules still hold: an ended employment is final (no card, no photo), an HR officer cannot change the record linked to their own account (SELF_RECORD).
//  - Photos: the file type comes from the first bytes, the file is rebuilt from a whitelist (utils/imageClean.js: no EXIF/GPS, XMP, ICC, comments, trailing bytes),
//    served only to a signed-in HR / Superadmin with `private, no-store`. Old photos are kept (REPLACED), never shown again.
const express = require('express');
const { getDb } = require('../db');
const { auth } = require('../config/auth');
const { ROLES } = require('../config/roles');
const { requireRoleFromDb } = require('../utils/roleFromDb');
const { scopedRole } = require('../utils/managerScope');
const { asyncRouter } = require('../utils/asyncHandler');
const { auditUser } = require('../utils/audit');
const { isMissingTable, isUniqueViolation } = require('../utils/dbErrors');
const { cleanImage } = require('../utils/imageClean');
const shiftHook = require('../hr/shiftHook');
const { newCardToken, CardConfigError } = require('../hr/cardCrypto');
const hr = require('./hr'); // the same rate-limit counters as every HR route

class CardError extends Error {
  constructor(status, code, error, extra) { super(code); this.status = status; this.body = { error, code, ...(extra || {}) }; }
}
const fail = (status, code, error, extra) => { throw new CardError(status, code, error, extra); };
function answer(res, e) {
  if (e instanceof CardError) return res.status(e.status).json(e.body);
  if (e instanceof CardConfigError) return res.status(503).json({ error: 'Employee cards are not configured on this server yet.', code: 'CARD_NOT_CONFIGURED' });
  if (isMissingTable(e)) return res.status(503).json({ error: 'Employee cards are not set up on this database yet. Run the HR-4a SQL first.', code: 'CARDS_NOT_SET_UP' });
  if (e && e.type === 'entity.too.large') return res.status(413).json({ error: 'The photo file is too large (512 KB at most).', code: 'IMAGE_TOO_LARGE' });
  const m = String((e && e.message) || '');
  if (/^(card|photo|employee): /.test(m) || isUniqueViolation(e) || (e && ['40P01', '40001'].includes(String(e.code)))) return res.status(409).json({ error: 'Another change got there first. Refresh and try again.', code: 'CONFLICT' });
  throw e;
}
const wrap = (fn) => async (req, res) => { try { await fn(req, res); } catch (e) { answer(res, e); } };

const privateReads = [auth, requireRoleFromDb(ROLES.HR, ROLES.SUPERADMIN), hr.readLimit];
const privateWrites = [auth, requireRoleFromDb(ROLES.HR, ROLES.SUPERADMIN), hr.writeLimit];
const revokers = [auth, scopedRole(ROLES.HR, ROLES.SUPERADMIN, ROLES.MANAGER), hr.writeLimit];
const MAX_PHOTO_BYTES = 512 * 1024;
const photoBody = express.raw({ type: () => true, limit: 600 * 1024 }); // after auth: a refused person's body is never read

const toId = (v) => { const n = Number(v); return Number.isInteger(n) && n > 0 ? n : null; };
const NO_STORE = (res) => res.set('Cache-Control', 'no-store');
const nowIso = () => new Date().toISOString();
const reasonText = (v, min) => { if (typeof v !== 'string') return null; const t = v.trim(); return t.length >= min && t.length <= 300 ? t : null; };

async function loadEmployee(db, id) {
  const e = id && await db.prepare('SELECT employee_id, user_id, status FROM employees WHERE employee_id = ?').get(id);
  if (!e) fail(404, 'NOT_FOUND', 'Employee not found');
  return e;
}
const notOwnRecord = (req, emp) => { if (req.userRole === ROLES.HR && emp.user_id != null && Number(emp.user_id) === req.user.id) fail(409, 'SELF_RECORD', 'You cannot change the employee record linked to your own account. Ask a Superadmin.'); };
const notEnded = (emp) => { if (emp.status === 'ENDED') fail(409, 'ALREADY_ENDED', 'This employment has ended. An ended employment is final.'); };

const CARD_COLS = 'c.card_id, c.status, c.issued_at, c.replaces_card_id, c.pepper_id, c.revoked_at, c.revoke_kind, c.revoke_reason, iu.username AS issued_name, ru.username AS revoked_name';
const CARD_JOIN = 'FROM employee_cards c LEFT JOIN users iu ON iu.user_id = c.issued_by LEFT JOIN users ru ON ru.user_id = c.revoked_by';
// Explicit columns, never SELECT *: the token hash is not part of any answer.
const cardView = (r) => ({
  id: Number(r.card_id), status: r.status, issuedAt: r.issued_at, issuedBy: r.issued_name || null, replacesCardId: r.replaces_card_id == null ? null : Number(r.replaces_card_id), pepper: r.pepper_id,
  revokedAt: r.revoked_at || null, revokedBy: r.revoked_name || null, revokeKind: r.revoke_kind || null, revokeReason: r.revoke_reason || null,
});
const oneCard = async (db, id) => cardView(await db.prepare(`SELECT ${CARD_COLS} ${CARD_JOIN} WHERE c.card_id = ?`).get(id));
const photoView = (r) => r && ({ id: Number(r.photo_id), mime: r.mime, bytes: Number(r.size_bytes), width: Number(r.width), height: Number(r.height), uploadedAt: r.uploaded_at, uploadedBy: r.uploaded_name || null });
const activePhoto = (db, employeeId) => db.prepare("SELECT p.photo_id, p.mime, p.size_bytes, p.width, p.height, p.uploaded_at, u.username AS uploaded_name FROM employee_photos p LEFT JOIN users u ON u.user_id = p.uploaded_by WHERE p.employee_id = ? AND p.status = 'ACTIVE'").get(employeeId);

const router = asyncRouter(express.Router());

router.get('/employees/:id/card', ...privateReads, wrap(async (req, res) => {
  const db = getDb(); const id = toId(req.params.id);
  const emp = await loadEmployee(db, id);
  const rows = await db.prepare(`SELECT ${CARD_COLS} ${CARD_JOIN} WHERE c.employee_id = ? ORDER BY c.card_id DESC LIMIT 20`).all(id);
  const cards = rows.map(cardView);
  NO_STORE(res).json({
    employee: { id, status: emp.status },
    configured: require('../hr/cardCrypto').configured(),
    card: cards.find((c) => c.status === 'ISSUED') || null,
    history: cards.filter((c) => c.status === 'REVOKED'),
    photo: photoView(await activePhoto(db, id)) || null,
  });
}));

// ---- issue and atomic reissue: the only answers that carry the token
async function issue(req, res, { reissue }) {
  const db = getDb(); const id = toId(req.params.id);
  const emp = await loadEmployee(db, id);
  notOwnRecord(req, emp); notEnded(emp);
  const reason = reissue ? reasonText(req.body && req.body.reason, 3) : null;
  if (reissue && !reason) fail(400, 'BAD_INPUT', 'Say why the card is replaced (3 to 300 characters).');
  const t = newCardToken(); // throws CardConfigError (503) when the pepper is not set
  let cardId;
  await db.transaction(async () => {
    await shiftHook.lockEmployee(db, id);
    const cur = await db.prepare("SELECT card_id FROM employee_cards WHERE employee_id = ? AND status = 'ISSUED'").get(id);
    if (!reissue && cur) fail(409, 'CARD_EXISTS', 'This person already has a card. Reissue it to replace it.');
    if (reissue && !cur) fail(409, 'NO_CARD', 'This person has no card to replace. Issue one.');
    if (!(await db.prepare("SELECT photo_id FROM employee_photos WHERE employee_id = ? AND status = 'ACTIVE'").get(id))) fail(409, 'PHOTO_REQUIRED', 'Add the employee\'s photo first: the card shows it.');
    const at = nowIso();
    if (cur) await db.prepare("UPDATE employee_cards SET status = 'REVOKED', revoked_by = ?, revoked_at = ?, revoke_kind = 'REISSUED', revoke_reason = ? WHERE card_id = ? AND status = 'ISSUED'").run(req.user.id, at, reason, Number(cur.card_id));
    const info = await db.prepare('INSERT INTO employee_cards (employee_id, token_hash, pepper_id, issued_by, issued_at, replaces_card_id) VALUES (?,?,?,?,?,?)').run(id, t.hash, t.pepperId, req.user.id, at, cur ? Number(cur.card_id) : null);
    cardId = Number(info.lastInsertRowid);
    await auditUser(db, req.user.id, reissue ? 'HR_CARD_REISSUED' : 'HR_CARD_ISSUED', 'employee', id, reissue ? { cardId, replacedCardId: Number(cur.card_id), reason } : { cardId }, reissue ? 'WARN' : 'INFO', req.ip);
  })();
  NO_STORE(res).status(201).json({ ok: true, card: await oneCard(db, cardId), token: t.token });
}
router.post('/employees/:id/card', ...privateWrites, wrap((req, res) => issue(req, res, { reissue: false })));
router.post('/employees/:id/card/reissue', ...privateWrites, wrap((req, res) => issue(req, res, { reissue: true })));

router.post('/employees/:id/card/revoke', ...revokers, wrap(async (req, res) => {
  const db = getDb(); const id = toId(req.params.id);
  const reason = reasonText(req.body && req.body.reason, 3);
  const emp = await loadEmployee(db, id);
  if (req.userRole === ROLES.MANAGER && req.scope.cinemaId !== null) { // a branch manager reaches only the people working at their branch now
    const a = await db.prepare('SELECT cinema_id FROM employee_assignments WHERE employee_id = ? AND end_date IS NULL AND voided_at IS NULL').get(id);
    if (emp.status === 'ENDED' || !a || Number(a.cinema_id) !== req.scope.cinemaId) fail(404, 'NOT_FOUND', 'Employee not found');
  }
  notOwnRecord(req, emp);
  if (!reason) fail(400, 'BAD_INPUT', 'Say why the card is revoked (3 to 300 characters).');
  let cardId;
  await db.transaction(async () => {
    await shiftHook.lockEmployee(db, id);
    const cur = await db.prepare("SELECT card_id FROM employee_cards WHERE employee_id = ? AND status = 'ISSUED'").get(id);
    if (!cur) fail(409, 'NO_CARD', 'This person has no active card.');
    cardId = Number(cur.card_id);
    await db.prepare("UPDATE employee_cards SET status = 'REVOKED', revoked_by = ?, revoked_at = ?, revoke_kind = 'MANUAL', revoke_reason = ? WHERE card_id = ? AND status = 'ISSUED'").run(req.user.id, nowIso(), reason, cardId);
    await auditUser(db, req.user.id, 'HR_CARD_REVOKED', 'employee', id, { cardId, kind: 'MANUAL', reason }, 'WARN', req.ip);
  })();
  NO_STORE(res).json({ ok: true, card: await oneCard(db, cardId) });
}));

router.post('/employees/:id/card/printed', ...privateWrites, wrap(async (req, res) => {
  const db = getDb(); const id = toId(req.params.id);
  const layout = req.body && req.body.layout;
  if (!['CR80', 'A4'].includes(layout)) fail(400, 'BAD_INPUT', 'layout must be CR80 or A4.');
  await loadEmployee(db, id);
  const cur = await db.prepare("SELECT card_id FROM employee_cards WHERE employee_id = ? AND status = 'ISSUED'").get(id);
  if (!cur) fail(409, 'NO_CARD', 'This person has no active card.');
  await auditUser(db, req.user.id, 'HR_CARD_PRINTED', 'employee', id, { cardId: Number(cur.card_id), layout }, 'INFO', req.ip);
  NO_STORE(res).json({ ok: true });
}));

// ---- the private photo
router.put('/employees/:id/photo', auth, requireRoleFromDb(ROLES.HR, ROLES.SUPERADMIN), hr.writeLimit, photoBody, wrap(async (req, res) => {
  const db = getDb(); const id = toId(req.params.id);
  const emp = await loadEmployee(db, id);
  notOwnRecord(req, emp); notEnded(emp);
  const img = cleanImage(req.body);
  if (!img.ok) return res.status(img.status).json({ error: img.error, code: img.code });
  if (img.data.length > MAX_PHOTO_BYTES) fail(413, 'IMAGE_TOO_LARGE', 'The photo file is too large (512 KB at most).');
  let photoId;
  await db.transaction(async () => {
    await shiftHook.lockEmployee(db, id);
    const at = nowIso();
    await db.prepare("UPDATE employee_photos SET status = 'REPLACED', replaced_at = ? WHERE employee_id = ? AND status = 'ACTIVE'").run(at, id);
    const info = await db.prepare('INSERT INTO employee_photos (employee_id, mime, data, size_bytes, width, height, uploaded_by, uploaded_at) VALUES (?,?,?,?,?,?,?,?)')
      .run(id, img.mime, img.data.toString('base64'), img.data.length, img.width, img.height, req.user.id, at);
    photoId = Number(info.lastInsertRowid);
    await auditUser(db, req.user.id, 'HR_PHOTO_SET', 'employee', id, { photoId, mime: img.mime, width: img.width, height: img.height, bytes: img.data.length, metadataRemoved: img.removed.length }, 'INFO', req.ip);
  })();
  NO_STORE(res).status(201).json({ ok: true, photo: photoView(await activePhoto(db, id)), metadataRemoved: img.removed.length > 0 });
}));

router.get('/employees/:id/photo', ...privateReads, wrap(async (req, res) => {
  const db = getDb(); const id = toId(req.params.id);
  await loadEmployee(db, id);
  const p = await db.prepare("SELECT mime, data FROM employee_photos WHERE employee_id = ? AND status = 'ACTIVE'").get(id);
  if (!p) fail(404, 'NO_PHOTO', 'This person has no photo yet.');
  res.set({ 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'" }).type(p.mime).send(Buffer.from(p.data, 'base64'));
}));

// a photo over the body limit is refused by the parser before any handler: answer it here with the same words
router.use((err, req, res, next) => (err && err.type === 'entity.too.large' ? answer(res, err) : next(err)));

module.exports = router;
