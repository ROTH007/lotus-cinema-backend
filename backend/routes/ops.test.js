// GET /api/ops/summary, GET /api/ops/tills and GET /api/health/deep over real HTTP on an in-memory SQLite database. No network, no .env.
const test = require('node:test');
const assert = require('node:assert');
const express = require('express');

process.env.JWT_SECRET ||= 'test-only-secret';
let db;
let queries = 0;
const counted = () => new Proxy(db, { get: (t, k) => (k === 'prepare' ? (sql) => { queries++; return t.prepare(sql); } : t[k]) });
require.cache[require.resolve('../db')] = { exports: { getDb: () => (db ? counted() : null), USE_POSTGRES: false, USE_ORACLE: false }, loaded: true };
const { sign } = require('../config/auth');
const { freshDb } = require('./posTestKit');
const { createOps } = require('../utils/ops');
const { createHealth } = require('../utils/health');
const { tables } = require('../kiosk/schema');
const createOpsRouter = require('./ops');

const NOW = Date.parse('2030-06-01T12:00:00Z');
const SUPER = 6, HEAD = 5, BRANCH1 = 4, BRANCH2 = 10, CASH = 1, CUST = 7, TICKET = 9;

async function setup(t, { dbTimeoutMs = 3000, healthTimeoutMs = 2000 } = {}) {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  db = freshDb();
  db.raw.exec(tables('INTEGER PRIMARY KEY AUTOINCREMENT'));
  const ops = createOps({ now: () => Date.now(), eventLoop: false });
  const health = createHealth({ getDb: () => counted(), ops, now: () => Date.now(), version: 'abc1234', timeoutMs: healthTimeoutMs });
  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json());
  const router = createOpsRouter({ health, ops, now: () => Date.now(), dbTimeoutMs });
  app.use('/api/ops', router);
  app.get('/api/health/deep', health.handler);
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const tokenOf = (who) => sign(db.raw.prepare('SELECT * FROM users WHERE user_id = ?').get(who));
  const get = async (path, who, token) => {
    const r = await fetch(base + path, { headers: who || token ? { Authorization: `Bearer ${token || tokenOf(who)}` } : {} });
    return { status: r.status, body: await r.json().catch(() => null), headers: r.headers };
  };
  const audit = (action, severity = 'INFO', at = new Date(NOW - 5 * 60_000).toISOString(), actor = 'USER', actorId = 1) =>
    db.raw.prepare("INSERT INTO audit_log (actor_type, actor_id, action, entity, severity, created_at) VALUES (?, ?, ?, 'user', ?, ?)").run(actor, actorId, action, severity, at);
  return { get, ops, audit, tokenOf, router };
}

test('only a Superadmin reads the summary; every other role and no sign-in are refused, and refusals are logged', async (t) => {
  const s = await setup(t);
  const logged = [];
  t.mock.method(console, 'log', (...a) => { logged.push(a.join(' ')); });
  assert.strictEqual((await s.get('/api/ops/summary')).status, 401);
  for (const who of [CUST, CASH, TICKET, HEAD, BRANCH1]) assert.strictEqual((await s.get('/api/ops/summary', who)).status, 403, `user ${who}`);
  assert.strictEqual((await s.get('/api/ops/summary', SUPER)).status, 200);
  assert.strictEqual(logged.filter((l) => l.includes('"security":"ACCESS_DENIED"')).length, 5, 'each refusal is a security event');
  assert.ok(!logged.join('\n').includes('Bearer'), 'no token in the log');
});

test('a suspended Superadmin, or one whose sessions were revoked, gets nothing (the same checks as every route)', async (t) => {
  const s = await setup(t);
  const tok = s.tokenOf(SUPER);
  assert.strictEqual((await s.get('/api/ops/summary', null, tok)).status, 200);
  db.raw.prepare("UPDATE users SET status = 'SUSPENDED', token_version = token_version + 1 WHERE user_id = ?").run(SUPER);
  assert.strictEqual((await s.get('/api/ops/summary', null, tok)).body.code, 'SESSION_REVOKED');
  const fresh = s.tokenOf(SUPER);
  assert.strictEqual((await s.get('/api/ops/summary', null, fresh)).body.code, 'ACCOUNT_SUSPENDED');
  assert.strictEqual((await s.get('/api/ops/tills', null, fresh)).status, 403);
});

