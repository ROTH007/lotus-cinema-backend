// HR-4b QR attendance scan on the real routes and the real schema (in-memory SQLite, the same schema code as the Postgres migration). No network, no .env.
// Preview then single-use confirmation; the HR-3 rules; branch isolation; generic "not valid"; duplicate scans; ticket binding (session, card, branch, shift, action, 60 s);
// revalidation at confirmation; the scan log never holds a token, a hash, a photo or a ticket. Postgres dialect and migration: hr/hrScanMigration.test.js, routes/hrScanPg.test.js.
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const express = require('express');
const jwt = require('jsonwebtoken');

process.env.JWT_SECRET ||= 'test-only-secret';
for (const k of ['POS_SELL_LIMIT_PER_MIN', 'POS_VOID_LIMIT_PER_MIN', 'HR_WRITE_LIMIT_PER_MIN', 'HR_READ_LIMIT_PER_MIN', 'HR_SCAN_LIMIT_PER_MIN', 'LIFECYCLE_LIMIT_PER_MIN']) process.env[k] = '100000';
const PEPPER = 'scan-test-pepper-0123456789-0123456789-abcdef';
process.env.HR_CARD_TOKEN_PEPPER = PEPPER;
let db;
require.cache[require.resolve('../db')] = { exports: { getDb: () => db, USE_POSTGRES: false, USE_ORACLE: false }, loaded: true };
const { sign } = require('../config/auth');
const { freshDb } = require('./posTestKit');
const shopTime = require('../utils/shopTime');
const { shopDay } = shopTime;
const R = require('../hr/shiftRules');
const hrSchema = require('../hr/schema');
const shiftSchema = require('../hr/shiftSchema');
const attSchema = require('../hr/attendanceSchema');
const cardSchema = require('../hr/cardSchema');
const scanSchema = require('../hr/scanSchema');
const { jpeg } = require('../utils/imageFixtures');
const telegram = require('../utils/telegram');

const MGR1 = 4, HEAD = 5, SUPER = 6, TICKET = 9, MGR2 = 10, HRA = 11;
const ROLE = { 4: 'MANAGER', 5: 'MANAGER', 6: 'SUPERADMIN', 9: 'TICKET_STAFF', 10: 'MANAGER', 11: 'HR' };
const today = () => shopDay(new Date());
const D = (n) => R.addDays(R.mondayOf(R.addDays(today(), 14)), n);
const at = (day, hm) => `${day}T${hm}`;
const TICKET_RE = /^ST1\.[A-Za-z0-9_-]{43}$/;

