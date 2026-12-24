// Telegram (send-only, one admin chat) against a LOCAL stub of the Telegram API on 127.0.0.1: no real message is ever sent, no network, no .env.
// Real POS void routes, real branch closure route, real report code, in-memory SQLite.
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const crypto = require('crypto');
const express = require('express');

process.env.JWT_SECRET ||= 'test-only-secret';
process.env.POS_SELL_LIMIT_PER_MIN = '100000';
process.env.POS_VOID_LIMIT_PER_MIN = '100000';
let db;
require.cache[require.resolve('../db')] = { exports: { getDb: () => db, USE_POSTGRES: false, USE_ORACLE: false }, loaded: true };
const { sign } = require('../config/auth');
const { freshDb } = require('./posTestKit');
const { shopDay } = require('../utils/shopTime');
const { buildReport } = require('../pos/report');
const telegram = require('../utils/telegram');
const createNotificationsRouter = require('./notifications');

const TOKEN = '123456789:AAAbbbCCCdddEEEfffGGGhhhIIIjjjKKK';
const CHAT = '-1001234567890';
const A = 1, MGR1 = 4, HEAD = 5, SUPER = 6, CUST = 7, TICKET = 9, MGR2 = 10;
const ROLE = { [A]: 'POS_STAFF', [MGR1]: 'MANAGER', [HEAD]: 'MANAGER', [SUPER]: 'SUPERADMIN', [CUST]: 'CUSTOMER', [TICKET]: 'TICKET_STAFF', [MGR2]: 'MANAGER' };
const REASON = 'Customer returned the popcorn, it was cold';
const CLOSURE_REASON = 'Water leak in the hall, closing for repairs';
const until = async (fn, ms = 3000) => { const t0 = Date.now(); while (!fn()) { if (Date.now() - t0 > ms) throw new Error('timed out waiting'); await new Promise((r) => setTimeout(r, 10)); } };
const quiet = (ms = 300) => new Promise((r) => setTimeout(r, ms));

// The stub: records what Telegram would receive. mode: ok | fail | hang | slow
async function startStub(t) {
  const stub = { msgs: [], mode: 'ok', delay: 0, open: 0, maxOpen: 0 };
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      stub.open += 1; stub.maxOpen = Math.max(stub.maxOpen, stub.open);
      const rec = { path: req.url, body: JSON.parse(raw || '{}'), at: Date.now() };
      const done = (code, body) => { stub.open -= 1; res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
      if (stub.mode === 'hang') return; // never answers: the client's timeout must save the day
      stub.msgs.push(rec);
      setTimeout(() => (stub.mode === 'fail' ? done(500, { ok: false, description: `secret ${TOKEN}` }) : done(200, { ok: true })), stub.delay);
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => { server.closeAllConnections?.(); server.close(); });
  stub.base = `http://127.0.0.1:${server.address().port}`;
  return stub;
}

async function setup(t, { configured = true, label } = {}) {
  db = freshDb();
  db.raw.exec(`CREATE TABLE branch_closure_requests (request_id INTEGER PRIMARY KEY AUTOINCREMENT, branch_id INTEGER, requested_by INTEGER, action TEXT, reason TEXT,
    status TEXT NOT NULL DEFAULT 'PENDING', decided_by INTEGER, decided_at TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP);
    CREATE UNIQUE INDEX one_open_closure ON branch_closure_requests (branch_id) WHERE status = 'PENDING';`);
  const stub = await startStub(t);
  telegram._test.reset(); telegram._test.setGap(0);
  process.env.TELEGRAM_API_BASE = stub.base;
  if (configured) { process.env.TELEGRAM_BOT_TOKEN = TOKEN; process.env.TELEGRAM_ADMIN_CHAT_ID = CHAT; } else { delete process.env.TELEGRAM_BOT_TOKEN; delete process.env.TELEGRAM_ADMIN_CHAT_ID; }
  if (label === undefined) delete process.env.TELEGRAM_ENV_LABEL; else process.env.TELEGRAM_ENV_LABEL = label;
  const logs = [];
  t.mock.method(console, 'error', (...a) => logs.push(a.map(String).join(' ')));
  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json());
  app.use('/pos', [require('./pos'), require('./posVoid')]);
  app.use('/api', require('./branchClosure'));
  app.use('/api/telegram', require('./telegram')());
  app.use('/api/notifications', createNotificationsRouter({ systemWarnings: async () => [] }));
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (who, method, p, body) => {
    const res = await fetch(base + p, { method, headers: { 'Content-Type': 'application/json', ...(who ? { Authorization: `Bearer ${sign({ user_id: who, username: 'x', role: ROLE[who] })}` } : {}) }, body: method === 'GET' ? undefined : body && JSON.stringify(body) });
    const text = await res.text();
    let json = null; try { json = JSON.parse(text); } catch { /* not json */ }
    return { status: res.status, body: json, text };
  };
  const s = {
    stub, logs, call, raw: db.raw,
    sale: async (who = A) => (await call(who, 'POST', '/pos/sales', { clientTxnId: crypto.randomUUID(), items: [{ itemId: 1, qty: 2 }], tenderedCents: 5000 })).body.sale,
    ask: async (who = A) => { const sale = await s.sale(who); return { sale, res: await call(who, 'POST', `/pos/sales/${sale.saleId}/void-requests`, { reason: REASON }) }; },
  };
  return s;
}

