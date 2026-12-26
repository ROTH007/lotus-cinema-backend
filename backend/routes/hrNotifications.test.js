// HR-5b: the HR items of GET /api/notifications on the real route and the real HR schema (in-memory SQLite). No network, no .env.
// Who gets which item (HR and Superadmin: every branch; a branch manager: own branch, roster tier, no ended staff and no account warnings; a head manager: every branch),
// that the HR role now has the bell with HR items only, that every item clears by itself, that nothing but the employee NUMBER and branch names is in an answer, and that a
// database without the HR tables still answers (the part is named, not faked).
const test = require('node:test');
const assert = require('node:assert');
const express = require('express');

process.env.JWT_SECRET ||= 'test-only-secret';
let db;
require.cache[require.resolve('../db')] = { exports: { getDb: () => db, USE_POSTGRES: false, USE_ORACLE: false }, loaded: true };
const { sign } = require('../config/auth');
const { freshDb } = require('./posTestKit');
const hrSchema = require('../hr/schema');
const shiftSchema = require('../hr/shiftSchema');
const attSchema = require('../hr/attendanceSchema');
const { auditUser } = require('../utils/audit');
const { shopNow } = require('../utils/shopTime');
const createNotificationsRouter = require('./notifications');

const CASH = 1, MGR1 = 4, HEAD = 5, SUPER = 6, CUST = 7, MGR2 = 10, HRA = 11;
const T0 = '2030-01-01T00:00:00.000Z';
const SECRET = ['Secret Sovann', 'Private Phirun', '+855 12 345 678', 'Reason: family emergency in Kampot'];
const dayOf = (n) => new Date(Date.parse(shopNow().slice(0, 10) + 'T00:00:00Z') + n * 86400e3).toISOString().slice(0, 10);