async function setup(t, { scans = true, cards = true } = {}) {
  db = freshDb();
  db.raw.pragma('foreign_keys = ON');
  for (const [c, type] of [['email', 'TEXT'], ['password_hash', 'TEXT'], ['phone', 'TEXT'], ['password_expires_at', 'TEXT'], ['password_changed_at', 'TEXT']]) if (!db.raw.prepare('PRAGMA table_info(users)').all().some((x) => x.name === c)) db.raw.exec(`ALTER TABLE users ADD COLUMN ${c} ${type}`);
  db.raw.exec(hrSchema.tables('INTEGER PRIMARY KEY AUTOINCREMENT') + hrSchema.SQLITE_TRIGGERS);
  db.raw.exec(shiftSchema.tables('INTEGER PRIMARY KEY AUTOINCREMENT') + shiftSchema.SQLITE_TRIGGERS);
  db.raw.exec(attSchema.tables('INTEGER PRIMARY KEY AUTOINCREMENT') + attSchema.SQLITE_TRIGGERS);
  if (cards) db.raw.exec(cardSchema.tables('INTEGER PRIMARY KEY AUTOINCREMENT') + cardSchema.SQLITE_TRIGGERS);
  if (scans) db.raw.exec(scanSchema.tables('INTEGER PRIMARY KEY AUTOINCREMENT') + scanSchema.SQLITE_TRIGGERS);
  db.raw.exec("INSERT INTO users (user_id, username, role, cinema_id, status) VALUES (11,'hrA','HR',NULL,'ACTIVE')");
  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json());
  app.use('/api/hr', require('./hrCards'));
  app.use('/api/hr', require('./hrAttendance'));
  app.use('/api/hr', require('./hrScan'));
  app.use('/api/hr', require('./hrShifts'));
  app.use('/api/hr', require('./hr'));
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  const realNow = shopTime.shopNow; const scanMod = require('./hrScan'); const realClock = scanMod.clock.now;
  t.after(() => { server.close(); shopTime.shopNow = realNow; scanMod.clock.now = realClock; process.env.HR_CARD_TOKEN_PEPPER = PEPPER; });
  const base = `http://127.0.0.1:${server.address().port}`;
  // one token per user and login, like a real session (the ticket is bound to the login's issue time, so a token minted again a second later would be ANOTHER session)
  const tokens = new Map();
  const bearer = (who, iatBack = 0) => { if (!who) return {}; const k = who + ':' + iatBack; if (!tokens.has(k)) tokens.set(k, iatBack ? jwt.sign({ id: who, username: 'x', role: ROLE[who], tv: 0, iat: Math.floor(Date.now() / 1000) - iatBack }, process.env.JWT_SECRET) : sign({ user_id: who, username: 'x', role: ROLE[who] })); return { Authorization: `Bearer ${tokens.get(k)}` }; };
  const call = async (who, method, p, body, iatBack) => {
    const res = await fetch(base + p, { method, headers: { 'Content-Type': 'application/json', ...bearer(who, iatBack) }, body: method === 'GET' ? undefined : JSON.stringify(body || {}) });
    const text = await res.text(); let json = null; try { json = JSON.parse(text); } catch { /* not json */ }
    return { status: res.status, body: json, text, headers: res.headers };
  };
  let T = Date.now(); scanMod.clock.now = () => T;
  const s = {
    raw: db.raw, call,
    clock: (stamp) => { shopTime.shopNow = () => stamp; },
    tick: (ms) => { T += ms; },
    emp: async (over = {}) => { const r = await call(HRA, 'POST', '/api/hr/employees', { fullName: 'Chan Dara', fullNameKm: 'ចាន់ ដារា', position: 'Usher', department: 'FRONT_OF_HOUSE', hireDate: R.addDays(today(), -30), cinemaId: 1, phone: '+855 12 345 678', ...over }); assert.strictEqual(r.status, 201, r.text); return r.body.id; },
    shift: async (employeeId, date, st, et, over = {}) => { const r = await call(HRA, 'POST', '/api/hr/roster/shifts', { shifts: [{ employeeId, cinemaId: 1, kind: 'WORK', date, startTime: st, endTime: et, ...over }] }); assert.strictEqual(r.status, 201, r.text); return r.body.created[0].id; },
    // a person with a photo and a live card; returns { e, token }
    person: async (over) => {
      const e = await s.emp(over);
      assert.strictEqual((await fetch(`${base}/api/hr/employees/${e}/photo`, { method: 'PUT', headers: { 'Content-Type': 'application/octet-stream', ...bearer(HRA) }, body: jpeg() })).status, 201);
      const c = await call(HRA, 'POST', `/api/hr/employees/${e}/card`); assert.strictEqual(c.status, 201, c.text);
      return { e, token: c.body.token };
    },
    scan: (who, token, cinemaId = 1, iatBack) => call(who, 'POST', '/api/hr/attendance/scan', { token, cinemaId }, iatBack),
    confirm: (who, ticket, iatBack) => call(who, 'POST', '/api/hr/attendance/scan/confirm', { ticket }, iatBack),
    rec: (shiftId) => s.raw.prepare('SELECT * FROM attendance WHERE shift_id = ? ORDER BY attendance_id').all(shiftId),
    scans: (where = '1=1') => s.raw.prepare(`SELECT * FROM card_scans WHERE ${where} ORDER BY scan_id`).all(),
    audits: (action) => s.raw.prepare('SELECT * FROM audit_log WHERE action = ? ORDER BY audit_id').all(action),
    dump: (tables) => tables.map((n) => s.raw.prepare(`SELECT * FROM ${n}`).all().map((r) => JSON.stringify(r)).join('\n')).join('\n'),
  };
  return s;
}

