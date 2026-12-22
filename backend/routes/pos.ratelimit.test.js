// POS sale rate limit: per signed-in user, not per IP. Every request here comes from 127.0.0.1, like tills behind one shop router.
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const express = require('express');

process.env.JWT_SECRET ||= 'test-only-secret';
process.env.POS_SELL_LIMIT_PER_MIN = '3'; // read when routes/pos.js loads
let db;
require.cache[require.resolve('../db')] = { exports: { getDb: () => db } };
const { sign } = require('../config/auth');
const { freshDb } = require('./posTestKit');
const posRouter = require('./pos');

let nextBase = 100;
// Buckets live as long as the module, so every test gets its own three tills (cashiers 0, 1 at cinema 1; 2 at cinema 2).
async function setup(t) {
  db = freshDb();
  const base = nextBase;
  nextBase += 10;
  db.raw.exec(`INSERT INTO users (user_id, username, role, cinema_id) VALUES (${base},'t0','POS_STAFF',1),(${base + 1},'t1','POS_STAFF',1),(${base + 2},'t2','POS_STAFF',2)`);
  const app = express();
  app.use(express.json());
  app.set('trust proxy', 1); // as in server.js: a client-sent X-Forwarded-For must not pick its own bucket
  app.use('/pos', posRouter);
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  t.after(() => server.close());
  const sale = async (n, headers = {}) => {
    const who = n === null ? null : base + n;
    const res = await fetch(`http://127.0.0.1:${server.address().port}/pos/sales`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(who ? { Authorization: `Bearer ${sign({ user_id: who, username: 'x', role: 'POS_STAFF' })}` } : {}), ...headers },
      body: JSON.stringify({ clientTxnId: crypto.randomUUID(), items: [{ itemId: 2, qty: 1 }], tenderedCents: 500 }),
    });
    return { status: res.status, retryAfter: res.headers.get('retry-after') };
  };
  return { sale, raw: db.raw };
}
const sales = (raw) => raw.prepare('SELECT COUNT(*) n FROM pos_sales').get().n;

test('one cashier is limited, a refused sale is not recorded, and the answer says when to retry', async (t) => {
  const { sale, raw } = await setup(t);
  for (let i = 0; i < 3; i++) assert.strictEqual((await sale(0)).status, 201);
  const over = await sale(0);
  assert.strictEqual(over.status, 429);
  assert.ok(Number(over.retryAfter) > 0);
  assert.strictEqual(sales(raw), 3);
});

test('other cashiers on the same IP address are not held back by one busy cashier', async (t) => {
  const { sale } = await setup(t);
  for (let i = 0; i < 4; i++) await sale(0); // cashier 0 is now over the limit
  assert.strictEqual((await sale(0)).status, 429);
  assert.strictEqual((await sale(1)).status, 201); // same cinema, same IP
  assert.strictEqual((await sale(2)).status, 201); // other cinema, same IP
});

test('each cashier gets the full allowance', async (t) => {
  const { sale } = await setup(t);
  for (const who of [0, 1, 2]) for (let i = 0; i < 3; i++) assert.strictEqual((await sale(who)).status, 201, `cashier ${who} sale ${i + 1}`);
  for (const who of [0, 1, 2]) assert.strictEqual((await sale(who)).status, 429);
});

test('requests without a valid login are refused before they are counted: they cannot use up a cashier\'s allowance', async (t) => {
  const { sale } = await setup(t);
  for (let i = 0; i < 10; i++) assert.strictEqual((await sale(null)).status, 401);
  for (let i = 0; i < 3; i++) assert.strictEqual((await sale(0)).status, 201);
});

test('a client-sent X-Forwarded-For does not change the bucket', async (t) => {
  const { sale } = await setup(t);
  for (let i = 0; i < 3; i++) assert.strictEqual((await sale(0, { 'X-Forwarded-For': `10.0.0.${i}` })).status, 201);
  assert.strictEqual((await sale(0, { 'X-Forwarded-For': '10.9.9.9' })).status, 429);
});
