// Operational status for the people who run the system. Detailed figures: SUPERADMIN only, role read from the database on every
// request (like every other protected route). Nothing here returns a secret, a stack trace, a connection string, an e-mail, a phone
// number or anything a customer typed. In-memory figures (requests, latency, errors, till activity) belong to this server process
// and start again from zero when it restarts: the response says so.
//   GET /api/ops/summary   SUPERADMIN   health, process, requests, event loop, pool, security events, kiosks, tills
//   GET /api/ops/tills     MANAGER (own cinema) or SUPERADMIN   when each till last made a request
const express = require('express');
const { getDb, USE_POSTGRES } = require('../db');
const { auth } = require('../config/auth');
const { ROLES } = require('../config/roles');
const { requireRoleFromDb } = require('../utils/roleFromDb');
const { scopedRole } = require('../utils/managerScope');
const { asyncRouter } = require('../utils/asyncHandler');
const { rateLimit } = require('../utils/rateLimit');
const { kioskState, lastContactSeconds } = require('../utils/kioskState');

// Security-relevant audit actions, i.e. the ones the application WRITES to audit_log. Not listed on purpose: ACCESS_DENIED (a role refusal),
// GOOGLE_LOGIN_FAILED and customer sign-in failures are only lines in the server log, so counting them here would always show zero.
// Anything the server itself marked WARN or ALERT in audit_log is included as well.
const SECURITY_ACTIONS = [
  'LOGIN_FAILED', 'LOGIN_LOCKED', 'LOGIN_BLOCKED_STATUS', 'REAUTH_FAILED', 'PASSWORD_CHANGE_FAILED',
  'ACCOUNT_SUSPENDED', 'ACCOUNT_DEACTIVATED', 'ACCOUNT_REACTIVATED', 'ACCOUNT_SESSIONS_REVOKED', 'ACCOUNT_PASSWORD_RESET', 'PASSWORD_CHANGED',
  'USER_CREATED', 'USER_ROLE_CHANGED', 'DEVICE_AUTH_FAILED', 'DEVICE_AUTH_RATE_LIMITED', 'ENROLL_FAILED', 'POS_VOID_REFUSED',
];
// Counts per hour that deserve a look. These are signals for a person, not automatic actions.
const ATTENTION = { LOGIN_LOCKED: 10, REAUTH_FAILED: 3, DEVICE_AUTH_FAILED: 10, LOGIN_BLOCKED_STATUS: 10 };
const DB_CACHE_MS = 15_000;

