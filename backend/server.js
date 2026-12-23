require('dotenv').config({ quiet: true });   // loads backend/.env if present

const express = require('express');
const { applySecurity } = require('./utils/security');
const path = require('path');
const { initDb, getDb, USE_ORACLE, USE_POSTGRES } = require('./db');
const { releaseExpiredHolds } = require('./utils/bookingHolds');

const app = express();
// Render (and most hosts) put one proxy in front: trust it so req.ip is the real client IP
app.set('trust proxy', 1);
applySecurity(app); // no X-Powered-By, CORS limited to CORS_ORIGINS
app.use(express.json());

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
app.use('/api', require('./routes/branchClosure')); // closure requests: /api/branches/:id/closure-requests, /api/branch-closure-requests

// Kiosk Phase 2: off unless KIOSK_ENABLED_SERVER=true, and never without the token pepper.
if (process.env.KIOSK_ENABLED_SERVER === 'true') {
  if (process.env.KIOSK_TOKEN_PEPPER) app.use(require('./kiosk/routes'));
  else console.error('Kiosk is NOT enabled: KIOSK_TOKEN_PEPPER is not set.');
}

// One label used everywhere — health check, startup banner, error hints —
// so all three always agree instead of drifting out of sync.
const mode = USE_ORACLE ? 'oracle' : USE_POSTGRES ? 'postgres' : 'sqlite-demo';
const modeLabel = USE_ORACLE ? 'ORACLE' : USE_POSTGRES ? 'POSTGRES (persistent)' : 'SQLite demo';

app.get('/api/health', (req, res) => res.json({ ok: true, mode }));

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
  console.error(`[${req.method} ${req.originalUrl}]`, err);
  if (res.headersSent) return next(err);
  res.status(500).json({ error: 'Internal server error' });
});

const PORT = process.env.PORT || 4000;

// Connect (and seed, in demo/Postgres-first-boot mode) BEFORE accepting requests.
initDb()
  .then(() => {
    // KHQR holds: settle pending bookings whose 10-minute hold has ended
    // (a last Bakong check, then expire and free the seats). No-op when
    // Bakong is not configured.
    setInterval(() => {
      releaseExpiredHolds(getDb()).catch((e) => console.error('Hold sweep failed:', e.message));
    }, 60 * 1000).unref();

    app.listen(PORT, () => {
      console.log(`\n🪷  Lotus Cinema API  →  http://localhost:${PORT}   [${modeLabel}]`);
    });
  })
  .catch((e) => {
    console.error('\n❌  Could not start:', e.message);
    if (USE_ORACLE) {
      console.error('    Check ORA_USER / ORA_PASSWORD / ORA_CONNECT, and that Oracle is running.');
      console.error('    Tip: unset USE_ORACLE to fall back to the SQLite demo.\n');
    } else if (USE_POSTGRES) {
      console.error('    Check DATABASE_URL is set correctly (your Neon connection string).');
      console.error('    Tip: unset USE_POSTGRES to fall back to the SQLite demo.\n');
    }
    process.exit(1);
  });