test('preview then confirm: check-in with the server clock, then check-out; the preview writes nothing to attendance; the scanner is the one who records', async (t) => {
  const s = await setup(t);
  const { e, token } = await s.person(); const sh = await s.shift(e, D(1), '09:00', '17:00');
  s.clock(at(D(1), '08:30'));
  const p = await s.scan(MGR1, token);
  assert.strictEqual(p.status, 200, p.text);
  assert.strictEqual(p.headers.get('cache-control'), 'no-store');
  assert.deepStrictEqual([p.body.action, p.body.person.fullName, p.body.person.fullNameKm, p.body.person.position, p.body.shift.startTime, p.body.expiresInSeconds], ['IN', 'Chan Dara', 'ចាន់ ដារា', 'Usher', '09:00', 60]);
  assert.ok(p.body.photo.startsWith('data:image/jpeg;base64,') && TICKET_RE.test(p.body.ticket));
  assert.ok(!p.text.includes(token) && !('token' in p.body), 'the QR token is not echoed');
  assert.strictEqual(s.rec(sh).length, 0, 'a preview records nothing');
  const c = await s.confirm(MGR1, p.body.ticket);
  assert.strictEqual(c.status, 201, c.text);
  assert.strictEqual(c.body.item.attendance.clockIn, at(D(1), '08:30'), 'the server clock');
  assert.strictEqual(s.rec(sh)[0].in_by, MGR1);
  assert.deepStrictEqual(s.scans().map((r) => r.result), ['PREVIEW_ALLOWED', 'RECORDED_IN']);
  // the same card a moment later: the recorded scan is shown, nothing is offered, nothing is written
  const dup = await s.scan(MGR1, token);
  assert.strictEqual(dup.status, 409); assert.strictEqual(dup.body.code, 'DUPLICATE_SCAN'); assert.strictEqual(dup.body.action, 'IN');
  assert.ok(!dup.body.ticket && !dup.body.photo, 'no ticket, no photo on a duplicate');
  assert.strictEqual(s.scans().at(-1).result, 'DUPLICATE'); assert.strictEqual(s.rec(sh).length, 1);
  // later: check-out
  s.tick(120_000); s.clock(at(D(1), '17:05'));
  const p2 = await s.scan(MGR1, token); assert.strictEqual(p2.body.action, 'OUT', p2.text);
  const c2 = await s.confirm(MGR1, p2.body.ticket); assert.strictEqual(c2.status, 200, c2.text);
  assert.strictEqual(s.rec(sh)[0].clock_out_at, at(D(1), '17:05')); assert.strictEqual(s.rec(sh)[0].out_by, MGR1);
  assert.deepStrictEqual(s.scans().map((r) => r.result), ['PREVIEW_ALLOWED', 'RECORDED_IN', 'DUPLICATE', 'PREVIEW_ALLOWED', 'RECORDED_OUT']);
  s.tick(120_000);
  const none = await s.scan(MGR1, token); assert.strictEqual(none.status, 409); assert.strictEqual(none.body.code, 'NOTHING_TO_RECORD', 'checked out and no other shift: nothing to do');
});

test('the HR-3 rules apply to a scan exactly as to the buttons: window, ended shift, no shift, an open record elsewhere', async (t) => {
  const s = await setup(t);
  const { e, token } = await s.person(); const sh = await s.shift(e, D(1), '09:00', '17:00');
  const generic = async () => { const r = await s.scan(MGR1, token); assert.strictEqual(r.status, 409, r.text); assert.strictEqual(r.body.code, 'NOTHING_TO_RECORD'); assert.deepStrictEqual(Object.keys(r.body).sort(), ['code', 'error'], 'no name, no photo, no reason'); return r; };
  s.clock(at(D(1), '07:30')); await generic();
  assert.strictEqual(s.scans().at(-1).reason, 'TOO_EARLY');
  s.clock(at(D(1), '17:30')); await generic();
  assert.strictEqual(s.scans().at(-1).reason, 'SHIFT_ENDED');
  s.clock(at(D(1), '08:00')); assert.strictEqual((await s.scan(MGR1, token)).status, 200, 'the window opens 60 minutes before the start');
  const e2 = await s.person({ fullName: 'Sok Visal' }); s.clock(at(D(1), '12:00'));
  const r = await s.scan(MGR1, e2.token); assert.strictEqual(r.status, 409); assert.strictEqual(s.scans().at(-1).reason, 'NO_SHIFT');
  assert.deepStrictEqual(await s.scan(MGR1, e2.token).then((x) => x.body), r.body, 'the same words whatever the reason');
});

