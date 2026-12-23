// Process-local operational metrics. Everything here lives in the MEMORY of this one server process:
//   * it starts again from zero when the process restarts (a deploy, a crash, or the free host waking the service up);
//   * with more than one instance each instance has its own numbers;
//   * nothing is written to the database and nothing here identifies a customer.
// Used by the System Status screen (routes/ops.js), the deep health check (utils/health.js) and the error handler (app.js).
const { monitorEventLoopDelay } = require('perf_hooks');

const BUCKETS_MS = [10, 25, 50, 100, 250, 500, 1000, 2500, 5000]; // upper bounds; one more bucket above the last
const WINDOW_MINUTES = 15; // the "recent" window: 15 one-minute slots
const MAX_GROUPS = 24;
const TILL_KEEP_MS = 24 * 3600e3;
const SWEEP_STALE_MS = 5 * 60e3;

const emptyHist = () => new Array(BUCKETS_MS.length + 1).fill(0);
const bucketOf = (ms) => { const i = BUCKETS_MS.findIndex((b) => ms <= b); return i === -1 ? BUCKETS_MS.length : i; };
// Approximate percentile: the upper bound of the bucket holding that share of requests (the last bucket reports its lower bound).
function percentile(hist, q) {
  const n = hist.reduce((a, b) => a + b, 0);
  if (!n) return null;
  let seen = 0;
  for (let i = 0; i < hist.length; i++) { seen += hist[i]; if (seen >= q * n) return i < BUCKETS_MS.length ? BUCKETS_MS[i] : BUCKETS_MS[BUCKETS_MS.length - 1]; }
  return BUCKETS_MS[BUCKETS_MS.length - 1];
}

// Which part of the API a request belongs to: /api/pos/sales/12 -> "pos". Never the id, never the query string.
const groupOf = (url) => { const m = /^\/api\/([a-z][a-z0-9-]*)/i.exec(String(url).split('?')[0]); return m ? m[1].toLowerCase() : 'other'; };
const SKIP = (url) => /^\/api\/(health|ops)(\/|\?|$)/.test(url); // the monitor and the status screen must not distort what they measure