test('the summary says what it is: process-local, resets on restart; no secrets, stack traces, e-mails or hosts', async (t) => {
  const s = await setup(t);
  s.ops.record('/api/auth/login?password=hunter2', 401, 5);
  const r = await s.get('/api/ops/summary', SUPER);
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.body.scope.processLocal, true);
  assert.match(r.body.scope.note, /start again from zero when the process restarts/);
  assert.deepStrictEqual(Object.keys(r.body).sort(), ['eventLoop', 'generatedAt', 'health', 'http', 'kiosks', 'pool', 'scope', 'security', 'tills']);
  assert.deepStrictEqual([r.body.health.ok, r.body.health.db, r.body.health.accountSecurity, r.body.health.version], [true, 'up', 'ready', 'abc1234']);
  assert.strictEqual(r.headers.get('cache-control'), 'no-store');
  const text = JSON.stringify(r.body);
  assert.ok(!/hunter2|password_hash|token_hash|DATABASE_URL|JWT_SECRET|at [A-Za-z.]+ \(|node_modules|@[a-z]+\.[a-z]+|postgres:\/\//i.test(text), 'nothing sensitive in the response');
});

test('security summary: counts the last 24 hours and the last hour, flags bursts, ignores noise and old events', async (t) => {
  const s = await setup(t);
  for (let i = 0; i < 10; i++) s.audit('LOGIN_LOCKED', 'ALERT', new Date(NOW - i * 60_000).toISOString());
  s.audit('LOGIN_FAILED', 'WARN', new Date(NOW - 3 * 3600e3).toISOString());
  s.audit('ACCOUNT_SUSPENDED'); s.audit('POS_SALE_CREATED'); // a business event: not a security event
  s.audit('LOGIN_LOCKED', 'ALERT', new Date(NOW - 30 * 3600e3).toISOString()); // too old
  s.audit('SOMETHING_ODD', 'WARN'); // not in the list but the server marked it WARN
  s.audit('ACCESS_DENIED', 'INFO'); // only ever a server-log line in the real app: not counted here
  const r = (await s.get('/api/ops/summary', SUPER)).body.security;
  const row = (a) => r.counts.find((x) => x.action === a);
  assert.deepStrictEqual([row('LOGIN_LOCKED').last24h, row('LOGIN_LOCKED').lastHour], [10, 10]);
  assert.deepStrictEqual([row('LOGIN_FAILED').last24h, row('LOGIN_FAILED').lastHour], [1, 0]);
  assert.ok(row('ACCOUNT_SUSPENDED') && row('SOMETHING_ODD'));
  assert.ok(!row('POS_SALE_CREATED') && !row('ACCESS_DENIED'));
  assert.deepStrictEqual(r.attention, [{ code: 'LOGIN_LOCKED', lastHour: 10, threshold: 10 }]);
  assert.strictEqual(r.recent.length, 10);
  assert.ok(!('ip' in r.recent[0]) && !('detail_json' in r.recent[0]), 'no IP address, no detail text');
});

test('kiosk states in the summary: Online, Stale, Offline, Unknown (old agent), Locked, and no keys', async (t) => {
  const s = await setup(t);
  const d = db.raw.prepare("INSERT INTO kiosk_devices (device_id, label, status, cinema_id, public_key, last_seen_at, agent_version, created_by, created_at) VALUES (?, ?, 'ACTIVE', ?, 'k', ?, '0.2.0', 1, 'x')");
  d.run(1, 'a', 1, new Date(NOW - 60_000).toISOString()); d.run(2, 'b', 1, new Date(NOW - 5 * 60_000).toISOString()); d.run(3, 'c', 2, new Date(NOW - 30 * 60_000).toISOString());
  d.run(4, 'd', 2, new Date(NOW - 30_000).toISOString());
  db.raw.prepare("UPDATE kiosk_devices SET locked_until = '2031-01-01T00:00:00.000Z' WHERE device_id = 4").run();
  db.raw.prepare("INSERT INTO kiosk_devices (device_id, label, status, cinema_id, public_key, last_seen_at, agent_version, created_by, created_at) VALUES (5, 'old', 'ACTIVE', 1, 'k', ?, '0.1.0', 1, 'x')").run(new Date(NOW - 30_000).toISOString());
  const k = (await s.get('/api/ops/summary', SUPER)).body.kiosks;
  assert.deepStrictEqual([k.online, k.stale, k.offline, k.locked, k.inactive, k.unknown], [1, 1, 1, 1, 0, 1], 'the 0.1.0 agent is Unknown even though it was heard 30 s ago');
  assert.ok(k.devices.every((x) => !('public_key' in x) && !('publicKey' in x)));
});

test('a database without the kiosk tables still answers: kiosks is null, everything else is there', async (t) => {
  const s = await setup(t);
  db.raw.exec('DROP TABLE kiosk_devices');
  const r = await s.get('/api/ops/summary', SUPER);
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.body.kiosks, null);
  assert.ok(r.body.security && r.body.health.ok);
});