module.exports = function createOpsRouter({ health, ops, now = () => Date.now(), dbTimeoutMs = 3000 }) {
  const router = asyncRouter(express.Router());
  const limit = rateLimit({ max: 30, windowMs: 60_000, key: (req) => `ops:${req.user && req.user.id}`, message: 'Too many status requests. Wait a moment.' });
  // a database that does not answer must not hang the status screen: the part that needs it is reported as unavailable (null)
  const soft = (p, fallback) => new Promise((resolve) => { const t = setTimeout(() => resolve(fallback), dbTimeoutMs); Promise.resolve(p).then((v) => { clearTimeout(t); resolve(v); }, () => { clearTimeout(t); resolve(fallback); }); });
  const nameCache = { users: new Map(), cinemas: null, cinemasAt: 0 }; // till names: asked for once, not on every refresh of the screen
  let dbPart = null; // { at, value }: the database-derived part, shared for 15 seconds so the screen cannot cause many queries
  let dbPartInflight = null;

  async function security(db, t) {
    const since = new Date(t - 24 * 3600e3).toISOString();
    const hour = new Date(t - 3600e3).toISOString();
    const inList = SECURITY_ACTIONS.map(() => '?').join(',');
    const where = `created_at >= ? AND (action IN (${inList}) OR severity IN ('WARN','ALERT'))`;
    const counts = await db
      .prepare(`SELECT action, severity, COUNT(*) AS n, SUM(CASE WHEN created_at >= ? THEN 1 ELSE 0 END) AS last_hour FROM audit_log WHERE ${where} GROUP BY action, severity ORDER BY n DESC`)
      .all(hour, since, ...SECURITY_ACTIONS);
    const recent = await db
      .prepare(`SELECT action, severity, actor_type, actor_id, created_at FROM audit_log WHERE ${where} ORDER BY audit_id DESC LIMIT 10`)
      .all(since, ...SECURITY_ACTIONS);
    const rows = counts.map((r) => ({ action: r.action, severity: r.severity, last24h: Number(r.n), lastHour: Number(r.last_hour) }));
    const hourOf = (a) => rows.filter((r) => r.action === a).reduce((s, r) => s + r.lastHour, 0);
    return {
      windowHours: 24,
      counts: rows,
      recent: recent.map((r) => ({ action: r.action, severity: r.severity, actorType: r.actor_type, actorId: r.actor_id === null ? null : Number(r.actor_id), at: r.created_at })),
      attention: Object.entries(ATTENTION).filter(([a, min]) => hourOf(a) >= min).map(([code, min]) => ({ code, lastHour: hourOf(code), threshold: min })),
    };
  }

  async function kiosks(db, t) {
    const rows = await db.prepare('SELECT d.device_id, d.label, d.status, d.cinema_id, c.name AS cinema, d.last_seen_at, d.locked_until, d.agent_version FROM kiosk_devices d LEFT JOIN cinemas c ON c.cinema_id = d.cinema_id ORDER BY d.device_id').all();
    const devices = rows.map((d) => ({ id: Number(d.device_id), label: d.label, cinemaId: d.cinema_id === null ? null : Number(d.cinema_id), cinema: d.cinema || null, state: kioskState(d, t), lastContactAgeSeconds: lastContactSeconds(d, t), agentVersion: d.agent_version || null }));
    const by = (s) => devices.filter((d) => d.state === s).length;
    return { online: by('ONLINE'), stale: by('STALE'), offline: by('OFFLINE'), unknown: by('UNKNOWN'), locked: by('LOCKED'), inactive: by('INACTIVE'), devices };
  }

  async function dbParts() {
    const t = now();
    if (dbPart && t - dbPart.at < DB_CACHE_MS) return dbPart.value;
    if (dbPartInflight) return dbPartInflight;
    dbPartInflight = (async () => {
      const db = getDb();
      const value = { security: null, kiosks: null };
      value.security = await soft(security(db, t), null);
      value.kiosks = await soft(kiosks(db, t), null); // the kiosk tables exist only after the kiosk migration
      dbPart = { at: now(), value };
      return value;
    })().finally(() => { dbPartInflight = null; });
    return dbPartInflight;
  }

  // names for the till list: one small query for the ids that were active, never more than 100
  async function tillRows(scopeCinemaId) {
    const t = now();
    const list = ops.tillList(t, scopeCinemaId).slice(0, 100);
    if (!list.length) return [];
    const db = getDb();
    const missing = list.map((x) => x.userId).filter((id) => !nameCache.users.has(id));
    if (missing.length) {
      const rows = await soft(db.prepare(`SELECT user_id, username, full_name FROM users WHERE user_id IN (${missing.map(() => '?').join(',')})`).all(...missing), []);
      for (const u of rows) nameCache.users.set(Number(u.user_id), u.full_name || u.username);
      if (nameCache.users.size > 1000) nameCache.users.clear();
    }
    if (!nameCache.cinemas || t - nameCache.cinemasAt > 60_000) {
      const rows = await soft(db.prepare('SELECT cinema_id, name FROM cinemas').all(), null);
      if (rows) { nameCache.cinemas = new Map(rows.map((c) => [Number(c.cinema_id), c.name])); nameCache.cinemasAt = t; }
    }
    const names = nameCache.users, cinemas = nameCache.cinemas || new Map();
    return list.map((x) => ({ ...x, name: names.get(x.userId) || `#${x.userId}`, cinema: x.cinemaId === null ? null : cinemas.get(x.cinemaId) || null }));
  }

  const NOTE = 'Requests, latency, errors, event-loop and till-activity figures are kept in this server process only. They start again from zero when the process restarts (a deploy, a crash, or the free host waking the service) and each instance has its own.';

  router.get('/summary', auth, requireRoleFromDb(ROLES.SUPERADMIN), limit, async (req, res) => {
    const t = now();
    const h = await health.check(); // cached 10 s, shared
    const deep = ops.getDeep();
    let pool = null;
    if (USE_POSTGRES) {
      const p = require('../db/postgres-adapter').pool;
      if (p) pool = { max: p.options.max, total: p.totalCount, idle: p.idleCount, waiting: p.waitingCount };
    }
    const parts = await dbParts();
    res.set('Cache-Control', 'no-store').json({
      generatedAt: new Date(t).toISOString(),
      scope: { processLocal: true, note: NOTE, ...ops.processView(t) },
      health: { ok: h.ok, db: h.db, accountSecurity: h.accountSecurity, sweep: h.sweep, version: h.version, checkedAgeSeconds: deep ? Math.round((t - deep.at) / 1000) : null, dbPingMs: deep ? deep.dbMs : null },
      http: ops.httpView(t),
      eventLoop: ops.eventLoopView(),
      pool,
      security: parts.security,
      kiosks: parts.kiosks,
      tills: await tillRows(null),
    });
  });

  // A branch manager sees only the tills of their own cinema; a head manager and a Superadmin see all.
  router.get('/tills', auth, scopedRole(ROLES.MANAGER, ROLES.SUPERADMIN), rateLimit({ max: 30, windowMs: 60_000, key: (req) => `ops-tills:${req.user && req.user.id}` }), async (req, res) => {
    res.set('Cache-Control', 'no-store').json({
      scope: { processLocal: true, note: NOTE },
      meaning: 'Last request made by the till. A quiet till may be idle, closed or offline: this does not measure connectivity.',
      tills: await tillRows(req.scope.cinemaId),
    });
  });

  // What a Superadmin should look at now, for the notification bell. Built from the same cached parts as the summary (no extra queries).
  // `key` names the event for read state: a different kiosk going offline, or a new hour of a security burst, is a new event.
  router.systemWarnings = async () => {
    const t = now();
    const out = [];
    const h = await health.check();
    if (h.db !== 'up') out.push({ code: 'DB_DOWN', key: 'sys:DB_DOWN', severity: 'critical', params: {} });
    else if (!h.ok) out.push({ code: 'HEALTH_DEGRADED', key: `sys:HEALTH:${h.accountSecurity}:${h.sweep}`, severity: 'warn', params: { accountSecurity: h.accountSecurity, sweep: h.sweep } });
    const parts = await dbParts();
    const hour = Math.floor(t / 3600e3);
    for (const a of (parts.security && parts.security.attention) || []) out.push({ code: 'SECURITY_ATTENTION', key: `sys:SEC:${a.code}:${hour}`, severity: 'warn', params: { event: a.code, lastHour: a.lastHour } });
    const devices = (parts.kiosks && parts.kiosks.devices) || [];
    for (const [state, code, severity] of [['OFFLINE', 'KIOSK_OFFLINE', 'warn'], ['UNKNOWN', 'KIOSK_UNKNOWN', 'info']]) {
      const list = devices.filter((d) => d.state === state);
      if (list.length) out.push({ code, key: `sys:${code}:${list.map((d) => d.id).join(',')}`, severity, params: { count: list.length, labels: list.slice(0, 3).map((d) => d.label) } });
    }
    const up = ops.processView(t).uptimeSeconds;
    if (up < 600) out.push({ code: 'RESTARTED', key: `sys:RESTARTED:${ops.startedAt()}`, severity: 'info', params: { minutes: Math.max(1, Math.round(up / 60)) } });
    return out;
  };

  // For the Live dashboard: the same cached database parts and till list the status screen uses (no extra queries, never a second cache).
  router.liveParts = async () => ({ kiosks: (await dbParts()).kiosks, tills: (cinemaId) => ops.tillList(now(), cinemaId) });

  return router;
};
module.exports.SECURITY_ACTIONS = SECURITY_ACTIONS;
