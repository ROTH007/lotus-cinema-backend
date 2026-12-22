const test = require('node:test');
const assert = require('node:assert');
const express = require('express');
const { rateLimit } = require('./rateLimit');

async function server(t, opts) {
  const app = express();
  app.use((req, res, next) => { req.user = { id: Number(req.headers['x-user']) || 0 }; next(); });
  app.get('/x', rateLimit(opts), (req, res) => res.json({ ok: true }));
  const s = await new Promise((r) => { const v = app.listen(0, '127.0.0.1', () => r(v)); });
  t.after(() => s.close());
  return (user) => fetch(`http://127.0.0.1:${s.address().port}/x`, { headers: { 'x-user': String(user) } }).then((r) => r.status);
}

test('default: one bucket per IP, so two users on one IP share it (the old behaviour)', async (t) => {
  const hit = await server(t, { max: 2, windowMs: 60_000 });
  assert.deepStrictEqual([await hit(1), await hit(2), await hit(1)], [200, 200, 429]);
});

test('key: one bucket per key', async (t) => {
  const hit = await server(t, { max: 2, windowMs: 60_000, key: (req) => `u${req.user.id}` });
  assert.deepStrictEqual([await hit(1), await hit(1), await hit(1)], [200, 200, 429]);
  assert.deepStrictEqual([await hit(2), await hit(2), await hit(2)], [200, 200, 429]);
});

test('key returning nothing falls back to the IP', async (t) => {
  const hit = await server(t, { max: 1, windowMs: 60_000, key: () => undefined });
  assert.deepStrictEqual([await hit(1), await hit(2)], [200, 429]);
});

test('the window resets', async (t) => {
  const hit = await server(t, { max: 1, windowMs: 150 });
  assert.strictEqual(await hit(1), 200);
  assert.strictEqual(await hit(1), 429);
  await new Promise((r) => setTimeout(r, 200));
  assert.strictEqual(await hit(1), 200);
});