async function setup(t, { hrTables = true } = {}) {
  db = freshDb();
  const raw = db.raw;
  if (hrTables) raw.exec(hrSchema.tables('INTEGER PRIMARY KEY AUTOINCREMENT') + hrSchema.SQLITE_TRIGGERS + shiftSchema.tables('INTEGER PRIMARY KEY AUTOINCREMENT') + shiftSchema.SQLITE_TRIGGERS + attSchema.tables('INTEGER PRIMARY KEY AUTOINCREMENT') + attSchema.SQLITE_TRIGGERS);
  raw.exec("INSERT INTO users (user_id, username, role, cinema_id, status) VALUES (11,'hrA','HR',NULL,'ACTIVE'),(12,'acc12','MANAGER',1,'ACTIVE'),(13,'acc13','POS_STAFF',1,'SUSPENDED'),(14,'acc14','POS_STAFF',1,'ACTIVE')");
  const clock = { t: Date.now() };
  const app = express();
  app.set('trust proxy', 1);
  app.use('/api/notifications', createNotificationsRouter({ systemWarnings: async () => [], now: () => clock.t }));
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const get = async (who) => { clock.t += 20_000; return peek(who); }; // past the 15 s cache
  const peek = async (who) => {
    const r = await fetch(base + '/api/notifications', { headers: who ? { Authorization: `Bearer ${sign(raw.prepare('SELECT * FROM users WHERE user_id = ?').get(who))}` } : {} });
    return { status: r.status, body: await r.json().catch(() => null) };
  };
  let emps = 0, shifts = 0;
  const emp = (name, cinema, userId = null) => {
    const id = ++emps;
    raw.prepare('INSERT INTO employees (employee_id, full_name, position, department, hire_date, phone, emergency_name, emergency_phone, user_id, created_by, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
      .run(id, name, 'Usher', 'FRONT_OF_HOUSE', '2020-01-01', SECRET[2], SECRET[1], SECRET[2], userId, SUPER, T0);
    raw.prepare('INSERT INTO employee_assignments (employee_id, cinema_id, start_date, reason, created_by, created_at) VALUES (?,?,?,?,?,?)').run(id, cinema, '2020-01-01', 'Hired', SUPER, T0);
    return id;
  };
  const end = (id) => { raw.prepare("UPDATE employee_assignments SET end_date = '2026-01-01', closed_by = ?, closed_at = ? WHERE employee_id = ? AND end_date IS NULL").run(SUPER, T0, id); raw.prepare("UPDATE employees SET status = 'ENDED', end_date = '2026-01-01' WHERE employee_id = ?").run(id); };
  const event = (action, id, detail) => auditUser(db, SUPER, action, 'employee', id, detail);
  const openRecord = (e, cinema, date) => {
    const s = ++shifts;
    raw.prepare("INSERT INTO shifts (shift_id, employee_id, cinema_id, kind, shift_date, start_time, end_date, end_time, created_by, created_at) VALUES (?,?,?,'WORK',?,'08:00',?,'16:00',?,?)").run(s, e, cinema, date, date, SUPER, T0);
    raw.prepare('INSERT INTO attendance (shift_id, employee_id, cinema_id, clock_in_at, in_by, created_by, created_at) VALUES (?,?,?,?,?,?,?)').run(s, e, cinema, `${date}T08:00`, SUPER, SUPER, T0);
    return s;
  };
  return { raw, get, peek, clock, emp, end, event, openRecord };
}

// the same small company for the tests below: ids by comment
async function company(s) {
  const gone = s.emp(SECRET[0], 1, 12); s.end(gone);                  // 1: ended, account still ACTIVE        -> HR_ACCOUNT_STILL_ACTIVE (+ HR_ENDED)
  const inactive = s.emp('Inactive Account', 1, 13);                  // 2: working, account SUSPENDED          -> HR_ACCOUNT_NOT_ACTIVE
  const moved = s.emp('Wrong Branch', 2, 14);                         // 3: works at branch 2, account says 1   -> HR_ACCOUNT_BRANCH_DIFFERS
  const hired = s.emp('New Person', 1);                               // 4: hired at branch 1                   -> HR_HIRED
  const transfer = s.emp('Mover', 2);                                 // 5: transferred 1 -> 2                  -> HR_TRANSFERRED
  const leave = s.emp('On Leave', 1);                                 // 6: put on leave at branch 1            -> HR_LEAVE_STARTED
  const stale = s.emp('Left Open', 2);                                // 7: branch 2, record open 3 days ago    -> HR_ATTENDANCE_INCOMPLETE
  await s.event('HR_EMPLOYEE_CREATED', hired, { number: 'LC-0004', cinemaId: 1, department: 'FRONT_OF_HOUSE', linkedUserId: null });
  await s.event('HR_TRANSFERRED', transfer, { fromCinemaId: 1, toCinemaId: 2, effectiveDate: dayOf(0), reason: SECRET[3] });
  await s.event('HR_EMPLOYEE_STATUS_CHANGED', leave, { from: 'ACTIVE', to: 'ON_LEAVE' });
  await s.event('HR_EMPLOYEE_ENDED', gone, { endDate: '2026-01-01', reason: SECRET[3], accountStillActive: true });
  s.raw.prepare("UPDATE employees SET status = 'ON_LEAVE' WHERE employee_id = ?").run(leave);
  const shift = s.openRecord(stale, 2, dayOf(-3));
  return { gone, inactive, moved, hired, transfer, leave, stale, shift };
}
const types = (r) => r.body.items.map((i) => i.type).sort();

test('the HR role gets the bell now (HR items only); customers and anonymous callers are still refused; cashiers still get only their own items', async (t) => {
  const s = await setup(t);
  await company(s);
  assert.strictEqual((await s.get(null)).status, 401);
  assert.strictEqual((await s.get(CUST)).status, 403);
  const hr = await s.get(HRA);
  assert.strictEqual(hr.status, 200);
  assert.ok(hr.body.items.every((i) => i.type.startsWith('HR_')), 'HR sees HR items only: ' + types(hr));
  assert.deepStrictEqual(types(hr), ['HR_ACCOUNT_BRANCH_DIFFERS', 'HR_ACCOUNT_NOT_ACTIVE', 'HR_ACCOUNT_STILL_ACTIVE', 'HR_ATTENDANCE_INCOMPLETE', 'HR_ENDED', 'HR_HIRED', 'HR_LEAVE_STARTED', 'HR_TRANSFERRED']);
  assert.deepStrictEqual([hr.body.counts.actionNeeded, hr.body.counts.info], [4, 4]);
  assert.deepStrictEqual((await s.get(CASH)).body.items, [], 'a cashier has no HR items and no void items here');
});

test('Superadmin: every HR item; a branch manager: own branch only, no ended staff, no account warnings; a head manager: every branch, still none of those', async (t) => {
  const s = await setup(t);
  await company(s);
  assert.deepStrictEqual(types(await s.get(SUPER)), ['HR_ACCOUNT_BRANCH_DIFFERS', 'HR_ACCOUNT_NOT_ACTIVE', 'HR_ACCOUNT_STILL_ACTIVE', 'HR_ATTENDANCE_INCOMPLETE', 'HR_ENDED', 'HR_HIRED', 'HR_LEAVE_STARTED', 'HR_TRANSFERRED']);
  const accessItem = (await s.get(SUPER)).body.items.find((i) => i.type === 'HR_ACCOUNT_STILL_ACTIVE');
  assert.strictEqual(accessItem.section, 'ACCESS', 'the Superadmin is sent to Manager Access, as before');
  assert.strictEqual((await s.get(HRA)).body.items.find((i) => i.type === 'HR_ACCOUNT_STILL_ACTIVE').section, 'HR_STAFF', 'HR cannot open Manager Access: HR is sent to the HR page');
  const m1 = await s.get(MGR1), m2 = await s.get(MGR2), head = await s.get(HEAD);
  assert.deepStrictEqual(types(m1), ['HR_HIRED', 'HR_LEAVE_STARTED', 'HR_TRANSFERRED'], 'branch 1: the hire, the person put on leave, and the transfer OUT of branch 1');
  assert.deepStrictEqual(types(m2), ['HR_ATTENDANCE_INCOMPLETE', 'HR_TRANSFERRED'], 'branch 2: the open record that needs a correction, and the transfer IN');
  assert.deepStrictEqual(types(head), ['HR_ATTENDANCE_INCOMPLETE', 'HR_HIRED', 'HR_LEAVE_STARTED', 'HR_TRANSFERRED']);
  for (const m of [m1, m2, head]) assert.ok(!m.body.items.some((i) => ['HR_ENDED', 'HR_ACCOUNT_STILL_ACTIVE', 'HR_ACCOUNT_NOT_ACTIVE', 'HR_ACCOUNT_BRANCH_DIFFERS'].includes(i.type)), 'roster tier: no ended staff, no account warnings');
  assert.deepStrictEqual(m1.body.items.filter((i) => i.kind === 'action'), [], 'branch 1 has nothing to correct');
});

test('only the employee NUMBER and branch names are in any answer: no name, phone, emergency contact, account name or reason', async (t) => {
  const s = await setup(t);
  await company(s);
  const all = JSON.stringify([await s.get(HRA), await s.get(SUPER), await s.get(MGR1), await s.get(MGR2), await s.get(HEAD)]);
  for (const x of [...SECRET, 'Inactive Account', 'Wrong Branch', 'New Person', 'Mover', 'On Leave', 'Left Open', 'acc12', 'acc13', 'acc14', 'hrA', 'family emergency']) assert.ok(!all.includes(x), `leaked: ${x}`);
  assert.match(all, /LC-0004/);
  assert.match(all, /Aeon Mall/);
});

test('every item clears by itself and keeps its key; an event older than 7 days is not listed; HR and a manager are never served each other\'s cached answer', async (t) => {
  const s = await setup(t);
  const c = await company(s);
  const keys = (r) => r.body.items.map((i) => i.key).sort();
  const before = await s.get(HRA);
  assert.deepStrictEqual(keys(await s.get(HRA)), keys(before), 'keys are stable from one read to the next');
  assert.ok(before.body.items.some((i) => i.key === `hr-account-open:${c.gone}`), 'the account-still-active key is the one LotusBot uses for the same event');
  // fixing things clears them
  s.raw.prepare("UPDATE users SET status = 'DEACTIVATED' WHERE user_id = 12").run();
  s.raw.prepare("UPDATE users SET status = 'ACTIVE' WHERE user_id = 13").run();
  s.raw.prepare('UPDATE users SET cinema_id = 2 WHERE user_id = 14').run();
  s.raw.prepare("UPDATE attendance SET clock_out_at = ?, out_by = 6, version = version + 1 WHERE shift_id = ?").run(`${dayOf(-3)}T16:00`, c.shift);
  const after = await s.get(HRA);
  assert.deepStrictEqual(types(after), ['HR_ENDED', 'HR_HIRED', 'HR_LEAVE_STARTED', 'HR_TRANSFERRED'], 'the four action items are gone, the news stays');
  assert.strictEqual(after.body.counts.actionNeeded, 0);
  // the week window
  s.raw.prepare("INSERT INTO audit_log (actor_type, actor_id, action, entity, entity_id, severity, detail_json, created_at) VALUES ('USER', 6, 'HR_EMPLOYEE_STATUS_CHANGED', 'employee', ?, 'INFO', ?, ?)").run(c.leave, JSON.stringify({ from: 'ON_LEAVE', to: 'ACTIVE' }), new Date(Date.now() - 9 * 86400e3).toISOString());
  assert.ok(!types(await s.get(HRA)).includes('HR_LEAVE_ENDED'), 'a return from leave 9 days ago is not news any more');
  // caches: HR, then a manager, then HR again, with no time passing in between
  const hrNow = await s.peek(HRA), mgrNow = await s.peek(MGR2), hrAgain = await s.peek(HRA);
  assert.ok(hrNow.body.items.some((i) => i.type === 'HR_ENDED') && !mgrNow.body.items.some((i) => i.type === 'HR_ENDED') && hrAgain.body.items.some((i) => i.type === 'HR_ENDED'), 'each caller gets their own tier');
});

test('a database without the HR tables still answers: the HR part is named in `unavailable`, never shown as "nothing"', async (t) => {
  const s = await setup(t, { hrTables: false });
  for (const who of [HRA, SUPER, MGR1]) {
    const r = await s.get(who);
    assert.deepStrictEqual([r.status, r.body.items, r.body.unavailable.includes('hr')], [200, [], true], `user ${who}`);
  }
});

test('a bounded number of queries: the HR items add three reads (+ one for branch names when there is something to show)', async (t) => {
  const s = await setup(t);
  await company(s);
  let n = 0;
  const real = db.prepare.bind(db);
  db.prepare = (sql) => { n++; return real(sql); };
  t.after(() => { db.prepare = real; });
  await s.get(HRA);
  assert.ok(n <= 6, `HR role: ${n} statements`); // account lookup, 3 HR reads, branch names (+ the fallback column check)
});
