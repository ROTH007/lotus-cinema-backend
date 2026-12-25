// GET /api/dashboard/live over the real POS schema and report helpers (in-memory SQLite). No network, no .env.
const test = require('node:test');
const assert = require('node:assert');
const express = require('express');

process.env.JWT_SECRET ||= 'test-only-secret';
let db;
let queries = 0;
const counted = () => new Proxy(db, { get: (t, k) => (k === 'prepare' ? (sql) => { queries++; return t.prepare(sql); } : t[k]) });
require.cache[require.resolve('../db')] = { exports: { getDb: () => (db ? counted() : null), USE_POSTGRES: false, USE_ORACLE: false }, loaded: true };
const { sign } = require('../config/auth');
const { endOfShopDay } = require('../utils/shopTime');
const { buildReport } = require('../pos/report');
const { freshDb } = require('./posTestKit');
const hrSchema = require('../hr/schema');
const shiftSchema = require('../hr/shiftSchema');
const attSchema = require('../hr/attendanceSchema');
const createLiveRouter = require('./live');
const { runtimeMinutes, screeningState } = require('./live');

const A = 1, MGR1 = 4, HEAD = 5, SUPER = 6, CUST = 7, TICKET = 9, MGR2 = 10;
const NOW = Date.parse('2030-06-02T03:00:00Z'); // 10:00 on 2 June in Phnom Penh
const DAY = '2030-06-02', REASON = 'Customer returned the popcorn, it was cold';

let seq = 0;
const raw = () => db.raw;
function sale(cinema, total, day = DAY, cashier = cinema === 1 ? 1 : 3) {
  const k = ++seq;
  const id = Number(raw().prepare(`INSERT INTO pos_sales (receipt_no, cinema_id, cashier_id, client_txn_id, request_hash, sale_day, currency, total_cents, payment_method, tendered_cents, change_cents, status, created_at)
    VALUES (?,?,?,?,?,?,'USD',?,'CASH',?,0,'PAID',?)`).run(`RAW-${k}`, cinema, cashier, `raw-${k}`, 'h', day, total, total, `${day}T03:00:00.000Z`).lastInsertRowid);
  raw().prepare('INSERT INTO pos_sale_items (sale_id, item_id, name_snapshot, unit_cents, quantity, line_cents) VALUES (?,?,?,?,?,?)').run(id, 1, 'Popcorn', total, 1, total);
  return id;
}
function refund(saleId, voidDay) {
  const s = raw().prepare('SELECT * FROM pos_sales WHERE sale_id = ?').get(saleId);
  const created = `${voidDay}T01:00:00.000Z`, decided = `${voidDay}T02:00:00.000Z`, paid = `${voidDay}T05:00:00.000Z`;
  const rid = Number(raw().prepare("INSERT INTO pos_void_requests (sale_id, cinema_id, requested_by, reason, status, created_at) VALUES (?,?,?,?,'PENDING',?)").run(saleId, s.cinema_id, s.cashier_id, REASON, created).lastInsertRowid);
  raw().prepare("UPDATE pos_void_requests SET status='APPROVED', decided_by=?, decided_at=?, approval_expires_at=? WHERE request_id=?").run(HEAD, decided, endOfShopDay(new Date(decided)), rid);
  raw().prepare(`INSERT INTO pos_voids (void_receipt_no, sale_id, request_id, cinema_id, refund_cents, currency, reason, requested_by, requested_at, approved_by, approved_at, refunded_by, refunded_at, void_day)
    VALUES (?,?,?,?,?,'USD',?,?,?,?,?,?,?,?)`).run(`RAWV-${++seq}`, saleId, rid, s.cinema_id, s.total_cents, REASON, s.cashier_id, created, HEAD, decided, s.cashier_id, paid, voidDay);
}
function waitingRequest(saleId) {
  const s = raw().prepare('SELECT * FROM pos_sales WHERE sale_id = ?').get(saleId);
  raw().prepare("INSERT INTO pos_void_requests (sale_id, cinema_id, requested_by, reason, status, created_at) VALUES (?,?,?,?,'PENDING',?)").run(saleId, s.cinema_id, s.cashier_id, REASON, `${DAY}T01:00:00.000Z`);
}
function booking({ id, cinema, total, status = 'CONFIRMED', pay = 'PAID', at, st = cinema === 1 ? 1 : 4 }) {
  raw().prepare('INSERT INTO bookings (booking_id, booking_ref, user_id, showtime_id, total_price, status, created_at) VALUES (?,?,?,?,?,?,?)').run(id, `LC-SECRET-${id}`, 7, st, total, status, at);
  if (pay) raw().prepare('INSERT INTO payments (booking_id, method, txn_ref, amount, payment_status) VALUES (?,?,?,?,?)').run(id, 'KHQR', `tx-${id}`, total, pay);
}

