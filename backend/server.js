require('dotenv').config({ quiet: true });   // loads backend/.env if present

const { initDb, getDb, USE_ORACLE, USE_POSTGRES } = require('./db');
const { releaseExpiredHolds } = require('./utils/bookingHolds');
const ops = require('./utils/ops');

const { createApp } = require('./app');

const app = createApp();

const PORT = process.env.PORT || 4000;
const modeLabel = USE_ORACLE ? 'ORACLE' : USE_POSTGRES ? 'POSTGRES (persistent)' : 'SQLite demo';

// Connect (and seed, in demo/Postgres-first-boot mode) BEFORE accepting requests.
initDb()
  .then(async () => {
    // Account security columns: without them every signed-in request is refused (fail closed), so say so loudly at start-up.
    await getDb().prepare('SELECT status, token_version, must_change_password, password_expires_at FROM users WHERE 1 = 0').get().catch((e) => {
      console.error('\n⚠️  ACCOUNT SECURITY NOT SET UP: ' + e.message + '\n    Every signed-in request will be refused until the account lifecycle migration is applied\n    (sql/account_lifecycle.postgres.sql, or sql/account_lifecycle.oracle.sql).\n');
    });
    // KHQR holds: settle pending bookings whose 10-minute hold has ended
    // (a last Bakong check, then expire and free the seats). No-op when
    // Bakong is not configured.
    setInterval(() => {
      releaseExpiredHolds(getDb()).then(() => ops.sweepOk(), (e) => { ops.sweepFail(); console.error('Hold sweep failed:', e.message); });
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