test('branch isolation: another branch\'s manager learns nothing; a person with an open record elsewhere cannot be scanned here; foreign branch ids are 404', async (t) => {
  const s = await setup(t);
  const { e, token } = await s.person(); const sh = await s.shift(e, D(1), '09:00', '17:00');
  s.clock(at(D(1), '09:00'));
  const noShift = await s.scan(MGR2, (await s.person({ fullName: 'Sok Visal', cinemaId: 2 })).token, 2);
  const other = await s.scan(MGR2, token, 2);
  assert.strictEqual(other.status, 409); assert.strictEqual(other.body.code, 'NOTHING_TO_RECORD');
  assert.deepStrictEqual(other.body, noShift.body, 'indistinguishable from "that person has no shift here"');
  assert.ok(!other.text.includes('Chan') && !other.text.includes('data:image'));
  assert.strictEqual((await s.scan(MGR2, token, 1)).status, 404, 'a branch manager cannot scan for another branch');
  assert.strictEqual((await s.scan(MGR1, token, 2)).status, 404);
  assert.strictEqual((await s.scan(HRA, token, 2)).status, 409, 'HR may scan at any branch, but the shift is at branch 1');
  assert.strictEqual((await s.scan(HEAD, token, 1)).status, 200, 'the head manager (no branch) may');
  // an open record at branch 1: scanning at branch 2 offers nothing
  assert.strictEqual((await s.call(MGR1, 'POST', '/api/hr/attendance/check-in', { shiftId: sh })).status, 201);
  const away = await s.scan(HRA, token, 2); assert.strictEqual(away.body.code, 'NOTHING_TO_RECORD'); assert.strictEqual(s.scans().at(-1).reason, 'OPEN_ELSEWHERE');
  for (const who of [TICKET, null]) assert.ok([401, 403].includes((await s.scan(who, token)).status));
});

test('unknown, malformed, revoked and ended cards all answer the same 422; the real reason is only in the scan log; revoked / ended use is a WARN audit', async (t) => {
  const s = await setup(t);
  const a = await s.person(); const b = await s.person({ fullName: 'Sok Visal' }); const c = await s.person({ fullName: 'Kim Sreyneang' });
  await s.shift(a.e, D(1), '09:00', '17:00'); await s.shift(b.e, D(1), '09:00', '17:00'); await s.shift(c.e, D(1), '09:00', '17:00'); s.clock(at(D(1), '09:00'));
  assert.strictEqual((await s.call(HRA, 'POST', `/api/hr/employees/${b.e}/card/revoke`, { reason: 'Lost on the bus' })).status, 200);
  assert.strictEqual((await s.call(HRA, 'POST', `/api/hr/employees/${c.e}/end`, { endDate: today(), reason: 'Resigned', cancelFutureShifts: true })).status, 200);
  const unknown = 'LC1.' + crypto.randomBytes(32).toString('base64url');
  const answers = [];
  for (const tok of [unknown, b.token, c.token, 'LC1.short', 'not a token', '', null, 12345, { x: 1 }]) answers.push(await s.scan(MGR1, tok));
  assert.ok(answers.every((r) => r.status === 422 && r.body.code === 'CARD_NOT_VALID'), JSON.stringify(answers.map((r) => r.status)));
  assert.strictEqual(new Set(answers.map((r) => r.text)).size, 1, 'one identical body for every kind of "not valid"');
  assert.deepStrictEqual(s.scans().slice(0, 3).map((r) => r.result), ['NOT_VALID_UNKNOWN', 'NOT_VALID_REVOKED', 'NOT_VALID_ENDED']);
  const all = s.audits('HR_CARD_SCAN_DENIED'), w = all.filter((x) => JSON.parse(x.detail_json).reason !== 'UNKNOWN_REPEATED');
  assert.deepStrictEqual(w.map((x) => JSON.parse(x.detail_json).reason), ['REVOKED', 'EMPLOYMENT_ENDED']); assert.ok(all.every((x) => x.severity === 'WARN'));
  assert.strictEqual(all.length - w.length, 1, 'the 5th unknown card in ten minutes raised one WARN');
  assert.ok(!JSON.stringify(w).includes(b.token) && !JSON.stringify(w).includes(c.token));
  assert.ok((await s.scan(MGR1, a.token)).status === 200, 'the good card still works');
});

