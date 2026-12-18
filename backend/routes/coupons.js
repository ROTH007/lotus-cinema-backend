// Coupons.
//   POST   /api/coupons/check  public   { code } -> { valid, pct, reason }
//            valid:true  -> { valid: true, code, pct }
//            valid:false -> { valid: false, code, pct: 0, reason }   (unknown, inactive,
//                           not started yet, or expired; dates are Cambodia days)
//            Rate limit: 10 requests per minute per IP -> 429.
//   GET    /api/coupons        manager  -> { today, coupons[] } with how often each is used
//   POST   /api/coupons        manager  -> create   { code, pct, isActive, startAt, endAt }
//   PUT    /api/coupons/:id    manager  -> update
//   DELETE /api/coupons/:id    manager  -> delete; 409 if a booking or offer uses it
//                                          (turn it off instead)
// Errors: 400 invalid input, 401/403 not a manager, 404 unknown id, 409 duplicate code
// or still in use, 503 the coupon date columns are missing (run sql/coupons_dates.*.sql).
const express = require('express');
const { getDb } = require('../db');
const { auth } = require('../config/auth');
const { headManagerOnly } = require('../utils/managerScope');
const { asyncRouter } = require('../utils/asyncHandler');
const { checkCoupon, todayPhnomPenh } = require('../utils/pricing');
const { rateLimit } = require('../utils/rateLimit');
const { str, dateRange, flag } = require('../utils/validate');
const { isMissingTable, isMissingColumn, isUniqueViolation, isForeignKeyViolation } = require('../utils/dbErrors');

const router = asyncRouter(express.Router());

const NO_DATES = {
  error: 'Coupon dates are not set up on this database yet. Run sql/coupons_dates.postgres.sql or sql/coupons_dates.oracle.sql first.',
};

router.post('/check', rateLimit({ max: 10, windowMs: 60 * 1000 }), async (req, res) => {
  const r = await checkCoupon(getDb(), req.body?.code);
  if (r.valid) return res.json({ valid: true, code: r.code, pct: r.pct });
  res.json({ valid: false, code: r.code, pct: 0, reason: r.reason });
});

/* ---------------- manager only ---------------- */

const toCoupon = (r, counts = {}) => ({
  id: Number(r.coupon_id),
  code: r.code,
  pct: Number(r.discount_pct),
  isActive: Number(r.active) === 1,
  startAt: r.start_at || null,
  endAt: r.end_at || null,
  bookingCount: counts.bookings || 0,
  offerCount: counts.offers || 0,
});

// Checks the body of POST/PUT. Returns { error } or { value }.
function validate(body) {
  const b = body || {};
  const code = str(b.code).toUpperCase();
  if (!/^[A-Z0-9]{3,20}$/.test(code)) return { error: 'Code must be 3 to 20 letters or digits (A-Z, 0-9)' };
  const pct = Number(b.pct);
  if (!Number.isInteger(pct) || pct < 1 || pct > 100) return { error: 'Discount must be a whole number from 1 to 100' };
  const d = dateRange(b.startAt, b.endAt);
  if (d.error) return { error: d.error };
  return { value: { code, pct, isActive: flag(b.isActive), ...d.value } };
}

// number of rows per coupon id in `table` (an unset-up table counts as none)
async function countBy(db, table) {
  try {
    const rows = await db
      .prepare(`SELECT coupon_id, COUNT(*) AS n FROM ${table} WHERE coupon_id IS NOT NULL GROUP BY coupon_id`)
      .all();
    return new Map(rows.map((r) => [Number(r.coupon_id), Number(r.n)]));
  } catch (e) {
    if (isMissingTable(e)) return new Map();
    throw e;
  }
}

