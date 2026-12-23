// No network, no .env. The payment tests use an in-memory SQLite database.
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const { judge, parseRuntime, showStart, expiry, scanOpens } = require('./judge');
const { next, TABLE } = require('./printState');
const { canCancel, CANCEL_BLOCKED_MESSAGE } = require('./cancelGuard');
const K = require('./crypto');

const at = (s) => Date.parse(`${s}+07:00`);
const start = at('2026-12-13T19:00:00');
const ticket = (o = {}) => ({
  reviewRequired: false,
  printStatus: 'ISSUED',
  tokenStatus: 'ISSUED',
  bookingStatus: 'CONFIRMED',
  paymentStatus: 'PAID',
  startMs: start,
  expiresAtMs: at('2026-12-13T21:30:00'),
  ...o,
});
const now = at('2026-12-13T18:00:00');

test('judge: VALID inside the window', () => assert.strictEqual(judge(ticket(), now), 'VALID'));

test('judge: order REVIEW > UNCERTAIN > UNPAID > EXPIRED > ALREADY_PRINTED > NOT_TODAY > TOO_EARLY', () => {
  const tomorrowLate = at('2026-12-15T10:00:00');
  const all = { reviewRequired: true, printStatus: 'UNCERTAIN', paymentStatus: 'PENDING' };
  assert.strictEqual(judge(ticket(all), tomorrowLate), 'REVIEW_REQUIRED');
  assert.strictEqual(judge(ticket({ ...all, reviewRequired: false }), tomorrowLate), 'UNCERTAIN');
  assert.strictEqual(judge(ticket({ printStatus: 'PRINTED', paymentStatus: 'PENDING' }), tomorrowLate), 'UNPAID');
  assert.strictEqual(judge(ticket({ printStatus: 'PRINTED' }), tomorrowLate), 'EXPIRED');
  assert.strictEqual(judge(ticket({ printStatus: 'PRINTED' }), at('2026-12-12T10:00:00')), 'ALREADY_PRINTED');
  assert.strictEqual(judge(ticket(), at('2026-12-12T18:00:00')), 'NOT_TODAY');
  assert.strictEqual(judge(ticket(), at('2026-12-13T16:59:59')), 'TOO_EARLY');
});

test('judge: cancelled, expired, busy and staff states', () => {
  assert.strictEqual(judge(ticket({ bookingStatus: 'CANCELLED' }), now), 'CANCELLED');
  assert.strictEqual(judge(ticket({ bookingStatus: 'EXPIRED' }), now), 'EXPIRED');
  assert.strictEqual(judge(ticket({ tokenStatus: 'REVOKED' }), now), 'EXPIRED');
  assert.strictEqual(judge(ticket({ printStatus: 'PRINTING' }), now), 'BUSY');
  assert.strictEqual(judge(ticket({ printStatus: 'FAILED_NEEDS_STAFF' }), now), 'FAILED_NEEDS_STAFF');
  assert.strictEqual(judge(ticket({ startMs: null }), now), 'EXPIRED');
  assert.strictEqual(judge(ticket({ expiresAtMs: NaN }), now), 'EXPIRED');
});

test('time: opens 2 hours before the start', () => {
  assert.strictEqual(scanOpens(start), at('2026-12-13T17:00:00'));
  assert.strictEqual(judge(ticket(), at('2026-12-13T17:00:00')), 'VALID');
});

test('time: a 00:30 show opens at 00:00 of its own date, not the evening before', () => {
  const early = at('2026-12-14T00:30:00');
  assert.strictEqual(scanOpens(early), at('2026-12-14T00:00:00'));
  const t = ticket({ startMs: early, expiresAtMs: at('2026-12-14T03:00:00') });
  assert.strictEqual(judge(t, at('2026-12-13T23:00:00')), 'NOT_TODAY');
  assert.strictEqual(judge(t, at('2026-12-14T00:00:00')), 'VALID');
});

test('time: expiry is start + runtime + 30 minutes, with a 240 minute fallback', () => {
  assert.deepStrictEqual(expiry(start, '3h 2m'), { expiresAtMs: start + 212 * 60_000, fallbackUsed: false });
  assert.deepStrictEqual(expiry(start, '12 Ep'), { expiresAtMs: start + 270 * 60_000, fallbackUsed: true });
  for (const [text, min] of [['2h 30mn', 150], ['1h 55m', 115], ['1h', 60], ['45m', 45], ['182 min', 182], ['182', 182]])
    assert.strictEqual(parseRuntime(text).minutes, min, text);
  for (const bad of ['', null, '0', '9999', 'abc']) assert.strictEqual(parseRuntime(bad).fallbackUsed, true, String(bad));
});

