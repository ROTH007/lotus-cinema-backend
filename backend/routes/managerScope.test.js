// Branch-scoped managers over the real routes, in-memory SQLite with two cinemas. No network, no .env.
//   head manager  = MANAGER with users.cinema_id NULL (sees everything, as before)
//   branch manager = MANAGER with a cinema_id (only that cinema)
const test = require('node:test');
const assert = require('node:assert');
const Database = require('better-sqlite3');
const express = require('express');

process.env.JWT_SECRET ||= 'test-only-secret';
let db;
let created;
require.cache[require.resolve('../db')] = {
  exports: { getDb: () => db, createShowtime: async (...a) => created.push(a) && 99 },
};
const { sign } = require('../config/auth');

const mount = {
  '/manager': require('./manager'),
  '/showtimes': require('./showtimes'),
  '/branches': require('./branches'),
  '/movies': require('./movies'),
  '/concessions': require('./concessions'),
  '/banners': require('./banners'),
  '/popups': require('./popups'),
  '/offers': require('./offers'),
  '/coupons': require('./coupons'),
  '/images': require('./images'),
  '/users': require('./users'),
  '/auth': require('./auth'),
};

const DAY = '2999-01-01';
// users: 1 head manager, 2 manager of cinema 1, 3 manager of cinema 2, 4 superadmin, 5 customer, 6 customer
function testDb({ cinemaColumn = true } = {}) {
  const raw = new Database(':memory:');
  raw.exec(`
    CREATE TABLE users (user_id INTEGER PRIMARY KEY, username TEXT, email TEXT, role TEXT, full_name TEXT, phone TEXT,
      created_at TEXT, picture_url TEXT, google_id TEXT, password_hash TEXT${cinemaColumn ? ', cinema_id INTEGER' : ''}, status TEXT NOT NULL DEFAULT 'ACTIVE', token_version INTEGER NOT NULL DEFAULT 0, must_change_password INTEGER NOT NULL DEFAULT 0, password_expires_at TEXT, password_changed_at TEXT, status_reason TEXT, status_changed_at TEXT, status_changed_by INTEGER);
    INSERT INTO users (user_id, username, email, role) VALUES (1,'head','h@x','MANAGER'), (2,'m1','m1@x','MANAGER'),
      (3,'m2','m2@x','MANAGER'), (4,'boss','b@x','SUPERADMIN'), (5,'cust5','c5@x','CUSTOMER'), (6,'cust6','c6@x','CUSTOMER');
    ${cinemaColumn ? 'UPDATE users SET cinema_id = 1 WHERE user_id = 2; UPDATE users SET cinema_id = 2 WHERE user_id = 3;' : ''}
    CREATE TABLE cinemas (cinema_id INTEGER PRIMARY KEY, city_id INTEGER, name TEXT);
    INSERT INTO cinemas VALUES (1, 1, 'One'), (2, 1, 'Two');
    CREATE TABLE halls (hall_id INTEGER PRIMARY KEY, cinema_id INTEGER, hall_name TEXT, hall_type TEXT, floor INTEGER, capacity INTEGER);
    INSERT INTO halls VALUES (11, 1, 'A', 'STANDARD', 1, 10), (22, 2, 'B', 'STANDARD', 1, 10);
    CREATE TABLE movies (movie_id INTEGER PRIMARY KEY, title TEXT, title_km TEXT, runtime TEXT, status TEXT);
    INSERT INTO movies VALUES (1, 'Alpha', NULL, '2h', 'NOW_SHOWING'), (2, 'Beta', NULL, '2h', 'NOW_SHOWING');
    CREATE TABLE showtimes (showtime_id INTEGER PRIMARY KEY, movie_id INTEGER, hall_id INTEGER, show_date TEXT, start_time TEXT,
      base_price REAL, screen_type TEXT);
    INSERT INTO showtimes VALUES (1, 1, 11, '${DAY}', '19:00', 5, '2D'), (2, 2, 22, '${DAY}', '19:00', 5, '2D');
    CREATE TABLE seats (seat_id INTEGER PRIMARY KEY, seat_row TEXT, seat_col INTEGER, seat_type TEXT);
    INSERT INTO seats VALUES (1, 'A', 1, 'STANDARD');
    CREATE TABLE show_seats (show_seat_id INTEGER PRIMARY KEY, showtime_id INTEGER, seat_id INTEGER, status TEXT, price REAL);
    INSERT INTO show_seats VALUES (1, 1, 1, 'BOOKED', 10), (2, 2, 1, 'BOOKED', 20);
    CREATE TABLE bookings (booking_id INTEGER PRIMARY KEY, booking_ref TEXT, user_id INTEGER, showtime_id INTEGER, subtotal REAL,
      discount REAL, total_price REAL, status TEXT, created_at TEXT);
    INSERT INTO bookings VALUES (1, 'B1', 5, 1, 10, 0, 10, 'CONFIRMED', '2030-01-01 10:00:00'),
      (2, 'B2', 6, 2, 20, 0, 20, 'CONFIRMED', '2030-01-02 10:00:00');
    CREATE TABLE booking_seats (booking_seat_id INTEGER PRIMARY KEY, booking_id INTEGER, show_seat_id INTEGER);
    INSERT INTO booking_seats VALUES (1, 1, 1), (2, 2, 2);
    CREATE TABLE payments (payment_id INTEGER PRIMARY KEY, booking_id INTEGER, method TEXT);
    CREATE TABLE concessions (item_id INTEGER PRIMARY KEY, name TEXT, name_km TEXT, category TEXT, item_size TEXT, price REAL, available INTEGER);
    INSERT INTO concessions VALUES (1, 'Popcorn', NULL, 'POPCORN', 'M', 3, 1);
    CREATE TABLE booking_concessions (booking_id INTEGER, item_id INTEGER, quantity INTEGER, unit_price REAL);
    INSERT INTO booking_concessions VALUES (1, 1, 1, 3), (2, 1, 2, 3);
    CREATE TABLE branches (branch_id INTEGER PRIMARY KEY, name TEXT, name_km TEXT, address TEXT, address_km TEXT, phone TEXT,
      hours TEXT, hours_km TEXT, image_url TEXT, map_url TEXT, cinema_id INTEGER, is_active INTEGER, sort_order INTEGER,
      created_at TEXT, status TEXT NOT NULL DEFAULT 'ACTIVE');
    INSERT INTO branches (branch_id, name, address, cinema_id, is_active, sort_order) VALUES (7, 'Branch One', 'x', 1, 1, 0), (8, 'Branch Two', 'y', 2, 1, 1);
  `);
  return { raw, prepare: (sql) => raw.prepare(sql) };
}

