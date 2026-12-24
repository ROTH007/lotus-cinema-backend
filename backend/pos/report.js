// The POS revenue report. Three numbers, always reconciled:
//   gross = every sale, on the day it was made (sale_day)
//   void  = every completed cash refund, on the day the cash went back (void_day)
//   net   = gross - void
// A void always counts on its own day, whenever the sale was made, so a day's net matches that day's cash drawer and
// any two adjacent date ranges add up to the range that covers both. Sales are never edited; this only adds the reversals.
const rangeWhere = (col, from, to) => {
  const w = [];
  const p = [];
  if (from) { w.push(`${col} >= ?`); p.push(from); }
  if (to) { w.push(`${col} <= ?`); p.push(to); }
  return { w, p };
};
const num = (v) => Number(v || 0);

// scope: { cinemaId: number | null }, range: { from, to } as 'YYYY-MM-DD' or null.
// byCinema: add the per-cinema rows (only when the scope is all cinemas). Off by default so the existing report is unchanged.
async function buildReport(db, { cinemaId = null, from = null, to = null, byCinema: wantCinemas = false } = {}) {
  const saleF = rangeWhere('s.sale_day', from, to);
  const voidF = rangeWhere('v.void_day', from, to);
  if (cinemaId !== null) {
    saleF.w.push('s.cinema_id = ?'); saleF.p.push(cinemaId);
    voidF.w.push('v.cinema_id = ?'); voidF.p.push(cinemaId);
  }
  const W = (f, extra = []) => { const all = [...f.w, ...extra]; return all.length ? ` WHERE ${all.join(' AND ')}` : ''; };
  const sWhere = W(saleF);
  const vWhere = W(voidF);

  const [saleDays, voidDays, earlier, later, soldItems, voidedItems, soldBy, voidedBy] = await Promise.all([
    db.prepare(`SELECT s.sale_day AS day, COUNT(*) AS n, SUM(s.total_cents) AS cents FROM pos_sales s${sWhere} GROUP BY s.sale_day`).all(...saleF.p),
    db.prepare(`SELECT v.void_day AS day, COUNT(*) AS n, SUM(v.refund_cents) AS cents FROM pos_voids v${vWhere} GROUP BY v.void_day`).all(...voidF.p),
    // voids in range whose sale was made before the range
    from
      ? db.prepare(`SELECT COUNT(*) AS n, COALESCE(SUM(v.refund_cents), 0) AS cents FROM pos_voids v JOIN pos_sales s ON s.sale_id = v.sale_id${W(voidF, ['s.sale_day < ?'])}`).get(...voidF.p, from)
      : Promise.resolve({ n: 0, cents: 0 }),
    // sales in range refunded after the range (information only: they are not in this range's void or net)
    to
      ? db.prepare(`SELECT COUNT(*) AS n, COALESCE(SUM(v.refund_cents), 0) AS cents FROM pos_sales s JOIN pos_voids v ON v.sale_id = s.sale_id${W(saleF, ['v.void_day > ?'])}`).get(...saleF.p, to)
      : Promise.resolve({ n: 0, cents: 0 }),
    db.prepare(`SELECT i.item_id, MAX(i.name_snapshot) AS name, SUM(i.quantity) AS qty, SUM(i.line_cents) AS cents
                FROM pos_sale_items i JOIN pos_sales s ON s.sale_id = i.sale_id${sWhere} GROUP BY i.item_id`).all(...saleF.p),
    db.prepare(`SELECT i.item_id, MAX(i.name_snapshot) AS name, SUM(i.quantity) AS qty, SUM(i.line_cents) AS cents
                FROM pos_sale_items i JOIN pos_voids v ON v.sale_id = i.sale_id${vWhere} GROUP BY i.item_id`).all(...voidF.p),
    db.prepare(`SELECT u.user_id, u.username, COUNT(*) AS n, SUM(s.total_cents) AS cents
                FROM pos_sales s JOIN users u ON u.user_id = s.cashier_id${sWhere} GROUP BY u.user_id, u.username`).all(...saleF.p),
    db.prepare(`SELECT u.user_id, u.username, COUNT(*) AS n, SUM(v.refund_cents) AS cents
                FROM pos_voids v JOIN pos_sales s ON s.sale_id = v.sale_id JOIN users u ON u.user_id = s.cashier_id${vWhere} GROUP BY u.user_id, u.username`).all(...voidF.p),
  ]);

  const days = new Map();
  const day = (d) => days.get(d) || days.set(d, { day: d, salesCount: 0, grossCents: 0, voidCount: 0, voidCents: 0 }).get(d);
  for (const r of saleDays) Object.assign(day(r.day), { salesCount: num(r.n), grossCents: num(r.cents) });
  for (const r of voidDays) Object.assign(day(r.day), { voidCount: num(r.n), voidCents: num(r.cents) });
  const byDay = [...days.values()].sort((a, b) => (a.day < b.day ? -1 : 1)).map((d) => ({ ...d, netCents: d.grossCents - d.voidCents }));

  const merge = (sold, voided, key, base) => {
    const m = new Map();
    const row = (r) => m.get(Number(r[key])) || m.set(Number(r[key]), base(r)).get(Number(r[key]));
    for (const r of sold) Object.assign(row(r), { sold: num(r.n ?? r.qty), soldCents: num(r.cents) });
    for (const r of voided) Object.assign(row(r), { voided: num(r.n ?? r.qty), voidedCents: num(r.cents) });
    return [...m.values()];
  };
  const byItem = merge(soldItems, voidedItems, 'item_id', (r) => ({ itemId: Number(r.item_id), name: r.name, sold: 0, soldCents: 0, voided: 0, voidedCents: 0 }))
    .map((r) => ({ itemId: r.itemId, name: r.name, soldQuantity: r.sold, soldCents: r.soldCents, voidedQuantity: r.voided, voidedCents: r.voidedCents, netQuantity: r.sold - r.voided, netCents: r.soldCents - r.voidedCents }))
    .sort((a, b) => b.netCents - a.netCents || a.itemId - b.itemId);
  const byCashier = merge(soldBy, voidedBy, 'user_id', (r) => ({ userId: Number(r.user_id), username: r.username, sold: 0, soldCents: 0, voided: 0, voidedCents: 0 }))
    .map((r) => ({ userId: r.userId, username: r.username, salesCount: r.sold, grossCents: r.soldCents, voidCount: r.voided, voidCents: r.voidedCents, netCents: r.soldCents - r.voidedCents }))
    .sort((a, b) => b.netCents - a.netCents || a.userId - b.userId);

  let byCinema = null;
  if (wantCinemas && cinemaId === null) {
    const [sc, vc, names] = await Promise.all([
      db.prepare(`SELECT s.cinema_id AS id, COUNT(*) AS n, SUM(s.total_cents) AS cents FROM pos_sales s${sWhere} GROUP BY s.cinema_id`).all(...saleF.p),
      db.prepare(`SELECT v.cinema_id AS id, COUNT(*) AS n, SUM(v.refund_cents) AS cents FROM pos_voids v${vWhere} GROUP BY v.cinema_id`).all(...voidF.p),
      db.prepare('SELECT cinema_id AS id, name FROM cinemas ORDER BY cinema_id').all(),
    ]);
    const rows = new Map(names.map((c) => [Number(c.id), { cinemaId: Number(c.id), name: c.name, salesCount: 0, grossCents: 0, voidCount: 0, voidCents: 0 }]));
    const at = (id) => rows.get(Number(id)) || rows.set(Number(id), { cinemaId: Number(id), name: `#${id}`, salesCount: 0, grossCents: 0, voidCount: 0, voidCents: 0 }).get(Number(id));
    for (const r of sc) Object.assign(at(r.id), { salesCount: num(r.n), grossCents: num(r.cents) });
    for (const r of vc) Object.assign(at(r.id), { voidCount: num(r.n), voidCents: num(r.cents) });
    byCinema = [...rows.values()].map((c) => ({ ...c, netCents: c.grossCents - c.voidCents }));
  }

  const sum = (rows, k) => rows.reduce((n, r) => n + r[k], 0);
  const grossCents = sum(byDay, 'grossCents');
  const voidCents = sum(byDay, 'voidCents');
  const voidCount = sum(byDay, 'voidCount');
  return {
    currency: 'USD',
    from, to,
    salesCount: sum(byDay, 'salesCount'),
    grossCents,
    voidCount,
    voidCents,
    netCents: grossCents - voidCents,
    voids: {
      ofSalesInRange: { count: voidCount - num(earlier.n), cents: voidCents - num(earlier.cents) },
      ofEarlierSales: { count: num(earlier.n), cents: num(earlier.cents) },
    },
    voidedAfterRange: { count: num(later.n), cents: num(later.cents) },
    byDay,
    byItem,
    byCashier,
    ...(byCinema ? { byCinema } : {}),
  };
}

