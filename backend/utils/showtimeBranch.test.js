// The real movie, seat-map and booking routes against an in-memory SQLite database. No network, no .env.
const test = require('node:test');
const assert = require('node:assert');
const Database = require('better-sqlite3');
const express = require('express');

process.env.JWT_SECRET ||= 'test-only-secret';
let db;
require.cache[require.resolve('../db')] = { exports: { getDb: () => db, createShowtime() {} } };

const { sign } = require('../config/auth');
const movies = require('../routes/movies');
const showtimes = require('../routes/showtimes');
const bookings = require('../routes/bookings');

function testDb({ withBranches = true } = {}) {
  const raw = new Database(':memory:');
  raw.exec(`CREATE TABLE users (user_id INTEGER PRIMARY KEY, username TEXT, role TEXT, status TEXT NOT NULL DEFAULT 'ACTIVE', token_version INTEGER NOT NULL DEFAULT 0, must_change_password INTEGER NOT NULL DEFAULT 0, password_expires_at TEXT, password_changed_at TEXT, status_reason TEXT, status_changed_at TEXT, status_changed_by INTEGER);
    CREATE TABLE movies (movie_id INTEGER PRIMARY KEY, title TEXT, title_km TEXT, tagline TEXT, overview TEXT,
      release_year INTEGER, release_date TEXT, runtime TEXT, rating REAL, language TEXT, production TEXT,
      base_price REAL, poster_url TEXT, banner_url TEXT, trailer_url TEXT, status TEXT);
    CREATE TABLE genres (genre_id INTEGER PRIMARY KEY, genre_name TEXT, genre_name_km TEXT);
    CREATE TABLE movie_genres (movie_id INTEGER, genre_id INTEGER);
    CREATE TABLE reviews (user_id INTEGER, movie_id INTEGER, stars INTEGER, review_text TEXT, created_at TEXT);
    CREATE TABLE cities (city_id INTEGER PRIMARY KEY, city_name TEXT);
    CREATE TABLE cinemas (cinema_id INTEGER PRIMARY KEY, city_id INTEGER, name TEXT);
    CREATE TABLE halls (hall_id INTEGER PRIMARY KEY, cinema_id INTEGER, hall_name TEXT, hall_type TEXT, floor INTEGER, capacity INTEGER);
    CREATE TABLE showtimes (showtime_id INTEGER PRIMARY KEY, movie_id INTEGER, hall_id INTEGER, show_date TEXT,
      start_time TEXT, base_price REAL, screen_type TEXT);
    CREATE TABLE seats (seat_id INTEGER PRIMARY KEY, seat_row TEXT, seat_col INTEGER, seat_type TEXT);
    CREATE TABLE show_seats (show_seat_id INTEGER PRIMARY KEY, showtime_id INTEGER, seat_id INTEGER, status TEXT, price REAL);
    CREATE TABLE bookings (booking_id INTEGER PRIMARY KEY, booking_ref TEXT, user_id INTEGER, showtime_id INTEGER,
      coupon_id INTEGER, subtotal REAL, discount REAL, total_price REAL, status TEXT);
    CREATE TABLE booking_seats (booking_seat_id INTEGER PRIMARY KEY, booking_id INTEGER, show_seat_id INTEGER UNIQUE);
    CREATE TABLE tickets (ticket_id INTEGER PRIMARY KEY, booking_id INTEGER, booking_seat_id INTEGER, qr_code TEXT);
    CREATE TABLE payments (payment_id INTEGER PRIMARY KEY, booking_id INTEGER, method TEXT, txn_ref TEXT, amount REAL,
      khqr_string TEXT, payment_status TEXT, expires_at TEXT);
    CREATE TABLE concessions (item_id INTEGER PRIMARY KEY, name TEXT, name_km TEXT, item_size TEXT);
    CREATE TABLE booking_concessions (booking_id INTEGER, item_id INTEGER, quantity INTEGER, unit_price REAL);
    INSERT INTO users (user_id, username, role) VALUES (1, 'u', 'CUSTOMER');
    INSERT INTO movies (movie_id, title, status) VALUES (1, 'M', 'NOW_SHOWING');
    INSERT INTO cities VALUES (1, 'Phnom Penh');
    INSERT INTO cinemas VALUES (1, 1, 'Cinema One'), (2, 1, 'Cinema Two');
    INSERT INTO halls VALUES (1, 1, 'A', 'STANDARD', 1, 10), (2, 2, 'B', 'STANDARD', 1, 10);
    INSERT INTO showtimes VALUES (10, 1, 1, '2999-01-01', '19:00', 5, '2D'), (20, 1, 2, '2999-01-01', '19:00', 5, '2D');
    INSERT INTO seats VALUES (1, 'A', 1, 'STANDARD');
    INSERT INTO show_seats VALUES (100, 10, 1, 'AVAILABLE', 5);`);
  if (withBranches)
    raw.exec(`CREATE TABLE branches (branch_id INTEGER PRIMARY KEY, name TEXT, name_km TEXT, address TEXT, address_km TEXT,
        map_url TEXT, cinema_id INTEGER, is_active INTEGER, sort_order INTEGER);
      INSERT INTO branches VALUES (7, 'Branch One', NULL, 'Street 1', NULL, 'https://maps.example/1', 1, 1, 0),
        (8, 'Closed Branch', NULL, 'Street 2', NULL, NULL, 2, 0, 1);`);
  return {
    prepare: (sql) => raw.prepare(sql),
    transaction: (fn) => async () => {
      raw.exec('BEGIN');
      try {
        const r = await fn();
        raw.exec('COMMIT');
        return r;
      } catch (e) {
        raw.exec('ROLLBACK');
        throw e;
      }
    },
  };
}

