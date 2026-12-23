// Sign-in throttling, generic errors and security logging over the real /api/auth/login route.
// In-memory SQLite, no network, no .env. Each test uses its own IPs (X-Forwarded-For, trust proxy 1) and accounts, because the counters are shared inside one process.
const test = require('node:test');
const assert = require('node:assert');
const Database = require('better-sqlite3');
const bcrypt = require('bcryptjs');
const express = require('express');

process.env.JWT_SECRET ||= 'test-only-secret';
const raw = new Database(':memory:');
const PW = 'correct-horse-battery';
const hash = bcrypt.hashSync(PW, 4);
raw.exec(`
  CREATE TABLE users (user_id INTEGER PRIMARY KEY, username TEXT, email TEXT, password_hash TEXT, role TEXT, full_name TEXT, phone TEXT, cinema_id INTEGER, status TEXT NOT NULL DEFAULT 'ACTIVE', token_version INTEGER NOT NULL DEFAULT 0, must_change_password INTEGER NOT NULL DEFAULT 0, password_expires_at TEXT, password_changed_at TEXT, status_reason TEXT, status_changed_at TEXT, status_changed_by INTEGER);
  CREATE TABLE audit_log (audit_id INTEGER PRIMARY KEY AUTOINCREMENT, actor_type TEXT, actor_id INTEGER, action TEXT, entity TEXT, entity_id INTEGER, severity TEXT, detail_json TEXT, ip TEXT, created_at TEXT);
`);
const ins = raw.prepare('INSERT INTO users (user_id,username,email,password_hash,role) VALUES (?,?,?,?,?)');
for (let i = 1; i <= 60; i++) ins.run(i, `till${i}`, `till${i}@x.test`, hash, 'POS_STAFF');
ins.run(100, 'shopper', 'shopper@x.test', hash, 'CUSTOMER');
ins.run(101, 'google', 'g@x.test', null, 'CUSTOMER');
const db = { prepare: (sql) => { const s = raw.prepare(sql); return { get: async (...a) => s.get(...a), run: async (...a) => s.run(...a), all: async (...a) => s.all(...a) }; } };
require.cache[require.resolve('../db')] = { exports: { getDb: () => db } };

let server; let base;
test.before(async () => {
  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json());
  app.use('/api/auth', require('./auth'));
  server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  base = `http://127.0.0.1:${server.address().port}/api/auth/login`;
});
test.after(() => server.close());

