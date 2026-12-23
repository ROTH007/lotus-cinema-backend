// The real booking route against an in-memory SQLite database. No network, no .env.
const test = require('node:test');
const assert = require('node:assert');
const Database = require('better-sqlite3');
const express = require('express');

process.env.JWT_SECRET ||= 'test-only-secret';
let db; // swapped per test; routes reach it through the stubbed ../db module
require.cache[require.resolve('../db')] = { exports: { getDb: () => db } };

const bakong = require('../bakong');
const { sign } = require('../config/auth');
const { settle } = require('./bookingHolds');
const { hasStarted, SHOWTIME_STARTED_MESSAGE } = require('./showtimeStart');
const bookings = require('../routes/bookings');

const START = Date.parse('2026-12-20T19:00:00+07:00');

function testDb() {
  const raw = new Database(':memory:');
  raw.exec(`CREATE TABLE users (user_id INTEGER PRIMARY KEY, role TEXT, status TEXT NOT NULL DEFAULT 'ACTIVE', token_version INTEGER NOT NULL DEFAULT 0, must_change_password INTEGER NOT NULL DEFAULT 0, password_expires_at TEXT, password_changed_at TEXT, status_reason TEXT, status_changed_at TEXT, status_changed_by INTEGER);
    CREATE TABLE showtimes (showtime_id INTEGER PRIMARY KEY, show_date TEXT, start_time TEXT);
    CREATE TABLE show_seats (show_seat_id INTEGER PRIMARY KEY, showtime_id INTEGER, status TEXT, price REAL);
    CREATE TABLE bookings (booking_id INTEGER PRIMARY KEY, booking_ref TEXT, user_id INTEGER, showtime_id INTEGER,
      coupon_id INTEGER, subtotal REAL, discount REAL, total_price REAL, status TEXT);
    CREATE TABLE booking_seats (booking_seat_id INTEGER PRIMARY KEY, booking_id INTEGER, show_seat_id INTEGER UNIQUE);
    CREATE TABLE tickets (ticket_id INTEGER PRIMARY KEY, booking_id INTEGER, booking_seat_id INTEGER, qr_code TEXT);
    CREATE TABLE payments (payment_id INTEGER PRIMARY KEY, booking_id INTEGER, method TEXT, txn_ref TEXT, amount REAL,
      khqr_string TEXT, payment_status TEXT, expires_at TEXT);
    INSERT INTO users (user_id, role) VALUES (1, 'CUSTOMER');
    INSERT INTO showtimes VALUES (10, '2026-12-20', '19:00');
    INSERT INTO show_seats VALUES (100, 10, 'AVAILABLE', 5);`);
  return {
    raw,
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

const count = (table) => db.raw.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;

async function bookAt(t, now) {
  db = testDb();
  t.mock.timers.enable({ apis: ['Date'], now });
  const app = express();
  app.use(express.json(), bookings);
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  t.after(() => server.close());
  const res = await fetch(`http://127.0.0.1:${server.address().port}/`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${sign({ user_id: 1, username: 'u', role: 'CUSTOMER' })}` },
    body: JSON.stringify({ showtimeId: 10, showSeatIds: [100] }),
  });
  return { status: res.status, body: await res.json() };
}

test('booking: allowed one minute before the start', async (t) => {
  const r = await bookAt(t, START - 60_000);
  assert.strictEqual(r.status, 200, JSON.stringify(r.body));
  assert.strictEqual(count('bookings'), 1);
});

for (const [name, now] of [['exactly at the start', START], ['after the start', START + 60_000]]) {
  test(`booking: rejected ${name}, and nothing is written`, async (t) => {
    const r = await bookAt(t, now);
    assert.deepStrictEqual([r.status, r.body.code, r.body.error], [409, 'SHOWTIME_STARTED', SHOWTIME_STARTED_MESSAGE]);
    assert.deepStrictEqual([count('bookings'), count('booking_seats'), count('payments')], [0, 0, 0]);
    assert.strictEqual(db.raw.prepare('SELECT status FROM show_seats').get().status, 'AVAILABLE');
  });
}

test('booking: the start is read as Phnom Penh time, and an unreadable one is closed', () => {
  const s = { show_date: '2026-12-20', start_time: '19:00' };
  assert.strictEqual(hasStarted(s, Date.parse('2026-12-20T11:59:59Z')), false);
  assert.strictEqual(hasStarted(s, Date.parse('2026-12-20T12:00:00Z')), true);
  assert.strictEqual(hasStarted({ show_date: '20/12/2026', start_time: '19:00' }, 0), true);
});

test('hold: a booking made before the start is still confirmed after it', async (t) => {
  db = testDb();
  db.raw.exec(`INSERT INTO bookings (booking_id, showtime_id, status) VALUES (1, 10, 'PENDING');
    INSERT INTO payments (booking_id, amount, payment_status) VALUES (1, 5, 'PENDING');`);
  t.mock.timers.enable({ apis: ['Date'], now: START + 5 * 60_000 });
  t.mock.method(bakong, 'checkTransactionByMd5', async () => ({ found: true, data: { amount: 5, currency: 'USD' } }));
  assert.strictEqual(await settle(db, { booking_id: 1, amount: 5, khqr_string: 'qr' }), 'PAID');
  assert.deepStrictEqual(
    db.raw.prepare('SELECT b.status, p.payment_status FROM bookings b JOIN payments p ON p.booking_id = b.booking_id').get(),
    { status: 'CONFIRMED', payment_status: 'PAID' }
  );
});
