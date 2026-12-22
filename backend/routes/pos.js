// Food & beverage till (Phase 3A): walk-in cash sales in USD, history and reports. Cash only, no void yet.
//
//   GET  /api/pos/menu               POS_STAFF, MANAGER, SUPERADMIN   available items, prices in cents
//   POST /api/pos/sales              POS_STAFF                        { clientTxnId, items:[{itemId, qty}], tenderedCents }
//   GET  /api/pos/sales              POS_STAFF (own sales), MANAGER (own scope), SUPERADMIN   ?from&to&q&limit&offset&cinemaId
//   GET  /api/pos/sales/:id          same scope; this is the receipt: names and prices as sold
//   GET  /api/pos/reports/summary    MANAGER (own scope), SUPERADMIN   ?from&to&cinemaId
//
// Role and cinema are read from the users table on every request, never from the token. A cashier's cinema is
// theirs alone: it is never taken from the body or the URL. The server prices every sale from the concessions table;
// any price sent by the client is ignored. A sale, its lines, its receipt number and its audit row commit together.
const crypto = require('crypto');
const express = require('express');
const { getDb } = require('../db');
const { auth } = require('../config/auth');
const { ROLES } = require('../config/roles');
const { asyncRouter } = require('../utils/asyncHandler');
const { isUniqueViolation } = require('../utils/dbErrors');
const { rateLimit } = require('../utils/rateLimit');
const { todayPhnomPenh } = require('../utils/pricing');
const { closedCinemas, cinemaClosedCode, branchesByCinema } = require('../utils/showtimeBranch');
const { auditUser } = require('../utils/audit');

const router = asyncRouter(express.Router());

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const MAX_LINES = 30;
const MAX_QTY = 99;
const MAX_CENTS = 100_000_000; // $1,000,000: a typo guard, not a business rule
const bad = (res, status, code, error, extra) => res.status(status).json({ error, code, ...extra });
const closedReply = (res, code) =>
  bad(res, 409, code, code === 'BRANCH_TEMP_CLOSED' ? 'This branch is temporarily closed. No new sales.' : 'This branch is not open. No new sales.');

// Thrown inside the sale's transaction when the branch closed after the first check: rolls everything back.
class BranchClosed extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

// Role and cinema from the database. A POS_STAFF without a cinema is refused. Any database problem denies (fail closed).
// req.pos = { userId, role, cinemaId }: cinemaId is the cashier's or branch manager's cinema, null for a head manager or SUPERADMIN.
function posAccess(...allowed) {
  return async function posGate(req, res, next) {
    const id = req.user && req.user.id;
    if (!Number.isInteger(id) || id <= 0) return res.status(401).json({ error: 'Not logged in' });
    let row;
    try {
      row = await getDb().prepare('SELECT role, cinema_id FROM users WHERE user_id = ?').get(id);
    } catch {
      return res.status(503).json({ error: 'Could not check your access. Please try again.' });
    }
    if (!row) return res.status(401).json({ error: 'Not logged in' });
    if (!allowed.includes(row.role)) return res.status(403).json({ error: 'Not allowed for your role.' });
    const cinemaId = row.role !== ROLES.SUPERADMIN && row.cinema_id != null ? Number(row.cinema_id) : null;
    if (row.role === ROLES.POS_STAFF && cinemaId === null)
      return bad(res, 403, 'NO_CINEMA', 'This till account has no cinema yet. Ask a Superadmin to assign one.');
    req.pos = { userId: id, role: row.role, cinemaId };
    next();
  };
}

const gate = (...roles) => [auth, posAccess(...roles)];
const cents = (price) => Math.round(Number(price) * 100);

// The same order must always give the same hash, whatever the order of its lines.
const orderHash = (items, tenderedCents) =>
  crypto
    .createHash('sha256')
    .update(JSON.stringify({ i: [...items].sort((a, b) => a.itemId - b.itemId).map((x) => [x.itemId, x.qty]), t: tenderedCents }))
    .digest('hex');

// ---------- reading sales ----------

