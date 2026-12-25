// Live dashboard: what is happening TODAY (Phnom Penh), for the people who run the cinemas. Read-only and derived from tables and helpers
// that already exist: nothing is stored, no table, no migration.
//   GET /api/dashboard/live   MANAGER (own cinema; a head manager all), SUPERADMIN (all)
//
// Parts: pos (today's POS sales, via the same buildReport as the Daily close), online (bookings that are CONFIRMED and paid today, and the
// ones still waiting for payment, shown apart), screenings (today's showtimes and how full), branches (status, with each part's own
// figure beside it), operations (kiosks, tills, requests waiting) and, Superadmin only, system.
// POS money and online money are two separate figures and are NEVER added together: they come from different tables and a customer who
// pays online is not a till sale. A part that cannot be read is `null`, named in `unavailable`: the screen must say so, never show 0.
// Role and cinema are read from the database on every request (scopedRole); the cache is keyed by role + cinema, so a manager can never be
// served another cinema's answer, and a demotion or a move applies at once.
const express = require('express');
const { getDb } = require('../db');
const { auth } = require('../config/auth');
const { ROLES } = require('../config/roles');
const { scopedRole } = require('../utils/managerScope');
const { asyncRouter } = require('../utils/asyncHandler');
const { rateLimit } = require('../utils/rateLimit');
const { shopDay, shopNow } = require('../utils/shopTime');
const workforce = require('../hr/workforceStats');
const { kioskState } = require('../utils/kioskState');
const { branchesByCinema } = require('../utils/showtimeBranch');
const { buildReport, openItems } = require('../pos/report');

const CACHE_MS = 15_000;
const CACHE_MAX = 100;
const num = (v) => Number(v || 0);
const cents = (dollars) => Math.round(num(dollars) * 100); // bookings are in dollars (REAL), POS in cents: one unit on the wire

// 'YYYY-MM-DD HH:MM:SS' (UTC), the format bookings.created_at is stored in, for the start and end of a Phnom Penh day
const utcText = (ms) => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
const dayWindow = (day) => { const start = Date.parse(`${day}T00:00:00Z`) - 7 * 3600e3; return [utcText(start), utcText(start + 86400e3)]; };

// movies.runtime is free text ("2h 15m", "135 min", "135"): minutes, or null when it cannot be read
function runtimeMinutes(text) {
  const s = String(text || '').toLowerCase();
  const h = /(\d+)\s*h/.exec(s), m = /(\d+)\s*m/.exec(s);
  if (h || m) return (h ? Number(h[1]) * 60 : 0) + (m ? Number(m[1]) : 0);
  const n = /^\s*(\d{2,3})\s*$/.exec(s);
  return n ? Number(n[1]) : null;
}
const minutesOfDay = (hhmm) => { const m = /^(\d{1,2}):(\d{2})/.exec(String(hhmm || '')); return m ? Number(m[1]) * 60 + Number(m[2]) : null; };
// UPCOMING until it starts; STARTED while it runs (or when the runtime is unknown); ENDED once start + runtime has passed
function screeningState(start, runtime, nowMin) {
  if (start === null) return 'UPCOMING';
  if (nowMin < start) return 'UPCOMING';
  const len = runtimeMinutes(runtime);
  return len !== null && nowMin >= start + len ? 'ENDED' : 'STARTED';
}
const ppMinutes = (t) => Math.floor(((t + 7 * 3600e3) % 86400e3) / 60e3);