const ROLE_OF = { head: 1, m1: 2, m2: 3, boss: 4, cust: 5 };
const ROLE_NAME = { head: 'MANAGER', m1: 'MANAGER', m2: 'MANAGER', boss: 'SUPERADMIN', cust: 'CUSTOMER' };

// who: head | m1 | m2 | boss | cust. The token's role claim is what the login would say; the database decides.
async function call(t, who, method, path, body, options = {}) {
  db = options.db || testDb(options);
  created = [];
  if (options.sql) db.raw.exec(options.sql);
  const app = express();
  app.use(express.json());
  for (const [p, r] of Object.entries(mount)) app.use(p, r);
  app.use((err, req, res, next) => res.status(500).json({ error: 'internal', detail: String(err && err.message) }));
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  t.after(() => server.close());
  const res = await fetch(`http://127.0.0.1:${server.address().port}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${sign({ user_id: ROLE_OF[who], username: who, role: ROLE_NAME[who] })}` },
    body: body && JSON.stringify(body),
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}
const ids = (rows, key) => rows.map((r) => r[key]).sort();

/* ---------------- manager.js: dashboard, bookings, occupancy, reports ---------------- */

test('dashboard: a branch manager sees only their cinema; the head manager sees both', async (t) => {
  const own = (await call(t, 'm1', 'GET', '/manager/dashboard')).body;
  assert.deepStrictEqual([own.totals.totalBookings, own.totals.totalRevenue, own.totals.totalCustomers, own.totals.moviesShowing], [1, 10, 1, 1]);
  assert.deepStrictEqual(own.byMovie.map((m) => m.title), ['Alpha']);
  const head = (await call(t, 'head', 'GET', '/manager/dashboard')).body;
  assert.deepStrictEqual([head.totals.totalBookings, head.totals.totalRevenue, head.totals.totalCustomers], [2, 30, 2]);
  assert.deepStrictEqual(head.byMovie.map((m) => m.title).sort(), ['Alpha', 'Beta']);
  const other = (await call(t, 'm2', 'GET', '/manager/dashboard')).body;
  assert.deepStrictEqual([other.totals.totalBookings, other.totals.totalRevenue], [1, 20]);
});