test('not configured (no token or chat id, or malformed ones): status says so, test and report are refused, events send nothing, no outbound call', async (t) => {
  const s = await setup(t, { configured: false });
  const st = await s.call(SUPER, 'GET', '/api/telegram/status');
  assert.deepStrictEqual([st.status, st.body.configured, st.body.recipients, st.body.environment], [200, false, 0, null]);
  assert.strictEqual((await s.call(SUPER, 'POST', '/api/telegram/test')).body.code, 'NOT_CONFIGURED');
  assert.strictEqual((await s.call(SUPER, 'POST', '/api/telegram/report')).status, 503);
  const r = await s.ask();
  assert.strictEqual(r.res.status, 201, 'a void request is created as usual');
  await telegram.alertWarnings([{ code: 'DB_DOWN', key: 'sys:DB_DOWN', severity: 'critical', params: {} }]);
  process.env.TELEGRAM_BOT_TOKEN = 'not-a-token'; process.env.TELEGRAM_ADMIN_CHAT_ID = 'abc';
  assert.strictEqual(telegram.status().configured, false, 'a malformed token or chat id is not "configured"');
  await quiet();
  assert.strictEqual(s.stub.msgs.length, 0);
});

test('only the Superadmin may use it; the recipient can never come from the request', async (t) => {
  const s = await setup(t);
  for (const who of [null, A, CUST, TICKET, MGR1, HEAD, MGR2]) {
    for (const [m, p] of [['GET', '/api/telegram/status'], ['POST', '/api/telegram/test'], ['POST', '/api/telegram/report']]) {
      const r = await s.call(who, m, p, { chat_id: '999999', chatId: '999999' });
      assert.ok([401, 403].includes(r.status), `${who} ${m} ${p} -> ${r.status}`);
    }
  }
  assert.strictEqual(s.stub.msgs.length, 0);
  const ok = await s.call(SUPER, 'POST', '/api/telegram/test', { chat_id: '999999', chatId: '999999', token: 'x', text: 'hello' });
  assert.strictEqual(ok.status, 200);
  assert.strictEqual(s.stub.msgs.length, 1);
  assert.strictEqual(s.stub.msgs[0].body.chat_id, CHAT, 'only the configured admin chat');
  assert.ok(!/hello/.test(s.stub.msgs[0].body.text), 'the request cannot choose the text');
});

test('Send test message: labelled [TEST], carries the time, and the token and chat id are never in an answer or a log', async (t) => {
  const s = await setup(t);
  const st = await s.call(SUPER, 'GET', '/api/telegram/status');
  assert.deepStrictEqual([st.body.configured, st.body.recipients, st.body.environment], [true, 1, 'TEST']);
  const r = await s.call(SUPER, 'POST', '/api/telegram/test');
  assert.strictEqual(r.status, 200); assert.strictEqual(r.body.ok, true);
  const m = s.stub.msgs[0];
  assert.strictEqual(m.path, `/bot${TOKEN}/sendMessage`);
  assert.match(m.body.text, /^\[TEST\] Test message/);
  assert.match(m.body.text, /Sent \d{4}-\d\d-\d\d \d\d:\d\d \(Phnom Penh time\)/);
  assert.match(m.body.text, /[\u1780-\u17FF]/, 'Khmer line present');
  const after = await s.call(SUPER, 'GET', '/api/telegram/status');
  assert.strictEqual(after.body.last.kind, 'test'); assert.strictEqual(after.body.last.ok, true);
  for (const x of [r.text, st.text, after.text, s.logs.join('\n')]) assert.ok(!x.includes(TOKEN) && !x.includes(CHAT) && !/1234567890/.test(x), x.slice(0, 120));
  const audit = s.raw.prepare("SELECT action, detail_json FROM audit_log WHERE action = 'TELEGRAM_TEST_SENT'").all();
  assert.strictEqual(audit.length, 1);
});