async function login(ip, who, password, body) {
  const res = await fetch(base, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': ip }, body: JSON.stringify(body || { email: who, password }) });
  return { status: res.status, retry: res.headers.get('retry-after'), body: await res.json() };
}
const audit = (action) => raw.prepare('SELECT * FROM audit_log WHERE action = ?').all(action);

test('every failure looks the same: wrong password, unknown account, Google-only account', async () => {
  const a = await login('10.0.0.1', 'till1', 'nope');
  const b = await login('10.0.0.1', 'nobody-at-all', 'nope');
  const c = await login('10.0.0.1', 'g@x.test', 'nope');
  for (const r of [a, b, c]) assert.deepStrictEqual([r.status, r.body], [401, { error: 'Wrong email or password' }]);
});

test('a body that is not two strings is a plain 400, not a crash', async () => {
  for (const body of [{ email: { $ne: 1 }, password: 'x' }, { email: 'till1', password: ['x'] }, { email: 'till1' }, {}]) {
    const r = await login('10.0.0.2', null, null, body);
    assert.strictEqual(r.status, 400);
  }
});

test('8 wrong passwords lock that IP out of that account (even with the right password); another IP still signs in', async () => {
  for (let i = 0; i < 8; i++) assert.strictEqual((await login('10.0.1.1', 'till2', 'wrong')).status, 401);
  const locked = await login('10.0.1.1', 'till2', PW);
  assert.strictEqual(locked.status, 429);
  assert.ok(Number(locked.retry) > 0);
  assert.strictEqual(locked.body.token, undefined);
  // same account by email, same IP: still locked (one counter per account, however it is typed)
  assert.strictEqual((await login('10.0.1.1', 'till2@x.test', PW)).status, 429);
  // the real owner elsewhere, and a different account on the locked IP
  assert.strictEqual((await login('10.0.1.2', 'till2', PW)).status, 200);
  assert.strictEqual((await login('10.0.1.1', 'till3', PW)).status, 200);
});

test('a cinema sharing one router address: many tills with typos are not locked out', async () => {
  for (let i = 10; i < 40; i++) assert.strictEqual((await login('10.0.2.1', `till${i}`, 'typo')).status, 401); // 30 tills, one typo each
  for (let i = 10; i < 40; i++) assert.strictEqual((await login('10.0.2.1', `till${i}`, PW)).status, 200);
  assert.strictEqual((await login('10.0.2.1', 'till50', PW)).status, 200);
});

test('guessing at one account from many IPs hits the account limit, but the owner at a known IP gets in', async () => {
  assert.strictEqual((await login('10.0.3.1', 'till4', PW)).status, 200); // the owner signs in once from the cinema
  for (let i = 0; i < 30; i++) assert.strictEqual((await login(`10.1.3.${i}`, 'till4', 'guess')).status, 401);
  assert.strictEqual((await login('10.1.4.1', 'till4', PW)).status, 429); // a new IP, even with the right password
  assert.strictEqual((await login('10.0.3.1', 'till4', PW)).status, 200); // the owner's known IP
});

test('an account that does not exist is throttled exactly like one that does (nothing to tell them apart)', async () => {
  const real = []; const fake = [];
  for (let i = 0; i < 10; i++) { real.push((await login('10.0.5.1', 'till5', 'x')).status); fake.push((await login('10.0.5.2', 'ghost-account', 'x')).status); }
  assert.deepStrictEqual(real, fake);
  assert.deepStrictEqual(real.slice(8), [429, 429]); // from the 9th try
  assert.deepStrictEqual(real.slice(0, 8), Array(8).fill(401));
});

test('staff failures, lockouts and sign-ins reach the audit log; nothing typed in the box does', async () => {
  const lines = []; const real = console.log; console.log = (l) => lines.push(String(l));
  try {
    const secretTypedAsName = 'MyP@ssw0rd-pasted-in-the-wrong-box';
    await login('10.0.6.1', 'till6', 'bad');
    await login('10.0.6.1', secretTypedAsName, 'bad');
    for (let i = 0; i < 8; i++) await login('10.0.6.3', 'till7', 'bad'); // the 8th failure locks
    await login('10.0.6.4', 'till8', PW);
    await login('10.0.6.4', 'shopper', 'bad'); // customer failures: stdout only
    const all = lines.join('\n');
    assert.ok(!all.includes(secretTypedAsName) && !all.includes(PW) && !all.includes('bad"'));
    assert.match(all, /"security":"LOGIN_FAILED"/);
    assert.match(all, /"security":"LOGIN_OK"/);
  } finally { console.log = real; }
  const failed = audit('LOGIN_FAILED').filter((r) => r.actor_id === 6 || r.actor_id === 7);
  assert.ok(failed.length >= 2);
  assert.ok(failed.every((r) => r.severity === 'WARN' && r.ip === '10.0.6.1' || r.ip === '10.0.6.3'));
  const locked = audit('LOGIN_LOCKED').filter((r) => r.actor_id === 7);
  assert.strictEqual(locked.length, 1);
  assert.strictEqual(locked[0].severity, 'ALERT');
  assert.ok(audit('LOGIN_OK').some((r) => r.actor_id === 8));
  assert.ok(!audit('LOGIN_FAILED').some((r) => r.actor_id === 100)); // customers are not written to the table
  assert.ok(!JSON.stringify(raw.prepare('SELECT * FROM audit_log').all()).includes(PW));
});