test('till activity: a branch manager sees their own cinema, the head manager and Superadmin see all; customers and cashiers see none', async (t) => {
  const s = await setup(t);
  s.ops.touchTill(CASH, 1); s.ops.touchTill(2, 2);
  const names = async (who) => (await s.get('/api/ops/tills', who)).body.tills.map((x) => x.userId).sort();
  assert.deepStrictEqual(await names(BRANCH1), [CASH]);
  assert.deepStrictEqual(await names(BRANCH2), [2]);
  assert.deepStrictEqual(await names(HEAD), [CASH, 2]);
  assert.deepStrictEqual(await names(SUPER), [CASH, 2]);
  for (const who of [CUST, CASH, TICKET]) assert.strictEqual((await s.get('/api/ops/tills', who)).status, 403);
  assert.strictEqual((await s.get('/api/ops/tills')).status, 401);
  const r = (await s.get('/api/ops/tills', BRANCH1)).body;
  assert.match(r.meaning, /does not measure connectivity/);
  assert.strictEqual(r.tills[0].activity, 'ACTIVE');
  assert.ok(!JSON.stringify(r).match(/email|password/i));
});

test('the status screen cannot cause many queries: repeated refreshes reuse the cached parts', async (t) => {
  const s = await setup(t);
  s.ops.touchTill(CASH, 1);
  queries = 0;
  await s.get('/api/ops/summary', SUPER);
  const first = queries;
  queries = 0;
  for (let i = 0; i < 20; i++) await s.get('/api/ops/summary', SUPER);
  const perCall = queries / 20;
  assert.ok(first <= 9, `${first} queries for the first, uncached summary (account lookup 1, health 2, security 2, kiosks 1, till names 2)`);
  assert.ok(perCall <= 1.05, `${perCall} queries per later refresh: only the account lookup that every signed-in request makes`);
});

test('rate limited per user: the 31st request in a minute is refused', async (t) => {
  const s = await setup(t);
  let last;
  for (let i = 0; i < 31; i++) last = await s.get('/api/ops/summary', SUPER);
  assert.strictEqual(last.status, 429);
});

test('a database that does not answer: deep health says 503 quickly and the summary still answers, database parts unavailable', async (t) => {
  const s = await setup(t, { dbTimeoutMs: 60, healthTimeoutMs: 60 });
  const real = db.prepare.bind(db);
  const never = { get: () => new Promise(() => {}), all: () => new Promise(() => {}), run: () => new Promise(() => {}) };
  db.prepare = (sql) => (/WHERE user_id = \?/.test(sql) ? real(sql) : never); // everything but the sign-in lookup hangs
  const t0 = Date.now();
  const deep = await s.get('/api/health/deep');
  assert.strictEqual(deep.status, 503);
  assert.deepStrictEqual([deep.body.ok, deep.body.db], [false, 'down']);
  const sum = await s.get('/api/ops/summary', SUPER);
  assert.strictEqual(sum.status, 200);
  assert.deepStrictEqual([sum.body.health.db, sum.body.security, sum.body.kiosks], ['down', null, null]);
  assert.ok(Date.now() - t0 < 1500, 'answered within the time limits instead of hanging');
});