function seed() {
  raw().exec(`
    CREATE TABLE movies (movie_id INTEGER PRIMARY KEY, title TEXT, title_km TEXT, runtime TEXT);
    CREATE TABLE halls (hall_id INTEGER PRIMARY KEY, hall_name TEXT, cinema_id INTEGER);
    CREATE TABLE showtimes (showtime_id INTEGER PRIMARY KEY, movie_id INTEGER, hall_id INTEGER, show_date TEXT, start_time TEXT, base_price REAL, screen_type TEXT DEFAULT '2D');
    CREATE TABLE show_seats (show_seat_id INTEGER PRIMARY KEY AUTOINCREMENT, showtime_id INTEGER, seat_id INTEGER, status TEXT DEFAULT 'AVAILABLE', price REAL);
    CREATE TABLE bookings (booking_id INTEGER PRIMARY KEY, booking_ref TEXT, user_id INTEGER, showtime_id INTEGER, total_price REAL, status TEXT, created_at TEXT);
    CREATE TABLE payments (payment_id INTEGER PRIMARY KEY AUTOINCREMENT, booking_id INTEGER, method TEXT, txn_ref TEXT, amount REAL, payment_status TEXT, expires_at TEXT, paid_at TEXT);
    INSERT INTO movies VALUES (1,'Alpha','អាល់ហ្វា','2h 0m'),(2,'Beta',NULL,'95 min'),(3,'Gamma',NULL,NULL);
    INSERT INTO halls VALUES (1,'Hall 1',1),(2,'Hall 2',2);
    INSERT INTO showtimes (showtime_id, movie_id, hall_id, show_date, start_time, base_price) VALUES
      (1,1,1,'${DAY}','08:00',6),(2,2,1,'${DAY}','09:00',6),(3,3,1,'${DAY}','18:00',6),(4,1,2,'${DAY}','14:00',6),(5,1,1,'2030-06-01','12:00',6);`);
  const seats = (st, total, sold) => { for (let i = 0; i < total; i++) raw().prepare('INSERT INTO show_seats (showtime_id, seat_id, status, price) VALUES (?,?,?,6)').run(st, i, i < sold ? 'BOOKED' : 'AVAILABLE'); };
  seats(1, 10, 8); seats(2, 10, 3); seats(3, 10, 0); seats(4, 10, 5); seats(5, 10, 10);
  // online: only CONFIRMED + a PAID payment, created inside the Phnom Penh day [2030-06-01 17:00:00, 2030-06-02 17:00:00) UTC, counts as revenue
  booking({ id: 1, cinema: 1, total: 12, at: '2030-06-02 02:00:00' });
  booking({ id: 2, cinema: 2, total: 20, at: '2030-06-01 17:00:00' }); // 00:00:00 Phnom Penh: the first second of the day
  booking({ id: 3, cinema: 1, total: 50, at: '2030-06-01 16:59:59' }); // 23:59:59 the day before: not today
  booking({ id: 4, cinema: 1, total: 7, pay: 'PENDING', at: '2030-06-02 02:30:00' }); // confirmed but its payment is not PAID: not revenue
  booking({ id: 5, cinema: 1, total: 9, status: 'PENDING', pay: 'PENDING', at: '2030-06-02 03:00:00' }); // waiting for payment
  booking({ id: 6, cinema: 2, total: 4.5, status: 'PENDING', pay: 'PENDING', at: '2030-06-02 03:00:00' });
  booking({ id: 7, cinema: 1, total: 30, status: 'CANCELLED', at: '2030-06-02 03:00:00' }); // cancelled: not revenue
  booking({ id: 8, cinema: 1, total: 6, at: '2030-06-02 16:59:59' }); // 23:59:59 Phnom Penh: the last second of today
  booking({ id: 9, cinema: 2, total: 99, at: '2030-06-02 17:00:00' }); // 00:00:00 tomorrow
  // POS
  sale(1, 1000); const s2 = sale(1, 600); sale(2, 4000); refund(s2, DAY);
  waitingRequest(sale(1, 250));
}

