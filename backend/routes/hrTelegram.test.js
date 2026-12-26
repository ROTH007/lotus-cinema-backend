// HR-5b: POST /api/telegram/hr-summary (manual, Superadmin only) on the real route and the real HR schema (in-memory SQLite). The Telegram module's send is replaced by a recorder:
// no network, no .env. The message is COUNTS and branch names only; a part that cannot be read says "not available" and is never a 0.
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
const cardSchema = require('../hr/cardSchema');
const telegram = require('../utils/telegram');
const createTelegramRouter = require('./telegram');

const MGR1 = 4, SUPER = 6, HRA = 11;
const NOW = new Date('2030-06-02T03:00:00Z'); // 10:00 on 2 June 2030 in Phnom Penh
const TODAY = '2030-06-02', T0 = '2030-01-01T00:00:00.000Z';
const SECRET = ['Secret Sovann', 'Private Phirun', '+855 12 345 678'];

async function setup(t, { hrTables = true, send = async () => ({ ok: true }) } = {}) {
  db = freshDb();
  const raw = db.raw;
  if (hrTables) raw.exec(hrSchema.tables('INTEGER PRIMARY KEY AUTOINCREMENT') + hrSchema.SQLITE_TRIGGERS + shiftSchema.tables('INTEGER PRIMARY KEY AUTOINCREMENT') + shiftSchema.SQLITE_TRIGGERS + attSchema.tables('INTEGER PRIMARY KEY AUTOINCREMENT') + attSchema.SQLITE_TRIGGERS + cardSchema.tables('INTEGER PRIMARY KEY AUTOINCREMENT') + cardSchema.SQLITE_TRIGGERS);
  raw.exec("INSERT INTO users (user_id, username, role, cinema_id, status) VALUES (11,'hrA','HR',NULL,'ACTIVE')");
  let emps = 0, shifts = 0;
  const emp = (name, cinema) => {
    const id = ++emps;
    raw.prepare('INSERT INTO employees (employee_id, full_name, position, department, hire_date, phone, emergency_name, emergency_phone, created_by, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)').run(id, name, 'Usher', 'FRONT_OF_HOUSE', '2029-01-01', SECRET[2], SECRET[1], SECRET[2], SUPER, T0);
    raw.prepare('INSERT INTO employee_assignments (employee_id, cinema_id, start_date, reason, created_by, created_at) VALUES (?,?,?,?,?,?)').run(id, cinema, '2029-01-01', 'Hired', SUPER, T0);
    return id;
  };
  const shift = (e, cinema, clockIn) => {
    const s = ++shifts;
    raw.prepare("INSERT INTO shifts (shift_id, employee_id, cinema_id, kind, shift_date, start_time, end_date, end_time, created_by, created_at) VALUES (?,?,?,'WORK',?,'08:00',?,'16:00',?,?)").run(s, e, cinema, TODAY, TODAY, SUPER, T0);
    if (clockIn) raw.prepare('INSERT INTO attendance (shift_id, employee_id, cinema_id, clock_in_at, in_by, created_by, created_at) VALUES (?,?,?,?,?,?,?)').run(s, e, cinema, `${TODAY}T08:00`, SUPER, SUPER, T0);
  };
  if (hrTables) { const a = emp(SECRET[0], 1), b = emp('Another One', 1), c = emp('Branch Two', 2); shift(a, 1, true); shift(b, 1, true); shift(c, 2, false); }
  const sent = [], was = { status: telegram.status, send: telegram.send };
  telegram.status = () => ({ configured: true }); telegram.send = async (kind, text) => { sent.push({ kind, text }); return send(); };
  t.after(() => Object.assign(telegram, was));
  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json());
  app.use('/api/telegram', createTelegramRouter({ now: () => NOW }));
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = async (who) => {
    const r = await fetch(base + '/api/telegram/hr-summary', { method: 'POST', headers: { 'Content-Type': 'application/json', ...(who ? { Authorization: `Bearer ${sign(raw.prepare('SELECT * FROM users WHERE user_id = ?').get(who))}` } : {}) }, body: '{}' });
    return { status: r.status, body: await r.json().catch(() => null) };
  };
  return { raw, post, sent };
}

