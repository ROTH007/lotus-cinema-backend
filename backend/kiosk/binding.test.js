// Kiosk branch binding on the real routes: in-memory SQLite, generated keys. No network, no .env.
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const Database = require('better-sqlite3');
const express = require('express');

process.env.JWT_SECRET ||= 'test-only-secret';
process.env.KIOSK_TOKEN_PEPPER = 'test-pepper';
let db;
require.cache[require.resolve('../db')] = { exports: { getDb: () => db, createShowtime() {} } };

const K = require('./crypto');
const { tables } = require('./schema');
const { sign, signKioskStaff } = require('../config/auth');

const NOW = Date.parse('2030-06-01T12:00:00+07:00'); // the show is at 13:00, so scanning is open
const keys = () =>
  crypto.generateKeyPairSync('ed25519', { publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
const KEY = keys();
const TICKET = K.newToken(); // cinema 1
const OTHER = K.newToken(); // cinema 2

function testDb() {
  const raw = new Database(':memory:');
  raw.pragma('foreign_keys = OFF');
  raw.exec(`CREATE TABLE users (user_id INTEGER PRIMARY KEY, username TEXT, role TEXT, cinema_id INTEGER, status TEXT NOT NULL DEFAULT 'ACTIVE', token_version INTEGER NOT NULL DEFAULT 0, must_change_password INTEGER NOT NULL DEFAULT 0, password_expires_at TEXT, password_changed_at TEXT, status_reason TEXT, status_changed_at TEXT, status_changed_by INTEGER);
    CREATE TABLE cinemas (cinema_id INTEGER PRIMARY KEY, name TEXT);
    CREATE TABLE halls (hall_id INTEGER PRIMARY KEY, cinema_id INTEGER, hall_name TEXT);
    CREATE TABLE movies (movie_id INTEGER PRIMARY KEY, title TEXT, title_km TEXT, poster_url TEXT, runtime TEXT);
    CREATE TABLE showtimes (showtime_id INTEGER PRIMARY KEY, movie_id INTEGER, hall_id INTEGER, show_date TEXT, start_time TEXT);
    CREATE TABLE seats (seat_id INTEGER PRIMARY KEY, seat_row TEXT, seat_col INTEGER);
    CREATE TABLE show_seats (show_seat_id INTEGER PRIMARY KEY, seat_id INTEGER);
    CREATE TABLE bookings (booking_id INTEGER PRIMARY KEY, booking_ref TEXT, user_id INTEGER, showtime_id INTEGER, status TEXT, total_price REAL);
    CREATE TABLE booking_seats (booking_id INTEGER, show_seat_id INTEGER);
    CREATE TABLE payments (payment_id INTEGER PRIMARY KEY, booking_id INTEGER, method TEXT, amount REAL, khqr_string TEXT, payment_status TEXT);
    CREATE TABLE branches (branch_id INTEGER PRIMARY KEY, name TEXT, name_km TEXT, address TEXT, address_km TEXT, map_url TEXT,
      cinema_id INTEGER, is_active INTEGER, sort_order INTEGER);
    ${tables('INTEGER PRIMARY KEY AUTOINCREMENT')}
    INSERT INTO users (user_id, username, role, cinema_id) VALUES (1, 'boss', 'MANAGER', NULL), (2, 'cust', 'CUSTOMER', NULL),
      (4, 'branch1', 'MANAGER', 1), (5, 'branch2', 'MANAGER', 2), (6, 'staff', 'TICKET_STAFF', NULL);
    INSERT INTO cinemas VALUES (1, 'One'), (2, 'Two');
    INSERT INTO halls VALUES (1, 1, 'A'), (2, 2, 'B');
    INSERT INTO movies VALUES (1, 'M', 'M', NULL, '2h');
    INSERT INTO showtimes VALUES (1, 1, 1, '2030-06-01', '13:00'), (2, 1, 2, '2030-06-01', '13:00');
    INSERT INTO bookings VALUES (1, 'REF1', 2, 1, 'CONFIRMED', 5), (2, 'REF2', 2, 2, 'CONFIRMED', 5);
    INSERT INTO payments VALUES (1, 1, 'KHQR', 5, 'q', 'PAID'), (2, 2, 'KHQR', 5, 'q', 'PAID');
    INSERT INTO branches (branch_id, name, address, cinema_id, is_active, sort_order) VALUES (1, 'B1', 'x', 1, 1, 0), (2, 'B2', 'x', 2, 1, 1);`);
  const pv = raw.prepare(
    `INSERT INTO payment_verifications (verification_id, booking_id, payment_id, result, checked_at, checked_for, is_binding)
     VALUES (?, ?, ?, 'VERIFIED', '2030-06-01T00:00:00Z', 'ISSUE', 1)`
  );
  const ticket = raw.prepare(
    `INSERT INTO kiosk_tickets (booking_id, verification_id, token_hash, expires_at, expiry_basis, created_at)
     VALUES (?, ?, ?, '2030-06-01T09:00:00.000Z', 'RUNTIME', '2030-06-01T00:00:00Z')`
  );
  for (const [id, token] of [[1, TICKET], [2, OTHER]]) {
    pv.run(id, id, id);
    ticket.run(id, id, K.hmac('test-pepper', token));
  }
  const device = raw.prepare(
    `INSERT INTO kiosk_devices (device_id, label, status, cinema_id, public_key, created_by, created_at) VALUES (?, ?, ?, ?, ?, 1, 'x')`
  );
  device.run(1, 'front', 'ACTIVE', 1, KEY.publicKey);
  device.run(2, 'waiting', 'NEEDS_BRANCH', null, KEY.publicKey);
  device.run(3, 'gone', 'REVOKED', 1, KEY.publicKey);
  device.run(4, 'other', 'ACTIVE', 2, KEY.publicKey);
  return {
    raw,
    prepare: (sql) => raw.prepare(sql),
    transaction: (fn) => async () => fn(),
  };
}

// A fresh router each time, so rate limits and counts start empty.
async function setup(t) {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  db = testDb();
  delete require.cache[require.resolve('./routes')];
  const app = express();
  app.use(express.json(), require('./routes'));
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  t.after(() => server.close());
  const url = `http://127.0.0.1:${server.address().port}`;
  let counter = 0;
  const send = async (method, path, headers, body) => {
    const res = await fetch(url + path, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: body && JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  };
  // a request as the agent sends it
  const kiosk = (path, body, { device = 1, key = KEY.privateKey, staff = signKioskStaff(), count, extra = {} } = {}) => {
    const signed = { deviceId: device, counter: count ?? ++counter, ts: new Date().toISOString(), method: 'POST', path, body };
    return send('POST', path, {
      'X-Kiosk-Device': String(device),
      'X-Kiosk-Counter': String(signed.counter),
      'X-Kiosk-Ts': signed.ts,
      'X-Kiosk-Signature': crypto.sign(null, Buffer.from(K.signingText(signed)), key).toString('base64url'),
      ...(staff ? { Authorization: `Bearer ${staff}` } : {}),
      ...extra,
    }, body);
  };
  const as = (userId, role) => (method, path, body) =>
    send(method, path, { Authorization: `Bearer ${sign({ user_id: userId, username: 'u', role })}` }, body);
  return { send, kiosk, manager: as(1, 'MANAGER'), customer: as(2, 'CUSTOMER'), branch1: as(4, 'MANAGER'), branch2: as(5, 'MANAGER'), staffUser: as(6, 'TICKET_STAFF') };
}

const row = (sql) => db.raw.prepare(sql).get();
const device = (id) => row(`SELECT * FROM kiosk_devices WHERE device_id = ${id}`);
const printStatus = (id) => row(`SELECT print_status FROM kiosk_tickets WHERE booking_id = ${id}`).print_status;
const events = (action) => row(`SELECT COUNT(*) AS n FROM audit_log WHERE action = '${action}'`).n;
const verify = (s, token, options) => s.kiosk('/api/kiosk/verify', { token }, options);
const start = (s, token, options = {}) => s.kiosk('/api/kiosk/print-start', { token }, { extra: { 'Idempotency-Key': 'k1' }, ...options });

test('binding: a ticket of the kiosk\'s own cinema is accepted', async (t) => {
  const s = await setup(t);
  const r = await verify(s, TICKET);
  assert.deepStrictEqual([r.status, r.body.result, r.body.ticket.reference], [200, 'VALID', 'REF1']);
});

test('binding: another cinema\'s ticket is refused, with no details and nothing changed', async (t) => {
  const s = await setup(t);
  for (const r of [await verify(s, OTHER), await start(s, OTHER)]) {
    assert.deepStrictEqual([r.status, r.body.code, r.body.ticket], [403, 'WRONG_CINEMA', undefined]);
    assert.ok(!JSON.stringify(r.body).includes('REF2'));
  }
  assert.strictEqual(printStatus(2), 'ISSUED');
  assert.strictEqual(events('WRONG_CINEMA'), 2);
});

test('binding: a kiosk waiting for a cinema, or active without one, can do nothing', async (t) => {
  const s = await setup(t);
  assert.strictEqual((await verify(s, TICKET, { device: 2 })).body.code, 'DEVICE_NEEDS_BRANCH');
  db.raw.exec("UPDATE kiosk_devices SET cinema_id = NULL WHERE device_id = 1");
  const r = await start(s, TICKET);
  assert.deepStrictEqual([r.status, r.body.code, printStatus(1)], [403, 'DEVICE_NEEDS_BRANCH', 'ISSUED']);
});

test('inactive branch: a ticket already sold can still be printed, and stays paid', async (t) => {
  const s = await setup(t);
  db.raw.exec('UPDATE branches SET is_active = 0 WHERE cinema_id = 1');
  const r = await start(s, TICKET);
  assert.strictEqual(r.status, 200, JSON.stringify(r.body));
  const done = await s.kiosk('/api/kiosk/print-result', { printSessionId: r.body.printSessionId, outcome: 'UNKNOWN' }, { extra: { 'Idempotency-Key': 'k2' } });
  assert.deepStrictEqual([done.status, printStatus(1)], [200, 'UNCERTAIN']);
  assert.deepStrictEqual(row('SELECT status FROM bookings WHERE booking_id = 1'), { status: 'CONFIRMED' });
});

test('temporarily closed branch: a ticket already sold still verifies and prints', async (t) => {
  const s = await setup(t);
  db.raw.exec("ALTER TABLE branches ADD COLUMN status TEXT NOT NULL DEFAULT 'ACTIVE'; UPDATE branches SET status = 'TEMPORARILY_CLOSED' WHERE cinema_id = 1");
  assert.strictEqual((await verify(s, TICKET)).body.result, 'VALID');
  const r = await start(s, TICKET);
  assert.strictEqual(r.status, 200, JSON.stringify(r.body));
});

test('branch manager: sees and acts on their own cinema\'s kiosks only; another cinema, an unassigned or unknown kiosk is 403', async (t) => {
  const s = await setup(t);
  const list = await s.branch1('GET', '/api/manager/kiosks');
  assert.deepStrictEqual(list.body.map((d) => d.label), ['front', 'gone']); // not 'waiting' (no cinema) and not 'other'
  assert.deepStrictEqual((await s.branch2('GET', '/api/manager/kiosks')).body.map((d) => d.label), ['other']);
  assert.strictEqual((await s.manager('GET', '/api/manager/kiosks')).body.length, 4); // head manager unchanged
  for (const id of [4, 2, 99]) {
    for (const op of ['setup-code', 'lock', 'unlock', 'revoke'])
      assert.strictEqual((await s.branch1('POST', `/api/manager/kiosks/${id}/${op}`, { reason: 'x', lockedUntil: '2031-01-01T00:00:00Z' })).status, 403, `${op} ${id}`);
    assert.strictEqual((await s.branch1('POST', `/api/manager/kiosks/${id}/cinema`, { cinemaId: 1 })).status, 403, `cinema ${id}`);
  }
  assert.strictEqual((await s.branch1('POST', '/api/manager/kiosks/1/cinema', { cinemaId: 2 })).status, 403); // cannot hand their own kiosk away
  assert.deepStrictEqual([device(1).cinema_id, device(4).cinema_id, device(4).status, device(2).status], [1, 2, 'ACTIVE', 'NEEDS_BRANCH']);
  assert.strictEqual((await s.branch1('POST', '/api/manager/kiosks/1/lock', { reason: 'tampered', lockedUntil: '2031-01-01T00:00:00Z' })).status, 200);
  assert.strictEqual((await s.branch1('POST', '/api/manager/kiosks/1/unlock')).status, 200);
});

test('branch manager: registers kiosks only for their own cinema, and cannot create staff accounts', async (t) => {
  const s = await setup(t);
  assert.strictEqual((await s.branch1('POST', '/api/manager/kiosks', { label: 'x1', cinemaId: 2 })).status, 403);
  assert.strictEqual((await s.branch1('POST', '/api/manager/kiosks', { label: 'x2', cinemaId: 1 })).status, 200);
  const staff = { username: 'newstaff', email: 'n@x', password: 'longenough1' };
  assert.strictEqual((await s.branch1('POST', '/api/manager/staff', staff)).status, 403);
});

test('branch manager: the print problems and fallback list are their own cinema\'s; another cinema\'s ticket cannot be acted on', async (t) => {
  const s = await setup(t);
  db.raw.exec("UPDATE kiosk_tickets SET print_status = 'UNCERTAIN', fallback_used = 1");
  const refs = async (who) => (await who('GET', '/api/staff/kiosk/tickets')).body.map((x) => x.booking_ref).sort();
  assert.deepStrictEqual(await refs(s.branch1), ['REF1']);
  assert.deepStrictEqual(await refs(s.branch2), ['REF2']);
  assert.deepStrictEqual(await refs(s.manager), ['REF1', 'REF2']);
  assert.deepStrictEqual(await refs(s.staffUser), ['REF1', 'REF2']); // TICKET_STAFF is not tied to a cinema
  assert.strictEqual((await s.branch1('GET', '/api/manager/kiosk/fallback-runtime')).body.length, 1);
  assert.strictEqual((await s.manager('GET', '/api/manager/kiosk/fallback-runtime')).body.length, 2);
  const flag = (who, id) => who('POST', `/api/staff/kiosk/tickets/${id}/flag-investigation`, { reason: 'looks wrong to me', physicalCheck: true });
  assert.strictEqual((await flag(s.branch1, 2)).status, 403);
  assert.strictEqual((await flag(s.branch1, 99)).status, 403);
  assert.strictEqual(printStatus(2), 'UNCERTAIN');
  assert.strictEqual((await flag(s.branch1, 1)).status, 200);
});

test('branch manager: the kiosk scan path is unchanged (a ticket from the device\'s own cinema still verifies)', async (t) => {
  const s = await setup(t);
  assert.strictEqual((await verify(s, TICKET)).body.result, 'VALID');
});

test('binding: the same ticket cannot be printed twice', async (t) => {
  const s = await setup(t);
  assert.strictEqual((await start(s, TICKET)).status, 200);
  const again = await start(s, TICKET, { extra: { 'Idempotency-Key': 'k9' } });
  assert.deepStrictEqual([again.status, again.body.code], [409, 'BUSY']);
  db.raw.exec("UPDATE kiosk_tickets SET print_status = 'PRINTED' WHERE booking_id = 1");
  assert.strictEqual((await verify(s, TICKET)).body.result, 'ALREADY_PRINTED');
});

test('auth: an unknown, revoked or wrongly signed device is refused', async (t) => {
  const s = await setup(t);
  assert.strictEqual((await verify(s, TICKET, { device: 99 })).status, 401);
  assert.strictEqual((await verify(s, TICKET, { key: keys().privateKey })).status, 401);
  assert.strictEqual((await verify(s, TICKET, { device: 3 })).body.code, 'DEVICE_REVOKED');
  // only a correct signature learns that a device is revoked
  assert.strictEqual((await verify(s, TICKET, { device: 3, key: keys().privateKey })).status, 401);
});

test('auth: scan and print need the staff unlock; a login token is not one', async (t) => {
  const s = await setup(t);
  for (const staff of [null, sign({ user_id: 1, username: 'boss', role: 'MANAGER' })]) {
    for (const path of ['/api/kiosk/verify', '/api/kiosk/print-start', '/api/kiosk/print-result']) {
      const r = await s.kiosk(path, { token: TICKET }, { staff });
      assert.deepStrictEqual([r.status, r.body.code], [401, 'STAFF_LOGIN_REQUIRED']);
    }
  }
  assert.strictEqual(printStatus(1), 'ISSUED');
});

test('forged requests are limited by IP and logged, and never lock out the real kiosk', async (t) => {
  const s = await setup(t);
  const attacker = keys().privateKey;
  const statuses = [];
  for (let i = 0; i < 25; i += 1) statuses.push((await verify(s, TICKET, { key: attacker })).status);
  assert.deepStrictEqual([statuses.slice(0, 10), statuses.slice(10)], [Array(10).fill(401), Array(15).fill(429)]);
  assert.deepStrictEqual([events('DEVICE_AUTH_FAILED'), events('DEVICE_AUTH_RATE_LIMITED')], [10, 1]);
  assert.strictEqual(row("SELECT ip FROM audit_log WHERE action = 'DEVICE_AUTH_FAILED' LIMIT 1").ip, '127.0.0.1');
  assert.strictEqual(device(1).locked_until, null);
  assert.strictEqual((await verify(s, TICKET)).status, 200); // same IP, correct signature
});

test('manager routes: refused without a login, for a customer, and for a token that only claims MANAGER', async (t) => {
  const s = await setup(t);
  db.raw.exec("INSERT INTO users (user_id, username, role) VALUES (3, 'demoted', 'CUSTOMER')");
  const routes = [['GET', ''], ['POST', ''], ['POST', '/1/setup-code'], ['POST', '/1/cinema'], ['POST', '/1/lock'], ['POST', '/1/unlock'], ['POST', '/1/revoke']];
  for (const [method, path] of routes) {
    const url = `/api/manager/kiosks${path}`;
    const body = method === 'POST' ? { label: 'x', cinemaId: 2 } : undefined;
    assert.strictEqual((await s.send(method, url, {}, body)).status, 401, url);
    assert.strictEqual((await s.customer(method, url, body)).status, 403, url);
    const stale = sign({ user_id: 3, username: 'demoted', role: 'MANAGER' });
    assert.strictEqual((await s.send(method, url, { Authorization: `Bearer ${stale}` }, body)).status, 403, url);
    assert.strictEqual((await s.send(method, url, { Authorization: `Bearer ${signKioskStaff()}` }, body)).status, 401, url);
  }
  assert.strictEqual(device(1).cinema_id, 1);
});

test('manager: register needs a cinema; list shows the branch and no secrets', async (t) => {
  const s = await setup(t);
  for (const cinemaId of [undefined, 99]) assert.strictEqual((await s.manager('POST', '/api/manager/kiosks', { label: 'new', cinemaId })).body.code, 'BAD_CINEMA');
  assert.strictEqual((await s.manager('POST', '/api/manager/kiosks', { label: 'new', cinemaId: 2 })).status, 200);
  const list = await s.manager('GET', '/api/manager/kiosks');
  assert.deepStrictEqual(list.body.map((d) => [d.label, d.cinema_id, d.status, d.branch?.name ?? null]),
    [['front', 1, 'ACTIVE', 'B1'], ['waiting', null, 'NEEDS_BRANCH', null], ['gone', 1, 'REVOKED', 'B1'], ['other', 2, 'ACTIVE', 'B2'], ['new', 2, 'PENDING', 'B2']]);
  assert.ok(!/public_key|setup_code|BEGIN/.test(JSON.stringify(list.body)));
});

test('manager: assigning a cinema wakes a waiting kiosk and never a revoked one', async (t) => {
  const s = await setup(t);
  assert.strictEqual((await s.manager('POST', '/api/manager/kiosks/2/cinema', { cinemaId: 1 })).status, 200);
  assert.deepStrictEqual([device(2).status, device(2).cinema_id, events('ASSIGN_CINEMA')], ['ACTIVE', 1, 1]);
  assert.strictEqual((await verify(s, TICKET, { device: 2 })).body.result, 'VALID');
  const r = await s.manager('POST', '/api/manager/kiosks/3/cinema', { cinemaId: 2 });
  assert.deepStrictEqual([r.body.code, device(3).status, device(3).cinema_id], ['DEVICE_REVOKED', 'REVOKED', 1]);
});

const enroll = (s, setupCode, key = keys()) => s.send('POST', '/api/kiosk/enroll', {}, { setupCode, publicKey: key.publicKey });

test('re-enrol: same device and cinema, the counter and failure count carry over, and each code works once', async (t) => {
  const s = await setup(t);
  db.raw.exec('UPDATE kiosk_devices SET last_counter = 41, failed_count = 3 WHERE device_id = 1');
  const issued = await s.manager('POST', '/api/manager/kiosks/1/setup-code', {});
  assert.strictEqual(issued.status, 200);
  const next = keys();
  const done = await enroll(s, issued.body.setupCode, next);
  assert.deepStrictEqual(done.body, { deviceId: 1, counter: 41 });
  assert.deepStrictEqual([device(1).cinema_id, device(1).failed_count, events('ISSUE_SETUP_CODE'), events('RE_ENROLL')], [1, 3, 1, 1]);
  assert.strictEqual((await enroll(s, issued.body.setupCode)).status, 404);
  assert.strictEqual((await verify(s, TICKET, { count: 42 })).status, 401); // the old key no longer works
  assert.strictEqual((await verify(s, TICKET, { count: 42, key: next.privateKey })).status, 200);
});

test('re-enrol: refused while the device is locked, until a manager unlocks it', async (t) => {
  const s = await setup(t);
  const issued = await s.manager('POST', '/api/manager/kiosks/1/setup-code', {});
  db.raw.exec("UPDATE kiosk_devices SET locked_until = '2030-06-01T06:00:00.000Z' WHERE device_id = 1");
  assert.strictEqual((await s.manager('POST', '/api/manager/kiosks/1/setup-code', {})).body.code, 'DEVICE_LOCKED');
  assert.strictEqual((await enroll(s, issued.body.setupCode)).body.code, 'DEVICE_LOCKED');
  assert.ok(device(1).locked_until);
  assert.strictEqual((await s.manager('POST', '/api/manager/kiosks/1/unlock', {})).status, 200);
  assert.deepStrictEqual([device(1).locked_until, events('UNLOCK_DEVICE')], [null, 1]);
  assert.strictEqual((await enroll(s, issued.body.setupCode)).status, 200);
});

const UNTIL = '2030-06-01T18:00:00+07:00'; // later than NOW
const lock = (s, id, body = {}) => s.manager('POST', `/api/manager/kiosks/${id}/lock`, { reason: 'case opened', lockedUntil: UNTIL, ...body });

test('lock: a manager locks a kiosk, enroll and verify refuse it, unlock clears it, both are logged', async (t) => {
  const s = await setup(t);
  const issued = await s.manager('POST', '/api/manager/kiosks/1/setup-code', {});
  const r = await lock(s, 1);
  assert.deepStrictEqual([r.status, r.body], [200, { deviceId: 1, locked: true, lockedUntil: '2030-06-01T11:00:00.000Z' }]);
  const entry = row("SELECT actor_type, actor_id, entity_id, detail_json, created_at FROM audit_log WHERE action = 'LOCK_DEVICE'");
  assert.deepStrictEqual([entry.actor_type, entry.actor_id, entry.entity_id, entry.created_at], ['USER', 1, 1, new Date(NOW).toISOString()]);
  assert.strictEqual(JSON.parse(entry.detail_json).reason, 'case opened');
  for (const refused of [await verify(s, TICKET), await start(s, TICKET), await enroll(s, issued.body.setupCode)])
    assert.deepStrictEqual([refused.status, refused.body.code], [423, 'DEVICE_LOCKED']);
  assert.strictEqual(printStatus(1), 'ISSUED');

  const again = await lock(s, 1, { lockedUntil: '2031-01-01T00:00:00Z' });
  assert.deepStrictEqual([again.status, again.body.code, again.body.lockedUntil], [409, 'ALREADY_LOCKED', '2030-06-01T11:00:00.000Z']);
  assert.strictEqual(events('LOCK_DEVICE'), 1);

  assert.strictEqual((await s.manager('POST', '/api/manager/kiosks/1/unlock', {})).status, 200);
  assert.deepStrictEqual([device(1).locked_until, device(1).lock_count, events('UNLOCK_DEVICE')], [null, 0, 1]);
  assert.strictEqual((await verify(s, TICKET)).status, 200);
  assert.strictEqual((await enroll(s, issued.body.setupCode)).status, 200);
});

test('lock: refused for a revoked or unknown kiosk, a bad reason or a bad time', async (t) => {
  const s = await setup(t);
  assert.deepStrictEqual([(await lock(s, 3)).body.code, device(3).locked_until], ['DEVICE_REVOKED', null]);
  assert.strictEqual((await lock(s, 99)).status, 404);
  for (const reason of [undefined, '   ', 'x'.repeat(201)]) assert.strictEqual((await lock(s, 1, { reason })).body.code, 'BAD_REQUEST');
  for (const lockedUntil of [undefined, 'tomorrow', '2030-06-02T00:00:00', '2030-06-01T11:00:00+07:00'])
    assert.strictEqual((await lock(s, 1, { lockedUntil })).body.code, 'BAD_LOCK_TIME', String(lockedUntil));
  assert.deepStrictEqual([device(1).locked_until, events('LOCK_DEVICE')], [null, 0]);
  assert.strictEqual((await lock(s, 1, { reason: 'x'.repeat(200) })).status, 200);
});

test('enroll: a device with no cinema is refused',async (t) => {
  const s = await setup(t);
  db.raw.prepare(`INSERT INTO kiosk_devices (label, setup_code_hash, setup_code_expires_at, created_by, created_at)
    VALUES ('old', ?, '2030-06-01T06:00:00.000Z', 1, 'x')`).run(K.hmac('test-pepper', 'code-without-cinema'));
  const r = await enroll(s, 'code-without-cinema');
  assert.deepStrictEqual([r.status, r.body.code], [409, 'DEVICE_NEEDS_BRANCH']);
  assert.strictEqual(row("SELECT status, public_key FROM kiosk_devices WHERE label = 'old'").status, 'PENDING');
});
