// HR-5a GET /api/hr/overview and the Live dashboard's `staff` part on the real routes and the real HR schema (in-memory SQLite). No network, no .env.
// Who sees what (HR / Superadmin: every part; head manager: every branch, roster tier; branch manager: own branch, roster tier; everyone else: refused), that a cached answer
// is never served across tiers or branches, that a part that cannot be read is null and named (never a zero), and that no name, phone, e-mail or username is in any answer.
const test = require('node:test');
const assert = require('node:assert');
const express = require('express');

process.env.JWT_SECRET ||= 'test-only-secret';
for (const k of ['HR_WRITE_LIMIT_PER_MIN', 'HR_READ_LIMIT_PER_MIN']) process.env[k] = '100000';
let db;
require.cache[require.resolve('../db')] = { exports: { getDb: () => db, USE_POSTGRES: false, USE_ORACLE: false }, loaded: true };
const { sign } = require('../config/auth');
const { freshDb } = require('./posTestKit');
const hrSchema = require('../hr/schema');
const shiftSchema = require('../hr/shiftSchema');
const attSchema = require('../hr/attendanceSchema');
const cardSchema = require('../hr/cardSchema');
const scanSchema = require('../hr/scanSchema');
const createOverview = require('./hrOverview');
const createLive = require('./live');

const MGR1 = 4, HEAD = 5, SUPER = 6, CUST = 7, TICKET = 9, MGR2 = 10, HRA = 11, CASH = 1;
const NOW = Date.parse('2030-06-02T03:00:00Z'); // 10:00 on 2 June 2030 in Phnom Penh
const TODAY = '2030-06-02', T0 = '2030-01-01T00:00:00.000Z';
const SECRET = ['Secret Sovann', 'Private Phirun', '+855 12 345 678', 'secret@x.test'];

async function setup(t, { cards = true, attendance = true } = {}) {
  db = freshDb();
  const raw = db.raw;
  raw.exec(hrSchema.tables('INTEGER PRIMARY KEY AUTOINCREMENT') + hrSchema.SQLITE_TRIGGERS + shiftSchema.tables('INTEGER PRIMARY KEY AUTOINCREMENT') + shiftSchema.SQLITE_TRIGGERS);
  if (attendance) raw.exec(attSchema.tables('INTEGER PRIMARY KEY AUTOINCREMENT') + attSchema.SQLITE_TRIGGERS);
  if (cards) raw.exec(cardSchema.tables('INTEGER PRIMARY KEY AUTOINCREMENT') + cardSchema.SQLITE_TRIGGERS + (attendance ? scanSchema.tables('INTEGER PRIMARY KEY AUTOINCREMENT') + scanSchema.SQLITE_TRIGGERS : ''));
  raw.exec("INSERT INTO users (user_id, username, role, cinema_id, status) VALUES (11,'hrA','HR',NULL,'ACTIVE')");
  let emps = 0, shifts = 0;
  const emp = (name, cinema) => {
    const id = ++emps;
    raw.prepare('INSERT INTO employees (employee_id, full_name, position, department, hire_date, phone, emergency_name, emergency_phone, created_by, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)')
      .run(id, name, 'Usher', 'FRONT_OF_HOUSE', '2029-01-01', SECRET[2], SECRET[1], SECRET[2], SUPER, T0);
    raw.prepare('INSERT INTO employee_assignments (employee_id, cinema_id, start_date, reason, created_by, created_at) VALUES (?,?,?,?,?,?)').run(id, cinema, '2029-01-01', 'Hired', SUPER, T0);
    return id;
  };
  const onDuty = (e, cinema) => {
    const s = ++shifts;
    raw.prepare("INSERT INTO shifts (shift_id, employee_id, cinema_id, kind, shift_date, start_time, end_date, end_time, created_by, created_at) VALUES (?,?,?,'WORK',?,'08:00',?,'16:00',?,?)").run(s, e, cinema, TODAY, TODAY, SUPER, T0);
    raw.prepare('INSERT INTO attendance (shift_id, employee_id, cinema_id, clock_in_at, in_by, created_by, created_at) VALUES (?,?,?,?,?,?,?)').run(s, e, cinema, `${TODAY}T08:00`, SUPER, SUPER, T0);
  };
  const a1 = emp(SECRET[0], 1), a2 = emp('Another One', 1), b1 = emp('Branch Two', 2);
  if (attendance) { onDuty(a1, 1); onDuty(a2, 1); onDuty(b1, 2); }
  const clock = { t: NOW };
  const app = express();
  app.set('trust proxy', 1);
  app.use('/api/hr', createOverview({ now: () => clock.t, partTimeoutMs: 1500 }));
  app.use('/api/dashboard', createLive({ now: () => clock.t, systemWarnings: async () => [], liveParts: async () => ({ kiosks: null, tills: () => [] }) }));
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const get = async (path, who) => {
    const r = await fetch(base + path, { headers: who ? { Authorization: `Bearer ${sign(raw.prepare('SELECT * FROM users WHERE user_id = ?').get(who))}` } : {} });
    return { status: r.status, body: await r.json().catch(() => null), timing: r.headers.get('server-timing'), cc: r.headers.get('cache-control') };
  };
  return { raw, get, clock, overview: (who) => get('/api/hr/overview', who), live: (who) => get('/api/dashboard/live', who) };
}

test('who may read the overview: HR and Superadmin, managers of a branch; everyone else is refused; answers are never cached by the browser', async (t) => {
  const s = await setup(t);
  assert.strictEqual((await s.overview(null)).status, 401);
  for (const who of [CUST, TICKET, CASH]) assert.strictEqual((await s.overview(who)).status, 403, `user ${who}`);
  for (const who of [HRA, SUPER, MGR1, MGR2, HEAD]) { const r = await s.overview(who); assert.strictEqual(r.status, 200, `user ${who}`); assert.match(r.cc, /no-store/); assert.match(r.timing, /overview;dur=\d+/); }
});

