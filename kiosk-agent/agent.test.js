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
