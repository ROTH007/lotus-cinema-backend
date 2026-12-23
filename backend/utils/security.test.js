// CORS exact-origin allowlist and the missing X-Powered-By header, over a real HTTP server.
const test = require('node:test');
const assert = require('node:assert');
const express = require('express');
const { applySecurity, allowedOrigins } = require('./security');

async function start(env) {
  const app = express();
  applySecurity(app, env);
  app.get('/x', (req, res) => res.json({ ok: true }));
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  const url = `http://127.0.0.1:${server.address().port}/x`;
  return { server, get: (origin) => fetch(url, { headers: origin ? { Origin: origin } : {} }), preflight: (origin) => fetch(url, { method: 'OPTIONS', headers: { Origin: origin, 'Access-Control-Request-Method': 'GET' } }) };
}

test('only the exact configured origins get CORS headers', async (t) => {
  const s = await start({ CORS_ORIGINS: 'https://app.example.com, https://other.example.com:8443' });
  t.after(() => s.server.close());
  for (const ok of ['https://app.example.com', 'https://other.example.com:8443']) {
    const r = await s.get(ok);
    assert.strictEqual(r.headers.get('access-control-allow-origin'), ok);
    assert.match(r.headers.get('vary') || '', /Origin/i);
  }
  for (const bad of ['https://evil.example.com', 'http://app.example.com', 'https://app.example.com:8443', 'https://sub.app.example.com', 'https://app.example.com.evil.com', 'null', 'http://localhost:5173']) {
    const r = await s.get(bad);
    assert.strictEqual(r.headers.get('access-control-allow-origin'), null, bad);
    const p = await s.preflight(bad);
    assert.strictEqual(p.headers.get('access-control-allow-origin'), null, `preflight ${bad}`);
  }
  assert.strictEqual((await s.get(null)).headers.get('access-control-allow-origin'), null); // no Origin header: no CORS headers, request still served
  assert.strictEqual((await s.get(null)).status, 200);
});

test('never a wildcard: * and path or port-less junk in CORS_ORIGINS are dropped, and the dev servers are the fallback', async (t) => {
  const errors = []; const real = console.error; console.error = (m) => errors.push(m); t.after(() => { console.error = real; });
  for (const junk of ['*', 'https://app.example.com/', 'app.example.com', 'https://app.example.com/path']) {
    assert.ok(allowedOrigins({ CORS_ORIGINS: junk }).every((o) => /^http:\/\/(localhost|127\.0\.0\.1):517\d$/.test(o)), junk);
  }
  assert.ok(errors.length >= 4);
  const s = await start({ CORS_ORIGINS: '*' });
  t.after(() => s.server.close());
  assert.strictEqual((await s.get('https://evil.example.com')).headers.get('access-control-allow-origin'), null);
  assert.strictEqual((await s.get('http://localhost:5173')).headers.get('access-control-allow-origin'), 'http://localhost:5173');
});

test('not set: the dev servers only', async (t) => {
  const s = await start({});
  t.after(() => s.server.close());
  assert.strictEqual((await s.get('https://evil.example.com')).headers.get('access-control-allow-origin'), null);
});

test('the response does not say it is Express', async (t) => {
  const s = await start({});
  t.after(() => s.server.close());
  assert.strictEqual((await s.get(null)).headers.get('x-powered-by'), null);
});
