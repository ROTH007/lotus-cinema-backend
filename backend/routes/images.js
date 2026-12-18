// Site images (offers, branches, ...), stored in the database.
//   POST /api/images       manager -> raw image bytes (JPG/PNG/WebP, max 1 MB)
//                                     201 { id, imageUrl: "/api/images/<id>", mime, bytes }
//                                     400 empty, 413 too large, 415 wrong type
//   GET  /api/images/:id   public  -> the image
// Table site_images: created automatically on the SQLite demo; Postgres and
// Oracle use sql/site_images.*.sql, run by hand (503 until then).
const express = require('express');
const { getDb } = require('../db');
const { auth } = require('../config/auth');
const { headManagerOnly } = require('../utils/managerScope');
const { asyncRouter } = require('../utils/asyncHandler');
const {
  readImageBody, checkImage, saveImage, readImage, sendImage, imageTooLarge, isMissingTable,
} = require('../utils/imageUpload');

const router = asyncRouter(express.Router());
const IMAGES = 'site_images';
const NOT_SET_UP = {
  error: 'Image storage is not set up on this database yet. Run sql/site_images.postgres.sql or sql/site_images.oracle.sql first.',
};

// auth + headManagerOnly run BEFORE the body is read.
router.post('/', auth, ...headManagerOnly, readImageBody, async (req, res) => {
  const buf = req.body;
  const chk = checkImage(buf);
  if (chk.error) return res.status(chk.status).json({ error: chk.error });
  try {
    const id = await saveImage(getDb(), IMAGES, buf, chk.mime);
    res.status(201).json({ id: Number(id), imageUrl: `/api/images/${id}`, mime: chk.mime, bytes: buf.length });
  } catch (e) {
    if (isMissingTable(e)) return res.status(503).json(NOT_SET_UP);
    throw e;
  }
});

router.get('/:id', async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) return res.status(404).json({ error: 'Image not found' });
  let row;
  try {
    row = await readImage(getDb(), IMAGES, id);
  } catch (e) {
    if (isMissingTable(e)) return res.status(404).json({ error: 'Image not found' });
    throw e;
  }
  if (!row) return res.status(404).json({ error: 'Image not found' });
  sendImage(res, row);
});

router.use(imageTooLarge);

module.exports = router;