test('time: an unusable showtime gives no start', () => {
  assert.strictEqual(showStart('2026-12-13', '19:00'), start);
  assert.strictEqual(showStart('13/12/2026', '19:00'), null);
  assert.strictEqual(showStart('2026-12-13', '7pm'), null);
});

test('print state: allowed moves only, nothing leaves REVIEW_REQUIRED or PRINTED', () => {
  assert.strictEqual(next('ISSUED', 'START'), 'PRINTING');
  assert.strictEqual(next('PRINTING', 'COMPLETED'), 'PRINTED');
  assert.strictEqual(next('PRINTING', 'NOT_STARTED', 0), 'ISSUED');
  assert.strictEqual(next('PRINTING', 'NOT_STARTED', 1), 'FAILED_NEEDS_STAFF');
  assert.strictEqual(next('PRINTING', 'TIMEOUT'), 'UNCERTAIN');
  assert.strictEqual(next('ISSUED', 'COMPLETED'), null);
  assert.deepStrictEqual(TABLE.REVIEW_REQUIRED, {});
  assert.deepStrictEqual(TABLE.PRINTED, {});
});

const data = (booking, payment, extra = {}) => ({ booking, payment, hasPaymentRecord: false, ...extra });
const pending = [{ status: 'PENDING', total_price: 10 }, { amount: 10, payment_status: 'PENDING' }];
const paid = [{ status: 'CONFIRMED', total_price: 10 }, { amount: 10, payment_status: 'PAID' }];
const free = [{ status: 'CONFIRMED', total_price: 0 }, { amount: 0, payment_status: 'PAID' }];

test('cancel: unpaid hold and genuine $0 are allowed', () => {
  assert.strictEqual(canCancel(data(...pending)), true);
  assert.strictEqual(canCancel(data(...free)), true);
});

test('cancel: paid, confirmed, payment record, or PRINTING are blocked', () => {
  assert.strictEqual(canCancel(data(...paid)), false);
  assert.strictEqual(canCancel(data(pending[0], paid[1])), false);
  assert.strictEqual(canCancel(data(paid[0], pending[1])), false);
  assert.strictEqual(canCancel(data(...pending, { hasPaymentRecord: true })), false);
  assert.strictEqual(canCancel(data(...free, { hasPaymentRecord: true })), false);
  assert.strictEqual(canCancel(data(...pending, { printStatus: 'PRINTING' })), false);
  assert.strictEqual(canCancel(data(...free, { printStatus: 'PRINTING' })), false);
});

test('cancel: unclear local data is blocked, and the message promises no money', () => {
  assert.strictEqual(canCancel(data(pending[0], undefined)), false);
  assert.strictEqual(canCancel({ booking: pending[0], payment: pending[1] }), false);
  assert.strictEqual(canCancel(data({ status: 'WHAT', total_price: 10 }, pending[1])), false);
  assert.strictEqual(canCancel(), false);
  assert.doesNotMatch(CANCEL_BLOCKED_MESSAGE, /refund|money|credit/i);
});

test('token: 43 chars, unique, hashed with the pepper only', () => {
  const tokens = new Set(Array.from({ length: 1000 }, K.newToken));
  assert.strictEqual(tokens.size, 1000);
  assert.ok([...tokens].every((t) => K.TOKEN_SHAPE.test(t)));
  assert.strictEqual(K.hmac('a', 't'), K.hmac('a', 't'));
  assert.notStrictEqual(K.hmac('a', 't'), K.hmac('b', 't'));
  assert.throws(() => K.hmac('', 't'));
});

const pem = { publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } };
const keys = crypto.generateKeyPairSync('ed25519', pem);
const device = { status: 'ACTIVE', public_key: keys.publicKey, last_counter: 4 };
const request = { deviceId: 1, counter: 5, ts: new Date(now).toISOString(), method: 'POST', path: '/api/kiosk/verify', body: { token: 'a' } };
const sign = (r, key = keys.privateKey) => crypto.sign(null, Buffer.from(K.signingText(r)), key).toString('base64url');

test('device signature: a valid request passes', () => {
  assert.strictEqual(K.verifyDeviceRequest(device, request, sign(request), now), true);
});

