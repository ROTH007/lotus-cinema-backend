// Lotus kiosk agent: a local service on the kiosk PC. It holds the Ed25519 device key and is the
// only thing that talks to the backend; the browser only talks to it on 127.0.0.1.
//   node agent.js enroll <setupCode> --backend https://your-test-backend
//   node agent.js                      (serve on 127.0.0.1:4002)
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const PORT = 4002;
const VERSION = '0.2.0'; // 0.2.0: sends a signed heartbeat every 60 seconds
const HOME = path.join(os.homedir(), '.lotus-kiosk'); // outside the repo
const CONFIG = path.join(HOME, 'agent.json');
const KEY = path.join(HOME, 'device.key'); // never printed, never committed
const DEFAULT_ORIGINS = ['http://localhost:5175', 'http://127.0.0.1:5175'];
const HANDLE_TTL_MS = 5 * 60_000;

// Must stay identical to backend/kiosk/crypto.js signingText().
const signingText = ({ deviceId, counter, ts, method, path: p, body }) =>
  [deviceId, counter, ts, method, p, crypto.createHash('sha256').update(JSON.stringify(body || {})).digest('hex')].join('|');

// config: { backendUrl, deviceId, counter, allowedOrigins? }; saveConfig persists the counter.
function createAgent({ config, privateKey, saveConfig = () => {}, fetchImpl = fetch, port = PORT }) {
  const origins = config.allowedOrigins || DEFAULT_ORIGINS;
  const hosts = [`127.0.0.1:${port}`, `localhost:${port}`];
  const scans = new Map(); // verifyId -> { token, result, at, print? }
  const prints = new Map(); // printId -> { printSessionId, startedAt }
  let queue = Promise.resolve(); // one backend call at a time, so counters arrive in order

  // `staff` is the Authorization header the kiosk page sent; it is passed on and never stored.
  function callBackend(route, body, staff, idempotencyKey, timeoutMs = 20_000) {
    const run = queue.then(async () => {
      config.counter = (config.counter || 0) + 1;
      saveConfig(config);
      const signed = { deviceId: config.deviceId, counter: config.counter, ts: new Date().toISOString(), method: 'POST', path: route, body };
      const res = await fetchImpl(config.backendUrl.replace(/\/$/, '') + route, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(staff ? { Authorization: staff } : {}),
          'X-Kiosk-Device': String(config.deviceId),
          'X-Kiosk-Counter': String(config.counter),
          'X-Kiosk-Ts': signed.ts,
          'X-Kiosk-Signature': crypto.sign(null, Buffer.from(signingText(signed)), privateKey).toString('base64url'),
          ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}),
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
      return { status: res.status, data: await res.json().catch(() => ({})) };
    });
    queue = run.catch(() => {});
    return run;
  }

  const prune = () => {
    for (const [id, s] of scans) if (Date.now() - s.at > HANDLE_TTL_MS) scans.delete(id);
  };

  const routes = {
    'GET /agent/v1/status': async () => [200, { ready: !!config.deviceId, version: VERSION }],

    'POST /agent/v1/scan': async ({ token }, staff) => {
      prune();
      const { status, data } = await callBackend('/api/kiosk/verify', { token: String(token || '') }, staff);
      if (status !== 200) return [status, { code: data.code || 'BACKEND_ERROR' }];
      const verifyId = `v_${crypto.randomBytes(9).toString('hex')}`;
      scans.set(verifyId, { token: String(token), result: data.result, at: Date.now() });
      return [200, { verifyId, result: data.result, ticket: data.ticket }];
    },

    'POST /agent/v1/print': async ({ verifyId }, staff) => {
      prune();
      const scan = scans.get(verifyId);
      if (!scan || scan.result !== 'VALID') return [409, { code: 'NOT_VERIFIED' }];
      // a double tap returns the first answer
      scan.print ||= (async () => {
        const { status, data } = await callBackend('/api/kiosk/print-start', { token: scan.token }, staff, `start-${verifyId}`);
        if (status !== 200) {
          if (status === 401) scan.print = undefined; // unlock again, then retry
          return [status, { code: data.code || 'BACKEND_ERROR' }];
        }
        const printId = `p_${crypto.randomBytes(9).toString('hex')}`;
        prints.set(printId, { printSessionId: data.printSessionId, startedAt: new Date().toISOString() });
        return [200, { printId, ticket: data.ticket }];
      })();
      return scan.print;
    },

    'POST /agent/v1/print/result': async ({ printId, completed }, staff) => {
      const job = prints.get(printId);
      if (!job) return [404, { code: 'UNKNOWN_PRINT' }];
      // shortcut: the browser print dialog cannot prove paper came out (evidence is marked mock);
      // replace with real printer status when a thermal printer is added.
      const body = {
        printSessionId: job.printSessionId,
        outcome: completed === true ? 'COMPLETED' : 'UNKNOWN',
        evidence: {
          printSessionId: job.printSessionId,
          jobId: printId,
          state: completed === true ? 'COMPLETED' : 'UNKNOWN',
          startedAt: job.startedAt,
          completedAt: new Date().toISOString(),
          printerId: 'browser-window-print',
          mock: true,
        },
      };
      const { status, data } = await callBackend('/api/kiosk/print-result', body, staff, `result-${printId}`);
      return [status, status === 200 ? { printStatus: data.printStatus } : { code: data.code || 'BACKEND_ERROR' }];
    },
  };

  const server = http.createServer((req, res) => {
    const origin = req.headers.origin;
    const send = (status, data) => {
      res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(data === undefined ? '' : JSON.stringify(data));
    };
    // only our own kiosk page on this PC may drive the agent
    if (!hosts.includes(req.headers.host) || !origins.includes(origin)) return send(403, { code: 'FORBIDDEN' });
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    if (req.method === 'OPTIONS') {
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
      res.setHeader('Access-Control-Allow-Private-Network', 'true');
      return send(204);
    }
    const handler = routes[`${req.method} ${req.url}`];
    if (!handler) return send(404, { code: 'NOT_FOUND' });
    if (req.method === 'POST' && !String(req.headers['content-type']).startsWith('application/json')) return send(415, { code: 'BAD_REQUEST' });
    let raw = '';
    req.on('data', (c) => {
      raw += c;
      if (raw.length > 4096) req.destroy();
    });
    req.on('end', async () => {
      let body;
      try {
        body = raw ? JSON.parse(raw) : {};
      } catch {
        return send(400, { code: 'BAD_REQUEST' });
      }
      try {
        const [status, data] = await handler(body || {}, req.headers.authorization);
        send(status, data);
      } catch (e) {
        console.error('Agent error:', e.message);
        send(503, { code: 'BACKEND_UNREACHABLE' });
      }
    });
  });

  // Heartbeat: a signed no-op (same key, same counter, same queue as every other call, so it never disturbs their order). It lets the
  // server, and the Manager Kiosks tab, tell that this PC's agent reached the server recently. It says nothing about the printer or
  // the scanner. A failure is never thrown, and logged once per change, so a network outage does not fill the log.
  let lastBeat = null; // 'ok' | 'down' | 'refused 423' ...: logged only when it changes
  let timer = null;
  const note = (state) => {
    if (state === lastBeat) return;
    lastBeat = state;
    console.log(state === 'ok' ? 'Heartbeat: server reached.' : state === 'down' ? 'Heartbeat: server not reachable.' : `Heartbeat ${state}.`);
  };
  async function beat() {
    try {
      const { status } = await callBackend('/api/kiosk/heartbeat', { agentVersion: VERSION }, null, undefined, 8_000);
      note(status === 200 ? 'ok' : `refused (${status})`);
      return status;
    } catch {
      note('down');
      return 0;
    }
  }
  server.beat = beat;
  server.startHeartbeat = (ms = 60_000) => {
    if (!timer) { timer = setInterval(beat, ms); beat(); }
    return server;
  };
  server.on('close', () => { clearInterval(timer); timer = null; });
  return server;
}