router.get('/', auth, ...headManagerOnly, async (req, res) => {
  const db = getDb();
  const rows = await db.prepare('SELECT * FROM coupons ORDER BY coupon_id').all();
  const [bookings, offers] = await Promise.all([countBy(db, 'bookings'), countBy(db, 'offers')]);
  res.json({
    today: todayPhnomPenh(),
    coupons: rows.map((r) =>
      toCoupon(r, { bookings: bookings.get(Number(r.coupon_id)), offers: offers.get(Number(r.coupon_id)) })
    ),
  });
});

router.post('/', auth, ...headManagerOnly, async (req, res) => {
  const { error, value: v } = validate(req.body);
  if (error) return res.status(400).json({ error });
  const db = getDb();
  if (await db.prepare('SELECT coupon_id FROM coupons WHERE code = ?').get(v.code))
    return res.status(409).json({ error: 'A coupon with this code already exists' });
  try {
    const r = await db
      .prepare('INSERT INTO coupons (code, discount_pct, active, start_at, end_at) VALUES (?, ?, ?, ?, ?)')
      .run(v.code, v.pct, v.isActive, v.startAt, v.endAt);
    const row = await db.prepare('SELECT * FROM coupons WHERE coupon_id = ?').get(r.lastInsertRowid);
    res.status(201).json({ coupon: toCoupon(row) });
  } catch (e) {
    if (isMissingColumn(e)) return res.status(503).json(NO_DATES);
    if (isUniqueViolation(e)) return res.status(409).json({ error: 'A coupon with this code already exists' });
    throw e;
  }
});

router.put('/:id', auth, ...headManagerOnly, async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) return res.status(404).json({ error: 'Coupon not found' });
  const { error, value: v } = validate(req.body);
  if (error) return res.status(400).json({ error });
  const db = getDb();
  if (!(await db.prepare('SELECT coupon_id FROM coupons WHERE coupon_id = ?').get(id)))
    return res.status(404).json({ error: 'Coupon not found' });
  if (await db.prepare('SELECT coupon_id FROM coupons WHERE code = ? AND coupon_id <> ?').get(v.code, id))
    return res.status(409).json({ error: 'A coupon with this code already exists' });
  try {
    await db
      .prepare('UPDATE coupons SET code = ?, discount_pct = ?, active = ?, start_at = ?, end_at = ? WHERE coupon_id = ?')
      .run(v.code, v.pct, v.isActive, v.startAt, v.endAt, id);
    const row = await db.prepare('SELECT * FROM coupons WHERE coupon_id = ?').get(id);
    res.json({ coupon: toCoupon(row) });
  } catch (e) {
    if (isMissingColumn(e)) return res.status(503).json(NO_DATES);
    if (isUniqueViolation(e)) return res.status(409).json({ error: 'A coupon with this code already exists' });
    throw e;
  }
});

router.delete('/:id', auth, ...headManagerOnly, async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) return res.status(404).json({ error: 'Coupon not found' });
  const db = getDb();
  if (!(await db.prepare('SELECT coupon_id FROM coupons WHERE coupon_id = ?').get(id)))
    return res.status(404).json({ error: 'Coupon not found' });

  const [bookings, offers] = await Promise.all([countBy(db, 'bookings'), countBy(db, 'offers')]);
  const nb = bookings.get(id) || 0;
  const no = offers.get(id) || 0;
  if (nb || no) {
    const parts = [];
    if (nb) parts.push(`${nb} booking${nb === 1 ? '' : 's'}`);
    if (no) parts.push(`${no} offer${no === 1 ? '' : 's'}`);
    return res.status(409).json({ error: `This coupon is used by ${parts.join(' and ')}. Turn it off instead of deleting it.` });
  }
  try {
    await db.prepare('DELETE FROM coupons WHERE coupon_id = ?').run(id);
  } catch (e) {
    if (isForeignKeyViolation(e)) return res.status(409).json({ error: 'This coupon is still in use. Turn it off instead of deleting it.' });
    throw e;
  }
  res.json({ ok: true });
});

module.exports = router;
