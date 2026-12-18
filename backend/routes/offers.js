// Offers & Promotions, managed in Manager → Offers.
//   GET    /api/offers          public  -> { offers[] } the offers to show now
//   GET    /api/offers/all      manager -> { today, offers[] } every offer
//   POST   /api/offers          manager -> create
//   PUT    /api/offers/:id      manager -> update
//   DELETE /api/offers/:id      manager -> delete (and its uploaded image)
//
// An offer may be tied to a coupon (coupon_id). The public list shows the
// coupon's code and "NN% OFF" only while that coupon is valid right now
// (active and inside its dates); otherwise the offer is still listed but has
// no code. An offer with no coupon is information only.
// "Right now" and all dates are Cambodia days (YYYY-MM-DD, whole days).
// At most one offer is featured: saving a featured offer un-features the rest.
//
// created_at is never written here: each database fills it from the column
// default (Postgres turns datetime('now') into text, which a TIMESTAMP rejects).
//
// Table: created (and filled with the three coupon offers) automatically on the
// SQLite demo only. Postgres (Neon) and Oracle use sql/offers_locations.*.sql,
// run by hand. Until then the public route answers [] and manager routes 503.
const express = require('express');
const { getDb } = require('../db');
const { auth } = require('../config/auth');
const { headManagerOnly } = require('../utils/managerScope');
const { asyncRouter } = require('../utils/asyncHandler');
const { todayPhnomPenh } = require('../utils/pricing');
const { optText, reqText, imageRef, dateRange, sortOrder, flag, collect } = require('../utils/validate');
const { isMissingTable } = require('../utils/dbErrors');
const { dropSiteImageIfUnused } = require('../utils/siteImages');

const router = asyncRouter(express.Router());
const CATEGORIES = ['tickets', 'snacks', 'combos'];
const COLUMNS =
  'offer_id, title, title_km, description, description_km, terms, terms_km, category, discount_label, ' +
  'is_featured, image_url, coupon_id, start_at, end_at, is_active, sort_order, created_at';

const NOT_SET_UP = {
  error: 'Offer tables are not set up on this database yet. Run sql/offers_locations.postgres.sql or sql/offers_locations.oracle.sql first.',
};

/* ---------------- helpers ---------------- */

// 'valid' | 'off' | 'not_started' | 'expired' | 'missing' for the coupon an offer points to
function couponState(c, today) {
  if (!c) return 'missing';
  if (Number(c.active) !== 1) return 'off';
  if (c.start_at && today < c.start_at) return 'not_started';
  if (c.end_at && today > c.end_at) return 'expired';
  return 'valid';
}

async function couponMap(db) {
  const rows = await db.prepare('SELECT * FROM coupons').all();
  return new Map(rows.map((c) => [Number(c.coupon_id), c]));
}

// what the Offers page needs (Khmer text falls back to English when empty)
function toPublic(r, coupons, today) {
  const c = r.coupon_id ? coupons.get(Number(r.coupon_id)) : null;
  const live = couponState(c, today) === 'valid';
  return {
    id: Number(r.offer_id),
    category: r.category,
    code: live ? c.code : null,
    hasCoupon: !!r.coupon_id,
    featured: Number(r.is_featured) === 1,
    discount: live ? `${Number(c.discount_pct)}% OFF` : r.discount_label || '',
    title: r.title,
    titleKm: r.title_km || r.title,
    description: r.description || '',
    descriptionKm: r.description_km || r.description || '',
    terms: r.terms || '',
    termsKm: r.terms_km || r.terms || '',
    start: r.start_at || null,
    end: r.end_at || null,
    image: r.image_url || '',
  };
}

// what the Manager editor needs
function toManager(r, coupons, today) {
  const c = r.coupon_id ? coupons.get(Number(r.coupon_id)) : null;
  return {
    id: Number(r.offer_id),
    title: r.title,
    titleKm: r.title_km || '',
    description: r.description || '',
    descriptionKm: r.description_km || '',
    terms: r.terms || '',
    termsKm: r.terms_km || '',
    category: r.category,
    discountLabel: r.discount_label || '',
    isFeatured: Number(r.is_featured) === 1,
    imageUrl: r.image_url || '',
    couponId: r.coupon_id ? Number(r.coupon_id) : null,
    couponCode: c ? c.code : null,
    couponPct: c ? Number(c.discount_pct) : null,
    couponState: r.coupon_id ? couponState(c, today) : null,
    startAt: r.start_at || null,
    endAt: r.end_at || null,
    isActive: Number(r.is_active) === 1,
    sortOrder: Number(r.sort_order) || 0,
    createdAt: r.created_at,
  };
}

// Checks the body of POST/PUT. Returns { error, status } or { value }.
async function validate(db, body) {
  const b = body || {};
  const category = typeof b.category === 'string' ? b.category.trim() : 'tickets';
  if (!CATEGORIES.includes(category)) return { error: 'Category must be tickets, snacks or combos', status: 400 };

  const r = collect([
    ['title', reqText(b.title, 120, 'Title')],
    ['titleKm', optText(b.titleKm, 120, 'Khmer title')],
    ['description', optText(b.description, 1000, 'Description')],
    ['descriptionKm', optText(b.descriptionKm, 1000, 'Khmer description')],
    ['terms', optText(b.terms, 1000, 'Terms')],
    ['termsKm', optText(b.termsKm, 1000, 'Khmer terms')],
    ['discountLabel', optText(b.discountLabel, 30, 'Discount label')],
    ['imageUrl', imageRef(b.imageUrl)],
    [null, dateRange(b.startAt, b.endAt)],
    ['sortOrder', sortOrder(b.sortOrder)],
  ]);
  if (r.error) return { error: r.error, status: 400 };
  const v = { ...r.value, category, isActive: flag(b.isActive), isFeatured: flag(b.isFeatured), couponId: null };

  if (b.couponId !== undefined && b.couponId !== null && b.couponId !== '') {
    const id = Number(b.couponId);
    if (!Number.isInteger(id) || id <= 0) return { error: 'Coupon not found', status: 400 };
    if (!(await db.prepare('SELECT coupon_id FROM coupons WHERE coupon_id = ?').get(id)))
      return { error: 'Coupon not found', status: 400 };
    v.couponId = id;
  }
  return { value: v };
}