test('bookings and occupancy: only the manager\'s cinema', async (t) => {
  assert.deepStrictEqual(ids((await call(t, 'm1', 'GET', '/manager/bookings')).body, 'booking_ref'), ['B1']);
  assert.deepStrictEqual(ids((await call(t, 'head', 'GET', '/manager/bookings')).body, 'booking_ref'), ['B1', 'B2']);
  assert.deepStrictEqual(ids((await call(t, 'm2', 'GET', '/manager/occupancy')).body, 'showtime_id'), [2]);
  assert.deepStrictEqual(ids((await call(t, 'head', 'GET', '/manager/occupancy')).body, 'showtime_id'), [1, 2]);
});

test('reports: halls, seat types, screens, food, revenue and top customers are limited to the cinema', async (t) => {
  const own = (await call(t, 'm1', 'GET', '/manager/reports')).body;
  assert.deepStrictEqual(ids(own.byHall, 'hall_id'), [11]);
  assert.deepStrictEqual([own.split.ticketRevenue, own.split.foodRevenue], [10, 3]);
  assert.deepStrictEqual(own.bySeatType.map((r) => r.sold), [1]);
  assert.deepStrictEqual(own.byScreen.map((r) => r.sold), [1]);
  assert.deepStrictEqual([own.food[0].units_sold, own.food[0].revenue], [1, 3]);
  assert.deepStrictEqual(own.topCustomers.map((c) => c.username), ['cust5']);
  const head = (await call(t, 'head', 'GET', '/manager/reports')).body;
  assert.deepStrictEqual(ids(head.byHall, 'hall_id'), [11, 22]);
  assert.deepStrictEqual([head.split.ticketRevenue, head.split.foodRevenue, head.food[0].units_sold], [30, 9, 3]);
  assert.strictEqual(head.topCustomers.length, 2);
});

test('customers: the full list is for the head manager only', async (t) => {
  assert.strictEqual((await call(t, 'm1', 'GET', '/manager/customers')).status, 403);
  const head = await call(t, 'head', 'GET', '/manager/customers');
  assert.strictEqual(head.status, 200);
  assert.ok(head.body.length >= 2);
});

test('superadmin and customer are still refused on every /manager route', async (t) => {
  for (const who of ['boss', 'cust'])
    for (const p of ['dashboard', 'bookings', 'occupancy', 'reports', 'customers'])
      assert.strictEqual((await call(t, who, 'GET', `/manager/${p}`)).status, 403, `${who} ${p}`);
});

/* ---------------- showtimes ---------------- */

test('showtimes: lists, halls and calendar show only the branch manager\'s cinema', async (t) => {
  assert.deepStrictEqual(ids((await call(t, 'm1', 'GET', '/showtimes')).body, 'showtime_id'), [1]);
  assert.deepStrictEqual(ids((await call(t, 'head', 'GET', '/showtimes')).body, 'showtime_id'), [1, 2]);
  assert.deepStrictEqual(ids((await call(t, 'm2', 'GET', '/showtimes/meta/halls')).body, 'hall_id'), [22]);
  assert.deepStrictEqual(ids((await call(t, 'head', 'GET', '/showtimes/meta/halls')).body, 'hall_id'), [11, 22]);
  assert.deepStrictEqual(ids((await call(t, 'm1', 'GET', `/showtimes/calendar/${DAY}/${DAY}`)).body, 'showtime_id'), [1]);
});

test('showtimes: another cinema\'s hall or showtime is 403 in the body and in the URL; the own cinema works', async (t) => {
  const mine = { movieId: 1, hallId: 11, date: DAY, time: '10:00' };
  const theirs = { ...mine, hallId: 22 };
  assert.strictEqual((await call(t, 'm1', 'POST', '/showtimes', theirs)).status, 403);
  assert.strictEqual((await call(t, 'm1', 'POST', '/showtimes', { ...mine, hallId: 999 })).status, 403);
  assert.strictEqual(created.length, 0);
  assert.strictEqual((await call(t, 'm1', 'POST', '/showtimes', mine)).status, 200);
  assert.strictEqual((await call(t, 'head', 'POST', '/showtimes', theirs)).status, 200); // head manager unchanged
  assert.strictEqual((await call(t, 'm1', 'PUT', '/showtimes/2', { date: DAY, time: '21:00', basePrice: 9 })).status, 403);
  assert.strictEqual((await call(t, 'm1', 'PUT', '/showtimes/999', { date: DAY, time: '21:00', basePrice: 9 })).status, 403);
  assert.strictEqual((await call(t, 'm1', 'DELETE', '/showtimes/2')).status, 403);
  assert.strictEqual(db.raw.prepare('SELECT COUNT(*) AS n FROM showtimes').get().n, 2); // nothing removed
  assert.strictEqual((await call(t, 'm1', 'PUT', '/showtimes/1', { date: DAY, time: '19:00', basePrice: 9 })).status, 200); // a price fix: it has a booking, so no move
});

