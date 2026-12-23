// Walks EVERY route of the real app (app.js, kiosk included) and proves that each one either is on the explicit public list below
// or refuses: no token, a suspended or deactivated account, a revoked session, a temporary-password session. A new route that
// forgets `auth` shows up here as an unexpected public route and fails the build.
const test = require('node:test');
const assert = require('node:assert');

process.env.JWT_SECRET ||= 'test-only-secret';
process.env.KIOSK_ENABLED_SERVER = 'true';
process.env.KIOSK_TOKEN_PEPPER = 'test-pepper';
const accounts = new Map();
const row = (id, o = {}) => ({ user_id: id, role: 'SUPERADMIN', status: 'ACTIVE', token_version: 0, must_change_password: 0, password_expires_at: null, cinema_id: null, ...o });
accounts.set(1, row(1));
accounts.set(2, row(2, { status: 'SUSPENDED', token_version: 1 }));
accounts.set(3, row(3, { status: 'DEACTIVATED', token_version: 1 }));
accounts.set(4, row(4, { token_version: 5 })); // the token below says 0: revoked
accounts.set(5, row(5, { must_change_password: 1 }));
const db = { prepare: () => ({ get: async (id) => accounts.get(id), all: async () => [], run: async () => ({ changes: 0 }) }) };
require.cache[require.resolve('../db')] = { exports: { getDb: () => db } };

const { sign } = require('../config/auth');
const { createApp } = require('../app');

function walk(stack, prefix = '') {
  const out = [];
  for (const l of stack) {
    if (l.route) {
      const paths = [].concat(l.route.path).filter((p) => typeof p === 'string');
      for (const p of paths) for (const m of Object.keys(l.route.methods)) out.push({ method: m.toUpperCase(), path: prefix + p });
    } else if (l.name === 'router' && l.handle.stack) {
      const src = l.regexp.source;
      const mount = src === '^\\/?(?=\\/|$)' ? '' : src.replace(/^\^/, '').replace(/\\\/\?\(\?=\\\/\|\$\)$/, '').replace(/\\\//g, '/');
      out.push(...walk(l.handle.stack, prefix + mount));
    }
  }
  return out;
}

// Routes that are meant to answer without a signed-in user. Each is a decision: a public page, a sign-in step, a device or a webhook.
const PUBLIC = new Set([
  // sign-in steps
  'POST /api/auth/register', 'POST /api/auth/login', 'POST /api/auth/google',
  // the site itself
  'GET /api/health', 'GET /api/health/deep', 'GET *', // the two health checks answer almost nothing (utils/health.js)
  'GET /api/movies/', 'GET /api/movies/genres', 'GET /api/movies/:id',
  'GET /api/showtimes/by-date/:date', 'GET /api/showtimes/:id/seats',
  'GET /api/concessions/', 'GET /api/banners/', 'GET /api/popups/active', 'GET /api/popups/image/:id', 'GET /api/offers/', 'GET /api/branches/',
  'GET /api/images/:id',
  'POST /api/bookings/quote', 'POST /api/coupons/check',
  // payment providers' status and callbacks
  'GET /api/acleda/status', 'GET /api/bakong/status',
  // kiosk: the staff password step, and the devices, which sign every request themselves (deviceAuth) and are rate limited
  'POST /api/kiosk/staff-unlock', 'POST /api/kiosk/enroll', // enrol a device with a one-time code
  'POST /api/kiosk/sandbox/confirm-payment', // answers 404 unless the kiosk sandbox is switched on
]);
// Kiosk device routes: a device signature plus the shared staff token, not a user account. They refuse everything else (401, or 429 after forged tries).
const DEVICE = new Set(['POST /api/kiosk/verify', 'POST /api/kiosk/print-start', 'POST /api/kiosk/print-result', 'POST /api/kiosk/heartbeat']);

const app = createApp();
const all = walk(app._router.stack);
const fill = (p) => (p === '*' ? '/some-page' : p.replace(/:\w+\(([^|)]+)[^)]*\)/g, '$1').replace(/:\w+/g, '1'));

async function hit(base, { method, path }, token) {
  const res = await fetch(base + fill(path), { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: method === 'GET' ? undefined : '{}' });
  return { status: res.status, body: await res.json().catch(() => null) };
}

test('the walk finds the routes', () => {
  assert.ok(all.length > 80, `found ${all.length}`);
  for (const must of ['POST /api/users/:id/suspend', 'GET /api/pos/menu', 'POST /api/auth/change-password']) assert.ok(all.some((r) => `${r.method} ${r.path}` === must), must);
});

test('every route is public on purpose, or refuses every kind of unusable session', async (t) => {
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const tokens = {
    suspended: sign(accounts.get(2)),
    deactivated: sign(accounts.get(3)),
    revoked: sign({ ...accounts.get(4), token_version: 0 }),
    temporary: sign(accounts.get(5)),
  };
  const unexpectedPublic = [];
  const leaks = [];
  const notPublicAnymore = new Set([...PUBLIC, ...DEVICE]);
  for (const r of all) {
    const key = `${r.method} ${r.path}`;
    const none = await hit(base, r);
    if (DEVICE.has(key)) {
      notPublicAnymore.delete(key);
      assert.ok([401, 429].includes(none.status), `${key} without credentials -> ${none.status}`);
      for (const tok of Object.values(tokens)) assert.ok([401, 429].includes((await hit(base, r, tok)).status), `${key} must refuse a user session`);
      continue;
    }
    if (none.status !== 401) {
      if (!PUBLIC.has(key)) unexpectedPublic.push(`${key} -> ${none.status}`);
      notPublicAnymore.delete(key);
      continue;
    }
    notPublicAnymore.delete(key);
    for (const [kind, tok] of Object.entries(tokens)) {
      const x = await hit(base, r, tok);
      const want = { suspended: 'ACCOUNT_SUSPENDED', deactivated: 'ACCOUNT_DEACTIVATED', revoked: 'SESSION_REVOKED', temporary: r.path === '/api/auth/change-password' ? null : 'PASSWORD_CHANGE_REQUIRED' }[kind];
      const ok = want === null ? x.status !== 403 || x.body?.code !== 'PASSWORD_CHANGE_REQUIRED' : x.body?.code === want;
      // kiosk routes that sit behind a device signature or the staff password answer 401 for any unsigned call: they are not user routes
      if (!ok) leaks.push(`${key} with a ${kind} session -> ${x.status} ${JSON.stringify(x.body)?.slice(0, 80)}`);
    }
  }
  assert.deepStrictEqual(unexpectedPublic, [], 'routes answering without a signed-in user that are not on the public list');
  assert.deepStrictEqual(leaks, [], 'protected routes that do not refuse an unusable session');
  assert.deepStrictEqual([...notPublicAnymore], [], 'entries on the public list that no longer exist or are no longer public: delete them');
});

test('the temporary-password session reaches change-password and only that', async (t) => {
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const tok = sign(accounts.get(5));
  const r = await hit(base, { method: 'POST', path: '/api/auth/change-password' }, tok);
  assert.notStrictEqual(r.body?.code, 'PASSWORD_CHANGE_REQUIRED'); // gets past auth (then fails on the empty body)
  assert.strictEqual(r.status, 400);
});