async function setup(t, { warnings = [{ code: 'KIOSK_OFFLINE', severity: 'warn' }], kiosks, partTimeoutMs = 4000, noSeed = false, hrTables = true } = {}) {
  db = freshDb();
  // HR-5a: the `staff` part reads the HR tables; with them present and empty it is a real zero, without them it is unavailable (tested below)
  if (hrTables) db.raw.exec(hrSchema.tables('INTEGER PRIMARY KEY AUTOINCREMENT') + hrSchema.SQLITE_TRIGGERS + shiftSchema.tables('INTEGER PRIMARY KEY AUTOINCREMENT') + shiftSchema.SQLITE_TRIGGERS + attSchema.tables('INTEGER PRIMARY KEY AUTOINCREMENT') + attSchema.SQLITE_TRIGGERS);
  if (!noSeed) seed();
  const clock = { t: NOW };
  const devices = [{ id: 1, cinemaId: 1, state: 'ONLINE' }, { id: 2, cinemaId: 2, state: 'OFFLINE' }, { id: 3, cinemaId: 1, state: 'UNKNOWN' }];
  const tillList = [{ cinemaId: 1, activity: 'ACTIVE' }, { cinemaId: 1, activity: 'IDLE' }, { cinemaId: 2, activity: 'QUIET' }];
  const app = express();
  app.set('trust proxy', 1);
  app.use('/api/dashboard', createLiveRouter({
    now: () => clock.t, partTimeoutMs,
    systemWarnings: typeof warnings === 'function' ? warnings : async () => warnings,
    liveParts: async () => ({ kiosks: kiosks === null ? null : { devices }, tills: (c) => tillList.filter((x) => c === null || x.cinemaId === c) }),
  }));
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const get = async (who) => {
    const r = await fetch(`${base}/api/dashboard/live`, { headers: who ? { Authorization: `Bearer ${sign(raw().prepare('SELECT * FROM users WHERE user_id = ?').get(who))}` } : {} });
    return { status: r.status, body: await r.json().catch(() => null) };
  };
  return { get, clock, next: () => { clock.t += 20_000; } };
}

