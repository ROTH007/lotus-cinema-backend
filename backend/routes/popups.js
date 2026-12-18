// Homepage promo popups, managed in Manager → Popup.
//   GET    /api/popups/active      public  -> { popup } the one to show now, or { popup: null }
//   GET    /api/popups/image/:id   public  -> an uploaded image (JPG/PNG/WebP)
//   GET    /api/popups             manager -> every popup
//   POST   /api/popups             manager -> create
//   PUT    /api/popups/:id         manager -> update
//   DELETE /api/popups/:id         manager -> delete (and its uploaded image)
//   POST   /api/popups/image       manager -> upload raw image bytes, max 1 MB
//
// Uploaded images are stored in the database (promo_popup_images, base64
// text) and served from /api/popups/image/:id, so a popup's image_url is
// either that path or an https URL.
//
// created_at is never written by these routes: each database fills it from
// the column default. (On Postgres the adapter turns datetime('now') into
// TEXT, which the TIMESTAMP column in sql/promo_popups.postgres.sql rejects.)
//
// Tables: created automatically on the SQLite demo database only. Postgres
// (Neon) and Oracle use sql/promo_popups.*.sql, run by hand. Until then the
// public route answers "no popup" and the manager routes say "not set up".
const express = require('express');
const { getDb } = require('../db');
const { auth } = require('../config/auth');
const { headManagerOnly } = require('../utils/managerScope');
const { asyncRouter } = require('../utils/asyncHandler');
const {
  readImageBody, checkImage, saveImage, readImage, deleteImage, sendImage, imageTooLarge, isMissingTable,
} = require('../utils/imageUpload');

const router = asyncRouter(express.Router());
const IMAGES = 'promo_popup_images';
const OWN_IMAGE = /^\/api\/popups\/image\/(\d+)$/;
const COLUMNS = 'popup_id, title, image_url, link_url, is_active, start_at, end_at, sort_order, created_at';

/* ---------------- helpers ---------------- */

// 'YYYY-MM-DD' for today in Cambodia, whatever the server's time zone.
function todayPhnomPenh() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Phnom_Penh' }).format(new Date());
}

const toPopup = (r) => ({
  id: Number(r.popup_id),
  title: r.title,
  imageUrl: r.image_url,
  linkUrl: r.link_url || null,
  isActive: Number(r.is_active) === 1,
  startAt: r.start_at || null,
  endAt: r.end_at || null,
  sortOrder: Number(r.sort_order) || 0,
  createdAt: r.created_at,
});

const NOT_SET_UP = {
  error: 'Popup tables are not set up on this database yet. Run sql/promo_popups.postgres.sql or sql/promo_popups.oracle.sql first.',
};

function isHttps(s) {
  try {
    return new URL(s).protocol === 'https:';
  } catch {
    return false;
  }
}

function validDate(s) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(s + 'T00:00:00Z');
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

// Checks the body of POST/PUT. Returns { error } or { value }.
function validate(body) {
  const b = body || {};
  const title = typeof b.title === 'string' ? b.title.trim() : '';
  if (!title || title.length > 120) return { error: 'Title is required (up to 120 characters)' };

  const imageUrl = typeof b.imageUrl === 'string' ? b.imageUrl.trim() : '';
  if (!OWN_IMAGE.test(imageUrl) && !(isHttps(imageUrl) && imageUrl.length <= 1000))
    return { error: 'Image must be an uploaded image or an https:// URL' };

  let linkUrl = typeof b.linkUrl === 'string' ? b.linkUrl.trim() : '';
  if (linkUrl) {
    const sitePath = linkUrl.startsWith('/') && !linkUrl.startsWith('//');
    if (!(sitePath || isHttps(linkUrl)) || linkUrl.length > 500)
      return { error: 'Link must be a site path like /Detail/7 or an https:// URL' };
  } else linkUrl = null;

  const startAt = b.startAt || null;
  const endAt = b.endAt || null;
  if (startAt && !validDate(startAt)) return { error: 'Start date must be YYYY-MM-DD' };
  if (endAt && !validDate(endAt)) return { error: 'End date must be YYYY-MM-DD' };
  if (startAt && endAt && endAt < startAt) return { error: 'End date is before the start date' };

  const sortOrder = b.sortOrder === undefined || b.sortOrder === '' ? 0 : Number(b.sortOrder);
  if (!Number.isInteger(sortOrder) || sortOrder < 0 || sortOrder > 9999)
    return { error: 'Sort order must be a whole number from 0 to 9999' };

  const isActive = b.isActive === true || b.isActive === 1 ? 1 : 0;
  return { value: { title, imageUrl, linkUrl, isActive, startAt, endAt, sortOrder } };
}

// Remove an uploaded image once no popup uses it.
async function dropImageIfUnused(db, url) {
  const m = OWN_IMAGE.exec(url || '');
  if (!m) return;
  const used = await db.prepare('SELECT popup_id FROM promo_popups WHERE image_url = ?').get(url);
  if (!used) await deleteImage(db, IMAGES, Number(m[1]));
}