test('device signature: tamper, wrong key, replay, stale, revoked all fail', () => {
  const sig = sign(request);
  const other = crypto.generateKeyPairSync('ed25519', pem);
  const fail = (d, r, s, t = now) => assert.strictEqual(K.verifyDeviceRequest(d, r, s, t), false);
  fail(device, { ...request, body: { token: 'b' } }, sig);
  fail(device, { ...request, path: '/api/kiosk/print-start' }, sig);
  fail(device, request, sign(request, other.privateKey));
  fail({ ...device, last_counter: 5 }, request, sig);
  fail(device, request, sig, now + 120_000);
  fail({ ...device, status: 'REVOKED' }, request, sig);
  fail(null, request, sig);
  fail(device, request, undefined);
});

test('only Ed25519 public keys are accepted', () => {
  assert.strictEqual(K.isEd25519(keys.publicKey), true);
  assert.strictEqual(K.isEd25519(crypto.generateKeyPairSync('rsa', { modulusLength: 2048, ...pem }).publicKey), false);
  assert.strictEqual(K.isEd25519('nonsense'), false);
});

/* ---------------- payment verification rows ---------------- */

const Database = require('better-sqlite3');
const bakong = require('../bakong');
const { settle } = require('../utils/bookingHolds');
const { recordPayment } = require('./verification');
const { tables } = require('./schema');

function paidDb({ status = 'PENDING' } = {}) {
  const raw = new Database(':memory:');
  raw.pragma('foreign_keys = OFF');
  raw.exec(`CREATE TABLE bookings (booking_id INTEGER PRIMARY KEY, status TEXT);
    CREATE TABLE payments (payment_id INTEGER PRIMARY KEY, booking_id INTEGER, method TEXT, amount REAL, payment_status TEXT);`);
  raw.exec(tables('INTEGER PRIMARY KEY AUTOINCREMENT'));
  raw.prepare('INSERT INTO bookings VALUES (1, ?)').run(status);
  raw.prepare("INSERT INTO payments VALUES (7, 1, 'KHQR', 5, ?)").run(status === 'PENDING' ? 'PENDING' : 'PAID');
  return {
    raw,
    prepare: (sql) => raw.prepare(sql),
    transaction: (fn) => async () => fn(),
    rows: () => raw.prepare('SELECT * FROM payment_verifications').all(),
  };
}

function withEnv(t, env) {
  const keys = ['KIOSK_ENABLED_SERVER', 'KIOSK_TOKEN_PEPPER', 'BAKONG_MODE', 'BAKONG_ENV'];
  const saved = keys.map((k) => [k, process.env[k]]);
  const set = (k, v) => (v === undefined ? delete process.env[k] : (process.env[k] = v));
  keys.forEach((k) => set(k, env[k]));
  t.after(() => saved.forEach(([k, v]) => set(k, v)));
}

const ON = { KIOSK_ENABLED_SERVER: 'true', KIOSK_TOKEN_PEPPER: 'test-pepper' };

function bakongSays(t) {
  t.mock.method(bakong, 'checkTransactionByMd5', async () => ({ found: true, md5: 'abc', data: { amount: 5, currency: 'USD', hash: 'tx1' } }));
}
const row = { booking_id: 1, amount: 5, khqr_string: 'qr' };
const paymentStatus = (db) => db.raw.prepare('SELECT payment_status FROM payments').get().payment_status;

test('payment: a confirmed Bakong payment creates one binding row', async (t) => {
  withEnv(t, ON);
  bakongSays(t);
  const db = paidDb();
  assert.strictEqual(await settle(db, row), 'PAID');
  const [v] = db.rows();
  assert.deepStrictEqual([v.source, v.result, v.is_binding, v.observed_amount, v.tx_hash, v.payment_id], ['BAKONG', 'VERIFIED', 1, 5, 'tx1', 7]);
});

test('payment: no row when the kiosk is off', async (t) => {
  withEnv(t, { KIOSK_TOKEN_PEPPER: 'test-pepper', BAKONG_MODE: 'sandbox' });
  bakongSays(t);
  const db = paidDb();
  assert.strictEqual(await settle(db, row), 'PAID');
  await recordPayment(db, 1, { source: 'SANDBOX' });
  assert.strictEqual(db.rows().length, 0);
});

test('payment: a SANDBOX row only when BAKONG_MODE is sandbox', async (t) => {
  for (const [env, count] of [
    [ON, 0],
    [{ ...ON, BAKONG_MODE: 'live' }, 0],
    [{ ...ON, BAKONG_MODE: 'sandbox', BAKONG_ENV: 'production' }, 0],
    [{ ...ON, BAKONG_MODE: 'sandbox' }, 1],
  ]) {
    withEnv(t, env);
    const db = paidDb({ status: 'CONFIRMED' });
    await recordPayment(db, 1, { source: 'SANDBOX' });
    assert.strictEqual(db.rows().length, count, JSON.stringify(env));
  }
});

