// Pure-logic tests: no database, no network, no .env.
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
