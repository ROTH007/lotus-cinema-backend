// Void actions are limited per signed-in user, not per IP: tills in one shop share a router address.
const test = require('node:test');
const assert = require('node:assert');
const express = require('express');

process.env.JWT_SECRET ||= 'test-only-secret';
process.env.POS_SELL_LIMIT_PER_MIN = '100000';
process.env.POS_VOID_LIMIT_PER_MIN = '3'; // read when routes/posVoid.js loads
let db;
require.cache[require.resolve('../db')] = { exports: { getDb: () => db } };
const { sign } = require('../config/auth');
const { freshDb } = require('./posTestKit');
const posRouter = require('./pos');
const voidRouter = require('./posVoid');

async function setup(t) {
  db = freshDb();
  const app = express();
  app.use(express.json());
  app.set('trust proxy', 1);
  app.use('/pos', [posRouter, voidRouter]);
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  t.after(() => server.close());
  const call = async (who, method, path, body) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/pos${path}`, {
      method,
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${sign({ user_id: who, username: 'x', role: who < 4 ? 'POS_STAFF' : 'MANAGER' })}` },
      body: body && JSON.stringify(body),
    });
    return { status: res.status, retryAfter: res.headers.get('retry-after') };
  };
  return { call, raw: db.raw };
}

test('one cashier is limited, a refused action changes nothing, and other users on the same IP are not held back', async (t) => {
  const { call, raw } = await setup(t);
  // user 1 (cashier A): three attempts allowed (each is a 404 here: no such sale), the fourth is refused for speed
  for (let i = 0; i < 3; i++) assert.strictEqual((await call(1, 'POST', '/sales/999/void-requests', { reason: 'a long enough reason' })).status, 404);
  const over = await call(1, 'POST', '/sales/999/void-requests', { reason: 'a long enough reason' });
  assert.strictEqual(over.status, 429);
  assert.ok(Number(over.retryAfter) > 0);
  assert.strictEqual((await call(1, 'POST', '/void-requests/1/cancel')).status, 429); // the limit is shared by every void action of the user
  // the same IP, other users: unaffected
  assert.strictEqual((await call(2, 'POST', '/sales/999/void-requests', { reason: 'a long enough reason' })).status, 404);
  assert.strictEqual((await call(4, 'POST', '/void-requests/1/approve', {})).status, 404); // a manager has their own allowance
  // reading is not limited
  for (let i = 0; i < 5; i++) assert.strictEqual((await call(1, 'GET', '/void-requests')).status, 200);
  assert.strictEqual(raw.prepare('SELECT COUNT(*) n FROM pos_void_requests').get().n, 0);
});