const readConfig = () => JSON.parse(fs.readFileSync(CONFIG, 'utf8'));
const writeConfig = (c) => fs.writeFileSync(CONFIG, JSON.stringify(c, null, 2), { mode: 0o600 });

async function enroll(setupCode, backendUrl) {
  if (!setupCode || !backendUrl) throw new Error('Usage: node agent.js enroll <setupCode> --backend <url>');
  fs.mkdirSync(HOME, { recursive: true, mode: 0o700 });
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  const res = await fetch(backendUrl.replace(/\/$/, '') + '/api/kiosk/enroll', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ setupCode, publicKey, deviceLabel: os.hostname(), agentVersion: VERSION }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Enrollment failed: ${data.code || res.status}`);
  fs.writeFileSync(KEY, privateKey, { mode: 0o600 });
  // a kiosk set up again carries on from the server's counter; starting at 0 would look like a replay
  writeConfig({ backendUrl, deviceId: data.deviceId, counter: data.counter || 0 });
  console.log(`Enrolled as device ${data.deviceId}. Key stored in ${KEY}`);
}

if (require.main === module) {
  const [cmd, code, flag, url] = process.argv.slice(2);
  if (cmd === 'enroll') {
    enroll(code, flag === '--backend' ? url : null).catch((e) => {
      console.error(e.message);
      process.exit(1);
    });
  } else if (!fs.existsSync(CONFIG) || !fs.existsSync(KEY)) {
    console.error('Not enrolled. Run: node agent.js enroll <setupCode> --backend <url>');
    process.exit(1);
  } else {
    const agent = createAgent({ config: readConfig(), privateKey: fs.readFileSync(KEY, 'utf8'), saveConfig: writeConfig });
    agent.listen(PORT, '127.0.0.1', () => {
      console.log(`Kiosk agent on http://127.0.0.1:${PORT}`);
      agent.startHeartbeat();
    });
  }
}

module.exports = { createAgent, signingText };