/* ---------------- branches ---------------- */

test('branches: a branch manager sees only their branch and cannot create, edit or delete; superadmin still reads all', async (t) => {
  assert.deepStrictEqual(ids((await call(t, 'm1', 'GET', '/branches/all')).body.branches, 'id'), [7]);
  assert.deepStrictEqual(ids((await call(t, 'head', 'GET', '/branches/all')).body.branches, 'id'), [7, 8]);
  assert.deepStrictEqual(ids((await call(t, 'boss', 'GET', '/branches/all')).body.branches, 'id'), [7, 8]);
  const body = { name: 'X', address: 'y', isActive: true };
  for (const [m, p] of [['POST', '/branches'], ['PUT', '/branches/7'], ['PUT', '/branches/8'], ['DELETE', '/branches/7'], ['DELETE', '/branches/8']])
    assert.strictEqual((await call(t, 'm1', m, p, m === 'DELETE' ? undefined : body)).status, 403, `${m} ${p}`);
  assert.strictEqual(db.raw.prepare('SELECT COUNT(*) AS n FROM branches').get().n, 2);
  assert.strictEqual((await call(t, 'head', 'PUT', '/branches/8', body)).status, 200);
});

/* ---------------- catalogue, food and the head-only areas ---------------- */

test('movies and concessions: a branch manager reads but cannot write; the head manager is unchanged', async (t) => {
  assert.strictEqual((await call(t, 'm1', 'GET', '/concessions')).status, 200);
  for (const [m, p] of [['POST', '/movies'], ['PUT', '/movies/1'], ['DELETE', '/movies/1'], ['POST', '/concessions'], ['PUT', '/concessions/1'], ['DELETE', '/concessions/1']])
    assert.strictEqual((await call(t, 'm1', m, p, {})).status, 403, `${m} ${p}`);
  assert.strictEqual(db.raw.prepare('SELECT COUNT(*) AS n FROM movies').get().n, 2);
  for (const [m, p] of [['POST', '/movies'], ['POST', '/concessions']]) {
    const r = await call(t, 'head', m, p, {});
    assert.ok(r.status !== 403 && r.status !== 401, `head ${m} ${p} got ${r.status}`); // reaches the handler (it then rejects the empty body)
  }
});

test('banners, popups, offers, coupons and images: head manager only, read and write', async (t) => {
  const routes = [['PUT', '/banners'], ['GET', '/popups'], ['POST', '/popups'], ['PUT', '/popups/1'], ['DELETE', '/popups/1'], ['POST', '/popups/image'],
    ['GET', '/offers/all'], ['POST', '/offers'], ['PUT', '/offers/1'], ['DELETE', '/offers/1'],
    ['GET', '/coupons'], ['POST', '/coupons'], ['PUT', '/coupons/1'], ['DELETE', '/coupons/1'], ['POST', '/images']];
  for (const [m, p] of routes) {
    assert.strictEqual((await call(t, 'm1', m, p, m === 'GET' || m === 'DELETE' ? undefined : {})).status, 403, `branch manager ${m} ${p}`);
    assert.strictEqual((await call(t, 'cust', m, p, m === 'GET' || m === 'DELETE' ? undefined : {})).status, 403, `customer ${m} ${p}`);
    assert.strictEqual((await call(t, 'boss', m, p, m === 'GET' || m === 'DELETE' ? undefined : {})).status, 403, `superadmin ${m} ${p}`);
  }
});

/* ---------------- the scope comes from the database, every request ---------------- */

test('a cinema_id changed since the token was issued applies at once; a demotion or a made-head applies too', async (t) => {
  const first = await call(t, 'm1', 'GET', '/showtimes');
  assert.deepStrictEqual(ids(first.body, 'showtime_id'), [1]);
  const moved = await call(t, 'm1', 'GET', '/showtimes', undefined, { sql: 'UPDATE users SET cinema_id = 2 WHERE user_id = 2' });
  assert.deepStrictEqual(ids(moved.body, 'showtime_id'), [2]);
  const head = await call(t, 'm1', 'GET', '/showtimes', undefined, { sql: 'UPDATE users SET cinema_id = NULL WHERE user_id = 2' });
  assert.deepStrictEqual(ids(head.body, 'showtime_id'), [1, 2]);
  const demoted = await call(t, 'm1', 'GET', '/showtimes', undefined, { sql: "UPDATE users SET role = 'CUSTOMER' WHERE user_id = 2" });
  assert.strictEqual(demoted.status, 403);
});