test('payment: a failed insert does not break the payment', async (t) => {
  withEnv(t, ON);
  bakongSays(t);
  t.mock.method(console, 'error', () => {});
  const db = paidDb();
  db.raw.exec('DROP TABLE payment_verifications');
  assert.strictEqual(await settle(db, row), 'PAID');
  assert.strictEqual(paymentStatus(db), 'PAID');
});

/* ---------------- staff gate ---------------- */

const express = require('express');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
process.env.JWT_SECRET ||= 'test-only-secret';
// `auth` now reads the account: a fake database with one active customer (user 1) is enough for the user-login half of this test.
require.cache[require.resolve('../db')] = { exports: { getDb: () => ({ prepare: () => ({ get: async (id) => (id === 1 ? { user_id: 1, role: 'CUSTOMER', status: 'ACTIVE', token_version: 0, must_change_password: 0, password_expires_at: null, cinema_id: null } : undefined) }) }) } };
const { auth, sign: signUser, requireKioskStaff } = require('../config/auth');
const staffGate = require('./staffGate');

async function gateApp(t, hash) {
  const saved = process.env.KIOSK_STAFF_PASSWORD_HASH;
  if (hash === undefined) delete process.env.KIOSK_STAFF_PASSWORD_HASH;
  else process.env.KIOSK_STAFF_PASSWORD_HASH = hash;
  const app = express();
  app.use(express.json(), staffGate());
  app.get('/staff', requireKioskStaff, (req, res) => res.json({ ok: true }));
  app.get('/user', auth, (req, res) => res.json({ ok: true }));
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  t.after(() => {
    server.close();
    if (saved === undefined) delete process.env.KIOSK_STAFF_PASSWORD_HASH;
    else process.env.KIOSK_STAFF_PASSWORD_HASH = saved;
  });
  const url = `http://127.0.0.1:${server.address().port}`;
  return {
    unlock: async (password) => {
      const r = await fetch(`${url}/api/kiosk/staff-unlock`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password }) });
      return { status: r.status, body: await r.json() };
    },
    get: async (path, token) => (await fetch(url + path, { headers: { Authorization: `Bearer ${token}` } })).status,
  };
}

const HASH = bcrypt.hashSync('right-one', 4);

test('staff gate: no configured hash gives 503, never access', async (t) => {
  const app = await gateApp(t, undefined);
  for (let i = 0; i < 7; i += 1) {
    const r = await app.unlock('right-one');
    assert.deepStrictEqual([r.status, r.body.error, r.body.token], [503, 'KIOSK_GATE_NOT_CONFIGURED', undefined]);
  }
});

test('staff gate: a wrong password gives 401', async (t) => {
  const app = await gateApp(t, HASH);
  for (const bad of ['wrong', '', undefined]) {
    const r = await app.unlock(bad);
    assert.deepStrictEqual([r.status, r.body.error], [401, 'INVALID_PASSWORD']);
  }
});

test('staff gate: the right password gives an 8 hour token that is not a user login', async (t) => {
  const app = await gateApp(t, HASH);
  const r = await app.unlock('right-one');
  assert.deepStrictEqual([r.status, r.body.expiresIn], [200, 8 * 3600]);
  assert.strictEqual(jwt.decode(r.body.token).purpose, 'kiosk-staff');
  assert.strictEqual(await app.get('/staff', r.body.token), 200);
  assert.strictEqual(await app.get('/user', r.body.token), 401);
  const user = signUser({ user_id: 1, username: 'u', role: 'CUSTOMER' });
  assert.strictEqual(await app.get('/user', user), 200);
  assert.strictEqual(await app.get('/staff', user), 401);
});

test('staff gate: the 6th attempt after 5 failures gives 429, successes do not count', async (t) => {
  const app = await gateApp(t, HASH);
  for (let i = 0; i < 6; i += 1) assert.strictEqual((await app.unlock('right-one')).status, 200);
  for (let i = 0; i < 5; i += 1) assert.strictEqual((await app.unlock('wrong')).status, 401);
  assert.strictEqual((await app.unlock('wrong')).status, 429);
  assert.strictEqual((await app.unlock('right-one')).status, 429);
});
