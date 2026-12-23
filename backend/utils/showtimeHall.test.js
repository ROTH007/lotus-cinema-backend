// The real branch and showtime routes against an in-memory SQLite database. No network, no .env.
const test = require('node:test');
const assert = require('node:assert');
const Database = require('better-sqlite3');
const express = require('express');

process.env.JWT_SECRET ||= 'test-only-secret';
let db;
let created; // calls to createShowtime
require.cache[require.resolve('../db')] = {
  exports: { getDb: () => db, createShowtime: async (...a) => created.push(a) && 99 },
};

const { sign } = require('../config/auth');
const showtimes = require('../routes/showtimes');
const branches = require('../routes/branches');

function testDb() {
  const raw = new Database(':memory:');
  raw.exec(`CREATE TABLE movies (movie_id INTEGER PRIMARY KEY, runtime TEXT);
    CREATE TABLE showtimes (showtime_id INTEGER PRIMARY KEY, movie_id INTEGER, hall_id INTEGER, show_date TEXT, start_time TEXT);
    CREATE TABLE users (user_id INTEGER PRIMARY KEY, role TEXT, cinema_id INTEGER, status TEXT NOT NULL DEFAULT 'ACTIVE', token_version INTEGER NOT NULL DEFAULT 0, must_change_password INTEGER NOT NULL DEFAULT 0, password_expires_at TEXT, password_changed_at TEXT, status_reason TEXT, status_changed_at TEXT, status_changed_by INTEGER);
    INSERT INTO users (user_id, role) VALUES (1, 'MANAGER');
    CREATE TABLE cinemas (cinema_id INTEGER PRIMARY KEY, name TEXT);
    CREATE TABLE halls (hall_id INTEGER PRIMARY KEY, cinema_id INTEGER, hall_name TEXT, hall_type TEXT, floor INTEGER, capacity INTEGER);
    CREATE TABLE branches (branch_id INTEGER PRIMARY KEY, name TEXT, name_km TEXT, address TEXT, address_km TEXT, phone TEXT,
      hours TEXT, hours_km TEXT, image_url TEXT, map_url TEXT, cinema_id INTEGER, is_active INTEGER, sort_order INTEGER, created_at TEXT);
    INSERT INTO cinemas VALUES (1, 'One'), (2, 'Two');
    INSERT INTO halls VALUES (11, 1, 'A', 'STANDARD', 1, 10), (22, 2, 'B', 'STANDARD', 1, 10);
    INSERT INTO branches (branch_id, name, address, cinema_id, is_active, sort_order) VALUES
      (7, 'Branch One', 'x', 1, 1, 0), (8, 'Closed', 'x', 2, 0, 1), (9, 'Unlinked', 'x', NULL, 1, 2);`);
  return { prepare: (sql) => raw.prepare(sql) };
}

async function call(t, path, body) {
  db = testDb();
  created = [];
  const app = express();
  app.use(express.json());
  app.use('/showtimes', showtimes);
  app.use('/branches', branches);
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  t.after(() => server.close());
  const res = await fetch(`http://127.0.0.1:${server.address().port}${path}`, {
    method: body ? 'POST' : 'GET',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${sign({ user_id: 1, username: 'm', role: 'MANAGER' })}` },
    body: body && JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

const showtime = { movieId: 1, hallId: 11, date: '2999-01-01', time: '19:00' };

test('manager form data: halls carry cinema_id and branches carry cinemaId', async (t) => {
  const halls = await call(t, '/showtimes/meta/halls');
  assert.deepStrictEqual(halls.body.map((h) => [h.hall_id, h.cinema_id]), [[11, 1], [22, 2]]);
  const list = await call(t, '/branches');
  assert.deepStrictEqual(list.body.branches.map((b) => [b.id, b.cinemaId]), [[7, 1], [9, null]]);
});

for (const [name, extra] of [['its branch', { branchId: 7 }], ['its cinema', { cinemaId: 1 }], ['neither', {}]]) {
  test(`create showtime: a matching hall is accepted with ${name}`, async (t) => {
    const r = await call(t, '/showtimes', { ...showtime, ...extra });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.strictEqual(created.length, 1);
  });
}

for (const [name, extra] of [
  ['another cinema\'s hall', { branchId: 7, hallId: 22 }],
  ['a cinema that is not the hall\'s', { cinemaId: 2 }],
  ['an inactive branch', { branchId: 8, hallId: 22 }],
  ['a branch with no cinema', { branchId: 9 }],
  ['a branch that does not exist', { branchId: 100 }],
  ['a hall that does not exist', { branchId: 7, hallId: 100 }],
]) {
  test(`create showtime: rejects ${name}`, async (t) => {
    const r = await call(t, '/showtimes', { ...showtime, ...extra });
    assert.deepStrictEqual([r.status, /សាល/.test(r.body.error), created.length], [400, true, 0]);
  });
}
