// Agent tests: real HTTP on 127.0.0.1 on a FREE port chosen per test (never 4002, which a running kiosk agent may hold), fake backend in memory. No database, no network.
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const http = require('http');
const { createAgent, signingText } = require('./agent');
const K = require('../backend/kiosk/crypto');

const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519', {
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});
const ORIGIN = 'http://localhost:5175';

function fakeBackend() {
  const device = { status: 'ACTIVE', public_key: publicKey, last_counter: 0 };
  const calls = [];
  const fetchImpl = async (url, init) => {
    const path = new URL(url).pathname;
    const body = JSON.parse(init.body);
    const h = init.headers;
    const signed = { deviceId: Number(h['X-Kiosk-Device']), counter: Number(h['X-Kiosk-Counter']), ts: h['X-Kiosk-Ts'], method: 'POST', path, body };
    const ok = K.verifyDeviceRequest(device, signed, h['X-Kiosk-Signature']);
    calls.push({ path, body, ok, staff: h.Authorization });
    if (ok) device.last_counter = signed.counter;
    const data = {
      '/api/kiosk/verify': { result: 'VALID', ticket: { reference: 'LC1' } },
      '/api/kiosk/print-start': { printSessionId: 'ps_1', ticket: { reference: 'LC1' } },
      '/api/kiosk/print-result': { printStatus: 'PRINTED' },
      '/api/kiosk/heartbeat': { ok: true },
    }[path];
    return { status: ok ? 200 : 401, json: async () => (ok ? data : { code: 'DEVICE_AUTH_FAILED' }) };
  };
  return { calls, fetchImpl };
}

// a free port: listen on 0, read it, close. The agent's Host allow-list is built from the same number.
const freePort = () => new Promise((resolve) => { const s = http.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });

async function withAgent(fn) {
  const backend = fakeBackend();
  const port = await freePort();
  const server = createAgent({ config: { backendUrl: 'http://backend.invalid', deviceId: 7, counter: 0 }, privateKey, fetchImpl: backend.fetchImpl, port });
  await new Promise((r) => server.listen(port, '127.0.0.1', r));
  const post = async (route, body, origin = ORIGIN, staff) => {
    const res = await fetch(`http://127.0.0.1:${port}${route}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: origin, Connection: 'close', ...(staff ? { Authorization: staff } : {}) },
      body: JSON.stringify(body),
    });
    return { status: res.status, data: await res.json() };
  };
  try {
    await fn(post, backend, port);
  } finally {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
}

test('signing text is identical in the agent and the backend', () => {
  const req = { deviceId: 1, counter: 2, ts: 't', method: 'POST', path: '/p', body: { a: 1 } };
  assert.strictEqual(signingText(req), K.signingText(req));
});

test('scan, print (double tap) and result are signed and accepted', () =>
  withAgent(async (post, backend) => {
    const scan = await post('/agent/v1/scan', { token: 'x'.repeat(43) });
    assert.strictEqual(scan.data.result, 'VALID');
    assert.strictEqual(JSON.stringify(scan.data).includes('x'.repeat(43)), false);
    const [a, b] = await Promise.all([post('/agent/v1/print', { verifyId: scan.data.verifyId }), post('/agent/v1/print', { verifyId: scan.data.verifyId })]);
    assert.strictEqual(a.data.printId, b.data.printId);
    assert.strictEqual(backend.calls.filter((c) => c.path === '/api/kiosk/print-start').length, 1);
    const done = await post('/agent/v1/print/result', { printId: a.data.printId, completed: true });
    assert.strictEqual(done.data.printStatus, 'PRINTED');
    assert.ok(backend.calls.every((c) => c.ok));
    assert.strictEqual(JSON.stringify([scan.data, a.data, done.data]).includes('PRIVATE KEY'), false);
  }));

test('print without a verified scan is refused', () =>
  withAgent(async (post) => {
    assert.strictEqual((await post('/agent/v1/print', { verifyId: 'v_nope' })).status, 409);
  }));

test('a foreign web origin is refused', () =>
  withAgent(async (post, backend) => {
    assert.strictEqual((await post('/agent/v1/scan', { token: 'x' }, 'https://evil.example')).status, 403);
    assert.strictEqual(backend.calls.length, 0);
  }));

test('a foreign Host header is refused', () =>
  withAgent(async (_post, _backend, port) => {
    const status = await new Promise((resolve) => {
      http.get({ host: '127.0.0.1', port, path: '/agent/v1/status', headers: { host: 'evil.example', origin: ORIGIN } }, (res) => {
        res.resume();
        resolve(res.statusCode);
      });
    });
    assert.strictEqual(status, 403);
  }));

test('the staff unlock is passed to the backend with each call, and the preflight allows it', () =>
  withAgent(async (post, backend, port) => {
    const scan = await post('/agent/v1/scan', { token: 't' }, ORIGIN, 'Bearer unlock-1');
    await post('/agent/v1/print', { verifyId: scan.data.verifyId }, ORIGIN, 'Bearer unlock-2');
    await post('/agent/v1/scan', { token: 't' });
    assert.deepStrictEqual(backend.calls.map((c) => c.staff), ['Bearer unlock-1', 'Bearer unlock-2', undefined]);
    const pre = await fetch(`http://127.0.0.1:${port}/agent/v1/scan`, { method: 'OPTIONS', headers: { Origin: ORIGIN, Connection: 'close' } });
    assert.match(pre.headers.get('access-control-allow-headers'), /Authorization/);
  }));