test('only the Superadmin may send the HR summary: HR, a manager and a stranger are refused and nothing is sent', async (t) => {
  const s = await setup(t);
  assert.strictEqual((await s.post(null)).status, 401);
  for (const who of [HRA, MGR1]) assert.strictEqual((await s.post(who)).status, 403, `user ${who}`);
  assert.deepStrictEqual(s.sent, []);
});

test('the summary is counts and branch names only, from the same figures as the Overview, labelled with the time it was made; the send is audited', async (t) => {
  const s = await setup(t);
  const r = await s.post(SUPER);
  assert.deepStrictEqual([r.status, r.body.ok], [200, true]);
  assert.strictEqual(s.sent.length, 1); assert.strictEqual(s.sent[0].kind, 'hr-summary');
  const text = s.sent[0].text;
  assert.match(text, /HR summary so far today, 2030-06-02 \(Phnom Penh time\)/);
  assert.match(text, /Report generated: 2030-06-02 10:00/);
  assert.match(text, /Staff: 3 current \(3 active, 0 on leave\)/);
  assert.match(text, /On duty now: 2 · not arrived: 1/);
  assert.match(text, /Aeon Mall: 2 staff, 2 on duty, 0 not arrived/);
  assert.match(text, /Chip Mong: 1 staff, 0 on duty, 1 not arrived/);
  for (const x of [...SECRET, 'Another One', 'Branch Two', 'hrA', 'boss', 'LC-0', 'phone']) assert.ok(!text.includes(x), `leaked: ${x}`);
  assert.strictEqual(s.raw.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'TELEGRAM_HR_SUMMARY_SENT' AND actor_id = ?").get(SUPER).n, 1);
  assert.ok(!s.raw.prepare("SELECT detail_json FROM audit_log WHERE action = 'TELEGRAM_HR_SUMMARY_SENT'").get().detail_json.includes('Aeon'), 'the audit row holds no content');
});

test('without the HR tables the message says "not available" for what it cannot read, never a 0', async (t) => {
  const s = await setup(t, { hrTables: false });
  assert.strictEqual((await s.post(SUPER)).status, 200);
  const text = s.sent[0].text;
  assert.match(text, /Staff: not available current \(not available active, not available on leave\)/);
  assert.match(text, /On duty now: not available/);
  assert.ok(!/Staff: 0|On duty now: 0/.test(text));
});

test('a refused send is answered SEND_FAILED (502) with no detail', async (t) => {
  const s = await setup(t, { send: async () => ({ ok: false, status: 500 }) });
  const r = await s.post(SUPER);
  assert.deepStrictEqual([r.status, r.body.code], [502, 'SEND_FAILED']);
});

test('the message builder reads named counts only: extra fields a caller passes in never reach the text', () => {
  const text = telegram.text.hrSummary({ day: '2030-06-02', workforce: { current: 4, active: 3, onLeave: 1, fullName: 'LEAK-1', phone: 'LEAK-2' }, onDuty: { onDuty: 1, notArrived: 0, late: 0, incomplete: 0, employees: ['LEAK-3'] }, attention: { accounts: 0, withoutPhoto: 1, withoutCard: 2, branchesWithoutShiftTomorrow: [1], note: 'LEAK-4' }, branches: [{ name: 'Aeon Mall', current: 4, onDuty: 1, notArrived: 0, employeeName: 'LEAK-5' }] });
  assert.ok(!/LEAK/.test(text));
  assert.match(text, /branches with no shift planned tomorrow 1/);
  const a = telegram.text.hrAccountOpen({ id: 7, branch: 'Aeon Mall', name: 'LEAK-6', employeeNo: 'LEAK-7' });
  const b = telegram.text.hrScanUnknown({ key: 'k', branch: 'Aeon Mall', count: 5, token: 'LEAK-8' });
  assert.ok(!/LEAK/.test(a.text + b.text)); assert.strictEqual(a.key, 'hr-account-open:7');
});