// WHERE parts for "which sales may this user see, and which did they ask for".
// A cashier sees only their own sales; a branch manager their cinema's; a head manager or SUPERADMIN any (or one by ?cinemaId).
function scopeWhere(req, alias = 's') {
  const w = [];
  const p = [];
  const { role, cinemaId, userId } = req.pos;
  if (cinemaId !== null) {
    w.push(`${alias}.cinema_id = ?`);
    p.push(cinemaId);
  } else if (req.query.cinemaId !== undefined) {
    w.push(`${alias}.cinema_id = ?`);
    p.push(Number(req.query.cinemaId));
  }
  if (role === ROLES.POS_STAFF) {
    w.push(`${alias}.cashier_id = ?`);
    p.push(userId);
  }
  return { w, p };
}

// A branch manager who names another cinema is told so, rather than silently shown their own.
function checkCinemaQuery(req, res) {
  const q = req.query.cinemaId;
  if (q === undefined) return true;
  const n = Number(q);
  if (!Number.isInteger(n) || n <= 0) return bad(res, 400, 'BAD_CINEMA', 'cinemaId must be a cinema id') && false;
  if (req.pos.cinemaId !== null && n !== req.pos.cinemaId) return bad(res, 403, 'OTHER_CINEMA', 'This belongs to another cinema.') && false;
  return true;
}

function dayFilter(req, res, w, p, alias = 's') {
  for (const [key, op] of [['from', '>='], ['to', '<=']]) {
    const v = req.query[key];
    if (v === undefined) continue;
    if (!DAY.test(String(v))) return bad(res, 400, 'BAD_DATE', `${key} must be YYYY-MM-DD`) && false;
    w.push(`${alias}.sale_day ${op} ?`);
    p.push(String(v));
  }
  return true;
}

const saleHead = (r) => ({
  saleId: Number(r.sale_id),
  receiptNo: r.receipt_no,
  cinemaId: Number(r.cinema_id),
  cashier: r.cashier_name,
  currency: r.currency,
  paymentMethod: r.payment_method,
  totalCents: Number(r.total_cents),
  tenderedCents: Number(r.tendered_cents),
  changeCents: Number(r.change_cents),
  status: r.status,
  createdAt: r.created_at,
});

const HEAD_SQL = `SELECT s.sale_id, s.receipt_no, s.cinema_id, s.currency, s.payment_method, s.total_cents, s.tendered_cents,
  s.change_cents, s.status, s.created_at, COALESCE(NULLIF(u.full_name, ''), u.username) AS cashier_name
  FROM pos_sales s JOIN users u ON u.user_id = s.cashier_id`;

async function loadReceipt(db, saleRow) {
  const lines = await db
    .prepare('SELECT item_id, name_snapshot, name_km_snapshot, size_snapshot, unit_cents, quantity, line_cents FROM pos_sale_items WHERE sale_id = ? ORDER BY line_id')
    .all(saleRow.sale_id);
  const branch = (await branchesByCinema(db)).get(Number(saleRow.cinema_id));
  return {
    ...saleHead(saleRow),
    branchName: branch ? branch.name : null,
    items: lines.map((l) => ({
      itemId: Number(l.item_id),
      name: l.name_snapshot,
      nameKm: l.name_km_snapshot || null,
      size: l.size_snapshot || null,
      unitCents: Number(l.unit_cents),
      quantity: Number(l.quantity),
      lineCents: Number(l.line_cents),
    })),
  };
}

// ---------- routes ----------