test('online revenue is CONFIRMED and PAID bookings inside the Phnom Penh day; pending payments are separate; POS is separate again and never added', async (t) => {
  const s = await setup(t);
  const o = (await s.get(SUPER)).body;
  assert.deepStrictEqual([o.day, o.timeZone], [DAY, 'Asia/Phnom_Penh']);
  assert.deepStrictEqual([o.online.paidCount, o.online.paidCents], [3, 3800], 'b1 $12 + b2 $20 (first second of the day) + b8 $6 (last second); not b3 (23:59:59 before), not b4 (payment not PAID), not b7 (cancelled), not b9 (tomorrow)');
  assert.deepStrictEqual([o.online.pendingPayment.count, o.online.pendingPayment.cents], [2, 1350], 'waiting for payment: shown apart and not in the paid figure');
  assert.deepStrictEqual([o.pos.salesCount, o.pos.grossCents, o.pos.refundCount, o.pos.refundCents, o.pos.netCents], [3 + 1, 5850, 1, 600, 5250]);
  assert.deepStrictEqual(Object.keys(o).sort(), ['branches', 'day', 'generatedAt', 'online', 'operations', 'pos', 'scope', 'screenings', 'staff', 'system', 'timeZone', 'unavailable']);
  assert.ok(!/combined|grandTotal|totalRevenue/i.test(JSON.stringify(o)), 'no figure adds POS and online together');
  const rep = await buildReport(db, { from: DAY, to: DAY });
  assert.deepStrictEqual([o.pos.grossCents, o.pos.refundCents, o.pos.netCents], [rep.grossCents, rep.voidCents, rep.netCents], 'POS is the same buildReport as the Daily close');
  assert.deepStrictEqual(o.pos.waiting, { voidRequests: 1, approvedNotRefunded: 0 });
});

test('screenings today: upcoming, started and ended by the Phnom Penh clock and the runtime; seats sold and occupancy; other days left out', async (t) => {
  const s = await setup(t);
  const sc = (await s.get(SUPER)).body.screenings;
  assert.deepStrictEqual(sc.list.map((x) => [x.startTime, x.title, x.state, x.sold, x.total, x.occupancyPct]), [
    ['08:00', 'Alpha', 'ENDED', 8, 10, 80], // 2h runtime, ended at 10:00 and it is 10:00
    ['09:00', 'Beta', 'STARTED', 3, 10, 30], // 95 minutes, ends 10:35
    ['14:00', 'Alpha', 'UPCOMING', 5, 10, 50],
    ['18:00', 'Gamma', 'UPCOMING', 0, 10, 0],
  ]);
  assert.deepStrictEqual([sc.upcoming, sc.started, sc.ended, sc.truncated], [2, 1, 1, false]);
  s.clock.t = Date.parse('2030-06-02T16:30:00Z'); // 23:30 in Phnom Penh: "today" is still 2 June
  assert.strictEqual((await s.get(SUPER)).body.day, DAY);
  s.clock.t = Date.parse('2030-06-02T17:00:01Z'); // just past midnight: 3 June, which has no screenings (not yesterday's)
  const next = (await s.get(SUPER)).body;
  assert.deepStrictEqual([next.day, next.screenings.list.length, next.online.paidCents], ['2030-06-03', 0, 9900], 'a new day: yesterday\'s paid bookings are gone; b9 ($99, created at 00:00:00 on 3 June) is its first');
  assert.strictEqual(next.online.pendingPayment.count, 2, 'bookings still waiting for payment are still waiting');
});