test('too many cards that are not valid: 429 with Retry-After; five unknown cards raise a WARN', async (t) => {
  const s = await setup(t);
  for (let i = 0; i < 5; i++) await s.scan(MGR1, 'LC1.' + crypto.randomBytes(32).toString('base64url'));
  assert.ok(s.audits('HR_CARD_SCAN_DENIED').some((x) => x.severity === 'WARN' && JSON.parse(x.detail_json).reason === 'UNKNOWN_REPEATED'));
  for (let i = 0; i < 5; i++) await s.scan(MGR1, 'LC1.' + crypto.randomBytes(32).toString('base64url'));
  const r = await s.scan(MGR1, 'LC1.' + crypto.randomBytes(32).toString('base64url'));
  assert.strictEqual(r.status, 429); assert.strictEqual(r.headers.get('retry-after'), '60'); assert.strictEqual(r.body.code, 'TOO_MANY_INVALID');
  s.tick(61_000);
  assert.strictEqual((await s.scan(MGR1, 'LC1.' + crypto.randomBytes(32).toString('base64url'))).status, 422, 'a minute later it is allowed again');
});

test('the ticket is single-use and bound to the signed-in session: another user, another session, tampering, expiry, replay and a simultaneous replay', async (t) => {
  const s = await setup(t);
  const { e, token } = await s.person(); const sh = await s.shift(e, D(1), '09:00', '17:00'); s.clock(at(D(1), '09:00'));
  const fresh = async (who = MGR1) => (await s.scan(who, token)).body.ticket;
  let tk = await fresh();
  assert.strictEqual((await s.confirm(HRA, tk)).status, 404, 'another user cannot use it');
  assert.strictEqual((await s.confirm(MGR1, tk, 3600)).status, 404, 'the same user in ANOTHER session (another login) cannot use it');
  assert.strictEqual((await s.confirm(MGR1, tk.slice(0, -1) + (tk.endsWith('A') ? 'B' : 'A'))).status, 404, 'a changed ticket is unknown');
  for (const bad of ['', 'ST1.short', 'x'.repeat(50), null, 7]) assert.strictEqual((await s.confirm(MGR1, bad)).status, 404);
  assert.strictEqual(s.rec(sh).length, 0, 'nothing was recorded by the refusals');
  assert.ok(s.scans().filter((r) => r.result === 'CONFIRM_REFUSED').length >= 2 && s.scans().filter((r) => r.result === 'CONFIRM_REFUSED').every((r) => r.reason));
  // expiry: 60 seconds
  s.tick(59_000); assert.strictEqual((await s.confirm(MGR1, tk)).status, 201, 'still valid at 59 s');
  assert.strictEqual((await s.confirm(MGR1, tk)).body.code, 'TICKET_USED', 'a second use is refused');
  s.tick(61_000); s.clock(at(D(1), '17:05')); tk = await fresh(); s.tick(60_001);
  const late = await s.confirm(MGR1, tk); assert.strictEqual(late.status, 409); assert.strictEqual(late.body.code, 'TICKET_EXPIRED');
  assert.strictEqual(s.rec(sh)[0].clock_out_at, null, 'an expired ticket recorded nothing');
  // two simultaneous confirmations of ONE ticket: exactly one record
  tk = await fresh();
  const [x, y] = await Promise.all([s.confirm(MGR1, tk), s.confirm(MGR1, tk)]);
  assert.deepStrictEqual([x.status, y.status].sort(), [200, 409], x.text + y.text);
  assert.strictEqual([x, y].find((r) => r.status === 409).body.code, 'TICKET_USED');
  assert.strictEqual(s.scans().filter((r) => r.result === 'RECORDED_OUT').length, 1);
  assert.strictEqual(s.rec(sh)[0].clock_out_at, at(D(1), '17:05'));
});

