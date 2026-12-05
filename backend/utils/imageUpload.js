/*
 * Shared image upload helpers (popups, /api/images, later offers/branches).
 * ------------------------------------------------------------
 * - The image type is read from the file's first bytes (JPG, PNG, WebP),
 *   never from its name or the Content-Type the browser sent.
 * - Max 1 MB. Larger bodies get 413 with a clear message.
 * - Images are stored as base64 text in an images table that has the
 *   columns (image_id, mime, data, created_at). created_at is left to the
 *   column default on every database.
 */
const express = require('express');

const MAX_IMAGE_BYTES = 1024 * 1024; // 1 MB
const TOO_LARGE = 'Image must be 1 MB or smaller';
const WRONG_TYPE = 'Only JPG, PNG or WebP images are allowed';
const NO_IMAGE = 'No image received';

// Only these tables may be used (their names go into SQL text).
const IMAGE_TABLES = new Set(['promo_popup_images', 'site_images']);
function tableName(t) {
  if (!IMAGE_TABLES.has(t)) throw new Error(`Unknown image table: ${t}`);
  return t;
}

// Image type from the file's first bytes, or null.
function sniffImage(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}

// Body parser for raw image bytes. Put it AFTER auth/managerOnly so a
// non-manager's upload is refused before the body is read.
const readImageBody = express.raw({ type: () => true, limit: MAX_IMAGE_BYTES });

// Checks an uploaded body. Returns { mime } or { status, error }.
function checkImage(buf) {
  if (!Buffer.isBuffer(buf) || !buf.length) return { status: 400, error: NO_IMAGE };
  const mime = sniffImage(buf);
  if (!mime) return { status: 415, error: WRONG_TYPE };
  return { mime };
}

// Saves the image; returns its new id.
async function saveImage(db, table, buf, mime) {
  const r = await db
    .prepare(`INSERT INTO ${tableName(table)} (mime, data) VALUES (?, ?)`)
    .run(mime, buf.toString('base64'));
  return r.lastInsertRowid;
}

async function readImage(db, table, id) {
  return db.prepare(`SELECT mime, data FROM ${tableName(table)} WHERE image_id = ?`).get(id);
}

async function deleteImage(db, table, id) {
  return db.prepare(`DELETE FROM ${tableName(table)} WHERE image_id = ?`).run(id);
}

// Sends a stored image with safe headers.
function sendImage(res, row) {
  res.set('Cache-Control', 'public, max-age=86400');
  res.set('X-Content-Type-Options', 'nosniff');
  res.type(row.mime).send(Buffer.from(row.data, 'base64'));
}

// Router-level error handler: a body over 1 MB -> 413 with a clear message.
// (Express recognises error handlers by their 4 parameters.)
// eslint-disable-next-line no-unused-vars
function imageTooLarge(err, req, res, next) {
  if (err && err.type === 'entity.too.large') return res.status(413).json({ error: TOO_LARGE });
  next(err);
}

// The table doesn't exist yet (Neon/Oracle before its SQL file is run).
const isMissingTable = (e) => /no such table|does not exist|ORA-00942/i.test(String(e && e.message));

module.exports = {
  MAX_IMAGE_BYTES,
  sniffImage,
  readImageBody,
  checkImage,
  saveImage,
  readImage,
  deleteImage,
  sendImage,
  imageTooLarge,
  isMissingTable,
};