test('a database without users.cinema_id reads managers as head managers and logs a warning; other errors fail closed', async (t) => {
  const warnings = [];
  const original = console.warn;
  console.warn = (...a) => warnings.push(a.join(' '));
  t.after(() => { console.warn = original; });
  const r = await call(t, 'm1', 'GET', '/showtimes', undefined, { cinemaColumn: false });
  assert.deepStrictEqual([r.status, ids(r.body, 'showtime_id')], [200, [1, 2]]);
  assert.ok(warnings.some((w) => /users\.cinema_id is missing/.test(w)));
  // any other failure of the role lookup is a 503, never an open door
  const broken = testDb();
  broken.raw.exec('DROP TABLE users');
  assert.strictEqual((await call(t, 'head', 'GET', '/showtimes', undefined, { db: broken })).status, 503);
});

/* ---------------- SUPERADMIN assigns a cinema ---------------- */

test('PUT /users/:id/cinema: only a SUPERADMIN, only on a MANAGER, only to an existing cinema or null', async (t) => {
  const cinemaOf = (id) => db.raw.prepare('SELECT cinema_id FROM users WHERE user_id = ?').get(id).cinema_id;
  assert.strictEqual((await call(t, 'boss', 'PUT', '/users/1/cinema', { cinemaId: 2 })).status, 200);
  assert.strictEqual(cinemaOf(1), 2);
  assert.strictEqual((await call(t, 'boss', 'PUT', '/users/2/cinema', { cinemaId: null })).status, 200);
  assert.strictEqual(cinemaOf(2), null);
  const notManager = await call(t, 'boss', 'PUT', '/users/5/cinema', { cinemaId: 1 });
  assert.deepStrictEqual([notManager.status, notManager.body.code, cinemaOf(5)], [409, 'NOT_A_MANAGER', null]);
  assert.strictEqual((await call(t, 'boss', 'PUT', '/users/4/cinema', { cinemaId: 1 })).status, 409); // not even a SUPERADMIN
  assert.strictEqual((await call(t, 'boss', 'PUT', '/users/1/cinema', { cinemaId: 99 })).status, 404);
  assert.strictEqual((await call(t, 'boss', 'PUT', '/users/99/cinema', { cinemaId: 1 })).status, 404);
  for (const bad of [{}, { cinemaId: 'x' }, { cinemaId: 0 }, { cinemaId: 1.5 }, { cinemaId: -1 }])
    assert.strictEqual((await call(t, 'boss', 'PUT', '/users/1/cinema', bad)).status, 400, JSON.stringify(bad));
  for (const who of ['head', 'm1', 'cust'])
    assert.strictEqual((await call(t, who, 'PUT', '/users/1/cinema', { cinemaId: 2 })).status, 403, who);
  assert.strictEqual(cinemaOf(1), null); // each call above used a fresh database; the refused ones changed nothing
});

test('GET /users/managers: SUPERADMIN only, lists the managers with their cinema', async (t) => {
  const r = await call(t, 'boss', 'GET', '/users/managers');
  assert.deepStrictEqual(r.body.managers.map((m) => [m.id, m.cinemaId]), [[1, null], [2, 1], [3, 2]]);
  for (const who of ['head', 'm1', 'cust']) assert.strictEqual((await call(t, who, 'GET', '/users/managers')).status, 403, who);
});

test('GET /auth/me returns the cinema the manager is limited to, read from the database', async (t) => {
  assert.strictEqual((await call(t, 'm1', 'GET', '/auth/me')).body.cinemaId, 1);
  assert.strictEqual((await call(t, 'head', 'GET', '/auth/me')).body.cinemaId, null);
  const moved = await call(t, 'm1', 'GET', '/auth/me', undefined, { sql: 'UPDATE users SET cinema_id = 2 WHERE user_id = 2' });
  assert.strictEqual(moved.body.cinemaId, 2); // the same token, the new value
  const noColumn = await call(t, 'm1', 'GET', '/auth/me', undefined, { cinemaColumn: false });
  assert.strictEqual(noColumn.body.cinemaId, null);
});