function createOps({ now = () => Date.now(), eventLoop = true } = {}) {
  const startedAt = now();
  const slots = new Map(); // minute number -> { total, c4, c5, hist, groups: Map }
  const tills = new Map(); // userId -> { cinemaId, at }
  const state = { unhandled: 0, lastErrorAt: null, sweepOkAt: null, sweepFailures: 0, sweepLastFailAt: null, deep: null };

  const slotFor = (t) => {
    const m = Math.floor(t / 60e3);
    let s = slots.get(m);
    if (!s) {
      s = { total: 0, c4: 0, c5: 0, hist: emptyHist(), groups: new Map() };
      slots.set(m, s);
      for (const k of slots.keys()) if (k <= m - WINDOW_MINUTES) slots.delete(k);
    }
    return s;
  };

  function record(url, status, ms, t = now()) {
    if (SKIP(url)) return;
    const s = slotFor(t);
    s.total++;
    if (status >= 500) s.c5++; else if (status >= 400) s.c4++;
    s.hist[bucketOf(ms)]++;
    let g = groupOf(url);
    if (!s.groups.has(g) && s.groups.size >= MAX_GROUPS) g = 'other';
    const row = s.groups.get(g) || { total: 0, c5: 0, hist: emptyHist() };
    row.total++; if (status >= 500) row.c5++; row.hist[bucketOf(ms)]++;
    s.groups.set(g, row);
  }

  const middleware = () => (req, res, next) => {
    const t0 = process.hrtime.bigint();
    res.on('finish', () => record(req.originalUrl, res.statusCode, Number(process.hrtime.bigint() - t0) / 1e6));
    next();
  };

  // ---- event loop delay: the last full minute (a rolling one-minute view)
  let loop = null, lastLoop = null;
  if (eventLoop) {
    loop = monitorEventLoopDelay({ resolution: 20 });
    loop.enable();
    const timer = setInterval(() => { lastLoop = { p50: loop.percentile(50) / 1e6, p99: loop.percentile(99) / 1e6, max: loop.max / 1e6, at: now() }; loop.reset(); }, 60e3);
    timer.unref();
  }
  const eventLoopView = () => {
    const src = lastLoop || (loop && loop.count ? { p50: loop.percentile(50) / 1e6, p99: loop.percentile(99) / 1e6, max: loop.max / 1e6 } : null);
    return src ? { p50Ms: Math.round(src.p50 * 10) / 10, p99Ms: Math.round(src.p99 * 10) / 10, maxMs: Math.round(src.max * 10) / 10, windowSeconds: 60 } : null;
  };

  // ---- the hold sweep (server.js reports each run)
  const sweepOk = (t = now()) => { state.sweepOkAt = t; state.sweepFailures = 0; };
  const sweepFail = (t = now()) => { state.sweepFailures++; state.sweepLastFailAt = t; };
  // enabled: Bakong is configured, so the sweep is meant to run. 'idle' = enabled but no run yet (just started).
  const sweepView = (enabled, t = now()) => {
    if (!enabled) return 'n/a';
    if (state.sweepFailures >= 3) return 'failing';
    if (state.sweepOkAt === null) return t - startedAt > SWEEP_STALE_MS ? 'failing' : 'starting';
    return t - state.sweepOkAt > SWEEP_STALE_MS ? 'failing' : 'ok';
  };

  // ---- tills: when a till last made a request (NOT whether it is connected)
  function touchTill(userId, cinemaId, t = now()) {
    tills.set(Number(userId), { cinemaId: cinemaId === null || cinemaId === undefined ? null : Number(cinemaId), at: t });
    if (tills.size > 500) for (const [k, v] of tills) if (t - v.at > TILL_KEEP_MS) tills.delete(k);
  }
  // ACTIVE: a request in the last 2 minutes. IDLE: 2 to 15 minutes. QUIET: longer. None of these says the till is connected or disconnected.
  const tillActivity = (ageSeconds) => (ageSeconds < 120 ? 'ACTIVE' : ageSeconds < 900 ? 'IDLE' : 'QUIET');
  const tillList = (t = now(), scopeCinemaId = null) =>
    [...tills.entries()]
      .filter(([, v]) => t - v.at <= TILL_KEEP_MS && (scopeCinemaId === null || v.cinemaId === scopeCinemaId))
      .map(([userId, v]) => { const age = Math.max(0, Math.round((t - v.at) / 1000)); return { userId, cinemaId: v.cinemaId, lastActivityAgeSeconds: age, activity: tillActivity(age) }; })
      .sort((a, b) => a.lastActivityAgeSeconds - b.lastActivityAgeSeconds);

  const recordError = (t = now()) => { state.unhandled++; state.lastErrorAt = t; };
  const setDeep = (v) => { state.deep = v; };

  function httpView(t = now()) {
    const m = Math.floor(t / 60e3);
    const hist = emptyHist(); const groups = new Map();
    let total = 0, c4 = 0, c5 = 0;
    for (const [k, s] of slots) {
      if (k <= m - WINDOW_MINUTES || k > m) continue;
      total += s.total; c4 += s.c4; c5 += s.c5;
      s.hist.forEach((n, i) => { hist[i] += n; });
      for (const [g, r] of s.groups) {
        const a = groups.get(g) || { total: 0, c5: 0, hist: emptyHist() };
        a.total += r.total; a.c5 += r.c5; r.hist.forEach((n, i) => { a.hist[i] += n; });
        groups.set(g, a);
      }
    }
    return {
      windowMinutes: WINDOW_MINUTES, requests: total, clientErrors: c4, serverErrors: c5,
      errorRatePct: total ? Math.round((c5 / total) * 1000) / 10 : 0,
      latency: { p50Ms: percentile(hist, 0.5), p95Ms: percentile(hist, 0.95), note: 'approximate: the upper bound of the latency bucket' },
      groups: [...groups.entries()].map(([group, r]) => ({ group, requests: r.total, serverErrors: r.c5, p95Ms: percentile(r.hist, 0.95) })).sort((a, b) => b.requests - a.requests),
      unhandledErrorsSinceStart: state.unhandled,
      lastUnhandledErrorAgeSeconds: state.lastErrorAt === null ? null : Math.round((t - state.lastErrorAt) / 1000),
    };
  }

  const processView = (t = now()) => {
    const mem = process.memoryUsage();
    return { startedAt: new Date(startedAt).toISOString(), uptimeSeconds: Math.round((t - startedAt) / 1000), rssMb: Math.round(mem.rss / 1048576), heapUsedMb: Math.round(mem.heapUsed / 1048576) };
  };

  return { middleware, record, recordError, sweepOk, sweepFail, sweepView, touchTill, tillList, tillActivity, setDeep, getDeep: () => state.deep, httpView, eventLoopView, processView, startedAt: () => startedAt, stop: () => { if (loop) loop.disable(); } };
}

module.exports = createOps();
module.exports.createOps = createOps;
module.exports.groupOf = groupOf;
module.exports.percentile = percentile;
module.exports.BUCKETS_MS = BUCKETS_MS;