async function api(t, path, body) {
  const app = express();
  app.use(express.json());
  app.use('/movies', movies);
  app.use('/showtimes', showtimes);
  app.use('/bookings', bookings);
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  t.after(() => server.close());
  const res = await fetch(`http://127.0.0.1:${server.address().port}${path}`, {
    method: body ? 'POST' : 'GET',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${sign({ user_id: 1, username: 'u', role: 'CUSTOMER' })}` },
    body: body && JSON.stringify(body),
  });
  const json = await res.json();
  assert.strictEqual(res.status, 200, JSON.stringify(json));
  return json;
}

const ONE = { id: 7, name: 'Branch One', nameKm: 'Branch One', address: 'Street 1', addressKm: 'Street 1', mapUrl: 'https://maps.example/1', status: 'ACTIVE', isActive: true };

test('branch: each showtime carries its own active branch; an inactive one is not listed', async (t) => {
  db = testDb();
  const { showtimes: list } = await api(t, '/movies/1');
  assert.deepStrictEqual(list.map((s) => [s.showtime_id, s.cinema_id, s.branch]), [[10, 1, ONE]]);
  const seatMap = await api(t, '/showtimes/10/seats');
  assert.deepStrictEqual([seatMap.showtime.cinema_id, seatMap.showtime.branch], [1, ONE]);
});

test('branch: booking and ticket use the showtime branch, not one sent by the client', async (t) => {
  db = testDb();
  const made = await api(t, '/bookings', { showtimeId: 10, showSeatIds: [100], branchId: 8, cinemaId: 2 });
  assert.deepStrictEqual(made.branch, ONE);
  const ticket = await api(t, `/bookings/${made.bookingId}`);
  assert.deepStrictEqual([ticket.cinema, ticket.branch], ['Cinema One', ONE]);
});

test('branch: without the branches table the routes still answer', async (t) => {
  db = testDb({ withBranches: false });
  assert.strictEqual((await api(t, '/movies/1')).showtimes[0].branch, null);
  assert.strictEqual((await api(t, '/bookings', { showtimeId: 10, showSeatIds: [100] })).branch, null);
});