test('deep health is public and says almost nothing', async (t) => {
  const s = await setup(t);
  const r = await s.get('/api/health/deep');
  assert.strictEqual(r.status, 200);
  assert.deepStrictEqual(Object.keys(r.body).sort(), ['accountSecurity', 'db', 'ok', 'sweep', 'version']);
  assert.strictEqual(r.headers.get('cache-control'), 'no-store');
});

test('the real POS gate records a till\'s activity (cashiers only), and a refused or non-till request records nothing', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  db = freshDb();
  process.env.POS_SELL_LIMIT_PER_MIN = '100000';
  const liveOps = require('../utils/ops'); // the process-wide instance the POS gate writes to
  delete require.cache[require.resolve('./pos')];
  const app = express();
  app.use(express.json(), require('./pos')); // mounted at the root: the route below is /menu
  const server = await new Promise((r) => { const sv = app.listen(0, '127.0.0.1', () => r(sv)); });
  t.after(() => server.close());
  const call = (who) => fetch(`http://127.0.0.1:${server.address().port}/menu`, { headers: { Authorization: `Bearer ${sign(db.raw.prepare('SELECT * FROM users WHERE user_id = ?').get(who))}` } });
  const before = liveOps.tillList(Date.now()).length;
  assert.strictEqual((await call(HEAD)).status, 200);
  assert.strictEqual((await call(CUST)).status, 403);
  assert.strictEqual(liveOps.tillList(Date.now()).length, before, 'a manager or a customer is not a till');
  assert.strictEqual((await call(CASH)).status, 200);
  const list = liveOps.tillList(Date.now());
  assert.deepStrictEqual(list.filter((x) => x.userId === CASH).map((x) => [x.cinemaId, x.activity]), [[1, 'ACTIVE']]);
});

test('system warnings for the notification bell: database, security bursts, offline and old-agent kiosks, a fresh restart; each with a stable key', async (t) => {
  const s = await setup(t);
  assert.deepStrictEqual((await s.router.systemWarnings()).map((w) => w.code), ['RESTARTED'], 'a quiet system: only "just restarted"');
  for (let i = 0; i < 10; i++) s.audit('LOGIN_LOCKED', 'WARN', new Date(NOW - 5 * 60_000).toISOString());
  const d = db.raw.prepare("INSERT INTO kiosk_devices (device_id, label, status, cinema_id, public_key, last_seen_at, agent_version, created_by, created_at) VALUES (?, ?, 'ACTIVE', 1, 'k', ?, ?, 1, 'x')");
  d.run(1, 'Front', new Date(NOW - 30 * 60_000).toISOString(), '0.2.0'); d.run(2, 'Old PC', new Date(NOW - 30 * 60_000).toISOString(), '0.1.0'); d.run(3, 'Fine', new Date(NOW - 20_000).toISOString(), '0.2.0');
  t.mock.timers.setTime(NOW + 20_000); // past the 15 s cache of the database parts
  const w = await s.router.systemWarnings();
  assert.deepStrictEqual(w.map((x) => [x.code, x.severity]).sort(), [['KIOSK_OFFLINE', 'warn'], ['KIOSK_UNKNOWN', 'info'], ['RESTARTED', 'info'], ['SECURITY_ATTENTION', 'warn']]);
  assert.deepStrictEqual(w.find((x) => x.code === 'KIOSK_OFFLINE').params, { count: 1, labels: ['Front'] });
  assert.ok(w.every((x) => /^sys:/.test(x.key)) && new Set(w.map((x) => x.key)).size === w.length);
  assert.ok(!/@|password|token/i.test(JSON.stringify(w)));
});