test('the TEST label: default TEST, any other label shown, only PRODUCTION removes it', async (t) => {
  const s = await setup(t);
  await s.call(SUPER, 'POST', '/api/telegram/test');
  assert.match(s.stub.msgs[0].body.text, /^\[TEST\] /);
  process.env.TELEGRAM_ENV_LABEL = ''; assert.strictEqual(telegram.status().environment, 'TEST', 'empty means TEST, never "no label"');
  process.env.TELEGRAM_ENV_LABEL = 'staging'; assert.strictEqual(telegram.status().environment, 'STAGING');
  process.env.TELEGRAM_ENV_LABEL = 'PRODUCTION'; assert.strictEqual(telegram.status().environment, 'PRODUCTION');
  telegram._test.reset(); telegram._test.setGap(0);
  await s.call(SUPER, 'POST', '/api/telegram/test');
  assert.ok(!/^\[/.test(s.stub.msgs[1].body.text), 'production messages carry no [TEST]');
});

test("Send today's report: the same figures as the POS report, the time it was made, POS only, no customer or receipt data", async (t) => {
  const s = await setup(t);
  const sale1 = await s.sale(), sale2 = await s.sale();
  assert.ok(sale1 && sale2);
  const q = await s.ask(); // one void request waiting
  assert.strictEqual(q.res.status, 201);
  await until(() => s.stub.msgs.length >= 1); // the void alert
  s.stub.msgs.length = 0;
  const r = await s.call(SUPER, 'POST', '/api/telegram/report');
  assert.strictEqual(r.status, 200);
  const text = s.stub.msgs[0].body.text;
  const rep = await buildReport(db, { from: shopDay(new Date()), to: shopDay(new Date()), byCinema: true });
  const $ = (c) => `$${(c / 100).toFixed(2)}`;
  assert.match(text, /^\[TEST\] POS report so far today, \d{4}-\d\d-\d\d \(Phnom Penh time\)/);
  assert.match(text, /Report generated: \d{4}-\d\d-\d\d \d\d:\d\d \(Phnom Penh time\)\. The day is not over/);
  assert.ok(text.includes(`Gross: ${$(rep.grossCents)} (${rep.salesCount} sales)`), text);
  assert.ok(text.includes(`Refunds: ${$(rep.voidCents)} (${rep.voidCount} completed)`));
  assert.ok(text.includes(`Net POS: ${$(rep.netCents)}`));
  assert.ok(rep.salesCount >= 3 && rep.grossCents > 0);
  assert.ok(text.includes(`- Aeon: net ${$(rep.byCinema.find((c) => c.name === 'Aeon').netCents)}`), 'per-branch lines');
  assert.match(text, /1 void request\(s\); 0 approved, cash not yet returned/);
  assert.match(text, /Online bookings are not included or added/);
  assert.ok(!/online (paid|revenue)/i.test(text.replace(/Online bookings are not included or added\./, '')), 'no online figure');
  for (const secret of [REASON, sale1.receiptNo, sale2.receiptNo, q.sale.receiptNo, 'cashA', 'username']) assert.ok(!text.includes(secret), `leaked ${secret}`);
});

test('concurrent duplicate sends: two clicks at once send one message; the second is refused SEND_IN_PROGRESS', async (t) => {
  const s = await setup(t);
  s.stub.delay = 200;
  const [a, b] = await Promise.all([s.call(SUPER, 'POST', '/api/telegram/report'), s.call(SUPER, 'POST', '/api/telegram/test')]);
  assert.deepStrictEqual([a.status, b.status].sort(), [200, 409]);
  assert.strictEqual([a, b].find((x) => x.status === 409).body.code, 'SEND_IN_PROGRESS');
  await quiet();
  assert.strictEqual(s.stub.msgs.length, 1);
  const again = await s.call(SUPER, 'POST', '/api/telegram/test');
  assert.strictEqual(again.status, 200, 'the lock is released after the send');
});

test('rate limit: 3 manual sends a minute per person, then 429; nothing more reaches Telegram', async (t) => {
  const s = await setup(t);
  for (let i = 0; i < 3; i++) assert.strictEqual((await s.call(SUPER, 'POST', '/api/telegram/test')).status, 200);
  const r = await s.call(SUPER, 'POST', '/api/telegram/test');
  assert.strictEqual(r.status, 429);
  assert.strictEqual(s.stub.msgs.length, 3);
});

test('messages go one at a time and at least the gap apart', async (t) => {
  const s = await setup(t);
  telegram._test.setGap(120); s.stub.delay = 40;
  const w = (n) => ({ code: 'KIOSK_OFFLINE', key: `sys:K${n}`, severity: 'warn', params: { count: 1, labels: [`K${n}`] } });
  await Promise.all([1, 2, 3].map((n) => telegram.alertWarnings([w(n)])));
  assert.strictEqual(s.stub.msgs.length, 3);
  assert.strictEqual(s.stub.maxOpen, 1, 'never two requests in flight');
  assert.ok(s.stub.msgs[1].at - s.stub.msgs[0].at >= 100 && s.stub.msgs[2].at - s.stub.msgs[1].at >= 100, s.stub.msgs.map((m) => m.at).join());
});

test('void request alert: sent once to the admin chat, same key as the in-app notification, nothing about the sale', async (t) => {
  const s = await setup(t);
  const { sale, res } = await s.ask();
  assert.strictEqual(res.status, 201);
  const id = res.body.request.requestId ?? res.body.request.id;
  await until(() => s.stub.msgs.length >= 1);
  const m = s.stub.msgs[0].body;
  assert.strictEqual(m.chat_id, CHAT);
  assert.match(m.text, /^\[TEST\] A void request is waiting for approval\.\nBranch: Aeon\n/);
  for (const secret of [REASON, sale.receiptNo, 'cashA']) assert.ok(!m.text.includes(secret), `leaked ${secret}`);
  const n = await s.call(SUPER, 'GET', '/api/notifications');
  assert.ok(n.body.items.some((i) => i.key === `void-pending:${id}`), 'the same key the bell uses');
  await telegram.alert(`void-pending:${id}`, 'again');
  await quiet();
  assert.strictEqual(s.stub.msgs.length, 1, 'the same event is never sent twice');
});

test('closure request alert: branch name and action only, once; a manager\'s refused request sends nothing', async (t) => {
  const s = await setup(t);
  const ok = await s.call(MGR1, 'POST', '/api/branches/1/closure-requests', { action: 'CLOSE_TEMP', reason: CLOSURE_REASON });
  assert.strictEqual(ok.status, 201);
  await until(() => s.stub.msgs.length >= 1);
  assert.match(s.stub.msgs[0].body.text, /^\[TEST\] A branch temporary closure request is waiting for a decision\.\nBranch: Aeon Mall\n/);
  assert.ok(!s.stub.msgs[0].body.text.includes(CLOSURE_REASON), 'the reason stays in the console');
  assert.strictEqual((await s.call(MGR1, 'POST', '/api/branches/1/closure-requests', { action: 'CLOSE_TEMP', reason: CLOSURE_REASON })).status, 409);
  assert.strictEqual((await s.call(MGR1, 'POST', '/api/branches/2/closure-requests', { action: 'CLOSE_TEMP', reason: CLOSURE_REASON })).status, 403);
  assert.strictEqual((await s.call(MGR1, 'POST', '/api/branches/1/closure-requests', { action: 'CLOSE_TEMP', reason: 'x' })).status, 400);
  await quiet();
  assert.strictEqual(s.stub.msgs.length, 1);
});

test('system warnings: warning and critical are sent once per key; info is not; unknown codes are not', async (t) => {
  const s = await setup(t);
  const list = [
    { code: 'DB_DOWN', key: 'sys:DB_DOWN', severity: 'critical', params: {} },
    { code: 'KIOSK_OFFLINE', key: 'sys:KIOSK_OFFLINE:7', severity: 'warn', params: { count: 1, labels: ['Front desk'] } },
    { code: 'KIOSK_UNKNOWN', key: 'sys:KIOSK_UNKNOWN:8', severity: 'info', params: { count: 1 } },
    { code: 'RESTARTED', key: 'sys:RESTARTED:1', severity: 'info', params: { minutes: 1 } },
    { code: 'SOMETHING_NEW', key: 'sys:NEW', severity: 'warn', params: {} },
  ];
  await telegram.alertWarnings(list);
  await telegram.alertWarnings(list); // the bell polls again: nothing new goes out
  assert.strictEqual(s.stub.msgs.length, 2);
  assert.match(s.stub.msgs[0].body.text, /System warning \(critical\): The database is not answering\./);
  assert.match(s.stub.msgs[1].body.text, /1 kiosk\(s\) offline: Front desk\./);
});

test('concurrent events for the same thing send once; a failed send releases the key so a later event can try again', async (t) => {
  const s = await setup(t);
  s.stub.delay = 100;
  await Promise.all([1, 2, 3, 4].map(() => telegram.alert('void-pending:77', 'x')));
  assert.strictEqual(s.stub.msgs.length, 1);
  s.stub.mode = 'fail';
  const f = await telegram.alert('void-pending:78', 'y');
  assert.strictEqual(f.ok, false);
  s.stub.mode = 'ok';
  const retry = await telegram.alert('void-pending:78', 'y');
  assert.strictEqual(retry.ok, true, 'the failed key was released');
});

test('alerts are capped at 30 an hour; the rest are dropped and counted', async (t) => {
  const s = await setup(t);
  for (let i = 0; i < 33; i++) await telegram.alert(`void-pending:${1000 + i}`, 'z');
  assert.strictEqual(s.stub.msgs.length, 30);
  assert.strictEqual(telegram.status().dropped, 3);
});

test('Telegram failing, hanging or refusing never breaks a void request, a closure request or the report, and never leaks the token', async (t) => {
  const s = await setup(t);
  s.stub.mode = 'fail';
  let t0 = Date.now();
  const bad = await s.ask();
  assert.strictEqual(bad.res.status, 201, 'the void request is created although Telegram refuses');
  assert.ok(Date.now() - t0 < 2000);
  const row = s.raw.prepare('SELECT status FROM pos_void_requests').get();
  assert.strictEqual(row.status, 'PENDING');
  assert.strictEqual((await s.call(MGR1, 'POST', '/api/branches/1/closure-requests', { action: 'CLOSE_TEMP', reason: CLOSURE_REASON })).status, 201);
  const manual = await s.call(SUPER, 'POST', '/api/telegram/test');
  assert.deepStrictEqual([manual.status, manual.body.code], [502, 'SEND_FAILED']);
  assert.ok(!manual.text.includes(TOKEN) && !/secret|description/i.test(manual.text), manual.text);
  await quiet();
  assert.ok(s.logs.some((l) => /telegram: .* not sent \(500\)/.test(l)));
  assert.ok(!s.logs.join('\n').includes(TOKEN));
  // a hanging Telegram: the business request answers at once, the manual send gives up at the timeout
  s.stub.mode = 'hang';
  t0 = Date.now();
  const q = await s.ask();
  assert.strictEqual(q.res.status, 201);
  assert.ok(Date.now() - t0 < 1500, 'not waiting for Telegram');
  const hung = await s.call(SUPER, 'POST', '/api/telegram/test');
  assert.deepStrictEqual([hung.status, hung.body.code], [502, 'SEND_FAILED']);
  assert.ok(!s.logs.join('\n').includes(TOKEN) && /timeout/.test(s.logs.join('\n')));
  // nothing listening at all (connection refused)
  process.env.TELEGRAM_API_BASE = 'http://127.0.0.1:9';
  telegram._test.reset(); telegram._test.setGap(0);
  const refused = await s.call(SUPER, 'POST', '/api/telegram/test');
  assert.strictEqual(refused.body.code, 'SEND_FAILED');
  assert.ok(!s.logs.join('\n').includes(TOKEN));
});

test('a refused or unknown API base falls back to Telegram itself over https, never to an arbitrary host', async (t) => {
  await setup(t);
  for (const base of ['http://evil.example.com', 'ftp://x', 'http://127.0.0.1.evil.com']) {
    process.env.TELEGRAM_API_BASE = base;
    const sent = []; const orig = global.fetch;
    global.fetch = async (url) => { sent.push(String(url)); return { ok: true, arrayBuffer: async () => new ArrayBuffer(0) }; };
    try { await telegram.send('test', 'x'); } finally { global.fetch = orig; }
    assert.ok(sent[0].startsWith('https://api.telegram.org/bot'), `${base} -> ${sent[0].slice(0, 40)}`);
  }
});