router.get('/menu', ...gate(ROLES.POS_STAFF, ROLES.MANAGER, ROLES.SUPERADMIN), async (req, res) => {
  const db = getDb();
  const rows = await db.prepare('SELECT item_id, name, name_km, category, item_size, price, image_url FROM concessions WHERE available = 1 ORDER BY category, price').all();
  const closed = req.pos.cinemaId === null ? undefined : (await closedCinemas(db)).get(req.pos.cinemaId);
  // Who is signed in and where, from the database: the till header shows these, never anything the browser stored.
  const me = await db.prepare('SELECT username, full_name FROM users WHERE user_id = ?').get(req.pos.userId);
  let branch = null;
  if (req.pos.cinemaId !== null) {
    const b = (await branchesByCinema(db)).get(req.pos.cinemaId);
    const c = b ? null : await db.prepare('SELECT name FROM cinemas WHERE cinema_id = ?').get(req.pos.cinemaId);
    branch = b ? { name: b.name, nameKm: b.nameKm } : c ? { name: c.name, nameKm: c.name } : null;
  }
  res.json({
    cashier: { name: (me && (me.full_name || me.username)) || '' },
    branch,
    cinemaId: req.pos.cinemaId,
    canSell: req.pos.role === ROLES.POS_STAFF && !closed,
    closedCode: closed || null,
    items: rows.map((r) => ({
      id: Number(r.item_id),
      name: r.name,
      nameKm: r.name_km || null,
      category: r.category,
      size: r.item_size || null,
      priceCents: cents(r.price),
      image: r.image_url || null,
    })),
  });
});

// Per signed-in user (not per IP: tills in one shop share a router address), per server process.
// The env var exists so the test suite can change it.
const sellLimit = rateLimit({ max: Number(process.env.POS_SELL_LIMIT_PER_MIN) || 60, windowMs: 60_000, key: (req) => `user:${req.user.id}`, message: 'Too many sales too quickly. Wait a moment and try again.' });