// What is still open RIGHT NOW (not on any reporting day): void requests waiting for a decision, and approved refunds whose cash has not
// gone back yet. Information only: nothing here is counted in a day's totals until the cash is refunded (then it counts on that day).
async function openItems(db, { cinemaId = null, now = new Date() } = {}) {
  const at = now.toISOString();
  const rows = await db
    .prepare(`SELECT r.status, COUNT(*) AS n, SUM(s.total_cents) AS cents, MIN(r.created_at) AS oldest, MIN(r.approval_expires_at) AS soonest
                FROM pos_void_requests r JOIN pos_sales s ON s.sale_id = r.sale_id
               WHERE (r.status = 'PENDING' OR (r.status = 'APPROVED' AND r.approval_expires_at > ?))${cinemaId !== null ? ' AND r.cinema_id = ?' : ''}
               GROUP BY r.status`)
    .all(...(cinemaId !== null ? [at, cinemaId] : [at]));
  const by = (st) => rows.find((r) => r.status === st);
  const p = by('PENDING'), a = by('APPROVED');
  return {
    asOf: at,
    pending: { count: num(p && p.n), cents: num(p && p.cents), oldestRequestedAt: (p && p.oldest) || null },
    approvedNotRefunded: { count: num(a && a.n), cents: num(a && a.cents), firstExpiresAt: (a && a.soonest) || null },
  };
}

module.exports = { buildReport, openItems };