test('a branch manager gets only their cinema in EVERY part, and a cached answer is never another cinema\'s; head manager and Superadmin see all', async (t) => {
  const s = await setup(t);
  const m1 = (await s.get(MGR1)).body, m2 = (await s.get(MGR2)).body, head = (await s.get(HEAD)).body, su = (await s.get(SUPER)).body;
  assert.deepStrictEqual([m1.scope.allCinemas, m1.online.paidCents, m1.online.paidCount, m1.online.pendingPayment.cents, m1.pos.grossCents, m1.pos.netCents], [false, 1800, 2, 900, 1850, 1250]);
  assert.deepStrictEqual(m1.screenings.list.map((x) => x.cinemaId), [1, 1, 1], 'cinema 1 screenings only');
  assert.deepStrictEqual(m1.branches.map((b) => [b.cinemaId, b.name, b.posNetCents, b.onlinePaidCents]), [[1, 'Aeon Mall', 1250, 1800]]);
  assert.deepStrictEqual([m1.operations.kiosks.online, m1.operations.kiosks.offline, m1.operations.kiosks.unknown, m1.operations.tills.active, m1.operations.tills.idle, m1.operations.tills.quiet], [1, 0, 1, 1, 1, 0], 'cinema 1 kiosks and tills only');
  assert.deepStrictEqual([m1.pos.waiting.voidRequests, 'system' in m1, m1.operations.closureRequestsWaiting], [1, false, undefined], 'no system part and no Superadmin closure count for a manager');
  assert.deepStrictEqual([m2.online.paidCents, m2.pos.netCents, m2.screenings.list.length, m2.pos.waiting.voidRequests, m2.operations.kiosks.offline], [2000, 4000, 1, 0, 1], 'asked at the same instant: cinema 2\'s own answer, not cinema 1\'s cached one');
  assert.deepStrictEqual(m2.branches.map((b) => b.name), ['Chip Mong']);
  for (const x of [head, su]) {
    assert.deepStrictEqual([x.scope.allCinemas, x.online.paidCents, x.screenings.list.length, x.branches.length], [true, 3800, 4, 2]);
    assert.deepStrictEqual(x.branches.map((b) => [b.name, b.posNetCents, b.onlinePaidCents]), [['Aeon Mall', 1250, 1800], ['Chip Mong', 4000, 2000]], 'each branch: its POS net and its online figure side by side');
  }
  assert.ok(!('system' in head) && 'system' in su, 'system only for the Superadmin');
  // moved to another cinema, demoted, suspended: applies at once even inside the cache window
  raw().prepare('UPDATE users SET cinema_id = 2 WHERE user_id = ?').run(MGR1);
  assert.strictEqual((await s.get(MGR1)).body.online.paidCents, 2000, 'moved: the new cinema\'s answer at once');
  raw().prepare('UPDATE users SET cinema_id = 1 WHERE user_id = ?').run(MGR1);
  raw().prepare("UPDATE users SET role = 'CUSTOMER' WHERE user_id = ?").run(MGR1);
  assert.strictEqual((await s.get(MGR1)).status, 403);
  raw().prepare("UPDATE users SET role = 'MANAGER', status = 'SUSPENDED', token_version = token_version + 1 WHERE user_id = ?").run(MGR1);
  assert.ok([401, 403].includes((await s.get(MGR1)).status), 'a suspended account gets nothing, cached or not');
});

test('cashiers, ticket staff, customers and signed-out visitors are refused', async (t) => {
  const s = await setup(t);
  for (const who of [A, TICKET, CUST]) assert.strictEqual((await s.get(who)).status, 403, `user ${who}`);
  assert.strictEqual((await s.get(null)).status, 401);
});

test('a part that cannot be read is null and named, never a zero; the other parts still answer; a hung part times out', async (t) => {
  const s = await setup(t, { kiosks: null });
  raw().exec('DROP TABLE payments');
  const r = (await s.get(MGR1)).body;
  assert.strictEqual(r.online, null, 'no payments table: online is unavailable, not $0');
  assert.strictEqual(r.operations.kiosks, null, 'kiosk data unavailable: not zero kiosks');
  assert.ok(r.unavailable.includes('online') && r.pos && r.pos.grossCents === 1850 && r.screenings.list.length === 3, 'the rest is intact');
  assert.strictEqual(r.branches[0].onlinePaidCents, null, 'the branch row says unknown too');
  const slow = await setup(t, { warnings: () => new Promise(() => {}), partTimeoutMs: 150 });
  const t0 = Date.now();
  const sl = (await slow.get(SUPER)).body;
  assert.ok(Date.now() - t0 < 2500, 'a hung part does not hang the dashboard');
  assert.deepStrictEqual([sl.system, sl.unavailable.includes('system'), sl.pos.netCents], [null, true, 5250]);
  const noHr = await setup(t, { hrTables: false });
  const nh = (await noHr.get(SUPER)).body;
  assert.deepStrictEqual([nh.staff, nh.unavailable.includes('staff'), nh.pos.grossCents], [null, true, 1850 + 4000], 'no HR tables: staff is unavailable, not "0 on duty"; the rest answers');
  const none = await setup(t, { noSeed: true }); // an empty but working day is a real zero, and says nothing is unavailable
  raw().exec('CREATE TABLE movies (movie_id INTEGER PRIMARY KEY, title TEXT, title_km TEXT, runtime TEXT); CREATE TABLE halls (hall_id INTEGER PRIMARY KEY, hall_name TEXT, cinema_id INTEGER); CREATE TABLE showtimes (showtime_id INTEGER PRIMARY KEY, movie_id INTEGER, hall_id INTEGER, show_date TEXT, start_time TEXT, base_price REAL, screen_type TEXT); CREATE TABLE show_seats (show_seat_id INTEGER PRIMARY KEY, showtime_id INTEGER, seat_id INTEGER, status TEXT, price REAL); CREATE TABLE bookings (booking_id INTEGER PRIMARY KEY, booking_ref TEXT, user_id INTEGER, showtime_id INTEGER, total_price REAL, status TEXT, created_at TEXT); CREATE TABLE payments (payment_id INTEGER PRIMARY KEY, booking_id INTEGER, method TEXT, txn_ref TEXT, amount REAL, payment_status TEXT, expires_at TEXT, paid_at TEXT); CREATE TABLE branch_closure_requests (request_id INTEGER PRIMARY KEY, status TEXT);');
  const z = (await none.get(SUPER)).body;
  assert.deepStrictEqual([z.unavailable, z.online.paidCents, z.pos.netCents, z.screenings.list.length], [[], 0, 0, 0]);
});