router.post('/sales', ...gate(ROLES.POS_STAFF), sellLimit, async (req, res) => {
  const db = getDb();
  const { cinemaId, userId } = req.pos;
  const b = req.body || {};

  // 1. Shape of the request. Prices in the body are never read.
  const txnId = String(b.clientTxnId || '').toLowerCase();
  if (!UUID.test(txnId)) return bad(res, 400, 'BAD_TXN_ID', 'clientTxnId must be a UUID, one per cart');
  const rawItems = Array.isArray(b.items) ? b.items : [];
  if (rawItems.length < 1 || rawItems.length > MAX_LINES) return bad(res, 400, 'BAD_ITEMS', `An order has 1 to ${MAX_LINES} lines`);
  const items = rawItems.map((x) => ({ itemId: x && x.itemId, qty: x && x.qty }));
  if (!items.every((x) => Number.isInteger(x.itemId) && x.itemId > 0 && Number.isInteger(x.qty) && x.qty >= 1 && x.qty <= MAX_QTY))
    return bad(res, 400, 'BAD_ITEMS', `Each line needs a whole itemId and a quantity from 1 to ${MAX_QTY}`);
  if (new Set(items.map((x) => x.itemId)).size !== items.length) return bad(res, 400, 'DUPLICATE_ITEM', 'Each item may appear on one line only');
  const tendered = b.tenderedCents;
  if (!Number.isInteger(tendered) || tendered < 0 || tendered > MAX_CENTS) return bad(res, 400, 'BAD_TENDERED', 'tenderedCents must be a whole number of cents');

  const hash = orderHash(items, tendered);

  // 2. The same transaction id again: give back the first sale if it is the same order, refuse if it is not.
  const findOwn = () => db.prepare(`${HEAD_SQL} WHERE s.cashier_id = ? AND s.client_txn_id = ?`).get(userId, txnId);
  const hashOf = async (sale) => (await db.prepare('SELECT request_hash FROM pos_sales WHERE sale_id = ?').get(sale.sale_id)).request_hash;
  const answerExisting = async (sale) => {
    if ((await hashOf(sale)) !== hash) {
      await auditUser(db, userId, 'POS_TXN_ID_REUSED', 'pos_sale', Number(sale.sale_id), { clientTxnId: txnId }, 'WARN', req.ip).catch(() => {});
      return bad(res, 409, 'TXN_ID_REUSED', 'This transaction id was already used for a different order.');
    }
    return res.status(200).json({ duplicate: true, sale: await loadReceipt(db, sale) });
  };
  const first = await findOwn();
  if (first) return answerExisting(first);

  // 3. A closed, inactive or switched-off branch sells nothing new.
  //    Checked again inside the transaction (step 5), where it cannot be overtaken by a closure.
  const pre = await cinemaClosedCode(db, cinemaId);
  if (pre.code) return closedReply(res, pre.code);

  // 4. Authoritative prices and names, from the database.
  const ph = items.map(() => '?').join(',');
  const found = await db.prepare(`SELECT item_id, name, name_km, item_size, price, available FROM concessions WHERE item_id IN (${ph})`).all(...items.map((x) => x.itemId));
  const byId = new Map(found.map((r) => [Number(r.item_id), r]));
  const missing = items.filter((x) => !byId.has(x.itemId) || !Number(byId.get(x.itemId).available) || !Number.isFinite(Number(byId.get(x.itemId).price)) || Number(byId.get(x.itemId).price) < 0).map((x) => x.itemId);
  if (missing.length) {
    await auditUser(db, userId, 'POS_SALE_REJECTED', 'cinema', cinemaId, { reason: 'ITEM_UNAVAILABLE', itemIds: missing }, 'WARN', req.ip).catch(() => {});
    return bad(res, 422, 'ITEM_UNAVAILABLE', 'Some items are not for sale.', { itemIds: missing });
  }
  const lines = items.map((x) => {
    const r = byId.get(x.itemId);
    const unit = cents(r.price);
    return { itemId: x.itemId, name: r.name, nameKm: r.name_km || null, size: r.item_size || null, unit, qty: x.qty, line: unit * x.qty };
  });
  const total = lines.reduce((n, l) => n + l.line, 0);
  if (total <= 0 || total > MAX_CENTS) return bad(res, 422, 'BAD_TOTAL', 'The order total is not valid.');
  if (tendered < total) return bad(res, 422, 'INSUFFICIENT_CASH', 'The cash given is less than the total.', { totalCents: total, tenderedCents: tendered });

  // 5. One transaction: receipt number, sale, lines, audit row. Any failure leaves nothing behind (and no gap in the numbers).
  const day = todayPhnomPenh();
  let saleId;
  try {
    saleId = await db.transaction(async () => {
      const now = await cinemaClosedCode(db, cinemaId, { hasStatus: pre.hasStatus, lock: !!require('../db').USE_POSTGRES });
      if (now.code) throw new BranchClosed(now.code);
      const counter = await db
        .prepare(`INSERT INTO pos_receipt_counters (cinema_id, sale_day, last_no) VALUES (?, ?, 1)
                  ON CONFLICT (cinema_id, sale_day) DO UPDATE SET last_no = pos_receipt_counters.last_no + 1
                  RETURNING last_no`)
        .get(cinemaId, day);
      const receiptNo = `C${cinemaId}-${day.replace(/-/g, '')}-${String(counter.last_no).padStart(4, '0')}`;
      const info = await db
        .prepare(`INSERT INTO pos_sales (receipt_no, cinema_id, cashier_id, client_txn_id, request_hash, sale_day, total_cents,
                    payment_method, tendered_cents, change_cents, status, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(receiptNo, cinemaId, userId, txnId, hash, day, total, 'CASH', tendered, tendered - total, 'PAID', new Date().toISOString());
      const id = Number(info.lastInsertRowid);
      for (const l of lines)
        await db
          .prepare('INSERT INTO pos_sale_items (sale_id, item_id, name_snapshot, name_km_snapshot, size_snapshot, unit_cents, quantity, line_cents) VALUES (?,?,?,?,?,?,?,?)')
          .run(id, l.itemId, l.name, l.nameKm, l.size, l.unit, l.qty, l.line);
      await auditUser(db, userId, 'POS_SALE_CREATED', 'pos_sale', id, { receiptNo, cinemaId, totalCents: total, lines: lines.length }, 'INFO', req.ip);
      return id;
    })();
  } catch (e) {
    if (e instanceof BranchClosed) return closedReply(res, e.code);
    // Two requests with one transaction id raced: the database let one in. Answer the loser from the winner's sale.
    if (!isUniqueViolation(e)) throw e;
    const again = await findOwn();
    if (!again) throw e;
    return answerExisting(again);
  }

  const sale = await db.prepare(`${HEAD_SQL} WHERE s.sale_id = ?`).get(saleId);
  res.status(201).json({ duplicate: false, sale: await loadReceipt(db, sale) });
});

router.get('/sales', ...gate(ROLES.POS_STAFF, ROLES.MANAGER, ROLES.SUPERADMIN), async (req, res) => {
  if (!checkCinemaQuery(req, res)) return;
  const { w, p } = scopeWhere(req);
  if (!dayFilter(req, res, w, p)) return;
  const q = String(req.query.q || '').trim();
  if (q) {
    w.push('s.receipt_no LIKE ?');
    p.push(`%${q.slice(0, 40)}%`);
  }
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 50, 1), 200);
  const offset = Math.max(parseInt(req.query.offset, 10) || 0, 0);
  const where = w.length ? ` WHERE ${w.join(' AND ')}` : '';
  const db = getDb();
  const total = await db.prepare(`SELECT COUNT(*) AS n FROM pos_sales s${where}`).get(...p);
  const rows = await db.prepare(`${HEAD_SQL}${where} ORDER BY s.sale_id DESC LIMIT ${limit} OFFSET ${offset}`).all(...p);
  res.json({ total: Number(total.n), limit, offset, sales: rows.map(saleHead) });
});

router.get('/sales/:id', ...gate(ROLES.POS_STAFF, ROLES.MANAGER, ROLES.SUPERADMIN), async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) return bad(res, 404, 'NOT_FOUND', 'Sale not found');
  const { w, p } = scopeWhere({ ...req, query: {} }); // the cinema in the URL query never widens or narrows a lookup by id
  const db = getDb();
  const row = await db.prepare(`${HEAD_SQL} WHERE s.sale_id = ?${w.length ? ` AND ${w.join(' AND ')}` : ''}`).get(id, ...p);
  if (!row) return bad(res, 404, 'NOT_FOUND', 'Sale not found'); // out of scope looks the same as missing
  res.json({ sale: await loadReceipt(db, row) });
});

router.get('/reports/summary', ...gate(ROLES.MANAGER, ROLES.SUPERADMIN), async (req, res) => {
  if (!checkCinemaQuery(req, res)) return;
  const { w, p } = scopeWhere(req);
  if (!dayFilter(req, res, w, p)) return;
  w.push("s.status = 'PAID'");
  const where = ` WHERE ${w.join(' AND ')}`;
  const db = getDb();
  const [totals, byDay, byItem, byCashier] = await Promise.all([
    db.prepare(`SELECT COUNT(*) AS n, COALESCE(SUM(s.total_cents), 0) AS cents FROM pos_sales s${where}`).get(...p),
    db.prepare(`SELECT s.sale_day AS day, COUNT(*) AS n, SUM(s.total_cents) AS cents FROM pos_sales s${where} GROUP BY s.sale_day ORDER BY s.sale_day`).all(...p),
    db.prepare(`SELECT i.item_id, MAX(i.name_snapshot) AS name, SUM(i.quantity) AS qty, SUM(i.line_cents) AS cents
                FROM pos_sale_items i JOIN pos_sales s ON s.sale_id = i.sale_id${where} GROUP BY i.item_id ORDER BY SUM(i.line_cents) DESC LIMIT 50`).all(...p),
    db.prepare(`SELECT u.user_id, u.username, COUNT(*) AS n, SUM(s.total_cents) AS cents FROM pos_sales s JOIN users u ON u.user_id = s.cashier_id${where}
                GROUP BY u.user_id, u.username ORDER BY SUM(s.total_cents) DESC`).all(...p),
  ]);
  res.json({
    currency: 'USD',
    salesCount: Number(totals.n),
    totalCents: Number(totals.cents),
    byDay: byDay.map((r) => ({ day: r.day, sales: Number(r.n), totalCents: Number(r.cents) })),
    byItem: byItem.map((r) => ({ itemId: Number(r.item_id), name: r.name, quantity: Number(r.qty), totalCents: Number(r.cents) })),
    byCashier: byCashier.map((r) => ({ userId: Number(r.user_id), username: r.username, sales: Number(r.n), totalCents: Number(r.cents) })),
  });
});

module.exports = router;
module.exports.orderHash = orderHash;