test('confirmation re-checks permissions, the card, the employment and the shift: a revoked card, an ended person, a cancelled shift, a moved manager, a manual check-in in between', async (t) => {
  const s = await setup(t);
  const stage = async (over) => { const p = await s.person(over); const sh = await s.shift(p.e, D(1), '09:00', '17:00'); s.clock(at(D(1), '09:00')); const pv = await s.scan(MGR1, p.token); assert.strictEqual(pv.status, 200, pv.text); return { ...p, sh, tk: pv.body.ticket }; };
  let g = await stage();
  await s.call(HRA, 'POST', `/api/hr/employees/${g.e}/card/revoke`, { reason: 'Lost on the bus' });
  let c = await s.confirm(MGR1, g.tk); assert.deepStrictEqual([c.status, c.body.code], [422, 'CARD_NOT_VALID'], 'revoked after the preview'); assert.strictEqual(s.rec(g.sh).length, 0);
  g = await stage({ fullName: 'Sok Visal' });
  await s.call(HRA, 'POST', `/api/hr/employees/${g.e}/end`, { endDate: today(), reason: 'Resigned', cancelFutureShifts: true });
  c = await s.confirm(MGR1, g.tk); assert.ok([404, 409, 422].includes(c.status), c.text); assert.strictEqual(s.rec(g.sh).length, 0, 'an ended person is not recorded');
  g = await stage({ fullName: 'Kim Sreyneang' });
  await s.call(HRA, 'POST', '/api/hr/roster/shifts/cancel', { ids: [g.sh], reason: 'Cinema closed that day' });
  c = await s.confirm(MGR1, g.tk); assert.ok([404, 409].includes(c.status), c.text); assert.strictEqual(s.rec(g.sh).length, 0);
  g = await stage({ fullName: 'Lim Rotha' });
  s.raw.prepare('UPDATE users SET cinema_id = 2 WHERE user_id = ?').run(MGR1);
  c = await s.confirm(MGR1, g.tk); assert.strictEqual(c.status, 404, 'the manager moved to another branch since the preview'); assert.strictEqual(s.rec(g.sh).length, 0);
  s.raw.prepare('UPDATE users SET cinema_id = 1 WHERE user_id = ?').run(MGR1);
  g = await stage({ fullName: 'Pich Vanna' });
  assert.strictEqual((await s.call(HRA, 'POST', '/api/hr/attendance/check-in', { shiftId: g.sh })).status, 201, 'someone checks in by hand first');
  c = await s.confirm(MGR1, g.tk); assert.strictEqual(c.status, 409); assert.ok(['TICKET_STALE', 'ALREADY_CHECKED_IN'].includes(c.body.code), c.text); assert.strictEqual(s.rec(g.sh).length, 1);
  assert.ok(s.scans().filter((r) => r.result === 'CONFIRM_REFUSED').length >= 5, 'every refusal is in the log');
  assert.strictEqual(s.scans().filter((r) => r.result === 'RECORDED_IN').length, 0);
});

