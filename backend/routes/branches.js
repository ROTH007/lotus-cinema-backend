// Cinema branches ("Locations"), managed in Manager → Locations.
//   GET    /api/branches         public  -> { branches[] } the active branches, in order
//   GET    /api/branches/all     manager or superadmin (role read from the database) -> { branches[] } every branch
//   POST   /api/branches         head manager -> create
//   PUT    /api/branches/:id     head manager -> update
//   DELETE /api/branches/:id     head manager -> delete (and its uploaded image)
// A branch manager (users.cinema_id set) sees only their own cinema's branches and cannot create, edit or delete.
//
// A branch is display information (name, address, hours, phone, photo, map).
// cinema_id may link it to a row of `cinemas` (the halls and showtimes side);
// it is optional and nothing depends on it yet.
// map_url must be https. When it is empty the page falls back to a Google Maps
// search built from the name and address.
//
// created_at is never written here (see routes/offers.js).
// Table: created (and filled from `cinemas`) on the SQLite demo only. Postgres
// (Neon) and Oracle use sql/offers_locations.*.sql, run by hand. Until then the
// public route answers [] and manager routes 503.
const express = require('express');
const { getDb } = require('../db');
const { auth } = require('../config/auth');
const { ROLES } = require('../config/roles');
const { scopedRole, headManagerOnly } = require('../utils/managerScope');
const { asyncRouter } = require('../utils/asyncHandler');
const { str, optText, reqText, imageRef, isHttps, sortOrder, flag, collect } = require('../utils/validate');
const { isMissingTable, isMissingColumn } = require('../utils/dbErrors');
const { dropSiteImageIfUnused } = require('../utils/siteImages');

const router = asyncRouter(express.Router());
const BASE_COLUMNS =
  'branch_id, name, name_km, address, address_km, phone, hours, hours_km, image_url, map_url, ' +
  'cinema_id, is_active, sort_order, created_at';
// status is read-only here: it changes only through routes/branchClosure.js (SUPERADMIN approval).
const COLUMNS = BASE_COLUMNS + ', status';

// Runs read(columns) with status; before the sql/branch_status migration it reruns without it (reads as ACTIVE).
async function withStatus(read) {
  try {
    return await read(COLUMNS);
  } catch (e) {
    if (!isMissingColumn(e)) throw e;
    return read(BASE_COLUMNS);
  }
}

const NOT_SET_UP = {
  error: 'Branch tables are not set up on this database yet. Run sql/offers_locations.postgres.sql or sql/offers_locations.oracle.sql first.',
};

const toPublic = (r) => ({
  id: Number(r.branch_id),
  name: r.name,
  nameKm: r.name_km || r.name,
  address: r.address,
  addressKm: r.address_km || r.address,
  phone: r.phone || '',
  hours: r.hours || '',
  hoursKm: r.hours_km || r.hours || '',
  image: r.image_url || '',
  mapUrl: r.map_url || '',
  cinemaId: r.cinema_id ? Number(r.cinema_id) : null, // matches halls to the branch
});

const toManager = (r) => ({
  id: Number(r.branch_id),
  name: r.name,
  nameKm: r.name_km || '',
  address: r.address,
  addressKm: r.address_km || '',
  phone: r.phone || '',
  hours: r.hours || '',
  hoursKm: r.hours_km || '',
  imageUrl: r.image_url || '',
  mapUrl: r.map_url || '',
  cinemaId: r.cinema_id ? Number(r.cinema_id) : null,
  isActive: Number(r.is_active) === 1,
  status: r.status || 'ACTIVE',
  sortOrder: Number(r.sort_order) || 0,
  createdAt: r.created_at,
});

// Checks the body of POST/PUT. Returns { error, status } or { value }.
async function validate(db, body) {
  const b = body || {};
  const phone = str(b.phone);
  if (phone && (phone.length > 30 || !/^[0-9+()\-\s]+$/.test(phone)))
    return { error: 'Phone may only contain digits, spaces, + - ( ) and be up to 30 characters', status: 400 };
  const mapUrl = str(b.mapUrl);
  if (mapUrl && (!isHttps(mapUrl) || mapUrl.length > 1000))
    return { error: 'Map link must be an https:// URL', status: 400 };

  const r = collect([
    ['name', reqText(b.name, 120, 'Name')],
    ['nameKm', optText(b.nameKm, 120, 'Khmer name')],
    ['address', reqText(b.address, 300, 'Address')],
    ['addressKm', optText(b.addressKm, 300, 'Khmer address')],
    ['hours', optText(b.hours, 100, 'Opening hours')],
    ['hoursKm', optText(b.hoursKm, 100, 'Khmer opening hours')],
    ['imageUrl', imageRef(b.imageUrl)],
    ['sortOrder', sortOrder(b.sortOrder)],
  ]);
  if (r.error) return { error: r.error, status: 400 };
  const v = { ...r.value, phone: phone || null, mapUrl: mapUrl || null, isActive: flag(b.isActive), cinemaId: null };

  if (b.cinemaId !== undefined && b.cinemaId !== null && b.cinemaId !== '') {
    const id = Number(b.cinemaId);
    if (!Number.isInteger(id) || id <= 0) return { error: 'Cinema not found', status: 400 };
    if (!(await db.prepare('SELECT cinema_id FROM cinemas WHERE cinema_id = ?').get(id)))
      return { error: 'Cinema not found', status: 400 };
    v.cinemaId = id;
  }
  return { value: v };
}

