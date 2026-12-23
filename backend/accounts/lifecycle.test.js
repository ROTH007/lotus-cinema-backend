// Staff account lifecycle over the REAL routes (auth, users, lifecycle, POS and POS voids) on the real SQLite schema and triggers.
// No network, no .env. The same rules are proved on Postgres in accounts/pgMigration.test.js; races on a real pool by accounts/pgPoolCheck.js.
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const express = require('express');

process.env.JWT_SECRET ||= 'test-only-secret';
process.env.POS_SELL_LIMIT_PER_MIN = '100000';
process.env.POS_VOID_LIMIT_PER_MIN = '100000';
process.env.LIFECYCLE_LIMIT_PER_MIN = '100000';
let db;
require.cache[require.resolve('../db')] = { exports: { getDb: () => db } };
const { sign } = require('../config/auth');
const { freshDb } = require('../routes/posTestKit');
const { ensureSqliteAccountColumns } = require('./schema');
const { hashPassword } = require('../utils/password');

// everything printed during this file is collected, to prove no password or token is ever logged
const logged = [];
const realLog = console.log;
console.log = (...a) => { logged.push(a.map(String).join(' ')); };
test.after(() => { console.log = realLog; });
const secrets = new Set();

const SUPER = 6, SUPER2 = 11, A = 1, B = 2, C = 3, MGR1 = 4, HEAD = 5, CUST = 7, TICKET = 9, MGR2 = 10;
const PASS = 'correct-horse-battery-1';
const BOSS_PW = 'boss-password-correct-1';
const uuid = () => crypto.randomUUID();
const REASON = 'Shared password was leaked at the counter';

let hashes;
test.before(async () => { hashes = { pass: await hashPassword(PASS), boss: await hashPassword(BOSS_PW) }; });