test('the scan log never holds a token, a hash, a ticket or a photo, is append-only, and the database repeats the ticket binding', async (t) => {
  const s = await setup(t);
  const { e, token } = await s.person(); const sh = await s.shift(e, D(1), '09:00', '17:00'); s.clock(at(D(1), '09:00'));
  const pv = await s.scan(MGR1, token); await s.confirm(MGR1, pv.body.ticket);
  await s.scan(MGR1, 'LC1.' + crypto.randomBytes(32).toString('base64url')); await s.scan(MGR1, token);
  const cardHash = s.raw.prepare('SELECT token_hash FROM employee_cards').get().token_hash;
  const log = s.dump(['card_scans']) + s.dump(['audit_log']);
  for (const secret of [token, cardHash, pv.body.ticket, token.slice(4), 'base64', pv.body.photo.slice(30, 80)]) assert.ok(!log.includes(secret), 'not in the scan log or the audit log: ' + secret.slice(0, 12));
  assert.ok(s.scans('ticket_hash IS NOT NULL').every((r) => r.ticket_hash.length === 64 && r.ticket_hash !== cardHash));
  assert.throws(() => s.raw.prepare("UPDATE card_scans SET reason = 'x' WHERE scan_id = 1").run(), /append-only/);
  assert.throws(() => s.raw.prepare('DELETE FROM card_scans WHERE scan_id = 1').run(), /append-only/);
  const prev = s.scans("result = 'PREVIEW_ALLOWED'")[0];
  const rec = (over) => { const f = { kind: 'CONFIRM', result: 'RECORDED_IN', scanned_by: prev.scanned_by, cinema_id: prev.cinema_id, card_id: prev.card_id, employee_id: prev.employee_id, shift_id: prev.shift_id, action: 'IN', attendance_id: s.rec(sh)[0].attendance_id, session_ref: prev.session_ref, ticket_ref: prev.scan_id, created_at: new Date(Date.parse(prev.expires_at) - 1000).toISOString(), ...over }; return s.raw.prepare(`INSERT INTO card_scans (${Object.keys(f).join(',')}) VALUES (${Object.keys(f).map(() => '?').join(',')})`).run(...Object.values(f)); };
  assert.throws(() => rec({}), /UNIQUE/, 'a ticket records only once (unique index)');
  s.raw.exec('DROP INDEX ux_scan_ticket_used'); // so the TRIGGER can be seen on its own
  assert.throws(() => rec({ session_ref: 'f'.repeat(64) }), /must match its preview/, 'another session');
  assert.throws(() => rec({ cinema_id: 2 }), /must match its preview/, 'another branch');
  assert.throws(() => rec({ shift_id: prev.shift_id + 1 }), /must match its preview|FOREIGN/, 'another shift');
  assert.throws(() => rec({ action: 'OUT', result: 'RECORDED_OUT' }), /must match its preview/, 'another action');
  assert.throws(() => rec({ scanned_by: SUPER }), /must match its preview/, 'another scanner');
  assert.throws(() => rec({ created_at: new Date(Date.parse(prev.expires_at) + 1000).toISOString() }), /must match its preview/, 'after the expiry');
});

test('no pepper: the scan fails safely (503) and writes nothing; no scan table yet: 503 SCANS_NOT_SET_UP; the manual buttons are not affected', async (t) => {
  const s = await setup(t);
  const { e, token } = await s.person(); const sh = await s.shift(e, D(1), '09:00', '17:00'); s.clock(at(D(1), '09:00'));
  process.env.HR_CARD_TOKEN_PEPPER = 'short';
  const r = await s.scan(MGR1, token); assert.deepStrictEqual([r.status, r.body.code], [503, 'CARD_NOT_CONFIGURED']); assert.ok(!r.text.includes('short') && s.scans().length === 0);
  process.env.HR_CARD_TOKEN_PEPPER = PEPPER;
  const s2 = await setup(t, { scans: false });
  const p2 = await s2.person(); const sh2 = await s2.shift(p2.e, D(1), '09:00', '17:00'); s2.clock(at(D(1), '09:00'));
  const r2 = await s2.scan(MGR1, p2.token); assert.deepStrictEqual([r2.status, r2.body.code], [503, 'SCANS_NOT_SET_UP']);
  assert.strictEqual((await s2.confirm(MGR1, 'ST1.' + 'a'.repeat(43))).body.code, 'SCANS_NOT_SET_UP');
  assert.strictEqual((await s2.call(MGR1, 'POST', '/api/hr/attendance/check-in', { shiftId: sh2 })).status, 201, 'manual attendance works without the scan table');
  assert.ok(sh);
});

