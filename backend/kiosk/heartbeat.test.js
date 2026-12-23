// Kiosk heartbeat and the Online / Stale / Offline / Locked states, on the real routes with generated device keys. No network, no .env.
// Time is mocked so "3 and 10 minutes without contact" can be tested in an instant.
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
const { sign } = require('../config/auth');
const { kioskState, lastContactSeconds } = require('../utils/kioskState');

const NOW = Date.parse('2030-06-01T12:00:00+07:00');
const keys = () => crypto.generateKeyPairSync('ed25519', { publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
const KEY = keys(), OTHER_KEY = keys();

function testDb() {
  const raw = new Database(':memory:');
  raw.exec(`CREATE TABLE users (user_id INTEGER PRIMARY KEY, username TEXT, role TEXT, cinema_id INTEGER, status TEXT NOT NULL DEFAULT 'ACTIVE', token_version INTEGER NOT NULL DEFAULT 0, must_change_password INTEGER NOT NULL DEFAULT 0, password_expires_at TEXT, password_changed_at TEXT, status_reason TEXT, status_changed_at TEXT, status_changed_by INTEGER);
    CREATE TABLE cinemas (cinema_id INTEGER PRIMARY KEY, name TEXT);
    CREATE TABLE branches (branch_id INTEGER PRIMARY KEY, name TEXT, name_km TEXT, address TEXT, address_km TEXT, map_url TEXT, cinema_id INTEGER, is_active INTEGER, sort_order INTEGER);
    ${tables('INTEGER PRIMARY KEY AUTOINCREMENT')}
    INSERT INTO users (user_id, username, role, cinema_id) VALUES (1, 'boss', 'MANAGER', NULL), (4, 'branch1', 'MANAGER', 1), (5, 'branch2', 'MANAGER', 2);
    INSERT INTO cinemas VALUES (1, 'One'), (2, 'Two');
    INSERT INTO branches (branch_id, name, address, cinema_id, is_active, sort_order) VALUES (1, 'B1', 'x', 1, 1, 0), (2, 'B2', 'x', 2, 1, 1);`);
  const d = raw.prepare(`INSERT INTO kiosk_devices (device_id, label, status, cinema_id, public_key, agent_version, created_by, created_at) VALUES (?, ?, ?, ?, ?, '0.2.0', 1, 'x')`);
  d.run(1, 'front', 'ACTIVE', 1, KEY.publicKey);
  d.run(2, 'waiting', 'NEEDS_BRANCH', null, KEY.publicKey);
  d.run(3, 'gone', 'REVOKED', 1, KEY.publicKey);
  d.run(4, 'other', 'ACTIVE', 2, KEY.publicKey);
  d.run(5, 'locked', 'ACTIVE', 1, KEY.publicKey);
  raw.prepare("UPDATE kiosk_devices SET locked_until = '2031-01-01T00:00:00.000Z' WHERE device_id = 5").run();
  return { raw, prepare: (sql) => raw.prepare(sql), transaction: (fn) => async () => fn() };
}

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
  const heartbeat = (device = 1, { key = KEY.privateKey, count } = {}) => {
    const body = { agentVersion: '0.2.0' };
    const signed = { deviceId: device, counter: count ?? ++counter, ts: new Date().toISOString(), method: 'POST', path: '/api/kiosk/heartbeat', body };
    return send('POST', '/api/kiosk/heartbeat', {
      'X-Kiosk-Device': String(device), 'X-Kiosk-Counter': String(signed.counter), 'X-Kiosk-Ts': signed.ts,
      'X-Kiosk-Signature': crypto.sign(null, Buffer.from(K.signingText(signed)), key).toString('base64url'),
    }, body);
  };
  const as = (userId) => (path) => send('GET', path, { Authorization: `Bearer ${sign({ user_id: userId, username: 'u', role: 'MANAGER' })}` });
  const states = async (who) => Object.fromEntries((await who('/api/manager/kiosks')).body.map((d) => [d.device_id, d.state]));
  return { send, heartbeat, head: as(1), branch1: as(4), branch2: as(5), states };
}
const device = (id) => db.raw.prepare(`SELECT * FROM kiosk_devices WHERE device_id = ${id}`).get();
const advance = (t, ms) => t.mock.timers.setTime(Date.now() + ms);

test('state rule: locked wins, then not-active, then Online (3 min), Stale (10 min), Offline', () => {
  const at = (s) => new Date(NOW - s * 1000).toISOString();
  const d = (o) => ({ status: 'ACTIVE', last_seen_at: at(0), locked_until: null, agent_version: '0.2.0', ...o });
  assert.strictEqual(kioskState(d({}), NOW), 'ONLINE');
  assert.strictEqual(kioskState(d({ last_seen_at: at(180) }), NOW), 'ONLINE', 'exactly 3 minutes is still online');
  assert.strictEqual(kioskState(d({ last_seen_at: at(181) }), NOW), 'STALE');
  assert.strictEqual(kioskState(d({ last_seen_at: at(600) }), NOW), 'STALE', 'exactly 10 minutes is still stale');
  assert.strictEqual(kioskState(d({ last_seen_at: at(601) }), NOW), 'OFFLINE');
  assert.strictEqual(kioskState(d({ last_seen_at: null }), NOW), 'OFFLINE');
  assert.strictEqual(kioskState(d({ last_seen_at: 'not a date' }), NOW), 'OFFLINE');
  assert.strictEqual(kioskState(d({ locked_until: new Date(NOW + 1000).toISOString() }), NOW), 'LOCKED');
  assert.strictEqual(kioskState(d({ locked_until: new Date(NOW - 1000).toISOString() }), NOW), 'ONLINE', 'an expired lock no longer counts');
  assert.strictEqual(kioskState(d({ status: 'REVOKED' }), NOW), 'INACTIVE');
  assert.strictEqual(kioskState(d({ status: 'NEEDS_BRANCH' }), NOW), 'INACTIVE');
  for (const v of ['0.1.0', '', null, 'x']) assert.strictEqual(kioskState(d({ agent_version: v }), NOW), 'UNKNOWN', `agent ${v}: no heartbeat, so silence proves nothing`);
  for (const v of ['0.2.0', '0.10.1', '1.0.0']) assert.strictEqual(kioskState(d({ agent_version: v }), NOW), 'ONLINE');
  assert.strictEqual(kioskState(d({ agent_version: '0.1.0', status: 'REVOKED' }), NOW), 'INACTIVE');
  assert.strictEqual(kioskState(d({ agent_version: '0.1.0', locked_until: new Date(NOW + 1000).toISOString() }), NOW), 'LOCKED');
  assert.strictEqual(lastContactSeconds(d({ last_seen_at: at(42) }), NOW), 42);
  assert.strictEqual(lastContactSeconds(d({ last_seen_at: null }), NOW), null);
});

test('a signed heartbeat is accepted, records the contact and moves the counter; the state follows the clock', async (t) => {
  const s = await setup(t);
  assert.strictEqual((await s.states(s.head))[1], 'OFFLINE', 'never heard from');
  const r = await s.heartbeat(1);
  assert.deepStrictEqual([r.status, r.body.ok, r.body.status], [200, true, 'ACTIVE']);
  assert.strictEqual(device(1).last_counter, 1);
  assert.strictEqual(device(1).last_seen_at, new Date(NOW).toISOString());
  assert.strictEqual(device(1).agent_version, '0.2.0');
  assert.strictEqual((await s.states(s.head))[1], 'ONLINE');
  advance(t, 4 * 60_000);
  assert.strictEqual((await s.states(s.head))[1], 'STALE');
  advance(t, 7 * 60_000);
  assert.strictEqual((await s.states(s.head))[1], 'OFFLINE');
  await s.heartbeat(1); // it comes back
  assert.strictEqual((await s.states(s.head))[1], 'ONLINE');
});

test('forged, unsigned, replayed and wrong-device heartbeats change nothing', async (t) => {
  const s = await setup(t);
  assert.strictEqual((await s.heartbeat(1, { key: OTHER_KEY.privateKey })).status, 401, 'signed with another key');
  assert.strictEqual((await s.heartbeat(99)).status, 401, 'a device that does not exist');
  assert.strictEqual((await s.send('POST', '/api/kiosk/heartbeat', {}, {})).status, 401, 'no signature at all');
  assert.strictEqual(device(1).last_seen_at, null);
  assert.strictEqual((await s.heartbeat(1, { count: 5 })).status, 200);
  assert.strictEqual((await s.heartbeat(1, { count: 5 })).status, 401, 'the same counter again is a replay');
  assert.strictEqual((await s.heartbeat(1, { count: 4 })).status, 401, 'an older counter is a replay');
  assert.strictEqual(device(1).last_counter, 5);
});

test('revoked and locked devices are refused; a device waiting for a branch can still be heard but is not "online"', async (t) => {
  const s = await setup(t);
  assert.strictEqual((await s.heartbeat(3)).status, 403, 'revoked');
  assert.strictEqual((await s.heartbeat(5)).status, 423, 'locked');
  assert.strictEqual((await s.heartbeat(2)).status, 200, 'needs a branch: allowed, as for every other kiosk call');
  const st = await s.states(s.head);
  assert.deepStrictEqual([st[2], st[3], st[5]], ['INACTIVE', 'INACTIVE', 'LOCKED']);
  assert.strictEqual(device(3).last_seen_at, null, 'a refused heartbeat records no contact');
});

test('a branch manager sees the states of their own cinema only', async (t) => {
  const s = await setup(t);
  await s.heartbeat(1); await s.heartbeat(4);
  const one = await s.states(s.branch1), two = await s.states(s.branch2);
  assert.deepStrictEqual(Object.keys(one).sort(), ['1', '3', '5']);
  assert.deepStrictEqual(Object.keys(two), ['4']);
  assert.strictEqual(one[1], 'ONLINE');
  assert.strictEqual((await s.send('GET', '/api/manager/kiosks', {})).status, 401, 'no sign-in: nothing');
});

test('heartbeats are quiet: no audit row per heartbeat, and the list shows no key or hash', async (t) => {
  const s = await setup(t);
  const before = db.raw.prepare('SELECT COUNT(*) n FROM audit_log').get().n;
  for (let i = 0; i < 5; i++) await s.heartbeat(1);
  assert.strictEqual(db.raw.prepare('SELECT COUNT(*) n FROM audit_log').get().n, before);
  const list = JSON.stringify((await s.head('/api/manager/kiosks')).body);
  assert.ok(!/public_key|BEGIN PUBLIC|setup_code_hash|token/i.test(list));
});
