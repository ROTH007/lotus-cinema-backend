/*
 * Lotus Cinema — database layer
 * ------------------------------------------------------------
 * Three modes now:
 *
 *   1. Demo (default, USE_ORACLE and USE_POSTGRES both unset):
 *      better-sqlite3, zero config, auto-seeds. Good for quick local
 *      testing, but NOT persistent if deployed on a container that
 *      restarts (Render free tier restarts the filesystem itself).
 *
 *   2. Oracle (USE_ORACLE=true): your local development database.
 *      Load sql/01_schema.sql, 03_procedures.sql, 02_seed.sql by hand.
 *
 *   3. Postgres (USE_POSTGRES=true): a persistent, separately-hosted
 *      database (Neon, free tier) for the DEPLOYED backend. This is
 *      the fix for "everything I add disappears" — Render's container
 *      can restart as often as it likes; Neon is a different service
 *      entirely and is untouched by that. Schema + seed run ONCE ever
 *      (checked via information_schema on boot), so anything a manager
 *      adds afterwards is never overwritten by a re-seed.
 */
const path = require('path');
const fs = require('fs');
const bcrypt = require('bcryptjs');

const USE_ORACLE = process.env.USE_ORACLE === 'true';
const USE_POSTGRES = process.env.USE_POSTGRES === 'true';

let db;        // raw better-sqlite3 handle (demo mode)
let handle;    // async facade handed to the routes
let oracleReady = false;


/* ------------------------------------------------------------------
 * Async facade over better-sqlite3.
 * The Oracle and Postgres adapters are both async (no sync driver
 * exists for either), so the routes await every DB call. To keep ONE
 * set of route files working on all three databases, the SQLite
 * handle is wrapped to return promises too. It's still synchronous
 * underneath — just promise-shaped.
 * ---------------------------------------------------------------- */
function asyncWrap(raw) {
  return {
    prepare(sql) {
      const st = raw.prepare(sql);
      return {
        get: async (...p) => st.get(...p),
        all: async (...p) => st.all(...p),
        run: async (...p) => st.run(...p),
      };
    },
    transaction(fn) {
      // better-sqlite3 transactions can't wrap async fns, so run the
      // steps manually with explicit BEGIN/COMMIT.
      return async (...args) => {
        raw.exec('BEGIN');
        try {
          const out = await fn(...args);
          raw.exec('COMMIT');
          return out;
        } catch (e) {
          try { raw.exec('ROLLBACK'); } catch {}
          throw e;
        }
      };
    },
    exec: async (sql) => raw.exec(sql),
    pragma: (p) => raw.pragma(p),
    _raw: raw,
  };
}