test('system part: Superadmin only, from the warnings; a critical warning wins over attention', async (t) => {
  const s = await setup(t, { warnings: [{ severity: 'info' }] });
  assert.deepStrictEqual((await s.get(SUPER)).body.system, { level: 'ok', warnings: 0 });
  const c = await setup(t, { warnings: [{ severity: 'warn' }, { severity: 'critical' }, { severity: 'info' }] });
  assert.deepStrictEqual((await c.get(SUPER)).body.system, { level: 'critical', warnings: 2 });
});

test('the dashboard cannot cause many queries: bounded on a miss, only the account check inside 15 s; rate limited per user', async (t) => {
  const s = await setup(t);
  const q = async (who) => { s.next(); queries = 0; await s.get(who); return queries; };
  const miss = { manager: await q(MGR1), head: await q(HEAD), super: await q(SUPER) };
  assert.ok(miss.manager <= 20 && miss.super <= 22, JSON.stringify(miss)); // the report helper alone runs about ten grouped queries
  queries = 0; await s.get(SUPER);
  assert.strictEqual(queries, 1, 'inside the cache window: only the sign-in/account check');
  let last;
  for (let i = 0; i < 31; i++) last = await s.get(HEAD);
  assert.strictEqual(last.status, 429);
});

test('the answer has counts, amounts, titles and branch names only: no booking reference, customer, e-mail, reason or username', async (t) => {
  const s = await setup(t);
  const text = JSON.stringify([(await s.get(SUPER)).body, (await s.get(MGR1)).body]);
  assert.ok(!/LC-SECRET|tx-|cust|boss|mgr1|cashA|Customer returned|reason|@|password|token|stack/i.test(text), text.slice(0, 300));
});

test('runtime and screening state helpers read the formats in use and fall back safely', () => {
  assert.deepStrictEqual(['2h 15m', '2 h 15 min', '135 min', '135', '1h', '95m', null, 'unknown', ''].map(runtimeMinutes), [135, 135, 135, 135, 60, 95, null, null, null]);
  assert.deepStrictEqual([screeningState(600, '2h', 599), screeningState(600, '2h', 600), screeningState(600, '2h', 719), screeningState(600, '2h', 720)], ['UPCOMING', 'STARTED', 'STARTED', 'ENDED']);
  assert.strictEqual(screeningState(600, null, 1400), 'STARTED', 'unknown runtime: never claims it ended');
  assert.strictEqual(screeningState(null, '2h', 700), 'UPCOMING');
});