test('enroll: the counter continues from the server\'s value', async (t) => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const { execFile } = require('child_process');
  // a throwaway home folder: the real ~/.lotus-kiosk is never read or written
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kiosk-agent-test-'));
  const server = http.createServer((req, res) => res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"deviceId":7,"counter":41}'));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => {
    server.closeAllConnections();
    server.close();
    fs.rmSync(home, { recursive: true, force: true });
  });
  const args = [path.join(__dirname, 'agent.js'), 'enroll', 'test-code', '--backend', `http://127.0.0.1:${server.address().port}`];
  await new Promise((resolve, reject) =>
    execFile(process.execPath, args, { env: { ...process.env, HOME: home, USERPROFILE: home } }, (e) => (e ? reject(e) : resolve())));
  const config = JSON.parse(fs.readFileSync(path.join(home, '.lotus-kiosk', 'agent.json'), 'utf8'));
  assert.deepStrictEqual([config.deviceId, config.counter], [7, 41]);
});

/* ---------------- heartbeat ---------------- */

async function bare() {
  const backend = fakeBackend();
  const server = createAgent({ config: { backendUrl: 'http://backend.invalid', deviceId: 7, counter: 0 }, privateKey, fetchImpl: backend.fetchImpl });
  return { server, backend };
}

test('heartbeat: a signed request with the agent version, the counter moves, and the backend accepts it', async () => {
  const { server, backend } = await bare();
  assert.strictEqual(await server.beat(), 200);
  assert.deepStrictEqual(backend.calls.map((c) => [c.path, c.ok, c.body.agentVersion]), [['/api/kiosk/heartbeat', true, '0.2.0']]);
});

test('heartbeat: runs in the same queue as scans, so counters stay in order and every request is accepted', async () => {
  const backend = fakeBackend();
  const server = createAgent({ config: { backendUrl: 'http://backend.invalid', deviceId: 7, counter: 0 }, privateKey, fetchImpl: backend.fetchImpl });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const origin = ORIGIN;
  const calls = Array.from({ length: 6 }, (_, i) => (i % 2 ? server.beat() : fetch(`http://127.0.0.1:${port}/agent/v1/status`, { headers: { Origin: origin } }).then((r) => r.status)));
  await Promise.all(calls);
  assert.strictEqual(backend.calls.length, 3);
  assert.ok(backend.calls.every((c) => c.ok), 'no replayed or out-of-order counter');
  server.closeAllConnections(); await new Promise((r) => server.close(r));
});

test('heartbeat: an unreachable or refusing server never throws and is logged once per change', async () => {
  const logged = [];
  const real = console.log; console.log = (...a) => logged.push(a.join(' '));
  try {
    let mode = 'down';
    const server = createAgent({ config: { backendUrl: 'http://backend.invalid', deviceId: 7, counter: 0 }, privateKey, fetchImpl: async () => { if (mode === 'down') throw new Error('network'); return { status: mode === 'refused' ? 423 : 200, json: async () => ({}) }; } });
    assert.strictEqual(await server.beat(), 0); assert.strictEqual(await server.beat(), 0); assert.strictEqual(await server.beat(), 0);
    mode = 'refused'; assert.strictEqual(await server.beat(), 423);
    mode = 'ok'; assert.strictEqual(await server.beat(), 200); assert.strictEqual(await server.beat(), 200);
  } finally { console.log = real; }
  assert.deepStrictEqual(logged, ['Heartbeat: server not reachable.', 'Heartbeat refused (423).', 'Heartbeat: server reached.']);
});

test('heartbeat: startHeartbeat beats now and on the interval, once only, and stops when the agent stops', async () => {
  const { server, backend } = await bare();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  server.startHeartbeat(25); server.startHeartbeat(25); // a second call starts nothing new
  await new Promise((r) => setTimeout(r, 140));
  const n = backend.calls.length;
  assert.ok(n >= 3 && n <= 9, `${n} heartbeats in 140 ms at a 25 ms interval`);
  server.closeAllConnections(); await new Promise((r) => server.close(r));
  await new Promise((r) => setTimeout(r, 80));
  assert.strictEqual(backend.calls.length, n, 'no heartbeat after close');
});