const bindValues = (v) => [
  v.title, v.titleKm, v.description, v.descriptionKm, v.terms, v.termsKm, v.category, v.discountLabel,
  v.isFeatured, v.imageUrl, v.couponId, v.startAt, v.endAt, v.isActive, v.sortOrder,
];

const unfeatureOthers = (db, id) => db.prepare('UPDATE offers SET is_featured = 0 WHERE offer_id <> ? AND is_featured = 1').run(id);

/* ---------------- public ---------------- */

router.get('/', async (req, res) => {
  const db = getDb();
  const today = todayPhnomPenh();
  try {
    const rows = await db
      .prepare(
        `SELECT ${COLUMNS} FROM offers
         WHERE is_active = 1
           AND (start_at IS NULL OR start_at <= ?)
           AND (end_at IS NULL OR end_at >= ?)
         ORDER BY sort_order, offer_id DESC`
      )
      .all(today, today);
    const coupons = await couponMap(db);
    res.json({ offers: rows.map((r) => toPublic(r, coupons, today)) });
  } catch (e) {
    if (isMissingTable(e)) return res.json({ offers: [] });
    throw e;
  }
});

/* ---------------- manager only ---------------- */

router.get('/all', auth, ...headManagerOnly, async (req, res) => {
  const db = getDb();
  const today = todayPhnomPenh();
  try {
    const rows = await db.prepare(`SELECT ${COLUMNS} FROM offers ORDER BY sort_order, offer_id DESC`).all();
    const coupons = await couponMap(db);
    res.json({ today, offers: rows.map((r) => toManager(r, coupons, today)) });
  } catch (e) {
    if (isMissingTable(e)) return res.status(503).json(NOT_SET_UP);
    throw e;
  }
});

router.post('/', auth, ...headManagerOnly, async (req, res) => {
  const db = getDb();
  try {
    const { error, status, value: v } = await validate(db, req.body);
    if (error) return res.status(status).json({ error });
    const r = await db
      .prepare(
        `INSERT INTO offers (title, title_km, description, description_km, terms, terms_km, category,
           discount_label, is_featured, image_url, coupon_id, start_at, end_at, is_active, sort_order)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(...bindValues(v));
    const id = r.lastInsertRowid;
    if (v.isFeatured) await unfeatureOthers(db, id);
    const row = await db.prepare(`SELECT ${COLUMNS} FROM offers WHERE offer_id = ?`).get(id);
    res.status(201).json({ offer: toManager(row, await couponMap(db), todayPhnomPenh()) });
  } catch (e) {
    if (isMissingTable(e)) return res.status(503).json(NOT_SET_UP);
    throw e;
  }
});

router.put('/:id', auth, ...headManagerOnly, async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) return res.status(404).json({ error: 'Offer not found' });
  const db = getDb();
  try {
    const { error, status, value: v } = await validate(db, req.body);
    if (error) return res.status(status).json({ error });
    const old = await db.prepare('SELECT image_url FROM offers WHERE offer_id = ?').get(id);
    if (!old) return res.status(404).json({ error: 'Offer not found' });
    await db
      .prepare(
        `UPDATE offers SET title = ?, title_km = ?, description = ?, description_km = ?, terms = ?, terms_km = ?,
           category = ?, discount_label = ?, is_featured = ?, image_url = ?, coupon_id = ?, start_at = ?,
           end_at = ?, is_active = ?, sort_order = ? WHERE offer_id = ?`
      )
      .run(...bindValues(v), id);
    if (v.isFeatured) await unfeatureOthers(db, id);
    if (old.image_url && old.image_url !== v.imageUrl) await dropSiteImageIfUnused(db, old.image_url);
    const row = await db.prepare(`SELECT ${COLUMNS} FROM offers WHERE offer_id = ?`).get(id);
    res.json({ offer: toManager(row, await couponMap(db), todayPhnomPenh()) });
  } catch (e) {
    if (isMissingTable(e)) return res.status(503).json(NOT_SET_UP);
    throw e;
  }
});

router.delete('/:id', auth, ...headManagerOnly, async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) return res.status(404).json({ error: 'Offer not found' });
  const db = getDb();
  try {
    const old = await db.prepare('SELECT image_url FROM offers WHERE offer_id = ?').get(id);
    if (!old) return res.status(404).json({ error: 'Offer not found' });
    await db.prepare('DELETE FROM offers WHERE offer_id = ?').run(id);
    if (old.image_url) await dropSiteImageIfUnused(db, old.image_url);
    res.json({ ok: true });
  } catch (e) {
    if (isMissingTable(e)) return res.status(503).json(NOT_SET_UP);
    throw e;
  }
});

module.exports = router;
