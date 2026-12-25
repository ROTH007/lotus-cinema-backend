// The Express app, without starting it: server.js starts it, tests mount it. Everything that decides who may call what is here.
const express = require('express');
const path = require('path');
const { applySecurity } = require('./utils/security');
const { getDb, USE_ORACLE, USE_POSTGRES } = require('./db');
const ops = require('./utils/ops');
const { createHealth } = require('./utils/health');
const { rateLimit } = require('./utils/rateLimit');
const bakong = require('./bakong');
const telegram = require('./utils/telegram');

function createApp() {
  const app = express();
  // Render (and most hosts) put one proxy in front: trust it so req.ip is the real client IP
  app.set('trust proxy', 1);
  applySecurity(app); // no X-Powered-By, CORS limited to CORS_ORIGINS
  app.use(express.json());
  app.use('/api', ops.middleware()); // process-local request counts and latency (never the body, never the user)
  // Deep health: the database really answers. Public and minimal (see utils/health.js); cached, shared and rate limited.
  const health = createHealth({ getDb, ops, sweepEnabled: () => bakong.enabled(), version: String(process.env.RENDER_GIT_COMMIT || '').slice(0, 7) });

  // API routes
  app.use('/api/auth', require('./routes/auth'));
  app.use('/api/movies', require('./routes/movies'));
  app.use('/api/showtimes', require('./routes/showtimes'));
  app.use('/api/bookings', require('./routes/bookings'));
  app.use('/api/favorites', require('./routes/favorites'));
  app.use('/api/concessions', require('./routes/concessions'));
  app.use('/api/acleda', require('./routes/acleda'));
  app.use('/api/manager', require('./routes/manager'));
  app.use('/api/banners', require('./routes/banners'));
  app.use('/api/popups', require('./routes/popups'));
  app.use('/api/bakong', require('./routes/bakong-route'));
  app.use('/api/images', require('./routes/images'));
  app.use('/api/coupons', require('./routes/coupons'));
  app.use('/api/offers', require('./routes/offers'));
  app.use('/api/branches', require('./routes/branches'));
  // Food & beverage till (POS_STAFF), sales history and reports. Postgres and SQLite only: on Oracle the route answers 501
  // and the POS module is never loaded, so nothing else about the Oracle setup changes.
  app.use('/api/pos', USE_ORACLE
    ? (req, res) => res.status(501).json({ error: 'The till is not available on this database.', code: 'POS_NOT_SUPPORTED' })
    : [require('./routes/pos'), require('./routes/posVoid')]);
  app.use('/api/users', require('./routes/users')); // SUPERADMIN: limit a manager to one cinema
  app.use('/api/users', require('./routes/usersLifecycle')); // SUPERADMIN: suspend, reactivate, deactivate, reset password, revoke sessions
  app.use('/api', require('./routes/branchClosure')); // closure requests: /api/branches/:id/closure-requests, /api/branch-closure-requests

  // Kiosk Phase 2: off unless KIOSK_ENABLED_SERVER=true, and never without the token pepper.
  if (process.env.KIOSK_ENABLED_SERVER === 'true') {
    if (process.env.KIOSK_TOKEN_PEPPER) app.use(require('./kiosk/routes'));
    else console.error('Kiosk is NOT enabled: KIOSK_TOKEN_PEPPER is not set.');
  }

  // One label used everywhere — health check, startup banner, error hints —
  // so all three always agree instead of drifting out of sync.
  const mode = USE_ORACLE ? 'oracle' : USE_POSTGRES ? 'postgres' : 'sqlite-demo';

  app.get('/api/health', (req, res) => res.json({ ok: true, mode })); // shallow: the process answers; it never touches the database
  app.get('/api/health/deep', rateLimit({ max: 30, windowMs: 60_000, message: 'Too many health checks.' }), health.handler);
  const opsRouter = require('./routes/ops')({ health, ops });
  app.use('/api/ops', opsRouter); // detailed status: SUPERADMIN (and till activity for managers)
  // The warnings the bell and the Live screen already use. When Telegram is set up, a warning or critical one is also sent to the admin chat
  // (once per key, after this call has its answer, best effort): it can never slow or fail the screen that asked.
  const systemWarnings = async () => {
    const w = await opsRouter.systemWarnings();
    if (telegram.status().configured) telegram.after(() => telegram.alertWarnings(w));
    return w;
  };
  app.use('/api/dashboard', require('./routes/live')({ systemWarnings, liveParts: opsRouter.liveParts })); // Live dashboard: read-only, derived
  app.use('/api/notifications', require('./routes/notifications')({ systemWarnings })); // in-app bell: derived, nothing stored
  app.use('/api/hr', require('./routes/hrCards')); // HR-4a: employee ID cards and private photos (same rate-limit counters)
  app.use('/api/hr', require('./routes/hrAttendance')); // HR-3: attendance on the HR-2 shifts (same rate-limit counters)
  app.use('/api/hr', require('./routes/hrScan')); // HR-4b: QR attendance scan (preview + single-use confirmation), staff-operated
  app.use('/api/hr', require('./routes/hrOverview')()); // HR-5a: the HR Overview (read-only, derived, nothing stored)
  app.use('/api/hr', require('./routes/hrShifts')); // HR-2: weekly rosters, shifts, days off (shares the HR rate-limit counters)
  app.use('/api/hr', require('./routes/hr')); // HR-1: employee profiles and branch assignments (HR, SUPERADMIN; managers read their own cinema's roster)
  app.use('/api/telegram', require('./routes/telegram')()); // SUPERADMIN: status, test message, today's POS report; send-only to one private chat

  // Serve the built React app if present (after `npm run build` in ../frontend)
  const dist = path.join(__dirname, '..', 'frontend', 'dist');
  app.use(express.static(dist));
  app.get('*', (req, res, next) => {
    if (req.path.startsWith('/api/')) return next();
    res.sendFile(path.join(dist, 'index.html'), (err) => {
      if (err) res.status(200).send('Lotus Cinema API is running. Build the React app (npm run build in /frontend) to serve the UI here, or run the frontend dev server on :5173.');
    });
  });

  // Global error handler — must stay AFTER every route.
  // Async route errors reach here via utils/asyncHandler.js. The full
  // error is logged server-side only; the client gets a generic message,
  // never the raw database error. (Express recognises an error handler
  // by its 4 parameters, so `next` must stay even where unused.)
  app.use((err, req, res, next) => {
    const status = err.status || err.statusCode;
    // Client errors raised by express.json() (malformed JSON = 400,
    // body too large = 413) keep their status.
    if (status >= 400 && status < 500) {
      if (res.headersSent) return next(err);
      return res.status(status).json({ error: 'Bad request' });
    }
    ops.recordError();
    console.error(`[${req.method} ${req.originalUrl}]`, err);
    if (res.headersSent) return next(err);
    res.status(500).json({ error: 'Internal server error' });
  });
  return app;
}

module.exports = { createApp };
