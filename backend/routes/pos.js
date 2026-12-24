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
const { ROLES } = require('../config/roles');
const { bad, gate, scopeWhere, checkCinemaQuery, dayFilter, DAY } = require('../pos/access');
const { buildReport, openItems } = require('../pos/report');
const { latestRequest, voidOfSale } = require('../pos/voidData');
const { asyncRouter } = require('../utils/asyncHandler');
const { isUniqueViolation, isMissingTable } = require('../utils/dbErrors');
const { rateLimit } = require('../utils/rateLimit');
const { todayPhnomPenh } = require('../utils/pricing');
const { closedCinemas, cinemaClosedCode, branchesByCinema } = require('../utils/showtimeBranch');
const { auditUser } = require('../utils/audit');

const router = asyncRouter(express.Router());

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MAX_LINES = 30;
const MAX_QTY = 99;
const MAX_CENTS = 100_000_000; // $1,000,000: a typo guard, not a business rule
const closedReply = (res, code) =>
  bad(res, 409, code, code === 'BRANCH_TEMP_CLOSED' ? 'This branch is temporarily closed. No new sales.' : 'This branch is not open. No new sales.');

// Thrown inside the sale's transaction when the branch closed after the first check: rolls everything back.
class BranchClosed extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

const cents = (price) => Math.round(Number(price) * 100);

// The same order must always give the same hash, whatever the order of its lines.
const orderHash = (items, tenderedCents) =>
  crypto
    .createHash('sha256')
    .update(JSON.stringify({ i: [...items].sort((a, b) => a.itemId - b.itemId).map((x) => [x.itemId, x.qty]), t: tenderedCents }))
    .digest('hex');

// ---------- reading sales ----------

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
  voidStatus: r.void_status, // NONE | PENDING_APPROVAL | AWAITING_REFUND | VOIDED
  voidRequestId: r.void_request_id == null ? null : Number(r.void_request_id),
});

// The latest void request of the sale decides what the till shows: waiting for a manager, or waiting for the cash refund.
// A sale is VOIDED only once its reversal exists (the database flips status when the reversal is inserted).
const LATEST_REQUEST = (col) => `(SELECT r.${col} FROM pos_void_requests r WHERE r.sale_id = s.sale_id ORDER BY r.request_id DESC LIMIT 1)`;
const VOID_STATUS_SQL = `CASE WHEN s.status = 'VOIDED' THEN 'VOIDED'
  WHEN ${LATEST_REQUEST('status')} = 'PENDING' THEN 'PENDING_APPROVAL'
  WHEN ${LATEST_REQUEST('status')} = 'APPROVED' THEN 'AWAITING_REFUND' ELSE 'NONE' END`;
const VOID_STATUSES = ['NONE', 'PENDING_APPROVAL', 'AWAITING_REFUND', 'VOIDED'];

const HEAD_SQL = `SELECT s.sale_id, s.receipt_no, s.cinema_id, s.currency, s.payment_method, s.total_cents, s.tendered_cents,
  s.change_cents, s.status, s.created_at, COALESCE(NULLIF(u.full_name, ''), u.username) AS cashier_name,
  ${VOID_STATUS_SQL} AS void_status, ${LATEST_REQUEST('request_id')} AS void_request_id
  FROM pos_sales s JOIN users u ON u.user_id = s.cashier_id`;

async function loadReceipt(db, saleRow) {
  const lines = await db
    .prepare('SELECT item_id, name_snapshot, name_km_snapshot, size_snapshot, unit_cents, quantity, line_cents FROM pos_sale_items WHERE sale_id = ? ORDER BY line_id')
    .all(saleRow.sale_id);
  const branch = (await branchesByCinema(db)).get(Number(saleRow.cinema_id));
  return {
    ...saleHead(saleRow),
    branchName: branch ? branch.name : null,
    voidRequest: await latestRequest(db, saleRow.sale_id), // the reason and any manager's note, for the till
    void: saleRow.void_status === 'VOIDED' ? await voidOfSale(db, saleRow.sale_id) : null, // the reversal, as printed on the void slip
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
  if (req.query.voidStatus !== undefined) {
    if (!VOID_STATUSES.includes(req.query.voidStatus)) return bad(res, 400, 'BAD_VOID_STATUS', `voidStatus must be one of ${VOID_STATUSES.join(', ')}`);
    w.push(`(${VOID_STATUS_SQL}) = ?`);
    p.push(req.query.voidStatus);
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
  if (!dayFilter(req, res, w, p)) return; // validates from/to; the report builds its own filters from the same values
  const cinemaId = req.pos.cinemaId !== null ? req.pos.cinemaId : req.query.cinemaId !== undefined ? Number(req.query.cinemaId) : null;
  res.json(await buildReport(getDb(), { cinemaId, from: req.query.from || null, to: req.query.to || null }));
});

// One Phnom Penh day for the close: that day's sales, the refunds that went back that day, net, counts, and (all cinemas only) per cinema.
// Read-only and never locked: nothing is written, and no day is "closed" by asking for it. `openItems` is what is outstanding NOW.
const realDay = (s) => DAY.test(s) && new Date(`${s}T00:00:00Z`).toISOString().slice(0, 10) === s;
router.get('/reports/daily-close', ...gate(ROLES.MANAGER, ROLES.SUPERADMIN), async (req, res) => {
  if (!checkCinemaQuery(req, res)) return;
  const today = todayPhnomPenh();
  const date = req.query.date === undefined ? today : String(req.query.date);
  if (!realDay(date)) return bad(res, 400, 'BAD_DATE', 'date must be a real day, YYYY-MM-DD');
  if (date > today) return bad(res, 400, 'FUTURE_DATE', 'That day has not happened yet in Phnom Penh.');
  const cinemaId = req.pos.cinemaId !== null ? req.pos.cinemaId : req.query.cinemaId !== undefined ? Number(req.query.cinemaId) : null;
  const db = getDb();
  const [report, open] = await Promise.all([buildReport(db, { cinemaId, from: date, to: date, byCinema: true }), openItems(db, { cinemaId })]);
  res.set('Cache-Control', 'no-store').json({ ...report, date, isToday: date === today, timeZone: 'Asia/Phnom_Penh', financiallyLocked: false, generatedAt: new Date().toISOString(), openItems: open });
});

// The void tables come from sql/pos_phase3c_voids.postgres.sql: until it is run, the sale list says so instead of a bare 500.
router.use((err, req, res, next) => {
  if (isMissingTable(err) && /pos_void/.test(String(err.message))) return res.status(503).json({ error: 'POS voids are not set up on this database yet. Run the POS void SQL first.', code: 'VOIDS_NOT_SET_UP' });
  return next(err);
});

module.exports = router;
module.exports.orderHash = orderHash;
