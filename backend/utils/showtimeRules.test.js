// Overlap and inactive-branch rules on the real routes, in-memory SQLite. No network, no .env.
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
const movies = require('../routes/movies');
const showtimes = require('../routes/showtimes');
const bookings = require('../routes/bookings');
const { branchesByCinema } = require('./showtimeBranch');

const DAY = '2999-01-01';

// Cinema 1: active branch. Cinema 2: inactive branch. Cinema 3: no branch.
// Movie 1 runs 2h (so 19:00 occupies the hall until 21:15). Movie 2 plays only at the inactive cinema.
function testDb({ withBranches = true } = {}) {
  const raw = new Database(':memory:');
  raw.exec(`CREATE TABLE movies (movie_id INTEGER PRIMARY KEY, title TEXT, title_km TEXT, tagline TEXT, overview TEXT,
      release_year INTEGER, release_date TEXT, runtime TEXT, rating REAL, language TEXT, production TEXT,
      base_price REAL, poster_url TEXT, banner_url TEXT, trailer_url TEXT, status TEXT);
    CREATE TABLE users (user_id INTEGER PRIMARY KEY, username TEXT, role TEXT, cinema_id INTEGER, status TEXT NOT NULL DEFAULT 'ACTIVE', token_version INTEGER NOT NULL DEFAULT 0, must_change_password INTEGER NOT NULL DEFAULT 0, password_expires_at TEXT, password_changed_at TEXT, status_reason TEXT, status_changed_at TEXT, status_changed_by INTEGER);
    CREATE TABLE genres (genre_id INTEGER PRIMARY KEY, genre_name TEXT, genre_name_km TEXT);
    CREATE TABLE movie_genres (movie_id INTEGER, genre_id INTEGER);
    CREATE TABLE reviews (user_id INTEGER, movie_id INTEGER, stars INTEGER, review_text TEXT, created_at TEXT);
    CREATE TABLE cities (city_id INTEGER PRIMARY KEY, city_name TEXT);
    CREATE TABLE cinemas (cinema_id INTEGER PRIMARY KEY, city_id INTEGER, name TEXT);
    CREATE TABLE halls (hall_id INTEGER PRIMARY KEY, cinema_id INTEGER, hall_name TEXT, hall_type TEXT, floor INTEGER, capacity INTEGER);
    CREATE TABLE showtimes (showtime_id INTEGER PRIMARY KEY, movie_id INTEGER, hall_id INTEGER, show_date TEXT,
      start_time TEXT, base_price REAL, screen_type TEXT);
    CREATE TABLE show_seats (show_seat_id INTEGER PRIMARY KEY, showtime_id INTEGER, seat_id INTEGER, status TEXT, price REAL);
    CREATE TABLE bookings (booking_id INTEGER PRIMARY KEY, booking_ref TEXT, user_id INTEGER, showtime_id INTEGER,
      coupon_id INTEGER, subtotal REAL, discount REAL, total_price REAL, status TEXT);
    CREATE TABLE booking_seats (booking_seat_id INTEGER PRIMARY KEY, booking_id INTEGER, show_seat_id INTEGER UNIQUE);
    CREATE TABLE tickets (ticket_id INTEGER PRIMARY KEY, booking_id INTEGER, booking_seat_id INTEGER, qr_code TEXT);
    CREATE TABLE payments (payment_id INTEGER PRIMARY KEY, booking_id INTEGER, method TEXT, txn_ref TEXT, amount REAL,
      khqr_string TEXT, payment_status TEXT, expires_at TEXT);
    INSERT INTO users (user_id, username, role) VALUES (1, 'u', 'CUSTOMER'), (2, 'm', 'MANAGER');
    INSERT INTO movies (movie_id, title, runtime, status) VALUES (1, 'M', '2h', 'NOW_SHOWING'), (2, 'Closed only', '2h', 'NOW_SHOWING');
    INSERT INTO cities VALUES (1, 'PP');
    INSERT INTO cinemas VALUES (1, 1, 'One'), (2, 1, 'Two'), (3, 1, 'Three');
    INSERT INTO halls VALUES (11, 1, 'A', 'STANDARD', 1, 10), (12, 1, 'B', 'STANDARD', 1, 10),
      (22, 2, 'C', 'STANDARD', 1, 10), (33, 3, 'D', 'STANDARD', 1, 10);
    INSERT INTO showtimes VALUES (1, 1, 11, '${DAY}', '19:00', 5, '2D'), (2, 1, 22, '${DAY}', '19:00', 5, '2D'),
      (3, 2, 22, '${DAY}', '14:00', 5, '2D'), (4, 1, 33, '${DAY}', '19:00', 5, '2D');
    INSERT INTO show_seats VALUES (101, 1, 1, 'AVAILABLE', 5), (102, 2, 1, 'AVAILABLE', 5), (104, 4, 1, 'AVAILABLE', 5);`);
  if (withBranches)
    raw.exec(`CREATE TABLE branches (branch_id INTEGER PRIMARY KEY, name TEXT, name_km TEXT, address TEXT, address_km TEXT,
        map_url TEXT, cinema_id INTEGER, is_active INTEGER, sort_order INTEGER);
      INSERT INTO branches (branch_id, name, address, cinema_id, is_active, sort_order) VALUES (7, 'Open', 'x', 1, 1, 0), (8, 'Closed', 'x', 2, 0, 1);`);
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

async function call(t, path, body, options = {}) {
  db = testDb(options);
  if (options.seed) db.raw.exec(options.seed);
  created = [];
  const app = express();
  app.use(express.json());
  app.use('/movies', movies);
  app.use('/showtimes', showtimes);
  app.use('/bookings', bookings);
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  t.after(() => server.close());
  const role = path.startsWith('/showtimes') ? 'MANAGER' : 'CUSTOMER';
  const res = await fetch(`http://127.0.0.1:${server.address().port}${path}`, {
    method: options.method || (body ? 'POST' : 'GET'),
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${sign({ user_id: role === 'MANAGER' ? 2 : 1, username: 'u', role })}` },
    body: body && JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

const create = (t, time, hallId = 11) => call(t, '/showtimes', { movieId: 1, hallId, date: DAY, time });

// existing show in hall 11: 19:00 - 21:15 including cleaning
for (const [name, time, hallId] of [
  ['before, ending with cleaning exactly at the start', '16:45'],
  ['after the cleaning buffer', '21:15'],
  ['at the same time in another hall', '19:00', 12],
]) {
  test(`overlap: accepted ${name}`, async (t) => {
    const r = await create(t, time, hallId);
    assert.deepStrictEqual([r.status, created.length], [200, 1], JSON.stringify(r.body));
  });
}

for (const [name, time] of [
  ['running into the start', '18:00'],
  ['starting before the end', '20:00'],
  ['starting at the same time', '19:00'],
  ['back to back, inside the cleaning buffer', '21:00'],
  ['ending less than 15 minutes before the start', '16:46'],
]) {
  test(`overlap: rejected ${name}`, async (t) => {
    const r = await create(t, time);
    assert.deepStrictEqual([r.status, r.body.code, r.body.error, created.length],
      [409, 'SHOWTIME_OVERLAP', 'ម៉ោងនេះជាន់គ្នាជាមួយការបញ្ចាំងផ្សេងក្នុងសាលាដដែល', 0]);
  });
}

test('overlap: an unreadable time is refused, not let past the check', async (t) => {
  const r = await create(t, '19:00:00');
  assert.deepStrictEqual([r.status, created.length], [400, 0]);
});

const book = (t, showtimeId, seat, options) => call(t, '/bookings', { showtimeId, showSeatIds: [seat] }, options);

test('inactive branch: booking is rejected and nothing is written', async (t) => {
  const r = await book(t, 2, 102);
  assert.deepStrictEqual([r.status, r.body.code, r.body.error], [409, 'BRANCH_INACTIVE', 'សាខានេះមិនបើកសម្រាប់កក់ទេ']);
  assert.strictEqual(db.raw.prepare('SELECT COUNT(*) AS n FROM bookings').get().n, 0);
});

for (const [name, showtimeId, seat, options] of [
  ['an active branch', 1, 101],
  ['a cinema with no linked branch', 4, 104],
  ['a database without the branches table', 2, 102, { withBranches: false }],
]) {
  test(`inactive branch: booking is accepted for ${name}`, async (t) => {
    const r = await book(t, showtimeId, seat, options);
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
  });
}

/* ---------------- branches.status: TEMPORARILY_CLOSED ---------------- */

const WITH_STATUS = "ALTER TABLE branches ADD COLUMN status TEXT NOT NULL DEFAULT 'ACTIVE';";
const CLOSE_ONE = WITH_STATUS + "UPDATE branches SET status = 'TEMPORARILY_CLOSED' WHERE branch_id = 7;";
const TEMP = [409, 'BRANCH_TEMP_CLOSED', 'សាខានេះបានបិទបណ្ដោះអាសន្ន។ បច្ចុប្បន្ន មិនអាចធ្វើការកក់ថ្មី ឬបង្កើតការបញ្ចាំងថ្មីនៅសាខានេះបានទេ។ ការបញ្ចាំងដែលមានស្រាប់នៅតែបង្ហាញក្នុងបញ្ជី ហើយអតិថិជនដែលមានសំបុត្រត្រឹមត្រូវនៅតែអាចចូលទស្សនាបានតាមលក្ខខណ្ឌធម្មតា។'];

test('temporarily closed: booking is rejected with BRANCH_TEMP_CLOSED and nothing is written', async (t) => {
  const r = await book(t, 1, 101, { seed: CLOSE_ONE });
  is(r, TEMP);
  assert.strictEqual(db.raw.prepare('SELECT COUNT(*) AS n FROM bookings').get().n, 0);
});

test('temporarily closed: create showtime is rejected', async (t) => {
  is(await call(t, '/showtimes', { movieId: 1, hallId: 11, date: DAY, time: '10:00' }, { seed: CLOSE_ONE }), TEMP);
  assert.strictEqual(created.length, 0);
});

test('temporarily closed: edit showtime is still allowed', async (t) => {
  assert.strictEqual((await edit(t, 1, DAY, '10:00', 9, CLOSE_ONE)).status, 200);
  assert.deepStrictEqual(row(1), { show_date: DAY, start_time: '10:00', base_price: 9 });
});

test('temporarily closed: its showtimes stay listed (movie detail and by-date)', async (t) => {
  const day = await call(t, `/showtimes/by-date/${DAY}`, undefined, { seed: CLOSE_ONE });
  assert.deepStrictEqual(day.body.map((m) => [m.id, m.showCount]), [[1, 2]]); // showtimes 1 (closed temporarily) and 4; the INACTIVE cinema's stays hidden
  const detail = await call(t, '/movies/1', undefined, { seed: CLOSE_ONE });
  assert.deepStrictEqual(detail.body.showtimes.map((s) => s.showtime_id).sort(), [1, 4]);
});

// Both flags set on cinema 1: status TEMPORARILY_CLOSED wins over is_active = 0.
const BOTH = CLOSE_ONE + "UPDATE branches SET is_active = 0 WHERE branch_id = 7; INSERT INTO branches (branch_id, name, address, cinema_id, is_active, sort_order, status) VALUES (9, 'Other', 'x', 3, 1, 2, 'ACTIVE');"

test('temporarily closed AND is_active = 0: TEMP code wins; create refused; listed; edit allowed; others unaffected', async (t) => {
  is(await book(t, 1, 101, { seed: BOTH }), TEMP);
  is(await call(t, '/showtimes', { movieId: 1, hallId: 11, date: DAY, time: '10:00' }, { seed: BOTH }), TEMP);
  const day = await call(t, `/showtimes/by-date/${DAY}`, undefined, { seed: BOTH });
  assert.deepStrictEqual(day.body.map((m) => [m.id, m.showCount]), [[1, 2]]);
  const detail = await call(t, '/movies/1', undefined, { seed: BOTH });
  assert.deepStrictEqual(detail.body.showtimes.map((s) => s.showtime_id).sort(), [1, 4]);
  assert.strictEqual((await edit(t, 1, DAY, '10:00', 9, BOTH)).status, 200);
  assert.strictEqual((await book(t, 4, 104, { seed: BOTH })).status, 200); // cinema 3, its own ACTIVE branch
});

test('temporarily closed: branchesByCinema exposes the status, and ACTIVE when the column is missing', async (t) => {
  await call(t, `/showtimes/by-date/${DAY}`, undefined, { seed: CLOSE_ONE });
  const withStatus = await branchesByCinema(db);
  assert.deepStrictEqual([withStatus.get(1).status, withStatus.size], ['TEMPORARILY_CLOSED', 1]); // still listed
  await call(t, `/showtimes/by-date/${DAY}`);
  assert.strictEqual((await branchesByCinema(db)).get(1).status, 'ACTIVE');
});

// The seats route also reads the seat catalogue, which the booking tests above do not need.
const SEATS = 'CREATE TABLE seats (seat_id INTEGER PRIMARY KEY, seat_row TEXT, seat_col INTEGER, seat_type TEXT);';

test('is_active = 0 and TEMPORARILY_CLOSED: the booking page still gets the branch, marked closed, and booking is refused', async (t) => {
  const seats = await call(t, '/showtimes/1/seats', undefined, { seed: SEATS + BOTH });
  const { branch } = seats.body.showtime;
  assert.deepStrictEqual([seats.status, branch.id, branch.status, branch.isActive], [200, 7, 'TEMPORARILY_CLOSED', false]);
  is(await book(t, 1, 101, { seed: BOTH }), TEMP);
  assert.strictEqual(db.raw.prepare('SELECT COUNT(*) AS n FROM bookings').get().n, 0);
});

test('is_active = 0 and status ACTIVE keeps today\'s behaviour: no branch on the payload, booking refused as inactive', async (t) => {
  const seed = SEATS + WITH_STATUS + 'UPDATE branches SET is_active = 0 WHERE branch_id = 7;';
  assert.strictEqual((await call(t, '/showtimes/1/seats', undefined, { seed })).body.showtime.branch, null);
  is(await book(t, 1, 101, { seed }), [409, 'BRANCH_INACTIVE', 'សាខានេះមិនបើកសម្រាប់កក់ទេ']);
});

test('two branches on one cinema: the open one is shown, not the switched-off one', async (t) => {
  const seed = SEATS + WITH_STATUS + "UPDATE branches SET status = 'TEMPORARILY_CLOSED', sort_order = -1 WHERE branch_id = 7;" +
    "INSERT INTO branches (branch_id, name, address, cinema_id, is_active, sort_order, status) VALUES (20, 'Second', 'x', 1, 1, 5, 'ACTIVE');";
  const { branch } = (await call(t, '/showtimes/1/seats', undefined, { seed })).body.showtime;
  assert.deepStrictEqual([branch.id, branch.status], [20, 'ACTIVE']);
});

test('temporarily closed: an INACTIVE status stops showtime create with its own code', async (t) => {
  const seed = WITH_STATUS + "UPDATE branches SET status = 'INACTIVE' WHERE branch_id = 7;";
  const r = await call(t, '/showtimes', { movieId: 1, hallId: 11, date: DAY, time: '10:00' }, { seed });
  is(r, [409, 'BRANCH_INACTIVE', 'សាខានេះមិនបើកសម្រាប់កក់ទេ']);
});

test('temporarily closed: an ACTIVE branch still books, creates and edits', async (t) => {
  assert.strictEqual((await book(t, 1, 101, { seed: WITH_STATUS })).status, 200);
  assert.strictEqual((await call(t, '/showtimes', { movieId: 1, hallId: 11, date: DAY, time: '10:00' }, { seed: WITH_STATUS })).status, 200);
  assert.strictEqual((await edit(t, 1, DAY, '10:00', 9, WITH_STATUS)).status, 200);
});

test('temporarily closed: other cinemas are unaffected', async (t) => {
  assert.strictEqual((await book(t, 4, 104, { seed: CLOSE_ONE })).status, 200); // no linked branch
  is(await book(t, 2, 102, { seed: CLOSE_ONE }), [409, 'BRANCH_INACTIVE', 'សាខានេះមិនបើកសម្រាប់កក់ទេ']);
});

test('inactive branch: its showtimes are not listed, so a movie only there drops off the homepage', async (t) => {
  // the homepage reads these two: per-day movie list, and each movie's showtimes
  const day = await call(t, `/showtimes/by-date/${DAY}`);
  assert.deepStrictEqual(day.body.map((m) => [m.id, m.showCount]), [[1, 2]]);
  assert.deepStrictEqual((await call(t, '/movies/1')).body.showtimes.map((s) => s.showtime_id).sort(), [1, 4]);
  assert.deepStrictEqual((await call(t, '/movies/2')).body.showtimes, []);
});

/* ---------------- editing, and the past ---------------- */

const IN_PAST = [400, 'SHOWTIME_IN_PAST', 'មិនអាចកំណត់ការបញ្ចាំងក្នុងពេលកន្លងមកបានទេ'];
const NOW = Date.parse('2030-06-01T12:00:00+07:00');
// showtime 1 is in hall 11 at 19:00; 5 is a second show there at 23:00; 6 has already started
const SEED = `INSERT INTO showtimes VALUES (5, 1, 11, '${DAY}', '23:00', 5, '2D'), (6, 1, 11, '2000-01-01', '19:00', 5, '2D');`;
const edit = (t, id, date, time, basePrice = 9, seed = SEED) =>
  call(t, `/showtimes/${id}`, { date, time, basePrice, screenType: '2D' }, { method: 'PUT', seed });
const row = (id) => db.raw.prepare('SELECT show_date, start_time, base_price FROM showtimes WHERE showtime_id = ?').get(id);
const is = (r, expected) => assert.deepStrictEqual([r.status, r.body.code, r.body.error], expected);

for (const [name, time] of [['to a free time', '10:00'], ['over its own old range', '19:30']]) {
  test(`edit: accepted ${name}`, async (t) => {
    const r = await edit(t, 1, DAY, time);
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.deepStrictEqual(row(1), { show_date: DAY, start_time: time, base_price: 9 });
  });
}

test('edit: moving onto another show is rejected and the row is unchanged', async (t) => {
  const r = await edit(t, 1, DAY, '22:00');
  is(r, [409, 'SHOWTIME_OVERLAP', 'ម៉ោងនេះជាន់គ្នាជាមួយការបញ្ចាំងផ្សេងក្នុងសាលាដដែល']);
  assert.deepStrictEqual(row(1), { show_date: DAY, start_time: '19:00', base_price: 5 });
});

test('edit: a price fix is not blocked by an overlap already in the data', async (t) => {
  const r = await edit(t, 1, DAY, '19:00', 9, `INSERT INTO showtimes VALUES (5, 1, 11, '${DAY}', '19:00', 5, '2D');`);
  assert.strictEqual(r.status, 200, JSON.stringify(r.body));
});

test('past: create in the past is rejected, and the current minute counts as past', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  for (const [date, time] of [['2030-06-01', '12:00'], ['2030-05-31', '23:00']]) {
    is(await call(t, '/showtimes', { movieId: 1, hallId: 11, date, time }), IN_PAST);
    assert.strictEqual(created.length, 0);
  }
});

test('past: create in the future is accepted', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const r = await call(t, '/showtimes', { movieId: 1, hallId: 11, date: '2030-06-01', time: '12:01' });
  assert.deepStrictEqual([r.status, created.length], [200, 1], JSON.stringify(r.body));
});

test('past: editing a future show to a past time is rejected', async (t) => {
  is(await edit(t, 1, '2000-01-01', '10:00'), IN_PAST);
  assert.strictEqual(row(1).show_date, DAY);
});

test('past: a started show cannot be moved, even into the future', async (t) => {
  is(await edit(t, 6, DAY, '10:00'), IN_PAST);
  assert.strictEqual(row(6).show_date, '2000-01-01');
});

test('past: the price of a started show can still be fixed', async (t) => {
  const r = await edit(t, 6, '2000-01-01', '19:00');
  assert.strictEqual(r.status, 200, JSON.stringify(r.body));
  assert.strictEqual(row(6).base_price, 9);
});

/* ---------------- showtimes that people have booked ---------------- */

const booking = (status) => `INSERT INTO bookings (booking_id, showtime_id, status) VALUES (1, 1, '${status}');`;

for (const [name, date, time] of [['date', '2999-01-02', '19:00'], ['time', DAY, '10:00']]) {
  for (const status of ['CONFIRMED', 'PENDING']) {
    test(`booked (${status}): a ${name} change is rejected and the row is unchanged`, async (t) => {
      const r = await edit(t, 1, date, time, 9, booking(status));
      is(r, [409, 'SHOWTIME_HAS_BOOKINGS', 'មិនអាចប្ដូរម៉ោងការបញ្ចាំងដែលមានអ្នកកក់រួចហើយបានទេ']);
      assert.deepStrictEqual(row(1), { show_date: DAY, start_time: '19:00', base_price: 5 });
    });
  }
}

test('booked: a price change is allowed', async (t) => {
  const r = await edit(t, 1, DAY, '19:00', 9, booking('CONFIRMED'));
  assert.strictEqual(r.status, 200, JSON.stringify(r.body));
  assert.strictEqual(row(1).base_price, 9);
});

for (const [name, seed] of [['no booking', ''], ['a cancelled booking', booking('CANCELLED')], ['an expired booking', booking('EXPIRED')]]) {
  test(`booked: with ${name} the date can still be changed`, async (t) => {
    const r = await edit(t, 1, '2999-01-02', '19:00', 9, seed);
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.strictEqual(row(1).show_date, '2999-01-02');
  });
}