test('an ON_LEAVE person is flagged in the preview (as the manual board flags them)', async (t) => {
  const s = await setup(t);
  const { e, token } = await s.person(); await s.shift(e, D(1), '09:00', '17:00'); s.clock(at(D(1), '09:00'));
  assert.strictEqual((await s.call(HRA, 'POST', `/api/hr/employees/${e}/status`, { status: 'ON_LEAVE' })).status, 200);
  const p = await s.scan(MGR1, token); assert.strictEqual(p.status, 200, p.text); assert.strictEqual(p.body.person.onLeave, true);
});

// ---- HR-5b: LotusBot alerts from the HR routes (the Telegram module is replaced by a recorder here: no network; the real text builders run)
function recordTelegram(t, configured = true) {
  const sent = [], was = { status: telegram.status, alert: telegram.alert };
  telegram.status = () => ({ configured }); telegram.alert = async (key, text) => { sent.push({ key, text }); return { ok: true }; };
  t.after(() => Object.assign(telegram, was));
  return sent;
}
const settle = () => new Promise((r) => setTimeout(r, 60));

test('LotusBot: repeated unknown cards alert at the 5th and 10th, with the branch and the count only; not configured = nothing', async (t) => {
  const s = await setup(t);
  const sent = recordTelegram(t);
  const tok = () => 'LC1.' + crypto.randomBytes(32).toString('base64url');
  const tokens = [];
  for (let i = 0; i < 4; i++) { tokens.push(tok()); await s.scan(MGR1, tokens[i]); }
  await settle(); assert.strictEqual(sent.length, 0, 'four unknown cards are not an alert');
  tokens.push(tok()); await s.scan(MGR1, tokens[4]); await settle();
  assert.strictEqual(sent.length, 1);
  assert.match(sent[0].key, /^hr-scan-unknown:/);
  assert.match(sent[0].text, /5 unknown cards in the last 10 minutes/);
  assert.match(sent[0].text, /Branch: \S/);
  for (let i = 5; i < 10; i++) { tokens.push(tok()); await s.scan(MGR1, tokens[i]); }
  await settle(); assert.strictEqual(sent.length, 2, 'the 10th is a second, different alert'); assert.notStrictEqual(sent[0].key, sent[1].key);
  for (const m of sent) for (const x of [...tokens, 'LC1.', 'hrA', 'mgr1', 'boss']) assert.ok(!m.text.includes(x) && !m.key.includes(x), `leaked: ${x}`);
});

test('LotusBot: nothing is sent when Telegram is not set up', async (t) => {
  const s = await setup(t);
  const sent = recordTelegram(t, false);
  for (let i = 0; i < 5; i++) await s.scan(MGR1, 'LC1.' + crypto.randomBytes(32).toString('base64url'));
  await settle(); assert.deepStrictEqual(sent, []);
});

test('LotusBot: ending an employment while the sign-in account is still active alerts once with the branch only; no account, no alert; the key is the bell\'s key', async (t) => {
  const s = await setup(t);
  const sent = recordTelegram(t);
  const withAccount = await s.emp({ fullName: 'Secret Sovann', userId: 1 });
  const end = await s.call(HRA, 'POST', `/api/hr/employees/${withAccount}/end`, { endDate: today(), reason: 'Resigned: private reason text' });
  assert.strictEqual(end.status, 200, end.text); assert.strictEqual(end.body.accountStillActive, true);
  await settle();
  assert.strictEqual(sent.length, 1);
  assert.strictEqual(sent[0].key, `hr-account-open:${withAccount}`);
  assert.match(sent[0].text, /sign-in account is still active/); assert.match(sent[0].text, /Branch: \S/);
  for (const x of ['Secret Sovann', 'private reason', 'LC-', 'cashA', String(withAccount) + ' ']) assert.ok(!sent[0].text.includes(x), `leaked: ${x}`);
  const noAccount = await s.emp({ fullName: 'No Account' });
  assert.strictEqual((await s.call(HRA, 'POST', `/api/hr/employees/${noAccount}/end`, { endDate: today(), reason: 'Contract finished' })).status, 200);
  await settle(); assert.strictEqual(sent.length, 1, 'a person without an account raises no alert');
});