async function initDb() {
  if (handle) return handle;
  const h = await connectDb();
  await ensureFeaturedBanners(h);
  // Popup tables: created automatically on the SQLite demo only.
  // Postgres (Neon) and Oracle use sql/promo_popups.*.sql, run by hand.
  if (!USE_ORACLE && !USE_POSTGRES) await ensurePromoPopupsSqlite(h);
  // Phase 1 (images + coupon dates): SQLite demo only. Neon/Oracle use
  // sql/site_images.*.sql and sql/coupons_dates.*.sql, run by hand.
  if (!USE_ORACLE && !USE_POSTGRES) await ensurePhase1Sqlite(h);
  // Phase 3 (offers + branches): SQLite demo only. Neon/Oracle use
  // sql/offers_locations.*.sql, run by hand.
  if (!USE_ORACLE && !USE_POSTGRES) await ensurePhase3Sqlite(h);
  // Google sign-in: users.google_id + nullable password_hash.
  // SQLite demo only; Postgres (Neon) and Oracle use sql/google_auth.*.sql.
  if (!USE_ORACLE && !USE_POSTGRES) await ensureGoogleAuthSqlite(h);
  // Account lifecycle (status, session version, forced password change): SQLite demo only; Postgres uses
  // sql/account_lifecycle.postgres.sql and Oracle sql/account_lifecycle.oracle.sql, run by hand. Until they are, the API fails closed.
  if (!USE_ORACLE && !USE_POSTGRES) require('../accounts/schema').ensureSqliteAccountColumns(h._raw);
  // Kiosk Phase 2 tables: SQLite demo only. Postgres uses sql/kiosk_phase2.postgres.sql, run by hand.
  if (!USE_ORACLE && !USE_POSTGRES) {
    const kiosk = require('../kiosk/schema');
    await h.exec(kiosk.tables('INTEGER PRIMARY KEY AUTOINCREMENT') + kiosk.SQLITE_TRIGGERS);
    // columns added after the first kiosk release; a demo database made before then lacks them
    const have = (await h.prepare('PRAGMA table_info(kiosk_devices)').all()).map((col) => col.name);
    for (const [name, type] of [['cinema_id', 'INTEGER REFERENCES cinemas(cinema_id)'], ['lock_count', 'INTEGER NOT NULL DEFAULT 0'], ['last_failed_at', 'TEXT']])
      if (!have.includes(name)) await h.exec(`ALTER TABLE kiosk_devices ADD COLUMN ${name} ${type}`);
    // Phase 3A POS tables (after the kiosk block: they write to its audit_log). Postgres uses sql/pos_phase3a.postgres.sql.
    const pos = require('../pos/schema');
    await h.exec(pos.tables('INTEGER PRIMARY KEY AUTOINCREMENT') + pos.SQLITE_TRIGGERS);
    // Phase 3C voids: after the 3A tables. Postgres uses sql/pos_phase3c_voids.postgres.sql.
    const voids = require('../pos/voidSchema');
    // A demo database made by the first 3C code has no recovery columns. Nothing was ever released with them, so an EMPTY
    // void table is rebuilt; one that already holds requests is left alone (and withdraw / reassign then answer 503).
    const hasRecovery = (await h.prepare("SELECT COUNT(*) AS n FROM pragma_table_info('pos_void_requests') WHERE name = 'assigned_to'").get()).n > 0;
    const exists = (await h.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'pos_void_requests'").get()).n > 0;
    if (exists && !hasRecovery && (await h.prepare('SELECT COUNT(*) AS n FROM pos_void_requests').get()).n === 0) {
      await h.exec('DROP TABLE IF EXISTS pos_void_counters; DROP TABLE IF EXISTS pos_voids; DROP TABLE pos_void_requests;');
    }
    await h.exec(voids.tables('INTEGER PRIMARY KEY AUTOINCREMENT', true) + voids.SQLITE_TRIGGERS);
    // Phase 4 HR-1 (employees, branch assignments): SQLite demo only. Postgres uses sql/hr_phase1.postgres.sql, run by hand.
    const hr = require('../hr/schema');
    await h.exec(hr.tables('INTEGER PRIMARY KEY AUTOINCREMENT') + hr.SQLITE_TRIGGERS);
    // Phase 4 HR-2 (shifts and days off): after the HR-1 tables. Postgres uses sql/hr_phase2.postgres.sql, run by hand.
    const shifts = require('../hr/shiftSchema');
    await h.exec(shifts.tables('INTEGER PRIMARY KEY AUTOINCREMENT') + shifts.SQLITE_TRIGGERS);
    const attendance = require('../hr/attendanceSchema');
    await h.exec(attendance.tables('INTEGER PRIMARY KEY AUTOINCREMENT') + attendance.SQLITE_TRIGGERS);
    const cards = require('../hr/cardSchema'); // HR-4a: ID cards and private photos (Postgres: sql/hr_phase4a.postgres.sql, run by hand)
    await h.exec(cards.tables('INTEGER PRIMARY KEY AUTOINCREMENT') + cards.SQLITE_TRIGGERS);
    const scans = require('../hr/scanSchema'); // HR-4b: the QR scan log (Postgres: sql/hr_phase4b.postgres.sql, run by hand)
    await h.exec(scans.tables('INTEGER PRIMARY KEY AUTOINCREMENT') + scans.SQLITE_TRIGGERS);
  }
  return h;
}

async function connectDb() {

  if (USE_ORACLE) {
    const { initPool, makeDb } = require('./oracle-adapter');
    await initPool();
    handle = makeDb();
    oracleReady = true;
    console.log('  connected to Oracle:', process.env.ORA_CONNECT);
    return handle;
  }

  if (USE_POSTGRES) {
    const { initPool, makeDb } = require('./postgres-adapter');
    await initPool();
    handle = makeDb();
    console.log('  connected to Postgres (persistent — survives restarts)');

    const exists = await handle
      .prepare(
        `SELECT EXISTS (
           SELECT FROM information_schema.tables WHERE table_name = 'movies'
         ) AS ok`
      )
      .get();

    if (!exists.ok) {
      console.log('  first boot on this database — creating schema and seeding once');
      await createSchemaPg(handle);
      await seedPg(handle);
      console.log('  seed complete. From now on this data persists across every restart.');
    } else {
      console.log('  schema already exists — skipping seed, keeping whatever is already there');
    }

    return handle;
  }

  const Database = require('better-sqlite3');
  const file = process.env.LOTUS_DB_FILE || path.join(__dirname, 'lotus.db'); // the override is for tests
  const firstRun = !fs.existsSync(file);
  db = new Database(file);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  createSchema();
  if (firstRun) await seed();
  handle = asyncWrap(db);
  return handle;
}

/*
 * featured_banners — which movies the homepage banner shows, in order.
 * Added after the original schema, so it is created on every boot if it
 * is missing (existing databases get it without a re-seed). Empty table
 * = homepage falls back to the first Now Showing movies.
 */
async function ensureFeaturedBanners(h) {
  if (USE_ORACLE) {
    try {
      await h.exec(
        'CREATE TABLE featured_banners (' +
          'movie_id NUMBER(10) PRIMARY KEY REFERENCES movies(movie_id) ON DELETE CASCADE, ' +
          'sort_order NUMBER(10) NOT NULL)'
      );
    } catch (e) {
      if (!/ORA-00955/.test(e.message)) throw e; // 00955 = table already exists
    }
    return;
  }
  await h.exec(
    'CREATE TABLE IF NOT EXISTS featured_banners (' +
      'movie_id INTEGER PRIMARY KEY REFERENCES movies(movie_id) ON DELETE CASCADE, ' +
      'sort_order INTEGER NOT NULL)'
  );
}

/*
 * Google sign-in needs users.google_id and a password_hash that may be NULL
 * (Google-only accounts have no password). SQLite can't drop NOT NULL, so an
 * older database gets its users table rebuilt once, the way the SQLite docs
 * describe: foreign keys off, copy into a new table, swap, check, back on.
 * Rows (and their user_id) are copied unchanged, so bookings etc. still match.
 */
const USER_COLS = ['user_id', 'username', 'email', 'password_hash', 'role', 'full_name', 'phone', 'created_at'];
const GOOGLE_COLS = ['google_id', 'picture_url']; // added later, may or may not exist yet
async function ensureGoogleAuthSqlite(h) {
  const raw = h._raw;
  const cols = raw.prepare('PRAGMA table_info(users)').all();
  const pw = cols.find((c) => c.name === 'password_hash');
  const has = (n) => cols.some((c) => c.name === n);
  const unknown = cols.filter((c) => !USER_COLS.includes(c.name) && !GOOGLE_COLS.includes(c.name));

  if (pw && pw.notnull) {
    if (unknown.length) {
      console.warn('  users table has unexpected columns; skipping the Google sign-in migration');
      return;
    }
    const keep = USER_COLS.concat(GOOGLE_COLS.filter(has)).join(', ');
    raw.pragma('foreign_keys = OFF');
    try {
      raw.exec('BEGIN');
      const seq = raw.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'users'").get();
      raw.exec(`
        CREATE TABLE users_new (
          user_id INTEGER PRIMARY KEY AUTOINCREMENT,
          username TEXT NOT NULL UNIQUE,
          email TEXT NOT NULL UNIQUE,
          password_hash TEXT,
          role TEXT DEFAULT 'CUSTOMER',
          full_name TEXT,
          phone TEXT,
          created_at TEXT DEFAULT (datetime('now')),
          google_id TEXT,
          picture_url TEXT
        );
        INSERT INTO users_new (${keep}) SELECT ${keep} FROM users;
        DROP TABLE users;
        ALTER TABLE users_new RENAME TO users;`);
      if (seq) raw.prepare("UPDATE sqlite_sequence SET seq = ? WHERE name = 'users'").run(seq.seq);
      const bad = raw.prepare('PRAGMA foreign_key_check').all();
      if (bad.length) throw new Error('foreign key check failed after rebuilding users');
      raw.exec('COMMIT');
      console.log('  users table updated for Google sign-in');
    } catch (e) {
      if (raw.inTransaction) raw.exec('ROLLBACK');
      throw e;
    } finally {
      raw.pragma('foreign_keys = ON');
    }
  }
  // columns the (possibly just rebuilt) table is still missing
  const now = raw.prepare('PRAGMA table_info(users)').all().map((c) => c.name);
  if (!now.includes('google_id')) raw.exec('ALTER TABLE users ADD COLUMN google_id TEXT');
  if (!now.includes('picture_url')) raw.exec('ALTER TABLE users ADD COLUMN picture_url TEXT');
  if (!now.includes('cinema_id')) raw.exec('ALTER TABLE users ADD COLUMN cinema_id INTEGER REFERENCES cinemas(cinema_id)');
  raw.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_users_google_id ON users(google_id)');
}

/*
 * promo_popups + promo_popup_images — the homepage popup (Manager → Popup).
 * SQLite demo only; see sql/promo_popups.postgres.sql / .oracle.sql.
 * Dates are 'YYYY-MM-DD' text (whole days, Cambodia time), like show_date.
 * Uploaded images are base64 text, at most 1 MB before encoding.
 */
async function ensurePromoPopupsSqlite(h) {
  await h.exec(`
    CREATE TABLE IF NOT EXISTS promo_popups (
      popup_id   INTEGER PRIMARY KEY AUTOINCREMENT,
      title      TEXT NOT NULL,
      image_url  TEXT NOT NULL,
      link_url   TEXT,
      is_active  INTEGER NOT NULL DEFAULT 0 CHECK (is_active IN (0, 1)),
      start_at   TEXT,
      end_at     TEXT,
      sort_order INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS promo_popup_images (
      image_id   INTEGER PRIMARY KEY AUTOINCREMENT,
      mime       TEXT NOT NULL,
      data       TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `);
}

/*
 * Phase 1 — SQLite demo only:
 *   site_images: shared uploaded images (POST /api/images)
 *   coupons.start_at / end_at: optional 'YYYY-MM-DD' validity dates
 * SQLite has no ADD COLUMN IF NOT EXISTS, so the columns are checked first.
 */
async function ensurePhase1Sqlite(h) {
  await h.exec(`
    CREATE TABLE IF NOT EXISTS site_images (
      image_id   INTEGER PRIMARY KEY AUTOINCREMENT,
      mime       TEXT NOT NULL CHECK (mime IN ('image/jpeg', 'image/png', 'image/webp')),
      data       TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `);
  const cols = (await h.prepare('PRAGMA table_info(coupons)').all()).map((c) => c.name);
  if (!cols.includes('start_at')) await h.exec('ALTER TABLE coupons ADD COLUMN start_at TEXT');
  if (!cols.includes('end_at')) await h.exec('ALTER TABLE coupons ADD COLUMN end_at TEXT');
}

/*
 * Phase 3 — SQLite demo only (Manager → Offers and Locations):
 *   offers:   promotions shown on the Offers page, optionally tied to a coupon
 *   branches: cinema locations shown on the Locations page and the homepage
 * A table that is created here for the first time is filled with demo rows
 * (the three coupon offers; one branch per row of `cinemas`). Existing tables
 * are never touched, so the manager's own data is safe across restarts.
 * Neon/Oracle start empty and use sql/offers_locations.*.sql.
 */
async function ensurePhase3Sqlite(h) {
  const exists = async (name) =>
    !!(await h.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
  const hadOffers = await exists('offers');
  const hadBranches = await exists('branches');
  await h.exec(`
    CREATE TABLE IF NOT EXISTS offers (
      offer_id       INTEGER PRIMARY KEY AUTOINCREMENT,
      title          TEXT NOT NULL,
      title_km       TEXT,
      description    TEXT,
      description_km TEXT,
      terms          TEXT,
      terms_km       TEXT,
      category       TEXT NOT NULL DEFAULT 'tickets' CHECK (category IN ('tickets', 'snacks', 'combos')),
      discount_label TEXT,
      is_featured    INTEGER NOT NULL DEFAULT 0 CHECK (is_featured IN (0, 1)),
      image_url      TEXT,
      coupon_id      INTEGER REFERENCES coupons(coupon_id),
      start_at       TEXT,
      end_at         TEXT,
      is_active      INTEGER NOT NULL DEFAULT 0 CHECK (is_active IN (0, 1)),
      sort_order     INTEGER NOT NULL DEFAULT 0,
      created_at     TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS branches (
      branch_id  INTEGER PRIMARY KEY AUTOINCREMENT,
      name       TEXT NOT NULL,
      name_km    TEXT,
      address    TEXT NOT NULL,
      address_km TEXT,
      phone      TEXT,
      hours      TEXT,
      hours_km   TEXT,
      image_url  TEXT,
      map_url    TEXT,
      cinema_id  INTEGER REFERENCES cinemas(cinema_id),
      is_active  INTEGER NOT NULL DEFAULT 0 CHECK (is_active IN (0, 1)),
      sort_order INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `);

  if (!hadOffers) {
    const terms = 'Enter the code on the Payment step. One code per booking. The discount applies to seats and snacks in that booking.';
    const termsKm = 'បញ្ចូលកូដនៅជំហានទូទាត់។ កូដមួយសម្រាប់ការកក់មួយ។ ការបញ្ចុះតម្លៃអនុវត្តលើកៅអី និងអាហារសម្រន់ក្នុងការកក់នោះ។';
    const demo = [
      ['WELCOME10', 1, 'Welcome to Lotus Cinema', 'សូមស្វាគមន៍មកកាន់ Lotus Cinema',
        'Take 10% off your seats and snacks in one booking.', 'បញ្ចុះតម្លៃ ១០% លើកៅអី និងអាហារសម្រន់ ក្នុងការកក់មួយ។'],
      ['STUDENT20', 0, 'Student Discount', 'ការបញ្ចុះតម្លៃសម្រាប់សិស្សនិស្សិត',
        'Students save 20% on seats and snacks in one booking.', 'សិស្សនិស្សិតសន្សំ ២០% លើកៅអី និងអាហារសម្រន់ ក្នុងការកក់មួយ។'],
      ['LOTUS15', 0, 'Lotus 15', 'Lotus 15',
        '15% off your seats and snacks in one booking.', 'បញ្ចុះតម្លៃ ១៥% លើកៅអី និងអាហារសម្រន់ ក្នុងការកក់មួយ។'],
    ];
    let order = 0;
    for (const [code, featured, title, titleKm, desc, descKm] of demo) {
      const c = await h.prepare('SELECT coupon_id FROM coupons WHERE code = ?').get(code);
      if (!c) continue;
      await h
        .prepare(
          `INSERT INTO offers (title, title_km, description, description_km, terms, terms_km, category,
             is_featured, coupon_id, start_at, end_at, is_active, sort_order)
           VALUES (?, ?, ?, ?, ?, ?, 'tickets', ?, ?, '2026-01-01', '2027-12-31', 1, ?)`
        )
        .run(title, titleKm, desc, descKm, terms, termsKm, featured, c.coupon_id, order++);
    }
  }

  if (!hadBranches) {
    const cinemas = await h.prepare('SELECT cinema_id, name, address FROM cinemas ORDER BY cinema_id').all();
    let order = 0;
    for (const c of cinemas) {
      await h
        .prepare('INSERT INTO branches (name, address, cinema_id, is_active, sort_order) VALUES (?, ?, ?, 1, ?)')
        .run(c.name, c.address || '', c.cinema_id, order++);
    }
  }
}

// Routes call this synchronously; initDb() has already run at boot.
function getDb() {
  if (!handle) throw new Error('Database not ready — call initDb() before serving requests.');
  return handle;
}

function createSchema() {
  db.exec(`
  CREATE TABLE IF NOT EXISTS cities (
    city_id INTEGER PRIMARY KEY AUTOINCREMENT,
    city_name TEXT NOT NULL,
    city_name_km TEXT
  );
  CREATE TABLE IF NOT EXISTS cinemas (
    cinema_id INTEGER PRIMARY KEY AUTOINCREMENT,
    city_id INTEGER NOT NULL REFERENCES cities(city_id),
    name TEXT NOT NULL,
    address TEXT
  );
  CREATE TABLE IF NOT EXISTS halls (
    hall_id INTEGER PRIMARY KEY AUTOINCREMENT,
    cinema_id INTEGER NOT NULL REFERENCES cinemas(cinema_id),
    hall_name TEXT NOT NULL,
    hall_type TEXT DEFAULT 'STANDARD',
    floor INTEGER DEFAULT 1,
    capacity INTEGER DEFAULT 96,
    seat_rows INTEGER DEFAULT 8,
    seat_cols INTEGER DEFAULT 12
  );
  CREATE TABLE IF NOT EXISTS seats (
    seat_id INTEGER PRIMARY KEY AUTOINCREMENT,
    hall_id INTEGER NOT NULL REFERENCES halls(hall_id),
    seat_row TEXT NOT NULL,
    seat_col INTEGER NOT NULL,
    seat_type TEXT DEFAULT 'STANDARD',
    UNIQUE(hall_id, seat_row, seat_col)
  );
  CREATE TABLE IF NOT EXISTS users (
    user_id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT NOT NULL UNIQUE,
    email TEXT NOT NULL UNIQUE,
    password_hash TEXT,
    role TEXT DEFAULT 'CUSTOMER',
    full_name TEXT,
    phone TEXT,
    created_at TEXT DEFAULT (datetime('now')),
    google_id TEXT UNIQUE,
    picture_url TEXT,
    cinema_id INTEGER REFERENCES cinemas(cinema_id)
  );
  CREATE TABLE IF NOT EXISTS movies (
    movie_id INTEGER PRIMARY KEY AUTOINCREMENT,
    title TEXT NOT NULL,
    title_km TEXT,
    tagline TEXT,
    overview TEXT,
    release_year TEXT,
    release_date TEXT,
    runtime TEXT,
    rating REAL,
    language TEXT DEFAULT 'English',
    production TEXT,
    base_price REAL DEFAULT 6,
    poster_url TEXT,
    banner_url TEXT,
    trailer_url TEXT,
    status TEXT DEFAULT 'NOW_SHOWING',
    created_at TEXT DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS genres (
    genre_id INTEGER PRIMARY KEY AUTOINCREMENT,
    genre_name TEXT NOT NULL UNIQUE,
    genre_name_km TEXT
  );
  CREATE TABLE IF NOT EXISTS movie_genres (
    movie_id INTEGER NOT NULL REFERENCES movies(movie_id) ON DELETE CASCADE,
    genre_id INTEGER NOT NULL REFERENCES genres(genre_id) ON DELETE CASCADE,
    PRIMARY KEY (movie_id, genre_id)
  );
  CREATE TABLE IF NOT EXISTS favorites (
    user_id INTEGER NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
    movie_id INTEGER NOT NULL REFERENCES movies(movie_id) ON DELETE CASCADE,
    added_at TEXT DEFAULT (datetime('now')),
    PRIMARY KEY (user_id, movie_id)
  );
  CREATE TABLE IF NOT EXISTS reviews (
    review_id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
    movie_id INTEGER NOT NULL REFERENCES movies(movie_id) ON DELETE CASCADE,
    stars INTEGER NOT NULL CHECK (stars BETWEEN 1 AND 5),
    review_text TEXT,
    created_at TEXT DEFAULT (datetime('now')),
    UNIQUE(user_id, movie_id)
  );
  CREATE TABLE IF NOT EXISTS showtimes (
    showtime_id INTEGER PRIMARY KEY AUTOINCREMENT,
    movie_id INTEGER NOT NULL REFERENCES movies(movie_id) ON DELETE CASCADE,
    hall_id INTEGER NOT NULL REFERENCES halls(hall_id),
    show_date TEXT NOT NULL,
    start_time TEXT NOT NULL,
    base_price REAL NOT NULL,
    screen_type TEXT DEFAULT '2D'
  );
  CREATE TABLE IF NOT EXISTS show_seats (
    show_seat_id INTEGER PRIMARY KEY AUTOINCREMENT,
    showtime_id INTEGER NOT NULL REFERENCES showtimes(showtime_id) ON DELETE CASCADE,
    seat_id INTEGER NOT NULL REFERENCES seats(seat_id),
    status TEXT DEFAULT 'AVAILABLE',
    price REAL NOT NULL,
    UNIQUE(showtime_id, seat_id)
  );
  CREATE TABLE IF NOT EXISTS coupons (
    coupon_id INTEGER PRIMARY KEY AUTOINCREMENT,
    code TEXT NOT NULL UNIQUE,
    discount_pct INTEGER NOT NULL,
    active INTEGER DEFAULT 1
  );
  CREATE TABLE IF NOT EXISTS bookings (
    booking_id INTEGER PRIMARY KEY AUTOINCREMENT,
    booking_ref TEXT NOT NULL UNIQUE,
    user_id INTEGER NOT NULL REFERENCES users(user_id),
    showtime_id INTEGER NOT NULL REFERENCES showtimes(showtime_id),
    coupon_id INTEGER REFERENCES coupons(coupon_id),
    subtotal REAL NOT NULL,
    discount REAL DEFAULT 0,
    total_price REAL NOT NULL,
    status TEXT DEFAULT 'CONFIRMED',
    created_at TEXT DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS booking_seats (
    booking_seat_id INTEGER PRIMARY KEY AUTOINCREMENT,
    booking_id INTEGER NOT NULL REFERENCES bookings(booking_id) ON DELETE CASCADE,
    show_seat_id INTEGER NOT NULL REFERENCES show_seats(show_seat_id),
    UNIQUE(show_seat_id)
  );
  CREATE TABLE IF NOT EXISTS payments (
    payment_id INTEGER PRIMARY KEY AUTOINCREMENT,
    booking_id INTEGER NOT NULL REFERENCES bookings(booking_id) ON DELETE CASCADE,
    method TEXT NOT NULL,
    txn_ref TEXT NOT NULL,
    amount REAL NOT NULL,
    khqr_string TEXT,
    payment_status TEXT DEFAULT 'PAID',
    expires_at TEXT,
    paid_at TEXT DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS concessions (
    item_id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    name_km TEXT,
    category TEXT NOT NULL,
    item_size TEXT,
    price REAL NOT NULL,
    image_url TEXT,
    description TEXT,
    available INTEGER DEFAULT 1
  );
  CREATE TABLE IF NOT EXISTS booking_concessions (
    bc_id INTEGER PRIMARY KEY AUTOINCREMENT,
    booking_id INTEGER NOT NULL REFERENCES bookings(booking_id) ON DELETE CASCADE,
    item_id INTEGER NOT NULL REFERENCES concessions(item_id),
    quantity INTEGER NOT NULL,
    unit_price REAL NOT NULL
  );
  CREATE TABLE IF NOT EXISTS tickets (
    ticket_id INTEGER PRIMARY KEY AUTOINCREMENT,
    booking_id INTEGER NOT NULL REFERENCES bookings(booking_id) ON DELETE CASCADE,
    booking_seat_id INTEGER NOT NULL REFERENCES booking_seats(booking_seat_id) ON DELETE CASCADE,
    qr_code TEXT NOT NULL UNIQUE,
    issued_at TEXT DEFAULT (datetime('now'))
  );
  `);
}

/*
 * Same schema as createSchema() above, translated for Postgres.
 * Differences (everything else is identical SQL):
 *   INTEGER PRIMARY KEY AUTOINCREMENT  ->  SERIAL PRIMARY KEY
 *   datetime('now')                    ->  to_char(now() at time zone 'utc', ...)
 * REAL, TEXT, UNIQUE(...), REFERENCES ... ON DELETE CASCADE, and CHECK
 * constraints are all valid as-is in Postgres — no translation needed.
 */
async function createSchemaPg(handle) {
  const NOW = `to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS')`;
  await handle.exec(`
  CREATE TABLE IF NOT EXISTS cities (
    city_id SERIAL PRIMARY KEY,
    city_name TEXT NOT NULL,
    city_name_km TEXT
  );
  CREATE TABLE IF NOT EXISTS cinemas (
    cinema_id SERIAL PRIMARY KEY,
    city_id INTEGER NOT NULL REFERENCES cities(city_id),
    name TEXT NOT NULL,
    address TEXT
  );
  CREATE TABLE IF NOT EXISTS halls (
    hall_id SERIAL PRIMARY KEY,
    cinema_id INTEGER NOT NULL REFERENCES cinemas(cinema_id),
    hall_name TEXT NOT NULL,
    hall_type TEXT DEFAULT 'STANDARD',
    floor INTEGER DEFAULT 1,
    capacity INTEGER DEFAULT 96,
    seat_rows INTEGER DEFAULT 8,
    seat_cols INTEGER DEFAULT 12
  );
  CREATE TABLE IF NOT EXISTS seats (
    seat_id SERIAL PRIMARY KEY,
    hall_id INTEGER NOT NULL REFERENCES halls(hall_id),
    seat_row TEXT NOT NULL,
    seat_col INTEGER NOT NULL,
    seat_type TEXT DEFAULT 'STANDARD',
    UNIQUE(hall_id, seat_row, seat_col)
  );
  CREATE TABLE IF NOT EXISTS users (
    user_id SERIAL PRIMARY KEY,
    username TEXT NOT NULL UNIQUE,
    email TEXT NOT NULL UNIQUE,
    password_hash TEXT,
    role TEXT DEFAULT 'CUSTOMER',
    full_name TEXT,
    phone TEXT,
    created_at TEXT DEFAULT ${NOW},
    google_id TEXT UNIQUE,
    picture_url TEXT,
    cinema_id INTEGER REFERENCES cinemas(cinema_id),
    status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','SUSPENDED','DEACTIVATED')),
    token_version INTEGER NOT NULL DEFAULT 0,
    must_change_password INTEGER NOT NULL DEFAULT 0 CHECK (must_change_password IN (0,1)),
    password_expires_at TEXT,
    password_changed_at TEXT,
    status_reason TEXT CHECK (status_reason IS NULL OR length(status_reason) <= 500),
    status_changed_at TEXT,
    status_changed_by INTEGER REFERENCES users(user_id)
  );
  CREATE TABLE IF NOT EXISTS movies (
    movie_id SERIAL PRIMARY KEY,
    title TEXT NOT NULL,
    title_km TEXT,
    tagline TEXT,
    overview TEXT,
    release_year TEXT,
    release_date TEXT,
    runtime TEXT,
    rating REAL,
    language TEXT DEFAULT 'English',
    production TEXT,
    base_price REAL DEFAULT 6,
    poster_url TEXT,
    banner_url TEXT,
    trailer_url TEXT,
    status TEXT DEFAULT 'NOW_SHOWING',
    created_at TEXT DEFAULT ${NOW}
  );
  CREATE TABLE IF NOT EXISTS genres (
    genre_id SERIAL PRIMARY KEY,
    genre_name TEXT NOT NULL UNIQUE,
    genre_name_km TEXT
  );
  CREATE TABLE IF NOT EXISTS movie_genres (
    movie_id INTEGER NOT NULL REFERENCES movies(movie_id) ON DELETE CASCADE,
    genre_id INTEGER NOT NULL REFERENCES genres(genre_id) ON DELETE CASCADE,
    PRIMARY KEY (movie_id, genre_id)
  );
  CREATE TABLE IF NOT EXISTS favorites (
    user_id INTEGER NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
    movie_id INTEGER NOT NULL REFERENCES movies(movie_id) ON DELETE CASCADE,
    added_at TEXT DEFAULT ${NOW},
    PRIMARY KEY (user_id, movie_id)
  );
  CREATE TABLE IF NOT EXISTS reviews (
    review_id SERIAL PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
    movie_id INTEGER NOT NULL REFERENCES movies(movie_id) ON DELETE CASCADE,
    stars INTEGER NOT NULL CHECK (stars BETWEEN 1 AND 5),
    review_text TEXT,
    created_at TEXT DEFAULT ${NOW},
    UNIQUE(user_id, movie_id)
  );
  CREATE TABLE IF NOT EXISTS showtimes (
    showtime_id SERIAL PRIMARY KEY,
    movie_id INTEGER NOT NULL REFERENCES movies(movie_id) ON DELETE CASCADE,
    hall_id INTEGER NOT NULL REFERENCES halls(hall_id),
    show_date TEXT NOT NULL,
    start_time TEXT NOT NULL,
    base_price REAL NOT NULL,
    screen_type TEXT DEFAULT '2D'
  );
  CREATE TABLE IF NOT EXISTS show_seats (
    show_seat_id SERIAL PRIMARY KEY,
    showtime_id INTEGER NOT NULL REFERENCES showtimes(showtime_id) ON DELETE CASCADE,
    seat_id INTEGER NOT NULL REFERENCES seats(seat_id),
    status TEXT DEFAULT 'AVAILABLE',
    price REAL NOT NULL,
    UNIQUE(showtime_id, seat_id)
  );
  CREATE TABLE IF NOT EXISTS coupons (
    coupon_id SERIAL PRIMARY KEY,
    code TEXT NOT NULL UNIQUE,
    discount_pct INTEGER NOT NULL,
    active INTEGER DEFAULT 1
  );
  CREATE TABLE IF NOT EXISTS bookings (
    booking_id SERIAL PRIMARY KEY,
    booking_ref TEXT NOT NULL UNIQUE,
    user_id INTEGER NOT NULL REFERENCES users(user_id),
    showtime_id INTEGER NOT NULL REFERENCES showtimes(showtime_id),
    coupon_id INTEGER REFERENCES coupons(coupon_id),
    subtotal REAL NOT NULL,
    discount REAL DEFAULT 0,
    total_price REAL NOT NULL,
    status TEXT DEFAULT 'CONFIRMED',
    created_at TEXT DEFAULT ${NOW}
  );
  CREATE TABLE IF NOT EXISTS booking_seats (
    booking_seat_id SERIAL PRIMARY KEY,
    booking_id INTEGER NOT NULL REFERENCES bookings(booking_id) ON DELETE CASCADE,
    show_seat_id INTEGER NOT NULL REFERENCES show_seats(show_seat_id),
    UNIQUE(show_seat_id)
  );
  CREATE TABLE IF NOT EXISTS payments (
    payment_id SERIAL PRIMARY KEY,
    booking_id INTEGER NOT NULL REFERENCES bookings(booking_id) ON DELETE CASCADE,
    method TEXT NOT NULL,
    txn_ref TEXT NOT NULL,
    amount REAL NOT NULL,
    khqr_string TEXT,
    payment_status TEXT DEFAULT 'PAID',
    expires_at TEXT,
    paid_at TEXT DEFAULT ${NOW}
  );
  CREATE TABLE IF NOT EXISTS concessions (
    item_id SERIAL PRIMARY KEY,
    name TEXT NOT NULL,
    name_km TEXT,
    category TEXT NOT NULL,
    item_size TEXT,
    price REAL NOT NULL,
    image_url TEXT,
    description TEXT,
    available INTEGER DEFAULT 1
  );
  CREATE TABLE IF NOT EXISTS booking_concessions (
    bc_id SERIAL PRIMARY KEY,
    booking_id INTEGER NOT NULL REFERENCES bookings(booking_id) ON DELETE CASCADE,
    item_id INTEGER NOT NULL REFERENCES concessions(item_id),
    quantity INTEGER NOT NULL,
    unit_price REAL NOT NULL
  );
  CREATE TABLE IF NOT EXISTS tickets (
    ticket_id SERIAL PRIMARY KEY,
    booking_id INTEGER NOT NULL REFERENCES bookings(booking_id) ON DELETE CASCADE,
    booking_seat_id INTEGER NOT NULL REFERENCES booking_seats(booking_seat_id) ON DELETE CASCADE,
    qr_code TEXT NOT NULL UNIQUE,
    issued_at TEXT DEFAULT ${NOW}
  );
  `);
}

/* ---- 8x12 seat grid: rows A-H, back rows VIP, middle PREMIUM ---- */
function genSeats(hallId) {
  // read this hall's grid size
  const hall = db.prepare('SELECT seat_rows, seat_cols FROM halls WHERE hall_id = ?').get(hallId);
  const rows = hall?.seat_rows || 8;
  const cols = hall?.seat_cols || 12;
  const ins = db.prepare(
    'INSERT INTO seats (hall_id, seat_row, seat_col, seat_type) VALUES (?,?,?,?)'
  );
  // top ~25% rows = VIP, next ~25% = PREMIUM, rest = STANDARD
  const vipFrom = rows - Math.max(1, Math.round(rows / 4));
  const premFrom = rows - Math.max(2, Math.round(rows / 2));
  for (let r = 1; r <= rows; r++) {
    const row = String.fromCharCode(64 + r);
    const type = r > vipFrom ? 'VIP' : r > premFrom ? 'PREMIUM' : 'STANDARD';
    for (let c = 1; c <= cols; c++) ins.run(hallId, row, c, type);
  }
}

/* Same idea as genSeats() above, but through the async Postgres handle
 * instead of the raw synchronous better-sqlite3 connection.
 *
 * Built as ONE bulk multi-row INSERT rather than one query per seat.
 * Seeding against a real network-hosted database (Neon, not localhost)
 * means every single query is a round trip to a server on the other
 * side of the world — a hall with 96 seats done one-by-one is 96 round
 * trips; batched, it's 1. That difference is minutes vs. seconds the
 * first time this ever runs.
 */
async function genSeatsPg(handle, hallId) {
  const hall = await handle
    .prepare('SELECT seat_rows, seat_cols FROM halls WHERE hall_id = ?')
    .get(hallId);
  const rows = hall?.seat_rows || 8;
  const cols = hall?.seat_cols || 12;
  const vipFrom = rows - Math.max(1, Math.round(rows / 4));
  const premFrom = rows - Math.max(2, Math.round(rows / 2));

  const placeholders = [];
  const params = [];
  for (let r = 1; r <= rows; r++) {
    const row = String.fromCharCode(64 + r);
    const type = r > vipFrom ? 'VIP' : r > premFrom ? 'PREMIUM' : 'STANDARD';
    for (let c = 1; c <= cols; c++) {
      placeholders.push('(?,?,?,?)');
      params.push(hallId, row, c, type);
    }
  }
  await handle
    .prepare(`INSERT INTO seats (hall_id, seat_row, seat_col, seat_type) VALUES ${placeholders.join(',')}`)
    .run(...params);
}

/* ---- create showtime + open all seats with tiered pricing ----
 * Works on all three databases. On Oracle this calls the stored
 * procedure create_showtime() from sql/03_procedures.sql, so the logic
 * lives in the database where it belongs. On SQLite and Postgres we do
 * it inline (synchronously for SQLite, through the async handle for
 * Postgres).
 */
async function createShowtime(movieId, hallId, showDate, startTime, basePrice, screenType = '2D') {
  if (USE_ORACLE) {
    const oracledb = require('oracledb');
    const { pool } = require('./oracle-adapter');
    const conn = await pool.getConnection();
    try {
      await conn.execute(
        `BEGIN create_showtime(:mid, :hid, TO_DATE(:sdate,'YYYY-MM-DD'), :stime, :price); END;`,
        { mid: movieId, hid: hallId, sdate: showDate, stime: startTime, price: basePrice },
        { autoCommit: true }
      );
      const r = await conn.execute(
        `SELECT MAX(showtime_id) AS id FROM showtimes WHERE movie_id = :mid AND hall_id = :hid`,
        { mid: movieId, hid: hallId }
      );
      const stId = r.rows[0].ID;
      await conn.execute(
        `UPDATE showtimes SET screen_type = :sc WHERE showtime_id = :id`,
        { sc: screenType, id: stId },
        { autoCommit: true }
      );
      return stId;
    } finally {
      await conn.close();
    }
  }

  if (USE_POSTGRES) {
    const h = getDb();
    const info = await h
      .prepare(
        'INSERT INTO showtimes (movie_id, hall_id, show_date, start_time, base_price, screen_type) VALUES (?,?,?,?,?,?)'
      )
      .run(movieId, hallId, showDate, startTime, basePrice, screenType);
    const showtimeId = info.lastInsertRowid;
    const seats = await h.prepare('SELECT seat_id, seat_type FROM seats WHERE hall_id = ?').all(hallId);
    const bump = { VIP: 4, PREMIUM: 2, STANDARD: 0 };
    // one bulk INSERT for every seat in the hall, instead of one round
    // trip per seat — same reasoning as genSeatsPg above.
    if (seats.length) {
      const placeholders = seats.map(() => '(?,?,?,?)').join(',');
      const params = seats.flatMap((s) => [
        showtimeId,
        s.seat_id,
        'AVAILABLE',
        basePrice + (bump[s.seat_type] || 0),
      ]);
      await h
        .prepare(`INSERT INTO show_seats (showtime_id, seat_id, status, price) VALUES ${placeholders}`)
        .run(...params);
    }
    return showtimeId;
  }

  // ---- SQLite demo path ----
  const info = db
    .prepare(
      'INSERT INTO showtimes (movie_id, hall_id, show_date, start_time, base_price, screen_type) VALUES (?,?,?,?,?,?)'
    )
    .run(movieId, hallId, showDate, startTime, basePrice, screenType);
  const showtimeId = info.lastInsertRowid;
  const seats = db.prepare('SELECT seat_id, seat_type FROM seats WHERE hall_id = ?').all(hallId);
  const ins = db.prepare(
    'INSERT INTO show_seats (showtime_id, seat_id, status, price) VALUES (?,?,?,?)'
  );
  const bump = { VIP: 4, PREMIUM: 2, STANDARD: 0 };
  const tx = db.transaction(() => {
    for (const s of seats)
      ins.run(showtimeId, s.seat_id, 'AVAILABLE', basePrice + (bump[s.seat_type] || 0));
  });
  tx();
  return showtimeId;
}

async function seed() {
  const movies = require('./movies.seed.json');
  const genres = require('./genres.seed.json');

  const tx = db.transaction(() => {
    // Cities / cinemas / halls
    db.prepare("INSERT INTO cities (city_name, city_name_km) VALUES ('Phnom Penh','ភ្នំពេញ')").run();
    db.prepare("INSERT INTO cities (city_name, city_name_km) VALUES ('Siem Reap','សៀមរាប')").run();
    db.prepare("INSERT INTO cinemas (city_id,name,address) VALUES (1,'Lotus Cinema — Aeon Mall','Sen Sok, Phnom Penh')").run();
    db.prepare("INSERT INTO cinemas (city_id,name,address) VALUES (1,'Lotus Cinema — Chip Mong','Chroy Changvar, Phnom Penh')").run();
    db.prepare("INSERT INTO cinemas (city_id,name,address) VALUES (2,'Lotus Cinema — Siem Reap','Wat Bo Road, Siem Reap')").run();
    const hins = db.prepare(
      'INSERT INTO halls (cinema_id,hall_name,hall_type,floor,seat_rows,seat_cols,capacity) VALUES (?,?,?,?,?,?,?)'
    );
    hins.run(1, 'Hall A', 'STANDARD', 1, 8, 12, 96);          // 96 seats, floor 1
    hins.run(1, 'Hall B (IMAX)', 'IMAX', 1, 5, 10, 50);       // 50 seats, floor 1
    hins.run(2, 'Hall C (VIP)', 'VIP', 2, 5, 5, 25);          // 25 VIP seats, floor 2
    hins.run(3, 'Hall A', 'STANDARD', 2, 8, 12, 96);          // 96 seats, floor 2
    for (let h = 1; h <= 4; h++) genSeats(h);

    // Users: none are seeded. Customers register in the app; a manager is created through the database.

    // Genres
    const gins = db.prepare('INSERT INTO genres (genre_name, genre_name_km) VALUES (?,?)');
    const genreId = {};
    genres.forEach((g) => {
      const info = gins.run(g.name, g.nameKm);
      genreId[g.name] = info.lastInsertRowid;
    });

    // Movies (+ genre links) — ids come straight from the merged data
    const mins = db.prepare(`INSERT INTO movies
      (movie_id,title,title_km,tagline,overview,release_year,release_date,runtime,rating,language,production,base_price,poster_url,banner_url,trailer_url,status)
      VALUES (@id,@title,@title_km,@tagline,@overview,@release_year,@release_date,@runtime,@rating,@language,@production,@base_price,@poster,@banner,@trailer,@status)`);
    const mgins = db.prepare('INSERT INTO movie_genres (movie_id, genre_id) VALUES (?,?)');
    const priceFor = (m) => {
      let p = 6;
      const y = parseInt(m.releaseYear) || 0;
      if (y >= 2024) p += 1.5;
      return p;
    };
    // A handful of the newest titles are flagged COMING_SOON so the
    // homepage tab has content (mirrors what's set in Oracle).
    const comingSoonIds = new Set([31, 32, 33, 34, 35]);
    const statusFor = (m) => {
      if (comingSoonIds.has(m.id)) return 'COMING_SOON';
      const y = parseInt(m.releaseYear) || 0;
      return y >= 2023 ? 'NOW_SHOWING' : 'ARCHIVED';
    };
    for (const m of movies) {
      mins.run({
        id: m.id,
        title: m.title,
        title_km: m.titleKm || null,
        tagline: m.tagline || null,
        overview: m.overview || null,
        release_year: m.releaseYear || null,
        release_date: m.releaseDate || null,
        runtime: m.runtime || null,
        rating: m.rating ?? null,
        language: m.language || 'English',
        production: m.production || null,
        base_price: priceFor(m),
        poster: m.poster || null,
        banner: m.banner || null,
        trailer: m.trailer || null,
        status: statusFor(m),
      });
      for (const g of m.genres || []) if (genreId[g]) mgins.run(m.id, genreId[g]);
    }

    // Concessions menu
    const food = require('./concessions.seed.json');
    const fins = db.prepare(
      `INSERT INTO concessions (item_id,name,name_km,category,item_size,price,image_url,description,available)
       VALUES (?,?,?,?,?,?,?,?,1)`
    );
    for (const f of food)
      fins.run(f.id, f.name, f.nameKm, f.category, f.size, f.price, f.image, f.description);

    // Coupons
    const cins = db.prepare('INSERT INTO coupons (code, discount_pct, active) VALUES (?,?,1)');
    cins.run('WELCOME10', 10);
    cins.run('STUDENT20', 20);
    cins.run('LOTUS15', 15);
  });
  tx();

  // Showtimes (after commit so seats exist)
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  // Local date parts, not toISOString() — that converts to UTC and would
  // shift every seeded showtime a day earlier east of Greenwich.
  const d = (n) => {
    const x = new Date(today);
    x.setDate(x.getDate() + n);
    return (
      x.getFullYear() +
      '-' +
      String(x.getMonth() + 1).padStart(2, '0') +
      '-' +
      String(x.getDate()).padStart(2, '0')
    );
  };
  // spread across the week so the homepage date strip has something on every day
  const plan = [
    [1, 1, 0, '14:00', 6,  '2D'],
    [1, 2, 0, '19:30', 8,  'IMAX'],
    [1, 3, 0, '21:00', 12, '4DX'],
    [2, 1, 0, '17:00', 6,  '2D'],
    [3, 2, 0, '20:00', 8,  '3D'],
    [4, 3, 1, '15:30', 10, 'VIP'],
    [2, 1, 1, '13:00', 6,  '2D'],
    [6, 2, 1, '18:00', 7,  '3D'],
    [10, 4, 2, '16:00', 6, '2D'],
    [6, 1, 2, '18:00', 7,  '3D'],
    [3, 2, 2, '20:30', 8,  'IMAX'],
    [4, 1, 3, '14:30', 6,  '2D'],
    [10, 2, 3, '19:00', 8, '3D'],
    [1, 1, 4, '15:00', 6,  '2D'],
    [2, 3, 4, '21:00', 12, 'VIP'],
    [6, 4, 5, '17:30', 6,  '2D'],
    [3, 1, 5, '20:00', 7,  '2D'],
    [4, 2, 6, '16:30', 8,  'IMAX'],
  ];
  for (const [mv, hall, day, time, price, screen] of plan) {
    await createShowtime(mv, hall, d(day), time, price, screen);
  }

  console.log('  seeded: 39 movies, 16 genres, 19 menu items, 7 showtimes, 4 halls x 96 seats');
  console.log('  no manager user: create one through the database');
}

/*
 * Same seeding logic as seed() above, but through the async Postgres
 * handle instead of raw synchronous better-sqlite3 calls, and with a
 * setval() fix after every table that's seeded with explicit ids
 * (movies, concessions) — otherwise Postgres's own auto-increment
 * counter stays at 1 while seeded rows already occupy ids up to ~39,
 * and the very first movie a manager adds live collides with movie_id
 * 1 (the exact same class of bug the local Oracle setup hit before —
 * see fix-identity.sql from that earlier fix).
 */
async function seedPg(handle) {
  const movies = require('./movies.seed.json');
  const genres = require('./genres.seed.json');
  const food = require('./concessions.seed.json');

  await handle.prepare("INSERT INTO cities (city_name, city_name_km) VALUES ('Phnom Penh','ភ្នំពេញ')").run();
  await handle.prepare("INSERT INTO cities (city_name, city_name_km) VALUES ('Siem Reap','សៀមរាប')").run();
  await handle.prepare("INSERT INTO cinemas (city_id,name,address) VALUES (1,'Lotus Cinema — Aeon Mall','Sen Sok, Phnom Penh')").run();
  await handle.prepare("INSERT INTO cinemas (city_id,name,address) VALUES (1,'Lotus Cinema — Chip Mong','Chroy Changvar, Phnom Penh')").run();
  await handle.prepare("INSERT INTO cinemas (city_id,name,address) VALUES (2,'Lotus Cinema — Siem Reap','Wat Bo Road, Siem Reap')").run();

  const hallSpec = [
    [1, 'Hall A', 'STANDARD', 1, 8, 12, 96],
    [1, 'Hall B (IMAX)', 'IMAX', 1, 5, 10, 50],
    [2, 'Hall C (VIP)', 'VIP', 2, 5, 5, 25],
    [3, 'Hall A', 'STANDARD', 2, 8, 12, 96],
  ];
  for (const h of hallSpec) {
    await handle
      .prepare('INSERT INTO halls (cinema_id,hall_name,hall_type,floor,seat_rows,seat_cols,capacity) VALUES (?,?,?,?,?,?,?)')
      .run(...h);
  }
  for (let hallId = 1; hallId <= 4; hallId++) await genSeatsPg(handle, hallId);

  // Users: none are seeded. Customers register in the app; a manager is created through the database.

  const genreId = {};
  for (const g of genres) {
    const info = await handle
      .prepare('INSERT INTO genres (genre_name, genre_name_km) VALUES (?,?)')
      .run(g.name, g.nameKm);
    genreId[g.name] = info.lastInsertRowid;
  }

  const priceFor = (m) => {
    let p = 6;
    const y = parseInt(m.releaseYear) || 0;
    if (y >= 2024) p += 1.5;
    return p;
  };
  const comingSoonIds = new Set([31, 32, 33, 34, 35]);
  const statusFor = (m) => {
    if (comingSoonIds.has(m.id)) return 'COMING_SOON';
    const y = parseInt(m.releaseYear) || 0;
    return y >= 2023 ? 'NOW_SHOWING' : 'ARCHIVED';
  };
  for (const m of movies) {
    await handle
      .prepare(
        `INSERT INTO movies
         (movie_id,title,title_km,tagline,overview,release_year,release_date,runtime,rating,language,production,base_price,poster_url,banner_url,trailer_url,status)
         VALUES (@id,@title,@title_km,@tagline,@overview,@release_year,@release_date,@runtime,@rating,@language,@production,@base_price,@poster,@banner,@trailer,@status)`
      )
      .run({
        id: m.id,
        title: m.title,
        title_km: m.titleKm || null,
        tagline: m.tagline || null,
        overview: m.overview || null,
        release_year: m.releaseYear || null,
        release_date: m.releaseDate || null,
        runtime: m.runtime || null,
        rating: m.rating ?? null,
        language: m.language || 'English',
        production: m.production || null,
        base_price: priceFor(m),
        poster: m.poster || null,
        banner: m.banner || null,
        trailer: m.trailer || null,
        status: statusFor(m),
      });
    for (const g of m.genres || []) {
      if (genreId[g]) await handle.prepare('INSERT INTO movie_genres (movie_id, genre_id) VALUES (?,?)').run(m.id, genreId[g]);
    }
  }
  // movies were seeded with explicit ids — bump the sequence past the
  // highest one, or the next live "add movie" collides with movie_id 1.
  await handle.exec(`SELECT setval('movies_movie_id_seq', (SELECT MAX(movie_id) FROM movies))`);

  for (const f of food) {
    await handle
      .prepare(
        `INSERT INTO concessions (item_id,name,name_km,category,item_size,price,image_url,description,available)
         VALUES (?,?,?,?,?,?,?,?,1)`
      )
      .run(f.id, f.name, f.nameKm, f.category, f.size, f.price, f.image, f.description);
  }
  // same fix, same reason, for concessions' explicit ids
  await handle.exec(`SELECT setval('concessions_item_id_seq', (SELECT MAX(item_id) FROM concessions))`);

  await handle.prepare('INSERT INTO coupons (code, discount_pct, active) VALUES (?,?,1)').run('WELCOME10', 10);
  await handle.prepare('INSERT INTO coupons (code, discount_pct, active) VALUES (?,?,1)').run('STUDENT20', 20);
  await handle.prepare('INSERT INTO coupons (code, discount_pct, active) VALUES (?,?,1)').run('LOTUS15', 15);

  // Showtimes — same date-spreading plan as the SQLite seed
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const d = (n) => {
    const x = new Date(today);
    x.setDate(x.getDate() + n);
    return (
      x.getFullYear() +
      '-' +
      String(x.getMonth() + 1).padStart(2, '0') +
      '-' +
      String(x.getDate()).padStart(2, '0')
    );
  };
  const plan = [
    [1, 1, 0, '14:00', 6,  '2D'],
    [1, 2, 0, '19:30', 8,  'IMAX'],
    [1, 3, 0, '21:00', 12, '4DX'],
    [2, 1, 0, '17:00', 6,  '2D'],
    [3, 2, 0, '20:00', 8,  '3D'],
    [4, 3, 1, '15:30', 10, 'VIP'],
    [2, 1, 1, '13:00', 6,  '2D'],
    [6, 2, 1, '18:00', 7,  '3D'],
    [10, 4, 2, '16:00', 6, '2D'],
    [6, 1, 2, '18:00', 7,  '3D'],
    [3, 2, 2, '20:30', 8,  'IMAX'],
    [4, 1, 3, '14:30', 6,  '2D'],
    [10, 2, 3, '19:00', 8, '3D'],
    [1, 1, 4, '15:00', 6,  '2D'],
    [2, 3, 4, '21:00', 12, 'VIP'],
    [6, 4, 5, '17:30', 6,  '2D'],
    [3, 1, 5, '20:00', 7,  '2D'],
    [4, 2, 6, '16:30', 8,  'IMAX'],
  ];
  for (const [mv, hall, day, time, price, screen] of plan) {
    await createShowtime(mv, hall, d(day), time, price, screen);
  }

  console.log('  seeded (Postgres): 39 movies, 16 genres, 19 menu items, 18 showtimes, 4 halls');
  console.log('  no manager user: create one through the database');
}

module.exports = { initDb, getDb, genSeats, createShowtime, USE_ORACLE, USE_POSTGRES };