async function setup(t) {
  db = freshDb();
  const raw = db.raw;
  raw.exec('ALTER TABLE users ADD COLUMN email TEXT; ALTER TABLE users ADD COLUMN password_hash TEXT; ALTER TABLE users ADD COLUMN phone TEXT;');
  raw.exec("INSERT INTO users (user_id, username, role) VALUES (11, 'boss2', 'SUPERADMIN')");
  raw.exec("UPDATE users SET email = username || '@x.test'");
  raw.prepare('UPDATE users SET password_hash = ?').run(hashes.pass);
  raw.prepare("UPDATE users SET password_hash = ? WHERE role = 'SUPERADMIN'").run(hashes.boss);
  ensureSqliteAccountColumns(raw); // the triggers (the columns are in the fixture)
  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json());
  app.use('/api/auth', require('../routes/auth'));
  app.use('/api/users', require('../routes/users'));
  app.use('/api/users', require('../routes/usersLifecycle'));
  app.use('/api/pos', [require('../routes/pos'), require('../routes/posVoid')]);
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}/api`;
  let ipn = 0;
  const call = async (method, p, body, token, ip) => {
    const res = await fetch(base + p, {
      method,
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': ip || `198.51.100.${(ipn = (ipn + 1) % 250)}`, ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: await res.json().catch(() => null), headers: res.headers };
  };
  const tokenOf = (id) => { const u = raw.prepare('SELECT * FROM users WHERE user_id = ?').get(id); const k = sign(u); secrets.add(k); return k; };
  const row = (id) => raw.prepare('SELECT * FROM users WHERE user_id = ?').get(id);
  const n = (table, where = '1=1') => raw.prepare(`SELECT COUNT(*) n FROM ${table} WHERE ${where}`).get().n;
  const login = (who, pw = PASS) => call('POST', '/auth/login', { email: who, password: pw });
  const act = (action, id, body, who = SUPER) => call('POST', `/users/${id}/${action}`, { reason: REASON, actorPassword: BOSS_PW, ...body }, tokenOf(who));
  const sale = async (who = A) => (await call('POST', '/pos/sales', { clientTxnId: uuid(), items: [{ itemId: 1, qty: 2 }], tenderedCents: 5000 }, tokenOf(who))).body.sale;
  const ask = async (who, s) => (await call('POST', `/pos/sales/${s.saleId}/void-requests`, { reason: 'Customer returned the popcorn, it was cold' }, tokenOf(who))).body.request;
  return { call, raw, tokenOf, row, n, login, act, sale, ask };
}

/* ---------------- the status is enforced on every request, in every way in ---------------- */

test('suspended and deactivated accounts are refused on every kind of route, with a reason code', async (t) => {
  const s = await setup(t);
  const old = s.tokenOf(A); // a session taken before
  assert.strictEqual((await s.call('GET', '/pos/menu', undefined, old)).status, 200);
  assert.strictEqual((await s.act('suspend', A)).status, 200);
  for (const [m, p] of [['GET', '/pos/menu'], ['GET', '/pos/sales'], ['GET', '/pos/void-requests'], ['GET', '/auth/me'], ['POST', '/pos/sales']]) {
    const r = await s.call(m, p, m === 'POST' ? {} : undefined, old);
    assert.strictEqual(r.status, 401, `${m} ${p} with the old token`);
    assert.strictEqual(r.body.code, 'SESSION_REVOKED');
  }
  // a brand-new token for a suspended account (made by hand) is refused by status, not only by version
  const fresh = s.tokenOf(A);
  const r = await s.call('GET', '/pos/menu', undefined, fresh);
  assert.deepStrictEqual([r.status, r.body.code], [403, 'ACCOUNT_SUSPENDED']);
  s.raw.prepare("UPDATE users SET status = 'DEACTIVATED' WHERE user_id = ?").run(A);
  assert.strictEqual((await s.call('GET', '/auth/me', undefined, fresh)).body.code, 'ACCOUNT_DEACTIVATED');
});

test('an unknown status value fails closed', async (t) => {
  const s = await setup(t);
  s.raw.pragma('ignore_check_constraints = ON');
  s.raw.prepare("UPDATE users SET status = 'ARCHIVED' WHERE user_id = ?").run(A);
  const r = await s.call('GET', '/pos/menu', undefined, s.tokenOf(A));
  assert.deepStrictEqual([r.status, r.body.code], [403, 'ACCOUNT_INACTIVE']);
});

test('sign-in: the right password on a suspended or deactivated account says why; a wrong one says nothing different', async (t) => {
  const s = await setup(t);
  assert.strictEqual((await s.login('cashA')).status, 200);
  await s.act('suspend', A);
  const wrong = await s.login('cashA', 'definitely-not-it-1234');
  const right = await s.login('cashA');
  const unknown = await s.login('nobody-here', 'definitely-not-it-1234');
  assert.deepStrictEqual([wrong.status, wrong.body], [401, { error: 'Wrong email or password' }]);
  assert.deepStrictEqual([unknown.status, unknown.body], [wrong.status, wrong.body]); // a suspended account looks like any wrong password
  assert.deepStrictEqual([right.status, right.body.code, right.body.token], [403, 'ACCOUNT_SUSPENDED', undefined]);
  await s.act('reactivate', A);
  assert.strictEqual((await s.login('cashA')).status, 200);
  await s.act('deactivate', B, { confirmUsername: 'cashB' });
  const dead = await s.login('cashB');
  assert.deepStrictEqual([dead.status, dead.body.code, dead.body.token], [403, 'ACCOUNT_DEACTIVATED', undefined]);
});

test('Google sign-in applies the same rules, before it links or updates anything', async (t) => {
  const s = await setup(t);
  // a fake Google: the token IS the payload
  process.env.GOOGLE_CLIENT_ID = 'test-client';
  const lib = require('google-auth-library');
  const proto = lib.OAuth2Client.prototype;
  const real = proto.verifyIdToken;
  proto.verifyIdToken = async ({ idToken }) => ({ getPayload: () => JSON.parse(idToken) });
  t.after(() => { proto.verifyIdToken = real; });
  const g = (email) => s.call('POST', '/auth/google', { credential: JSON.stringify({ aud: 'test-client', iss: 'accounts.google.com', sub: `sub-${email}`, email, email_verified: true, name: 'X' }) });
  s.raw.exec("ALTER TABLE users ADD COLUMN google_id TEXT; ALTER TABLE users ADD COLUMN picture_url TEXT;");
  assert.strictEqual((await g('cashA@x.test')).status, 200);
  await s.act('suspend', A);
  const r = await g('cashA@x.test');
  assert.deepStrictEqual([r.status, r.body.code, r.body.token], [403, 'ACCOUNT_SUSPENDED', undefined]);
  // not linked: a suspended account that had no Google link stays without one
  await s.act('suspend', B);
  assert.strictEqual((await g('cashB@x.test')).status, 403);
  assert.strictEqual(s.row(B).google_id, null);
  // an account on a temporary password cannot use Google to skip the password replacement
  await s.act('reset-password', C, { confirmUsername: 'cashC', generate: true });
  const t3 = await g('cashC@x.test');
  assert.deepStrictEqual([t3.status, t3.body.code], [403, 'PASSWORD_CHANGE_REQUIRED']);
});

/* ---------------- sessions ---------------- */

test('revoked sessions never come back, not even after reactivation; new sign-ins work', async (t) => {
  const s = await setup(t);
  const before = s.tokenOf(A);
  const v0 = s.row(A).token_version;
  await s.act('suspend', A);
  const v1 = s.row(A).token_version;
  await s.act('reactivate', A);
  const v2 = s.row(A).token_version;
  assert.ok(v0 < v1 && v1 < v2, 'the session version only goes up');
  assert.strictEqual((await s.call('GET', '/pos/menu', undefined, before)).body.code, 'SESSION_REVOKED');
  const again = await s.login('cashA');
  assert.strictEqual(again.status, 200);
  assert.strictEqual((await s.call('GET', '/pos/menu', undefined, again.body.token)).status, 200);
  assert.throws(() => s.raw.prepare('UPDATE users SET token_version = 0 WHERE user_id = ?').run(A), /session version never goes down/);
});

test('a token made before the migration (no version) works until the first revocation, then never again', async (t) => {
  const s = await setup(t);
  const jwt = require('jsonwebtoken');
  const legacy = jwt.sign({ id: A, username: 'cashA', role: 'POS_STAFF' }, process.env.JWT_SECRET, { expiresIn: '7d' });
  assert.strictEqual((await s.call('GET', '/pos/menu', undefined, legacy)).status, 200);
  await s.act('revoke-sessions', A, {});
  assert.strictEqual((await s.call('GET', '/pos/menu', undefined, legacy)).body.code, 'SESSION_REVOKED');
});

test('revoke-sessions ends sessions but leaves the account usable for a new sign-in', async (t) => {
  const s = await setup(t);
  const old = s.tokenOf(B);
  assert.strictEqual((await s.act('revoke-sessions', B, {})).status, 200);
  assert.strictEqual(s.row(B).status, 'ACTIVE');
  assert.strictEqual((await s.call('GET', '/pos/menu', undefined, old)).status, 401);
  assert.strictEqual((await s.login('cashB')).status, 200);
});

/* ---------------- temporary passwords ---------------- */

test('reset: generated password shown once, old password refused, session limited to replacing it, then normal', async (t) => {
  const s = await setup(t);
  const old = s.tokenOf(A);
  const r = await s.act('reset-password', A, { confirmUsername: 'cashA', generate: true });
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.headers.get('cache-control'), 'no-store');
  const temp = r.body.temporaryPassword;
  secrets.add(temp);
  assert.ok(temp.length >= 15 && r.body.generated === true && r.body.user.mustChangePassword === true);
  assert.ok(Date.parse(r.body.temporaryPasswordExpiresAt) > Date.now() + 71 * 3600e3);
  assert.strictEqual((await s.call('GET', '/pos/menu', undefined, old)).body.code, 'SESSION_REVOKED');
  assert.strictEqual((await s.login('cashA', PASS)).status, 401); // the old password is dead
  const li = await s.login('cashA', temp);
  assert.deepStrictEqual([li.status, li.body.mustChangePassword], [200, true]);
  const tok = li.body.token;
  // the restricted session may do ONE thing
  for (const [m, p] of [['GET', '/pos/menu'], ['GET', '/auth/me'], ['GET', '/pos/sales'], ['POST', '/pos/sales'], ['GET', '/pos/void-requests']]) {
    const x = await s.call(m, p, m === 'POST' ? {} : undefined, tok);
    assert.deepStrictEqual([x.status, x.body.code], [403, 'PASSWORD_CHANGE_REQUIRED'], `${m} ${p}`);
  }
  const NEWPW = 'my-own-new-password-2026';
  secrets.add(NEWPW);
  assert.strictEqual((await s.call('POST', '/auth/change-password', { currentPassword: 'wrong-wrong-wrong-1', newPassword: NEWPW }, tok)).body.code, 'WRONG_PASSWORD');
  assert.strictEqual((await s.call('POST', '/auth/change-password', { currentPassword: temp, newPassword: 'too-short' }, tok)).body.code, 'PASSWORD_TOO_SHORT');
  assert.strictEqual((await s.call('POST', '/auth/change-password', { currentPassword: temp, newPassword: temp }, tok)).body.code, 'PASSWORD_REUSED');
  const ch = await s.call('POST', '/auth/change-password', { currentPassword: temp, newPassword: NEWPW }, tok);
  assert.deepStrictEqual([ch.status, ch.body.mustChangePassword], [200, false]);
  assert.strictEqual((await s.call('GET', '/pos/menu', undefined, tok)).body.code, 'SESSION_REVOKED'); // the restricted session ended
  assert.strictEqual((await s.call('GET', '/pos/menu', undefined, ch.body.token)).status, 200);
  assert.strictEqual((await s.login('cashA', temp)).status, 401);
  assert.strictEqual((await s.login('cashA', NEWPW)).status, 200);
  assert.strictEqual(s.row(A).must_change_password, 0);
  const audit = JSON.stringify(s.raw.prepare('SELECT * FROM audit_log').all());
  for (const sec of [temp, NEWPW, PASS]) assert.ok(!audit.includes(sec), 'a password is in the audit table');
});

test('a typed temporary password must meet the 15-character policy; a long one with non-Latin text works in full', async (t) => {
  const s = await setup(t);
  const short = await s.act('reset-password', A, { confirmUsername: 'cashA', temporaryPassword: 'short-one-14ch' });
  assert.deepStrictEqual([short.status, short.body.code], [400, 'PASSWORD_TOO_SHORT']);
  const khmer = 'ក'.repeat(64);
  secrets.add(khmer);
  const ok = await s.act('reset-password', A, { confirmUsername: 'cashA', temporaryPassword: khmer });
  assert.deepStrictEqual([ok.status, ok.body.generated], [200, false]);
  assert.strictEqual((await s.login('cashA', khmer)).status, 200);
  assert.strictEqual((await s.login('cashA', 'ក'.repeat(63) + 'ខ')).status, 401); // nothing cut off
  const none = await s.act('reset-password', B, { confirmUsername: 'cashB' });
  assert.strictEqual(none.body.code, 'TEMPORARY_PASSWORD_REQUIRED');
});

test('an expired temporary password stops working at sign-in and everywhere', async (t) => {
  const s = await setup(t);
  const r = await s.act('reset-password', A, { confirmUsername: 'cashA', generate: true });
  const temp = r.body.temporaryPassword;
  secrets.add(temp);
  const tok = (await s.login('cashA', temp)).body.token;
  s.raw.prepare("UPDATE users SET password_expires_at = '2020-01-01T00:00:00.000Z' WHERE user_id = ?").run(A);
  const li = await s.login('cashA', temp);
  assert.deepStrictEqual([li.status, li.body.code, li.body.token], [403, 'PASSWORD_EXPIRED', undefined]);
  const ch = await s.call('POST', '/auth/change-password', { currentPassword: temp, newPassword: 'another-new-password-1' }, tok);
  assert.deepStrictEqual([ch.status, ch.body.code], [403, 'PASSWORD_EXPIRED']);
});

test('reactivating a deactivated account needs a new temporary password and the typed name; the old password never returns', async (t) => {
  const s = await setup(t);
  await s.act('deactivate', B, { confirmUsername: 'cashB' });
  const hashBefore = s.row(B).password_hash;
  assert.strictEqual((await s.act('reactivate', B, { confirmUsername: 'cashB' })).body.code, 'TEMPORARY_PASSWORD_REQUIRED');
  assert.strictEqual((await s.act('reactivate', B, { generate: true })).body.code, 'CONFIRMATION_MISMATCH');
  const ok = await s.act('reactivate', B, { confirmUsername: 'cashB', generate: true });
  assert.strictEqual(ok.status, 200);
  secrets.add(ok.body.temporaryPassword);
  assert.notStrictEqual(s.row(B).password_hash, hashBefore);
  assert.strictEqual((await s.login('cashB', PASS)).status, 401);
  assert.strictEqual((await s.login('cashB', ok.body.temporaryPassword)).body.mustChangePassword, true);
});

test('a suspended account keeps its password on reactivation unless a reset is asked for', async (t) => {
  const s = await setup(t);
  await s.act('suspend', B);
  const h = s.row(B).password_hash;
  assert.strictEqual((await s.act('reactivate', B, {})).status, 200);
  assert.strictEqual(s.row(B).password_hash, h);
  assert.strictEqual((await s.login('cashB')).status, 200);
});

test('a new staff account made by a Superadmin starts on a temporary password too', async (t) => {
  const s = await setup(t);
  const pw = 'typed-by-the-superadmin-1';
  secrets.add(pw);
  const r = await s.call('POST', '/users', { username: 'newtill', email: 'newtill@x.test', password: pw, role: 'POS_STAFF', cinemaId: 1 }, s.tokenOf(SUPER));
  assert.strictEqual(r.status, 201);
  const li = await s.login('newtill', pw);
  assert.deepStrictEqual([li.status, li.body.mustChangePassword], [200, true]);
  assert.strictEqual((await s.call('GET', '/pos/menu', undefined, li.body.token)).body.code, 'PASSWORD_CHANGE_REQUIRED');
  assert.strictEqual((await s.call('POST', '/users', { username: 'x2', email: 'x2@x.test', password: 'only-fourteen-', role: 'TICKET_STAFF' }, s.tokenOf(SUPER))).body.code, 'PASSWORD_TOO_SHORT');
});

/* ---------------- who may do what, and the confirmations ---------------- */

test('only a Superadmin; reason, confirmation and the actor password are all enforced on the server', async (t) => {
  const s = await setup(t);
  for (const who of [A, MGR1, HEAD, TICKET, CUST]) {
    const r = await s.call('POST', `/users/${B}/suspend`, { reason: REASON, actorPassword: BOSS_PW }, s.tokenOf(who));
    assert.strictEqual(r.status, 403, `role of user ${who}`);
  }
  assert.strictEqual((await s.call('POST', `/users/${B}/suspend`, { reason: REASON }, undefined)).status, 401);
  assert.strictEqual((await s.act('suspend', B, { reason: 'too short' })).body.code, 'REASON_REQUIRED');
  assert.strictEqual((await s.act('suspend', B, { reason: 'x'.repeat(501) })).body.code, 'REASON_REQUIRED');
  assert.strictEqual((await s.act('suspend', B, { reason: undefined })).body.code, 'REASON_REQUIRED');
  assert.strictEqual((await s.act('deactivate', B, { confirmUsername: 'wrong' })).body.code, 'CONFIRMATION_MISMATCH');
  assert.strictEqual((await s.act('deactivate', B, { confirmUsername: 'cashB', actorPassword: undefined })).body.code, 'REAUTH_FAILED');
  assert.strictEqual((await s.act('deactivate', B, { confirmUsername: 'cashB', actorPassword: 'not-my-password-1' })).body.code, 'REAUTH_FAILED');
  assert.strictEqual(s.row(B).status, 'ACTIVE', 'nothing changed by any refused call');
  assert.strictEqual((await s.act('suspend', 99999)).status, 404);
  assert.strictEqual((await s.act('suspend', CUST)).status, 404); // customers are not managed here
  assert.strictEqual((await s.act('suspend', 'abc')).status, 400);
  // a Superadmin's own password is not enough if the actor has none (Google-only)
  s.raw.prepare('UPDATE users SET password_hash = NULL WHERE user_id = ?').run(SUPER);
  assert.strictEqual((await s.act('deactivate', B, { confirmUsername: 'cashB' })).body.code, 'REAUTH_UNAVAILABLE');
});

test('suspend and revoke need no password (fast containment) for staff, but every action on a Superadmin does', async (t) => {
  const s = await setup(t);
  assert.strictEqual((await s.act('suspend', B, { actorPassword: undefined })).status, 200);
  assert.strictEqual((await s.act('revoke-sessions', A, { actorPassword: undefined })).status, 200);
  const r = await s.act('suspend', SUPER2, { actorPassword: undefined });
  assert.strictEqual(r.body.code, 'REAUTH_FAILED');
  assert.strictEqual((await s.act('suspend', SUPER2)).status, 200);
});

test('wrong actor passwords are throttled', async (t) => {
  const s = await setup(t);
  const body = { reason: REASON, confirmUsername: 'cashB', actorPassword: 'wrong-wrong-wrong-12' };
  const codes = [];
  for (let i = 0; i < 7; i++) codes.push((await s.call('POST', `/users/${B}/deactivate`, body, s.tokenOf(SUPER), '203.0.113.77')).status);
  assert.deepStrictEqual(codes.slice(0, 5), Array(5).fill(403));
  assert.ok(codes.slice(5).every((c) => c === 429));
  assert.strictEqual(s.row(B).status, 'ACTIVE');
});

test('never yourself; a Superadmin password is never reset here; state changes are checked', async (t) => {
  const s = await setup(t);
  for (const a of ['suspend', 'deactivate', 'revoke-sessions', 'reset-password']) assert.strictEqual((await s.act(a, SUPER, { confirmUsername: 'boss', generate: true })).body.code, 'SELF_ACTION', a);
  const r = await s.act('reset-password', SUPER2, { confirmUsername: 'boss2', generate: true });
  assert.deepStrictEqual([r.status, r.body.code], [409, 'SUPERADMIN_LOCKED']);
  assert.strictEqual((await s.act('suspend', B)).status, 200);
  assert.strictEqual((await s.act('suspend', B)).body.code, 'BAD_STATE'); // double submit
  assert.strictEqual((await s.act('reactivate', A, {})).body.code, 'BAD_STATE'); // already active
  assert.strictEqual((await s.act('reset-password', B, { confirmUsername: 'cashB', generate: true })).status, 200); // a suspended account may be reset
});

test('the last active Superadmin cannot be suspended or deactivated; with two, one can', async (t) => {
  const s = await setup(t);
  assert.strictEqual((await s.act('suspend', SUPER2)).status, 200); // two active -> one left
  const r = await s.act('suspend', SUPER, {}, SUPER2); // SUPER2 is suspended now: even a token made after that is refused
  assert.deepStrictEqual([r.status, r.body.code], [403, 'ACCOUNT_SUSPENDED']);
  await s.act('reactivate', SUPER2, {});
  // now suspend SUPER by SUPER2 while SUPER2 is the only other active one: fine (one remains)
  assert.strictEqual((await s.act('suspend', SUPER, {}, SUPER2)).status, 200);
  // SUPER2 is now the last active Superadmin: nobody can remove it (the only actor left is itself, and self is refused)
  assert.strictEqual((await s.act('suspend', SUPER2, {}, SUPER2)).body.code, 'SELF_ACTION');
  // the database's own floor, under the application rules
  assert.throws(() => s.raw.prepare("UPDATE users SET status = 'SUSPENDED' WHERE user_id = ?").run(SUPER2), /last active SUPERADMIN/);
  assert.throws(() => s.raw.prepare("UPDATE users SET role = 'CUSTOMER' WHERE user_id = ?").run(SUPER2), /last active SUPERADMIN/);
});

test('two Superadmins removing each other at the same moment: exactly one succeeds', async (t) => {
  const s = await setup(t);
  const [x, y] = await Promise.all([s.act('deactivate', SUPER2, { confirmUsername: 'boss2' }, SUPER), s.act('deactivate', SUPER, { confirmUsername: 'boss' }, SUPER2)]);
  // The loser is refused either at the last-Superadmin rule (409) or, if the winner finished first, at sign-in (401): both are correct.
  const [win, lose] = [x, y].sort((a, b) => a.status - b.status);
  assert.strictEqual(win.status, 200);
  assert.ok(lose.status === 409 || lose.status === 401, `the loser is refused (${lose.status})`);
  assert.strictEqual(s.n('users', "role = 'SUPERADMIN' AND status = 'ACTIVE'"), 1);
});

/* ---------------- history is kept ---------------- */

test('nothing is deleted or rewritten: sales, items, void requests, voids and every earlier audit row are identical afterwards', async (t) => {
  const s = await setup(t);
  const sale1 = await s.sale(A);
  const sale2 = await s.sale(A);
  const rq = await s.ask(A, sale1);
  await s.call('POST', `/pos/void-requests/${rq.id}/approve`, {}, s.tokenOf(MGR1));
  await s.call('POST', `/pos/void-requests/${rq.id}/complete`, {}, s.tokenOf(A));
  const rq2 = await s.ask(A, sale2);
  const snap = () => JSON.stringify(['pos_sales', 'pos_sale_items', 'pos_void_requests', 'pos_voids'].map((tb) => s.raw.prepare(`SELECT * FROM ${tb} ORDER BY 1`).all()));
  const auditBefore = JSON.stringify(s.raw.prepare('SELECT * FROM audit_log ORDER BY audit_id').all());
  const before = snap();
  await s.act('suspend', A);
  await s.act('reactivate', A, {});
  await s.act('reset-password', A, { confirmUsername: 'cashA', generate: true });
  await s.act('revoke-sessions', A, {});
  assert.strictEqual(snap(), before, 'financial rows untouched');
  const auditNow = s.raw.prepare('SELECT * FROM audit_log ORDER BY audit_id').all();
  assert.ok(JSON.stringify(auditNow.slice(0, JSON.parse(auditBefore).length)) === auditBefore, 'earlier audit rows untouched');
  assert.ok(auditNow.length >= JSON.parse(auditBefore).length + 4);
  assert.throws(() => s.raw.prepare('DELETE FROM users WHERE user_id = ?').run(A), /never deleted/);
  assert.ok(rq2.id);
  // the lifecycle audit rows say who, what and why, and never carry a password
  const rows = s.raw.prepare("SELECT * FROM audit_log WHERE entity = 'user' AND entity_id = ? AND action LIKE 'ACCOUNT_%' ORDER BY audit_id").all(A);
  assert.deepStrictEqual(rows.map((r) => r.action), ['ACCOUNT_SUSPENDED', 'ACCOUNT_REACTIVATED', 'ACCOUNT_PASSWORD_RESET', 'ACCOUNT_SESSIONS_REVOKED']);
  const d = JSON.parse(rows[0].detail_json);
  assert.deepStrictEqual([rows[0].actor_id, d.reason, d.from, d.to, d.sessionsEnded], [SUPER, REASON, 'ACTIVE', 'SUSPENDED', true]);
  const h = await s.call('GET', `/users/${A}/history`, undefined, s.tokenOf(SUPER));
  assert.strictEqual(h.status, 200);
  assert.ok(h.body.events.length >= 4 && h.body.events[0].action === 'ACCOUNT_SESSIONS_REVOKED');
  assert.strictEqual((await s.call('GET', `/users/${A}/history`, undefined, s.tokenOf(MGR1))).status, 403);
});

/* ---------------- open void requests ---------------- */

test('a suspended cashier with open void requests: reject, revoke and reassign work; approve and withdraw are refused; deactivate waits', async (t) => {
  const s = await setup(t);
  const salePending = await s.sale(A);
  const pending = await s.ask(A, salePending);
  const saleApproved = await s.sale(A);
  const approved = await s.ask(A, saleApproved);
  await s.call('POST', `/pos/void-requests/${approved.id}/approve`, {}, s.tokenOf(MGR1));
  const imp = await s.call('GET', `/users/${A}/lifecycle-impact`, undefined, s.tokenOf(SUPER));
  assert.deepStrictEqual([imp.body.openVoidRequests, imp.body.deactivateBlockers], [{ pending: 1, awaitingRefund: 1 }, ['HAS_OPEN_VOID_REQUESTS']]);

  assert.strictEqual((await s.act('suspend', A)).body.impact.pending, 1);
  // deactivate is refused while anything is open, with the counts
  const d = await s.act('deactivate', A, { confirmUsername: 'cashA' });
  assert.deepStrictEqual([d.status, d.body.code, d.body.impact], [409, 'HAS_OPEN_VOID_REQUESTS', { pending: 1, awaitingRefund: 1 }]);
  // the approver's view says the cashier cannot act
  const list = await s.call('GET', '/pos/void-requests?status=PENDING,APPROVED', undefined, s.tokenOf(MGR1));
  const p = list.body.requests.find((r) => r.id === pending.id);
  const ap = list.body.requests.find((r) => r.id === approved.id);
  assert.deepStrictEqual([p.requesterStatus, p.requesterActive, ap.refunderStatus, ap.refunderActive], ['SUSPENDED', true, 'SUSPENDED', false]);
  // a second pending request cannot be approved for a cashier who cannot complete it
  const sale3 = await s.sale(B);
  const other = await s.ask(B, sale3);
  await s.act('suspend', B);
  const ar = await s.call('POST', `/pos/void-requests/${other.id}/approve`, {}, s.tokenOf(MGR1));
  assert.deepStrictEqual([ar.status, ar.body.code], [409, 'CASHIER_NOT_ACTIVE']);
  // withdraw is for cashiers who left; for a suspended one the answer says what to do
  const w = await s.call('POST', `/pos/void-requests/${pending.id}/withdraw`, { note: 'cashier suspended, closing' }, s.tokenOf(MGR1));
  assert.deepStrictEqual([w.status, w.body.code], [409, 'CASHIER_NOT_ACTIVE']);
  // reject works
  assert.strictEqual((await s.call('POST', `/pos/void-requests/${pending.id}/reject`, { note: 'cashier suspended, closing' }, s.tokenOf(MGR1))).status, 200);
  // reassign: not to a suspended cashier (B), yes to an active one in the same cinema once there is one
  const bad = await s.call('POST', `/pos/void-requests/${approved.id}/reassign`, { assignTo: B, cashNotReturned: true, note: 'cashier suspended' }, s.tokenOf(MGR1));
  assert.deepStrictEqual([bad.status, bad.body.code], [400, 'BAD_ASSIGNEE']);
  s.raw.exec("INSERT INTO users (user_id, username, role, cinema_id, email) VALUES (12, 'cashE', 'POS_STAFF', 1, 'cashE@x.test')");
  const staff = await s.call('GET', '/pos/staff?cinemaId=1', undefined, s.tokenOf(MGR1));
  assert.deepStrictEqual(staff.body.staff.map((x) => x.id), [12], 'only active cashiers can be offered the refund');
  const ok = await s.call('POST', `/pos/void-requests/${approved.id}/reassign`, { assignTo: 12, cashNotReturned: true, note: 'cashier suspended' }, s.tokenOf(MGR1));
  assert.strictEqual(ok.status, 200);
  // nothing left on A: deactivate is now allowed, and reactivating gives a working cashier back
  assert.strictEqual((await s.act('deactivate', A, { confirmUsername: 'cashA' })).status, 200);
  const re = await s.act('reactivate', A, { confirmUsername: 'cashA', generate: true });
  assert.strictEqual(re.status, 200);
  secrets.add(re.body.temporaryPassword);
});

test('a suspended cashier cannot hand a refund back; after reactivation (a new session) they can', async (t) => {
  const s = await setup(t);
  const sale = await s.sale(A);
  const rq = await s.ask(A, sale);
  await s.call('POST', `/pos/void-requests/${rq.id}/approve`, {}, s.tokenOf(MGR1));
  const old = s.tokenOf(A);
  await s.act('suspend', A);
  assert.strictEqual((await s.call('POST', `/pos/void-requests/${rq.id}/complete`, {}, old)).status, 401);
  assert.strictEqual((await s.call('POST', `/pos/void-requests/${rq.id}/complete`, {}, s.tokenOf(A))).status, 403);
  await s.act('reactivate', A, {});
  assert.strictEqual((await s.call('POST', `/pos/void-requests/${rq.id}/complete`, {}, old)).status, 401, 'the old session is still dead');
  const fresh = (await s.login('cashA')).body.token;
  assert.strictEqual((await s.call('POST', `/pos/void-requests/${rq.id}/complete`, {}, fresh)).status, 201);
});

test('a suspended or deactivated cashier or approver can do nothing in POS: sell, ask, cancel, approve, reject, revoke, reassign, hand a refund back', async (t) => {
  const s = await setup(t);
  const sale1 = await s.sale(A), rq = await s.ask(A, sale1); // pending
  const sale2 = await s.sale(A), rq2 = await s.ask(A, sale2);
  await s.call('POST', `/pos/void-requests/${rq2.id}/approve`, {}, s.tokenOf(MGR1)); // awaiting refund
  const counts = () => JSON.stringify(['pos_sales', 'pos_void_requests', 'pos_voids'].map((tb) => s.n(tb)).concat(s.raw.prepare('SELECT status FROM pos_void_requests ORDER BY rowid').all().map((r) => r.status)));
  const before = counts();
  const routes = (id) => [
    ['POST', '/pos/sales', { clientTxnId: uuid(), items: [{ itemId: 1, qty: 1 }], tenderedCents: 5000 }],
    ['POST', `/pos/sales/${sale1.saleId}/void-requests`, { reason: 'Customer returned the popcorn, it was cold' }],
    ...['cancel', 'approve', 'reject', 'revoke', 'withdraw', 'complete'].map((a) => ['POST', `/pos/void-requests/${id}/${a}`, { note: 'trying it anyway' }]),
    ['POST', `/pos/void-requests/${rq2.id}/reassign`, { assignTo: B, cashNotReturned: true, note: 'trying it anyway' }],
  ];
  const attempt = async (who, oldToken) => {
    for (const tok of [oldToken, s.tokenOf(who)]) {
      for (const id of [rq.id, rq2.id]) {
        for (const [m, p, b] of routes(id)) {
          const r = await s.call(m, p, b, tok);
          assert.ok([401, 403].includes(r.status), `${who} ${m} ${p} answered ${r.status}`);
        }
      }
    }
  };
  for (const who of [A, MGR1]) {
    const oldToken = s.tokenOf(who);
    await s.act('suspend', who);
    await attempt(who, oldToken);
    s.raw.prepare("UPDATE users SET status = 'DEACTIVATED' WHERE user_id = ?").run(who);
    await attempt(who, oldToken);
    s.raw.prepare("UPDATE users SET status = 'ACTIVE' WHERE user_id = ?").run(who);
  }
  assert.strictEqual(counts(), before, 'no sale, request or void changed');
});

/* ---------------- fail closed ---------------- */

test('without the security columns, or when the database fails, everything signed-in answers 503 and sign-in too', async (t) => {
  const s = await setup(t);
  const tok = s.tokenOf(A);
  assert.strictEqual((await s.call('GET', '/pos/menu', undefined, tok)).status, 200);
  const realPrepare = db.prepare;
  db.prepare = (sql) => { if (/FROM users WHERE user_id = \?/.test(sql) && /token_version/.test(sql)) throw new Error('no such column: token_version'); return realPrepare(sql); };
  const r = await s.call('GET', '/pos/menu', undefined, tok);
  assert.deepStrictEqual([r.status, r.body.code], [503, 'ACCOUNT_CHECK_UNAVAILABLE']);
  db.prepare = (sql) => { if (/FROM users WHERE user_id = \?/.test(sql) && /token_version/.test(sql)) return { get: async () => { throw new Error('connection terminated'); } }; return realPrepare(sql); };
  const r2 = await s.call('GET', '/pos/menu', undefined, tok);
  assert.strictEqual(r2.status, 503);
  assert.ok(!JSON.stringify(r2.body).includes('connection terminated'));
  db.prepare = realPrepare;
  // a users table that really lacks the columns: sign-in refuses too
  s.raw.exec('DROP TRIGGER users_account_guard_update; DROP TRIGGER users_account_guard_delete;');
  s.raw.exec('ALTER TABLE users DROP COLUMN status_changed_by; ALTER TABLE users DROP COLUMN status_reason; ALTER TABLE users DROP COLUMN status_changed_at; ALTER TABLE users DROP COLUMN password_changed_at');
  s.raw.exec('DROP INDEX IF EXISTS users_not_active_idx');
  s.raw.exec('ALTER TABLE users DROP COLUMN status');
  const li = await s.login('cashA');
  assert.deepStrictEqual([li.status, li.body.code, li.body.token], [503, 'ACCOUNT_CHECK_UNAVAILABLE', undefined]);
  assert.strictEqual((await s.call('GET', '/pos/menu', undefined, tok)).status, 503);
});

/* ---------------- Oracle: no silent bypass ---------------- */

test('Oracle: a missing security column (ORA-00904) is a 503, never a pass; account actions are 501 but status is still read', async (t) => {
  const s = await setup(t);
  const tok = s.tokenOf(A);
  const realPrepare = db.prepare;
  db.prepare = (sql) => { if (/token_version/.test(sql) && /FROM users WHERE user_id = \?/.test(sql)) throw new Error('ORA-00904: "TOKEN_VERSION": invalid identifier'); return realPrepare(sql); };
  const r = await s.call('GET', '/pos/menu', undefined, tok);
  assert.deepStrictEqual([r.status, r.body.code], [503, 'ACCOUNT_CHECK_UNAVAILABLE']);
  db.prepare = realPrepare;
  assert.strictEqual((await s.call('GET', '/pos/menu', undefined, tok)).status, 200);
  const dbModule = require.cache[require.resolve('../db')].exports;
  dbModule.USE_ORACLE = true;
  t.after(() => { delete dbModule.USE_ORACLE; });
  const a = await s.act('suspend', B);
  assert.deepStrictEqual([a.status, a.body.code], [501, 'LIFECYCLE_NOT_SUPPORTED_ON_ORACLE']);
  assert.strictEqual(s.row(B).status, 'ACTIVE');
  s.raw.prepare("UPDATE users SET status = 'SUSPENDED', token_version = token_version + 1 WHERE user_id = ?").run(A); // set by the DBA on Oracle
  assert.strictEqual((await s.call('GET', '/pos/menu', undefined, s.tokenOf(A))).body.code, 'ACCOUNT_SUSPENDED'); // still enforced
});

/* ---------------- nothing secret is written down ---------------- */

test('no password and no token appears in any log line or audit row', () => {
  const all = logged.join('\n');
  const audit = JSON.stringify(db.raw.prepare('SELECT * FROM audit_log').all());
  assert.ok(secrets.size > 5);
  for (const sec of [...secrets, PASS, BOSS_PW]) {
    assert.ok(!all.includes(sec), 'a secret is in the log');
    assert.ok(!audit.includes(sec), 'a secret is in the audit table');
  }
  assert.ok(logged.some((l) => l.includes('"security":"ACCOUNT_') || l.includes('"security":"SUSPEND"')), 'events are logged');
});