/* ---------------- public ---------------- */

router.get('/active', async (req, res) => {
  const today = todayPhnomPenh();
  try {
    const row = await getDb()
      .prepare(
        `SELECT ${COLUMNS} FROM promo_popups
         WHERE is_active = 1
           AND (start_at IS NULL OR start_at <= ?)
           AND (end_at IS NULL OR end_at >= ?)
         ORDER BY sort_order, popup_id DESC
         LIMIT 1`
      )
      .get(today, today);
    res.json({ popup: row ? toPopup(row) : null });
  } catch (e) {
    if (isMissingTable(e)) return res.json({ popup: null });
    throw e;
  }
});

router.get('/image/:id', async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) return res.status(404).end();
  let row;
  try {
    row = await readImage(getDb(), IMAGES, id);
  } catch (e) {
    if (isMissingTable(e)) return res.status(404).end();
    throw e;
  }
  if (!row) return res.status(404).end();
  sendImage(res, row);
});

/* ---------------- manager only ---------------- */

router.get('/', auth, ...headManagerOnly, async (req, res) => {
  try {
    const rows = await getDb()
      .prepare(`SELECT ${COLUMNS} FROM promo_popups ORDER BY sort_order, popup_id DESC`)
      .all();
    res.json({ today: todayPhnomPenh(), popups: rows.map(toPopup) });
  } catch (e) {
    if (isMissingTable(e)) return res.status(503).json(NOT_SET_UP);
    throw e;
  }
});

// auth + headManagerOnly run BEFORE the body is read, so a non-manager's
// upload is refused without being parsed.
router.post('/image', auth, ...headManagerOnly, readImageBody, async (req, res) => {
    const buf = req.body;
    const chk = checkImage(buf);
    if (chk.error) return res.status(chk.status).json({ error: chk.error });
    try {
      const id = await saveImage(getDb(), IMAGES, buf, chk.mime);
      res.status(201).json({ imageUrl: `/api/popups/image/${id}`, mime: chk.mime, bytes: buf.length });
    } catch (e) {
      if (isMissingTable(e)) return res.status(503).json(NOT_SET_UP);
      throw e;
    }
});

router.post('/', auth, ...headManagerOnly, async (req, res) => {
  const { error, value: v } = validate(req.body);
  if (error) return res.status(400).json({ error });
  const db = getDb();
  try {
    const r = await db
      .prepare(
        `INSERT INTO promo_popups (title, image_url, link_url, is_active, start_at, end_at, sort_order)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(v.title, v.imageUrl, v.linkUrl, v.isActive, v.startAt, v.endAt, v.sortOrder);
    const row = await db.prepare(`SELECT ${COLUMNS} FROM promo_popups WHERE popup_id = ?`).get(r.lastInsertRowid);
    res.status(201).json({ popup: toPopup(row) });
  } catch (e) {
    if (isMissingTable(e)) return res.status(503).json(NOT_SET_UP);
    throw e;
  }
});

router.put('/:id', auth, ...headManagerOnly, async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) return res.status(404).json({ error: 'Popup not found' });
  const { error, value: v } = validate(req.body);
  if (error) return res.status(400).json({ error });
  const db = getDb();
  try {
    const old = await db.prepare('SELECT image_url FROM promo_popups WHERE popup_id = ?').get(id);
    if (!old) return res.status(404).json({ error: 'Popup not found' });
    await db
      .prepare(
        `UPDATE promo_popups SET title = ?, image_url = ?, link_url = ?, is_active = ?,
           start_at = ?, end_at = ?, sort_order = ? WHERE popup_id = ?`
      )
      .run(v.title, v.imageUrl, v.linkUrl, v.isActive, v.startAt, v.endAt, v.sortOrder, id);
    if (old.image_url !== v.imageUrl) await dropImageIfUnused(db, old.image_url);
    const row = await db.prepare(`SELECT ${COLUMNS} FROM promo_popups WHERE popup_id = ?`).get(id);
    res.json({ popup: toPopup(row) });
  } catch (e) {
    if (isMissingTable(e)) return res.status(503).json(NOT_SET_UP);
    throw e;
  }
});

router.delete('/:id', auth, ...headManagerOnly, async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) return res.status(404).json({ error: 'Popup not found' });
  const db = getDb();
  try {
    const old = await db.prepare('SELECT image_url FROM promo_popups WHERE popup_id = ?').get(id);
    if (!old) return res.status(404).json({ error: 'Popup not found' });
    await db.prepare('DELETE FROM promo_popups WHERE popup_id = ?').run(id);
    await dropImageIfUnused(db, old.image_url);
    res.json({ ok: true });
  } catch (e) {
    if (isMissingTable(e)) return res.status(503).json(NOT_SET_UP);
    throw e;
  }
});

// Upload larger than 1 MB: a clear message instead of the generic 413.
router.use(imageTooLarge);

module.exports = router;