module.exports = function createLiveRouter({ systemWarnings = async () => [], liveParts = async () => ({ kiosks: null, tills: () => [] }), now = () => Date.now(), partTimeoutMs = 4000 } = {}) {
  const router = asyncRouter(express.Router());
  const limit = rateLimit({ max: 30, windowMs: 60_000, key: (req) => `live:${req.user && req.user.id}`, message: 'Too many requests. Wait a moment.' });
  const cache = new Map(); // `${role}|${cinemaId}` -> { at, value }
  const inflight = new Map();

  async function build(me, t) {
    const db = getDb();
    const day = shopDay(new Date(t));
    const unavailable = [];
    // a part that fails or hangs is null (and named), so one slow table never blanks the screen and never turns into a fake zero
    const part = (name, fn) => new Promise((resolve) => {
      const timer = setTimeout(() => { unavailable.push(name); resolve(null); }, partTimeoutMs);
      Promise.resolve().then(fn).then((v) => { clearTimeout(timer); resolve(v); }, () => { clearTimeout(timer); unavailable.push(name); resolve(null); });
    });
    const scoped = me.cinemaId !== null;
    const hall = scoped ? ' AND h.cinema_id = ?' : '';
    const hallArgs = scoped ? [me.cinemaId] : [];

    const [pos, online, screenings, branchRows, operations, system, staff] = await Promise.all([
      part('pos', async () => {
        const r = await buildReport(db, { cinemaId: me.cinemaId, from: day, to: day, byCinema: !scoped });
        const o = await openItems(db, { cinemaId: me.cinemaId, now: new Date(t) });
        return { salesCount: r.salesCount, grossCents: r.grossCents, refundCount: r.voidCount, refundCents: r.voidCents, netCents: r.netCents, byCinema: r.byCinema || null,
          waiting: { voidRequests: o.pending.count, approvedNotRefunded: o.approvedNotRefunded.count } };
      }),
      part('online', async () => {
        const [from, to] = dayWindow(day);
        const paid = await db.prepare(
          `SELECT h.cinema_id AS cinema_id, COUNT(*) AS n, COALESCE(SUM(b.total_price), 0) AS total
             FROM bookings b JOIN showtimes st ON st.showtime_id = b.showtime_id JOIN halls h ON h.hall_id = st.hall_id
            WHERE b.status = 'CONFIRMED' AND b.created_at >= ? AND b.created_at < ?${hall}
              AND EXISTS (SELECT 1 FROM payments p WHERE p.booking_id = b.booking_id AND p.payment_status = 'PAID')
            GROUP BY h.cinema_id`).all(from, to, ...hallArgs);
        const waiting = await db.prepare(
          `SELECT COUNT(*) AS n, COALESCE(SUM(b.total_price), 0) AS total
             FROM bookings b JOIN showtimes st ON st.showtime_id = b.showtime_id JOIN halls h ON h.hall_id = st.hall_id
            WHERE b.status = 'PENDING'${hall}`).get(...hallArgs);
        const byCinema = paid.map((r) => ({ cinemaId: Number(r.cinema_id), paidCount: num(r.n), paidCents: cents(r.total) }));
        return { paidCount: byCinema.reduce((n, r) => n + r.paidCount, 0), paidCents: byCinema.reduce((n, r) => n + r.paidCents, 0), byCinema: scoped ? null : byCinema,
          pendingPayment: { count: num(waiting.n), cents: cents(waiting.total) } };
      }),
      part('screenings', async () => {
        const rows = await db.prepare(
          `SELECT st.showtime_id, m.title, m.title_km, m.runtime, st.start_time, st.screen_type, h.hall_name, h.cinema_id,
                  COUNT(ss.show_seat_id) AS total, SUM(CASE WHEN ss.status = 'BOOKED' THEN 1 ELSE 0 END) AS sold
             FROM showtimes st JOIN movies m ON m.movie_id = st.movie_id JOIN halls h ON h.hall_id = st.hall_id
             JOIN show_seats ss ON ss.showtime_id = st.showtime_id
            WHERE st.show_date = ?${hall}
            GROUP BY st.showtime_id, m.title, m.title_km, m.runtime, st.start_time, st.screen_type, h.hall_name, h.cinema_id
            ORDER BY st.start_time, st.showtime_id LIMIT 80`).all(day, ...hallArgs);
        const nowMin = ppMinutes(t);
        const list = rows.map((r) => ({ id: Number(r.showtime_id), title: r.title, titleKm: r.title_km || null, startTime: r.start_time, screen: r.screen_type, hall: r.hall_name, cinemaId: Number(r.cinema_id),
          total: num(r.total), sold: num(r.sold), occupancyPct: num(r.total) ? Math.round((num(r.sold) / num(r.total)) * 100) : 0, state: screeningState(minutesOfDay(r.start_time), r.runtime, nowMin) }));
        const count = (s) => list.filter((x) => x.state === s).length;
        return { upcoming: count('UPCOMING'), started: count('STARTED'), ended: count('ENDED'), list, truncated: rows.length >= 80 };
      }),
      part('branches', async () => [...(await branchesByCinema(db)).entries()].filter(([id]) => !scoped || id === me.cinemaId).map(([cinemaId, b]) => ({ cinemaId, name: b.name, nameKm: b.nameKm, status: b.status }))),
      part('operations', async () => {
        const lp = await liveParts();
        const devices = lp.kiosks ? lp.kiosks.devices.filter((d) => !scoped || d.cinemaId === me.cinemaId) : null;
        const by = (s) => (devices ? devices.filter((d) => d.state === s).length : null);
        const tills = lp.tills(me.cinemaId);
        let closures = null;
        if (me.role === ROLES.SUPERADMIN) closures = await part('closureRequests', async () => num((await db.prepare("SELECT COUNT(*) AS n FROM branch_closure_requests WHERE status = 'PENDING'").get()).n));
        return {
          kiosks: devices ? { online: by('ONLINE'), stale: by('STALE'), offline: by('OFFLINE'), unknown: by('UNKNOWN'), locked: by('LOCKED'), inactive: by('INACTIVE') } : null,
          // process-local: these start again from zero when the server restarts
          tills: { active: tills.filter((x) => x.activity === 'ACTIVE').length, idle: tills.filter((x) => x.activity === 'IDLE').length, quiet: tills.filter((x) => x.activity === 'QUIET').length, processLocal: true },
          ...(me.role === ROLES.SUPERADMIN ? { closureRequestsWaiting: closures } : {}), // Superadmin only; null there means unreadable
        };
      }),
      me.role === ROLES.SUPERADMIN ? part('system', async () => {
        const w = await systemWarnings();
        return { level: w.some((x) => x.severity === 'critical') ? 'critical' : w.some((x) => x.severity === 'warn') ? 'attention' : 'ok', warnings: w.filter((x) => x.severity !== 'info').length };
      }) : Promise.resolve(undefined),
      // HR-5a: staff on duty, from OPEN attendance records. Counts only, no name. Null (named in `unavailable`) when the HR tables are not there: never a fake zero.
      part('staff', () => workforce.staffOnDuty(db, { cinemaId: me.cinemaId, now: shopNow(new Date(t)) })),
    ]);

    // each branch row carries its own POS figure and its own online figure side by side; they are never summed
    const branches = branchRows && branchRows.map((b) => {
      const p = pos && pos.byCinema ? pos.byCinema.find((c) => c.cinemaId === b.cinemaId) : null;
      const o = online && online.byCinema ? online.byCinema.find((c) => c.cinemaId === b.cinemaId) : null;
      return { ...b, posNetCents: scoped ? (pos ? pos.netCents : null) : pos && pos.byCinema ? (p ? p.netCents : 0) : null, onlinePaidCents: scoped ? (online ? online.paidCents : null) : online && online.byCinema ? (o ? o.paidCents : 0) : null };
    });
    return { generatedAt: new Date(t).toISOString(), day, timeZone: 'Asia/Phnom_Penh', scope: { allCinemas: !scoped },
      pos: pos && { ...pos, byCinema: undefined }, online: online && { ...online, byCinema: undefined }, screenings, branches, operations, staff, ...(system !== undefined ? { system } : {}), unavailable };
  }

  router.get('/live', auth, scopedRole(ROLES.MANAGER, ROLES.SUPERADMIN), limit, async (req, res) => {
    const me = { id: req.user.id, role: req.userRole, cinemaId: req.scope.cinemaId };
    const t = now(), started = Date.now();
    const k = `${me.role}|${me.cinemaId}`;
    const hit = cache.get(k);
    let value;
    if (hit && t - hit.at < CACHE_MS) value = hit.value;
    else {
      if (!inflight.has(k)) inflight.set(k, build(me, t).then((v) => { if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value); cache.set(k, { at: t, value: v }); return v; }).finally(() => inflight.delete(k)));
      value = await inflight.get(k);
    }
    res.set('Cache-Control', 'no-store').set('Server-Timing', `live;dur=${Date.now() - started}`).json(value);
  });

  return router;
};
module.exports.runtimeMinutes = runtimeMinutes;
module.exports.screeningState = screeningState;