test('HR and Superadmin see every branch and every part; each manager sees ONLY their branch and the roster tier; the cache never crosses a tier or a branch', async (t) => {
  const s = await setup(t);
  const hr = (await s.overview(HRA)).body;
  assert.deepStrictEqual([hr.scope.private, hr.scope.allBranches, hr.workforce.current, hr.onDuty.onDuty, hr.branches.length], [true, true, 3, 3, 2]);
  assert.ok(hr.attention && hr.scanner && hr.workforce.byType && hr.workforce.lifecycle && 'endedTotal' in hr.workforce);
  const m1 = (await s.overview(MGR1)).body, m2 = (await s.overview(MGR2)).body, head = (await s.overview(HEAD)).body;
  assert.deepStrictEqual([m1.workforce.current, m1.onDuty.onDuty, m1.branches.map((b) => b.cinemaId)], [2, 2, [1]]);
  assert.deepStrictEqual([m2.workforce.current, m2.onDuty.onDuty, m2.branches.map((b) => b.cinemaId)], [1, 1, [2]], 'the other branch manager is NOT served the first one\'s cached answer');
  assert.deepStrictEqual([head.scope.allBranches, head.scope.private, head.onDuty.onDuty], [true, false, 3]);
  for (const m of [m1, m2, head]) {
    assert.ok(!('attention' in m) && !('scanner' in m), 'no HR-only part for a manager');
    assert.ok(!('byType' in m.workforce) && !('lifecycle' in m.workforce) && !('endedTotal' in m.workforce), 'roster tier: no type, no history, no ended staff');
  }
  const again = (await s.overview(HRA)).body;
  assert.ok(again.attention && again.workforce.byType, 'after managers were served, HR still gets the private tier');
  s.raw.prepare('UPDATE users SET cinema_id = 2 WHERE user_id = ?').run(MGR1); // a move to another branch applies at once
  assert.deepStrictEqual((await s.overview(MGR1)).body.branches.map((b) => b.cinemaId), [2]);
});

test('counts and branch names only: no employee name, phone, emergency contact, e-mail or username is in any answer', async (t) => {
  const s = await setup(t);
  const text = JSON.stringify([(await s.overview(HRA)).body, (await s.overview(SUPER)).body, (await s.overview(MGR1)).body, (await s.overview(HEAD)).body, (await s.live(MGR1)).body.staff, (await s.live(SUPER)).body.staff]);
  for (const x of [...SECRET, 'Another One', 'Branch Two', 'hrA', 'mgr1', 'boss', 'password', 'token']) assert.ok(!text.includes(x), `leaked: ${x}`);
});

test('a part that cannot be read is null and named, never a zero; the others still answer', async (t) => {
  const s = await setup(t, { cards: false, attendance: false });
  const r = (await s.overview(HRA)).body;
  assert.strictEqual(r.onDuty, null); assert.strictEqual(r.attendance, null);
  assert.ok(r.unavailable.includes('onDuty') && r.unavailable.includes('attendance'));
  assert.strictEqual(r.workforce.current, 3, 'the headcount is still there');
  assert.strictEqual(r.scanner, null); assert.ok(r.unavailable.includes('scanner'), 'no scan table: not "0 scans"');
  assert.deepStrictEqual([r.attention.withoutPhoto, r.attention.withoutCard], [null, null]);
  assert.ok(r.unavailable.includes('attention.withoutPhoto') && r.unavailable.includes('attention.withoutCard') && r.unavailable.includes('attention.incompleteRecords'));
  const ok = (await (await setup(t)).overview(HRA)).body;
  assert.deepStrictEqual(ok.unavailable, [], 'everything present: nothing is unavailable, and zeros are real zeros');
  assert.deepStrictEqual([ok.scanner.recordedIn, ok.scanner.notValid, ok.attention.incompleteRecords], [0, 0, 0]);
});

test('the Live dashboard has a `staff` part: counts by branch scoped like the rest, null and named when attendance cannot be read, no names', async (t) => {
  const s = await setup(t);
  const m = (await s.live(MGR1)).body, sup = (await s.live(SUPER)).body;
  assert.deepStrictEqual([m.staff.onDuty, m.staff.byBranch.map((b) => b.cinemaId)], [2, [1]]);
  assert.deepStrictEqual([sup.staff.onDuty, sup.staff.byBranch.map((b) => b.cinemaId)], [3, [1, 2]]);
  assert.ok(!sup.unavailable.includes('staff'));
  const none = await setup(t, { attendance: false });
  const n = (await none.live(SUPER)).body;
  assert.strictEqual(n.staff, null); assert.ok(n.unavailable.includes('staff'));
  assert.ok(n.pos !== undefined && n.screenings !== undefined, 'the rest of the dashboard still answers');
  assert.strictEqual((await s.live(HRA)).status, 403, 'HR still has no Live access: it reads the same figures in the Overview');
});

test('on duty follows the clock: a check-out takes the person off duty at once, after the cache window', async (t) => {
  const s = await setup(t);
  assert.strictEqual((await s.overview(HRA)).body.onDuty.onDuty, 3);
  s.raw.prepare("UPDATE attendance SET clock_out_at = ?, version = version + 1 WHERE shift_id = 1").run(`${TODAY}T09:00`);
  assert.strictEqual((await s.overview(HRA)).body.onDuty.onDuty, 3, 'inside 15 s the cached answer is served');
  s.clock.t += 20_000;
  const r = (await s.overview(HRA)).body;
  assert.deepStrictEqual([r.onDuty.onDuty, r.onDuty.finished], [2, 1]);
});