const bindValues = (v) => [
  v.name, v.nameKm, v.address, v.addressKm, v.phone, v.hours, v.hoursKm, v.imageUrl, v.mapUrl,
  v.cinemaId, v.isActive, v.sortOrder,
];

/* ---------------- public ---------------- */

router.get('/', async (req, res) => {
  try {
    const rows = await getDb()
      .prepare(`SELECT ${BASE_COLUMNS} FROM branches WHERE is_active = 1 ORDER BY sort_order, branch_id`)
      .all();
    res.json({ branches: rows.map(toPublic) });
  } catch (e) {
    if (isMissingTable(e)) return res.json({ branches: [] });
    throw e;
  }
});

/* ---------------- manager only ---------------- */

// Read-only, so a SUPERADMIN may see it (the closure dashboard). Create, edit and delete below stay manager-only.
// A branch manager sees only the branches of their own cinema; a head manager and a SUPERADMIN see all.
router.get('/all', auth, scopedRole(ROLES.MANAGER, ROLES.SUPERADMIN), async (req, res) => {
  try {
    const db = getDb();
    const only = req.scope.cinemaId;
    const rows = await withStatus((cols) =>
      db
        .prepare(`SELECT ${cols} FROM branches${only === null ? '' : ' WHERE cinema_id = ?'} ORDER BY sort_order, branch_id`)
        .all(...(only === null ? [] : [only]))
    );
    res.json({ branches: rows.map(toManager) });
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
        `INSERT INTO branches (name, name_km, address, address_km, phone, hours, hours_km, image_url,
           map_url, cinema_id, is_active, sort_order)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(...bindValues(v));
    const row = await withStatus((cols) => db.prepare(`SELECT ${cols} FROM branches WHERE branch_id = ?`).get(r.lastInsertRowid));
    res.status(201).json({ branch: toManager(row) });
  } catch (e) {
    if (isMissingTable(e)) return res.status(503).json(NOT_SET_UP);
    throw e;
  }
});

router.put('/:id', auth, ...headManagerOnly, async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) return res.status(404).json({ error: 'Branch not found' });
  const db = getDb();
  try {
    const { error, status, value: v } = await validate(db, req.body);
    if (error) return res.status(status).json({ error });
    const old = await db.prepare('SELECT image_url FROM branches WHERE branch_id = ?').get(id);
    if (!old) return res.status(404).json({ error: 'Branch not found' });
    await db
      .prepare(
        `UPDATE branches SET name = ?, name_km = ?, address = ?, address_km = ?, phone = ?, hours = ?,
           hours_km = ?, image_url = ?, map_url = ?, cinema_id = ?, is_active = ?, sort_order = ?
         WHERE branch_id = ?`
      )
      .run(...bindValues(v), id);
    if (old.image_url && old.image_url !== v.imageUrl) await dropSiteImageIfUnused(db, old.image_url);
    const row = await withStatus((cols) => db.prepare(`SELECT ${cols} FROM branches WHERE branch_id = ?`).get(id));
    res.json({ branch: toManager(row) });
  } catch (e) {
    if (isMissingTable(e)) return res.status(503).json(NOT_SET_UP);
    throw e;
  }
});

router.delete('/:id', auth, ...headManagerOnly, async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) return res.status(404).json({ error: 'Branch not found' });
  const db = getDb();
  try {
    const old = await db.prepare('SELECT image_url FROM branches WHERE branch_id = ?').get(id);
    if (!old) return res.status(404).json({ error: 'Branch not found' });
    await db.prepare('DELETE FROM branches WHERE branch_id = ?').run(id);
    if (old.image_url) await dropSiteImageIfUnused(db, old.image_url);
    res.json({ ok: true });
  } catch (e) {
    if (isMissingTable(e)) return res.status(503).json(NOT_SET_UP);
    throw e;
  }
});

module.exports = router;
