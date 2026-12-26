// HR-1 on the real routes and the real schema (in-memory SQLite, same schema code as the Postgres migration). No network, no .env.
const test = require('node:test');
const assert = require('node:assert');
const express = require('express');

process.env.JWT_SECRET ||= 'test-only-secret';
process.env.POS_SELL_LIMIT_PER_MIN = '100000';
process.env.POS_VOID_LIMIT_PER_MIN = '100000';
process.env.HR_WRITE_LIMIT_PER_MIN = '100000';
process.env.HR_READ_LIMIT_PER_MIN = '100000';
process.env.LIFECYCLE_LIMIT_PER_MIN = '100000';
let db;
require.cache[require.resolve('../db')] = { exports: { getDb: () => db, USE_POSTGRES: false, USE_ORACLE: false }, loaded: true };
const { sign } = require('../config/auth');
const { freshDb } = require('./posTestKit');
const hrSchema = require('../hr/schema');
const { shopDay } = require('../utils/shopTime');
const createNotificationsRouter = require('./notifications');

// kit users: 1,2 tills at cinema 1; 3 till at cinema 2; 4 branch manager cinema 1; 5 head manager; 6 superadmin; 7 customer; 9 ticket staff; 10 branch manager cinema 2
const POS1 = 1, POS3 = 3, MGR1 = 4, HEAD = 5, SUPER = 6, CUST = 7, TICKET = 9, MGR2 = 10, HRA = 11, HRB = 12, DEACT = 13, SUPER2 = 14;
const ROLE = { 1: 'POS_STAFF', 2: 'POS_STAFF', 3: 'POS_STAFF', 4: 'MANAGER', 5: 'MANAGER', 6: 'SUPERADMIN', 7: 'CUSTOMER', 9: 'TICKET_STAFF', 10: 'MANAGER', 11: 'HR', 12: 'HR', 13: 'POS_STAFF', 14: 'SUPERADMIN' };
const PHONE = '+855 12 345 678', EPHONE = '+855 98 765 432', ENAME = 'Sokha Chan';
const PRIVATE_KEYS = ['phone', 'emergencyName', 'emergencyPhone', 'hireDate', 'endDate', 'userId', 'account', 'warnings', 'employmentType', 'createdAt', 'assignmentId', 'assignmentStart'];
const today = () => shopDay(new Date());
const yesterdayIso = () => new Date(Date.now() - 36 * 3600e3).toISOString();

async function setup(t) {
  db = freshDb();
  db.raw.pragma('foreign_keys = ON');
  for (const [c, type] of [['email', 'TEXT'], ['password_hash', 'TEXT'], ['phone', 'TEXT'], ['password_expires_at', 'TEXT'], ['password_changed_at', 'TEXT']]) if (!db.raw.prepare('PRAGMA table_info(users)').all().some((x) => x.name === c)) db.raw.exec(`ALTER TABLE users ADD COLUMN ${c} ${type}`);
  db.raw.exec(hrSchema.tables('INTEGER PRIMARY KEY AUTOINCREMENT') + hrSchema.SQLITE_TRIGGERS);
  db.raw.exec(`INSERT INTO users (user_id, username, role, cinema_id, status) VALUES (11,'hrA','HR',NULL,'ACTIVE'),(12,'hrB','HR',NULL,'ACTIVE'),(13,'deact','POS_STAFF',1,'DEACTIVATED'),(14,'boss2','SUPERADMIN',NULL,'ACTIVE')`);
  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json());
  app.use('/api/hr', require('./hr'));
  app.use('/api/users', require('./users'));
  app.use('/api/users', require('./usersLifecycle'));
  app.use('/pos', [require('./pos'), require('./posVoid')]);
  const clock = { t: Date.now() };
  app.use('/api/notifications', createNotificationsRouter({ systemWarnings: async () => [], now: () => clock.t }));
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (who, method, p, body) => {
    const res = await fetch(base + p, { method, headers: { 'Content-Type': 'application/json', ...(who ? { Authorization: `Bearer ${sign({ user_id: who, username: 'x', role: ROLE[who] })}` } : {}) }, body: method === 'GET' ? undefined : body && JSON.stringify(body) });
    const text = await res.text(); let json = null; try { json = JSON.parse(text); } catch { /* not json */ }
    return { status: res.status, body: json, text };
  };
  const s = {
    raw: db.raw, call, tick: () => { clock.t += 20_000; }, // past the 15 s notification cache
    mk: async (over = {}, who = HRA) => { const r = await call(who, 'POST', '/api/hr/employees', { fullName: 'Chan Dara', position: 'Cashier', department: 'CONCESSIONS', hireDate: '2026-01-05', cinemaId: 1, phone: PHONE, emergencyName: ENAME, emergencyPhone: EPHONE, ...over }); assert.strictEqual(r.status, 201, r.text); return r.body.id; },
    user: (id) => JSON.stringify(s.raw.prepare('SELECT * FROM users WHERE user_id = ?').get(id)),
    audits: (action) => s.raw.prepare('SELECT * FROM audit_log WHERE action = ? ORDER BY audit_id').all(action),
  };
  return s;
}

test('who may do what: only HR and SUPERADMIN write or see private data; managers read a roster of their own cinema; everyone else is refused', async (t) => {
  const s = await setup(t);
  const id = await s.mk();
  const writes = [['POST', '/api/hr/employees', { fullName: 'X Y', position: 'Cashier', department: 'CONCESSIONS', hireDate: '2026-01-05', cinemaId: 1 }], ['PUT', `/api/hr/employees/${id}`, { position: 'Lead' }], ['POST', `/api/hr/employees/${id}/status`, { status: 'ON_LEAVE' }],
    ['POST', `/api/hr/employees/${id}/end`, { endDate: today(), reason: 'Left' }], ['POST', `/api/hr/employees/${id}/assignments`, { cinemaId: 2, reason: 'Moved' }],
    ['POST', `/api/hr/employees/${id}/assignments/correct`, { cinemaId: 2, reason: 'Wrong branch entered' }], ['POST', `/api/hr/employees/${id}/account-link`, { userId: 1 }], ['POST', `/api/hr/employees/${id}/account-unlink`, {}]];
  const privateReads = [`/api/hr/employees/${id}/assignments`, `/api/hr/employees/${id}/history`, '/api/hr/employees/link-candidates'];
  for (const who of [null, CUST, POS1, TICKET, MGR1, HEAD, MGR2]) {
    for (const [m, p, b] of writes) { const r = await s.call(who, m, p, b); assert.ok([401, 403].includes(r.status), `${who} ${m} ${p} -> ${r.status}`); }
    for (const p of privateReads) { const r = await s.call(who, 'GET', p); assert.ok([401, 403].includes(r.status), `${who} GET ${p} -> ${r.status}`); }
  }
  for (const who of [null, CUST, POS1, TICKET]) for (const p of ['/api/hr/meta', '/api/hr/employees', `/api/hr/employees/${id}`]) { const r = await s.call(who, 'GET', p); assert.ok([401, 403].includes(r.status), `${who} GET ${p} -> ${r.status}`); }
  for (const who of [HRA, SUPER, MGR1, HEAD]) for (const p of ['/api/hr/meta', '/api/hr/employees']) assert.strictEqual((await s.call(who, 'GET', p)).status, 200, `${who} ${p}`);
  assert.strictEqual(s.raw.prepare('SELECT COUNT(*) AS n FROM employees').get().n, 1, 'no refused call changed anything');
});

test('an HR account can use HR and nothing else: no POS, no reports, no account lifecycle, no role changes', async (t) => {
  const s = await setup(t);
  for (const [m, p, b] of [['GET', '/pos/reports/summary'], ['GET', '/pos/reports/daily-close'], ['GET', '/pos/menu'], ['POST', '/api/users/1/suspend', { reason: 'x' }], ['POST', '/api/users/1/reset-password', {}], ['POST', '/api/users/1/revoke-sessions', {}],
    ['GET', '/api/users/staff'], ['POST', '/api/users', { username: 'n', email: 'n@x', password: 'Aa1!aaaaaaaa', role: 'MANAGER' }], ['PUT', '/api/users/1/role', { role: 'MANAGER' }], ['GET', '/api/users/1/history']]) {
    const r = await s.call(HRA, m, p, b); assert.strictEqual(r.status, 403, `${m} ${p} -> ${r.status}`);
  }
  const bell = await s.call(HRA, 'GET', '/api/notifications'); // HR-5b: the HR role has the bell, with HR items only
  assert.ok(bell.status === 200 && bell.body.items.every((i) => i.type.startsWith('HR_')), 'the bell answers the HR role with HR items only');
});

test('the HR role is created and listed through the existing account screens; it is company-wide (no cinema)', async (t) => {
  const s = await setup(t);
  const bad = await s.call(SUPER, 'POST', '/api/users', { username: 'hrc', email: 'hrc@x.com', password: 'Str0ng!Passw0rd#1', role: 'HR', cinemaId: 1 });
  assert.strictEqual(bad.status, 400, 'an HR account cannot be tied to a cinema');
  const ok = await s.call(SUPER, 'POST', '/api/users', { username: 'hrc', email: 'hrc@x.com', password: 'Str0ng!Passw0rd#1', role: 'HR', fullName: 'Hour Chenda' });
  assert.strictEqual(ok.status, 201, ok.text);
  const staff = await s.call(SUPER, 'GET', '/api/users/staff');
  assert.ok(staff.body.users.some((u) => u.username === 'hrc' && u.role === 'HR'));
  assert.ok(staff.body.users.some((u) => u.username === 'hrA' && u.role === 'HR'));
  // the existing lifecycle sees it like any staff account (Superadmin only)
  assert.strictEqual((await s.call(SUPER, 'GET', `/api/users/${ok.body.userId}/lifecycle-impact`)).status, 200);
  assert.strictEqual((await s.call(HRA, 'GET', `/api/users/${ok.body.userId}/lifecycle-impact`)).status, 403);
});

test('create: profile + first assignment + optional account in one step; the number is LC- plus the padded id; audit holds ids and field names, never phone numbers', async (t) => {
  const s = await setup(t);
  const r = await s.call(HRA, 'POST', '/api/hr/employees', { fullName: 'Chan Dara', fullNameKm: 'ចាន់ ដារ៉ា', position: 'Cashier', department: 'CONCESSIONS', hireDate: '2026-01-05', cinemaId: 1, phone: PHONE, emergencyName: ENAME, emergencyPhone: EPHONE, userId: POS1 });
  assert.strictEqual(r.status, 201, r.text);
  assert.strictEqual(r.body.number, `LC-${String(r.body.id).padStart(4, '0')}`);
  const a = s.raw.prepare('SELECT * FROM employee_assignments WHERE employee_id = ?').all(r.body.id);
  assert.deepStrictEqual([a.length, a[0].cinema_id, a[0].start_date, a[0].end_date, a[0].reason], [1, 1, '2026-01-05', null, 'Hired']);
  const e = await s.call(HRA, 'PUT', `/api/hr/employees/${r.body.id}`, { phone: '+855 11 111 111', emergencyName: 'Someone Else', position: 'Senior cashier' });
  assert.strictEqual(e.status, 200);
  const all = JSON.stringify(s.raw.prepare('SELECT detail_json FROM audit_log').all());
  for (const secret of [PHONE, EPHONE, ENAME, '+855 11 111 111', 'Someone Else', 'ចាន់']) assert.ok(!all.includes(secret), `audit holds ${secret}`);
  assert.deepStrictEqual(JSON.parse(s.audits('HR_EMPLOYEE_UPDATED')[0].detail_json).fields.sort(), ['emergency_name', 'phone', 'position']);
  for (const [body, why] of [[{ fullName: 'X' }, 'short name'], [{ department: 'KITCHEN' }, 'department'], [{ hireDate: '2026-02-30' }, 'not a real day'], [{ hireDate: '2999-01-01' }, 'future hire'], [{ phone: 'call me' }, 'phone'], [{ cinemaId: 99 }, 'unknown branch'], [{ userId: 99 }, 'unknown account']]) {
    const x = await s.call(HRA, 'POST', '/api/hr/employees', { fullName: 'Valid Name', position: 'Cashier', department: 'CONCESSIONS', hireDate: '2026-01-05', cinemaId: 1, ...body });
    assert.ok([400, 404].includes(x.status), `${why} -> ${x.status}`);
  }
  assert.strictEqual(s.raw.prepare('SELECT COUNT(*) AS n FROM employees').get().n, 1, 'refused creations left nothing behind (the transaction rolled back)');
});

test('two tiers: a branch manager sees a roster of their cinema only, with none of the private fields; out of scope, head office and ended staff are 404; HR and Superadmin see everything', async (t) => {
  const s = await setup(t);
  const a1 = await s.mk({ fullName: 'Alice Aeon', cinemaId: 1, userId: POS1 });
  const c2 = await s.mk({ fullName: 'Bob Chip', cinemaId: 2 });
  const ho = await s.mk({ fullName: 'Carol Office', cinemaId: null, department: 'HEAD_OFFICE', position: 'Accountant' });
  const gone = await s.mk({ fullName: 'Dan Gone', cinemaId: 1 });
  assert.strictEqual((await s.call(HRA, 'POST', `/api/hr/employees/${gone}/end`, { endDate: today(), reason: 'Resigned' })).status, 200);
  const mgr = await s.call(MGR1, 'GET', '/api/hr/employees');
  assert.deepStrictEqual(mgr.body.employees.map((e) => e.fullName), ['Alice Aeon'], 'cinema 1, not ended');
  for (const k of PRIVATE_KEYS) assert.ok(!(k in mgr.body.employees[0]), `roster has ${k}`);
  for (const secret of [PHONE, EPHONE, ENAME, '2026-01-05', 'cashA', 'POS_STAFF']) assert.ok(!mgr.text.includes(secret), `manager response holds ${secret}`);
  assert.deepStrictEqual([mgr.body.employees[0].hasAccount, mgr.body.employees[0].branch.name], [true, 'Aeon Mall']);
  assert.strictEqual((await s.call(MGR1, 'GET', `/api/hr/employees/${a1}`)).status, 200);
  for (const id of [c2, ho, gone, 9999]) assert.strictEqual((await s.call(MGR1, 'GET', `/api/hr/employees/${id}`)).status, 404, `employee ${id}`);
  assert.strictEqual((await s.call(MGR1, 'GET', '/api/hr/employees?cinemaId=2')).status, 403);
  assert.strictEqual((await s.call(MGR1, 'GET', '/api/hr/employees?cinemaId=head')).status, 403);
  assert.deepStrictEqual((await s.call(MGR2, 'GET', '/api/hr/employees')).body.employees.map((e) => e.fullName), ['Bob Chip']);
  const head = await s.call(HEAD, 'GET', '/api/hr/employees');
  assert.deepStrictEqual(head.body.employees.map((e) => e.fullName).sort(), ['Alice Aeon', 'Bob Chip'], 'a head manager sees every branch, never head office, never ended');
  assert.strictEqual((await s.call(HEAD, 'GET', `/api/hr/employees/${ho}`)).status, 404);
  const hr = await s.call(HRA, 'GET', '/api/hr/employees');
  assert.strictEqual(hr.body.total, 4);
  const full = hr.body.employees.find((e) => e.fullName === 'Alice Aeon');
  assert.deepStrictEqual([full.phone, full.emergencyPhone, full.hireDate, full.account.username, full.account.role], [PHONE, EPHONE, '2026-01-05', 'cashA', 'POS_STAFF']);
  assert.strictEqual((await s.call(SUPER, 'GET', `/api/hr/employees/${gone}`)).body.employee.status, 'ENDED');
  assert.strictEqual(s.audits('HR_PRIVATE_VIEWED').length, 1, 'opening a private profile is logged (and listing is not)');
  const mt = (await s.call(MGR1, 'GET', '/api/hr/meta')).body;
  assert.deepStrictEqual(mt.branches.map((b) => b.name), ['Aeon Mall'], 'a branch manager is offered only their own branch');
  assert.ok(!(await s.call(MGR1, 'GET', '/api/hr/employees')).text.includes('"phone"'));
});

test('search and filters: by name (either language), by number, by branch, status, account; the attention filter equals the warning badges', async (t) => {
  const s = await setup(t);
  const a = await s.mk({ fullName: 'Alice Aeon', fullNameKm: 'អាលីស', cinemaId: 1, userId: POS1 });
  await s.mk({ fullName: 'Bob Chip', cinemaId: 2 });
  assert.strictEqual((await s.call(HRA, 'GET', '/api/hr/employees?q=alice')).body.total, 1);
  assert.strictEqual((await s.call(HRA, 'GET', '/api/hr/employees?q=' + encodeURIComponent('អាលីស'))).body.total, 1);
  assert.strictEqual((await s.call(HRA, 'GET', `/api/hr/employees?q=LC-${String(a).padStart(4, '0')}`)).body.employees[0].id, a);
  assert.strictEqual((await s.call(HRA, 'GET', '/api/hr/employees?q=%25')).body.total, 0, 'a % in the search is not a wildcard');
  assert.strictEqual((await s.call(HRA, 'GET', '/api/hr/employees?cinemaId=2')).body.total, 1);
  assert.strictEqual((await s.call(HRA, 'GET', '/api/hr/employees?account=none')).body.total, 1);
  assert.strictEqual((await s.call(HRA, 'GET', '/api/hr/employees?status=BOGUS')).status, 400);
  // attention: Alice's till belongs to cinema 1, so moving her to cinema 2 raises ACCOUNT_BRANCH_DIFFERS; a deactivated account raises ACCOUNT_NOT_ACTIVE
  assert.strictEqual((await s.call(HRA, 'GET', '/api/hr/employees?attention=1')).body.total, 0);
  await s.call(HRA, 'POST', `/api/hr/employees/${a}/assignments`, { cinemaId: 2, reason: 'Moved to Chip Mong' });
  const att = (await s.call(HRA, 'GET', '/api/hr/employees?attention=1')).body;
  assert.deepStrictEqual(att.employees.map((e) => e.id), [a]);
  assert.deepStrictEqual(att.employees[0].warnings, [{ code: 'ACCOUNT_BRANCH_DIFFERS', accountCinemaId: 1, assignmentCinemaId: 2 }]);
  const everyone = (await s.call(HRA, 'GET', '/api/hr/employees')).body.employees;
  assert.deepStrictEqual(everyone.filter((e) => e.warnings.length).map((e) => e.id), att.employees.map((e) => e.id), 'the SQL filter and the badges are the same rule');
  s.raw.prepare("UPDATE users SET status = 'SUSPENDED' WHERE user_id = ?").run(POS1);
  assert.ok((await s.call(HRA, 'GET', `/api/hr/employees/${a}`)).body.employee.warnings.some((w) => w.code === 'ACCOUNT_NOT_ACTIVE'));
  assert.strictEqual((await s.call(MGR2, 'GET', '/api/hr/employees')).text.includes('warnings'), false, 'a manager never sees account warnings');
});

test('linking an account grants nothing: only employees.user_id is written, the users row is identical, access still follows users.cinema_id', async (t) => {
  const s = await setup(t);
  const e = await s.mk({ cinemaId: 2 }); // works at cinema 2 ...
  const before = [MGR1, POS1, HEAD].map((u) => s.user(u));
  assert.strictEqual((await s.call(HRA, 'POST', `/api/hr/employees/${e}/account-link`, { userId: MGR1 })).status, 200); // ... but the account is manager of cinema 1
  assert.deepStrictEqual([MGR1, POS1, HEAD].map((u) => s.user(u)), before, 'not one column of users changed');
  const roster = await s.call(MGR1, 'GET', '/api/hr/employees');
  assert.deepStrictEqual(roster.body.employees.map((x) => x.id), [], 'linked to a cinema-2 employee, the manager still sees only cinema 1');
  assert.strictEqual((await s.call(MGR1, 'GET', `/api/hr/employees/${e}`)).status, 404);
  assert.strictEqual((await s.call(HRA, 'GET', `/api/hr/employees/${e}`)).body.employee.warnings[0].code, 'ACCOUNT_BRANCH_DIFFERS');
  // an unlinked/linked account never changes what the account can reach
  assert.strictEqual((await s.call(MGR1, 'POST', `/api/hr/employees/${e}/assignments`, { cinemaId: 1, reason: 'x' })).status, 403);
  // link rules
  const e2 = await s.mk({ fullName: 'Second Person' });
  const refuse = async (who, userId, status, code, id = e2) => { const r = await s.call(who, 'POST', `/api/hr/employees/${id}/account-link`, { userId }); assert.deepStrictEqual([r.status, r.body.code], [status, code], `${who} -> ${userId}`); };
  await refuse(HRA, MGR1, 409, 'ACCOUNT_ALREADY_LINKED');
  await refuse(HRA, SUPER, 403, 'ACCOUNT_NEEDS_SUPERADMIN');
  await refuse(HRA, HRB, 403, 'ACCOUNT_NEEDS_SUPERADMIN');
  await refuse(HRA, HRA, 409, 'SELF_RECORD');
  await refuse(HRA, CUST, 409, 'ACCOUNT_NOT_LINKABLE');
  await refuse(HRA, DEACT, 409, 'ACCOUNT_NOT_LINKABLE');
  await refuse(HRA, 9999, 404, 'ACCOUNT_NOT_FOUND');
  assert.throws(() => s.raw.prepare('UPDATE employees SET user_id = ? WHERE employee_id = ?').run(CUST, e2), /customer account/, 'the database refuses a customer too');
  assert.strictEqual((await s.call(SUPER, 'POST', `/api/hr/employees/${e2}/account-link`, { userId: SUPER2 })).status, 200, 'a Superadmin may link a Superadmin account');
  assert.deepStrictEqual([(await s.call(HRA, 'POST', `/api/hr/employees/${e2}/account-unlink`, {})).body.code], ['ACCOUNT_NEEDS_SUPERADMIN']);
  assert.strictEqual((await s.call(SUPER, 'POST', `/api/hr/employees/${e2}/account-unlink`, {})).status, 200);
  assert.strictEqual((await s.call(HRA, 'POST', `/api/hr/employees/${e}/account-unlink`, {})).status, 200);
  assert.strictEqual(s.user(MGR1), before[0], 'and after unlinking too');
  const c = (await s.call(HRA, 'GET', '/api/hr/employees/link-candidates?q=cash')).body.accounts.map((a) => a.username);
  assert.ok(c.includes('cashA') && !c.includes('boss') && !c.includes('hrB') && !c.includes('deact') && !c.includes('cust'), `HR candidates: ${c}`);
  const cs = (await s.call(SUPER, 'GET', '/api/hr/employees/link-candidates')).body.accounts.map((a) => a.username);
  assert.ok(cs.includes('boss') && cs.includes('hrB'));
  assert.ok(!(await s.call(HRA, 'GET', '/api/hr/employees/link-candidates')).text.includes('@'), 'no e-mail in candidates');
  assert.ok(s.audits('HR_ACCOUNT_LINKED').some((r) => r.entity === 'user' && r.entity_id === MGR1), "the account's own history shows the link");
});

test('nobody changes the record linked to their own account (HR); a Superadmin can', async (t) => {
  const s = await setup(t);
  const mine = await s.mk({ fullName: 'Hour Hra', department: 'HEAD_OFFICE', position: 'HR officer', cinemaId: null }, SUPER);
  assert.strictEqual((await s.call(SUPER, 'POST', `/api/hr/employees/${mine}/account-link`, { userId: HRA })).status, 200);
  for (const [m, p, b] of [['PUT', `/api/hr/employees/${mine}`, { position: 'Director' }], ['POST', `/api/hr/employees/${mine}/status`, { status: 'ON_LEAVE' }], ['POST', `/api/hr/employees/${mine}/end`, { endDate: today(), reason: 'Self' }],
    ['POST', `/api/hr/employees/${mine}/assignments`, { cinemaId: 1, reason: 'Self move' }], ['POST', `/api/hr/employees/${mine}/account-unlink`, {}]]) {
    const r = await s.call(HRA, m, p, b); assert.deepStrictEqual([r.status, r.body.code], [409, 'SELF_RECORD'], `${m} ${p}`);
  }
  assert.strictEqual((await s.call(HRB, 'PUT', `/api/hr/employees/${mine}`, { position: 'Director' })).status, 200, 'another HR officer may');
  assert.strictEqual((await s.call(SUPER, 'PUT', `/api/hr/employees/${mine}`, { position: 'Head of HR' })).status, 200);
});

test('transfers keep history: the old row closes the day before, the new one opens, rows are never edited or deleted, and nothing overlaps', async (t) => {
  const s = await setup(t);
  const e = await s.mk({ cinemaId: 1, hireDate: '2026-01-05' });
  const eff = '2026-03-10';
  assert.strictEqual((await s.call(HRA, 'POST', `/api/hr/employees/${e}/assignments`, { cinemaId: 2, effectiveDate: eff, reason: 'Opened a new hall' })).status, 201);
  const hist = (await s.call(HRA, 'GET', `/api/hr/employees/${e}/assignments`)).body.assignments;
  assert.deepStrictEqual(hist.map((h) => [h.branch && h.branch.cinemaId, h.startDate, h.endDate]), [[1, '2026-01-05', '2026-03-09'], [2, eff, null]]);
  assert.strictEqual(hist[1].createdBy, 'hrA');
  const rules = [['bad day', { cinemaId: 1, effectiveDate: '2026-13-01', reason: 'Back again' }, 400], ['future', { cinemaId: 1, effectiveDate: '2999-01-01', reason: 'Back again' }, 400], ['before the current start', { cinemaId: 1, effectiveDate: '2026-03-01', reason: 'Back again' }, 409],
    ['same day as the current start', { cinemaId: 1, effectiveDate: eff, reason: 'Back again' }, 409], ['same branch', { cinemaId: 2, effectiveDate: today(), reason: 'Back again' }, 400], ['unknown branch', { cinemaId: 77, effectiveDate: today(), reason: 'Back again' }, 400],
    ['no reason', { cinemaId: 1, effectiveDate: today() }, 400], ['no branch given', { effectiveDate: today(), reason: 'Back again' }, 400]];
  for (const [why, b, status] of rules) { const r = await s.call(HRA, 'POST', `/api/hr/employees/${e}/assignments`, b); assert.strictEqual(r.status, status, `${why}: ${r.text}`); }
  assert.strictEqual((await s.call(HRA, 'POST', `/api/hr/employees/${e}/assignments`, { cinemaId: 1, effectiveDate: '2026-03-01', reason: 'Back again' })).body.code, 'SAME_DAY_TRANSFER');
  assert.strictEqual((await s.call(HRA, 'POST', `/api/hr/employees/${e}/assignments`, { cinemaId: null, reason: 'Head office duty' })).status, 201, 'head office; the date defaults to today');
  // the database repeats the rules, for hand-run SQL too
  const closed = s.raw.prepare('SELECT assignment_id FROM employee_assignments WHERE end_date IS NOT NULL LIMIT 1').get().assignment_id;
  for (const [sql, re] of [['DELETE FROM employee_assignments', /never deleted/], [`UPDATE employee_assignments SET cinema_id = 2 WHERE assignment_id = ${closed}`, /never rewritten/], [`UPDATE employee_assignments SET end_date = '2026-03-02' WHERE assignment_id = ${closed}`, /never changes again/],
    [`UPDATE employee_assignments SET reason = 'edited' WHERE end_date IS NULL`, /never rewritten/], ['DELETE FROM employees', /never deleted/],
    [`INSERT INTO employee_assignments (employee_id, cinema_id, start_date, reason, created_by, created_at) VALUES (${e}, 1, '2026-02-01', 'Overlap', 1, 'x')`, /overlaps|open/],
    [`INSERT INTO employee_assignments (employee_id, cinema_id, start_date, reason, created_by, created_at) VALUES (${e}, 1, '2999-01-01', 'Second open one', 1, 'x')`, /overlaps|UNIQUE/]]) {
    assert.throws(() => s.raw.exec(sql), re, sql);
  }
  assert.strictEqual(s.raw.prepare('SELECT COUNT(*) AS n FROM employee_assignments WHERE employee_id = ?').get(e).n, 3, 'history intact');
});

test('same-day correction: the wrong row is voided and kept, the replacement starts the same day, only HR on the day it was entered (Superadmin any day), never an overlap', async (t) => {
  const s = await setup(t);
  const e = await s.mk({ cinemaId: 1, hireDate: '2026-01-05' });
  await s.call(HRA, 'POST', `/api/hr/employees/${e}/assignments`, { cinemaId: 2, effectiveDate: '2026-03-10', reason: 'Moved to Chip Mong' });
  const fix = await s.call(HRA, 'POST', `/api/hr/employees/${e}/assignments/correct`, { cinemaId: 1, reason: 'Entered the wrong branch, it is Aeon' });
  assert.strictEqual(fix.status, 201, fix.text);
  const hist = (await s.call(HRA, 'GET', `/api/hr/employees/${e}/assignments`)).body.assignments;
  assert.strictEqual(hist.length, 3, 'nothing deleted');
  const [first, wrong, right] = hist;
  assert.deepStrictEqual([first.endDate, wrong.startDate, wrong.endDate, right.startDate, right.endDate], ['2026-03-09', '2026-03-10', null, '2026-03-10', null], 'same start date, the previous one still ends the day before');
  assert.deepStrictEqual([wrong.voided.by, wrong.voided.reason, wrong.branch.cinemaId, right.branch.cinemaId, right.correctsId], ['hrA', 'Entered the wrong branch, it is Aeon', 2, 1, wrong.id]);
  assert.strictEqual(s.raw.prepare('SELECT COUNT(*) AS n FROM employee_assignments WHERE employee_id = ? AND end_date IS NULL AND voided_at IS NULL').get(e).n, 1, 'exactly one live open assignment');
  assert.strictEqual((await s.call(HRA, 'GET', `/api/hr/employees/${e}`)).body.employee.branch.cinemaId, 1);
  const audit = JSON.parse(s.audits('HR_ASSIGNMENT_CORRECTED')[0].detail_json);
  assert.deepStrictEqual([audit.fromCinemaId, audit.toCinemaId, audit.voidedAssignmentId], [2, 1, wrong.id]);
  assert.strictEqual((await s.call(HRA, 'POST', `/api/hr/employees/${e}/assignments/correct`, { cinemaId: 1, reason: 'Entered the wrong branch again' })).body.code, 'SAME_BRANCH');
  assert.strictEqual((await s.call(HRA, 'POST', `/api/hr/employees/${e}/assignments/correct`, { cinemaId: 2, reason: 'short' })).status, 400, 'a real reason is needed');
  assert.strictEqual((await s.call(HRA, 'POST', `/api/hr/employees/${e}/assignments/correct`, { cinemaId: null, reason: 'It was head office after all' })).status, 201, 'corrections can be repeated, each audited');
  assert.strictEqual(s.audits('HR_ASSIGNMENT_CORRECTED').length, 2);
  // a voided row can never be touched again, and a correction must replace a voided row of the same employee
  const voided = s.raw.prepare('SELECT assignment_id FROM employee_assignments WHERE voided_at IS NOT NULL LIMIT 1').get().assignment_id;
  assert.throws(() => s.raw.prepare('UPDATE employee_assignments SET end_date = ?, closed_by = 1, closed_at = ? WHERE assignment_id = ?').run('2026-03-20', 'x', voided), /never changes again/);
  const other = await s.mk({ fullName: 'Another Person' });
  assert.throws(() => s.raw.prepare("INSERT INTO employee_assignments (employee_id, cinema_id, start_date, reason, created_by, created_at, corrects_assignment_id) VALUES (?,?,?,?,?,?,?)").run(other, 1, '2999-01-01', 'Bad correction', 1, 'x', voided), /overlaps|replaces a voided/);
  // the window: an assignment entered yesterday is out of reach for HR, not for a Superadmin
  s.raw.exec("DROP TRIGGER asg_guard_update"); // fixture only: back-date the entry time, which the rules otherwise freeze
  s.raw.prepare("UPDATE employee_assignments SET created_at = ? WHERE employee_id = ?").run(yesterdayIso(), e);
  s.raw.exec(hrSchema.SQLITE_TRIGGERS);
  const late = await s.call(HRA, 'POST', `/api/hr/employees/${e}/assignments/correct`, { cinemaId: 2, reason: 'Wrong branch noticed days later' });
  assert.deepStrictEqual([late.status, late.body.code], [409, 'CORRECTION_WINDOW']);
  assert.strictEqual((await s.call(SUPER, 'POST', `/api/hr/employees/${e}/assignments/correct`, { cinemaId: 2, reason: 'Wrong branch noticed days later' })).status, 201);
  // not for ended employment
  await s.call(HRA, 'POST', `/api/hr/employees/${e}/end`, { endDate: today(), reason: 'Resigned' });
  assert.strictEqual((await s.call(SUPER, 'POST', `/api/hr/employees/${e}/assignments/correct`, { cinemaId: 1, reason: 'Too late for this one' })).body.code, 'ALREADY_ENDED');
});

test('ending employment is final: it closes the assignment, locks the record, and an account still ACTIVE raises a Superadmin item that clears itself', async (t) => {
  const s = await setup(t);
  const e = await s.mk({ cinemaId: 1, userId: POS1, hireDate: '2026-01-05' });
  const bad = [[{ endDate: '2026-01-04', reason: 'Resigned' }, 'before hire'], [{ endDate: '2999-01-01', reason: 'Resigned' }, 'future'], [{ endDate: today() }, 'no reason'], [{ endDate: 'soon', reason: 'Resigned' }, 'not a day']];
  for (const [b, why] of bad) assert.strictEqual((await s.call(HRA, 'POST', `/api/hr/employees/${e}/end`, b)).status, 400, why);
  const end = await s.call(HRA, 'POST', `/api/hr/employees/${e}/end`, { endDate: today(), reason: 'Resigned' });
  assert.deepStrictEqual([end.status, end.body.accountStillActive], [200, true]);
  const emp = (await s.call(HRA, 'GET', `/api/hr/employees/${e}`)).body.employee;
  assert.deepStrictEqual([emp.status, emp.endDate, emp.branch, emp.warnings.map((w) => w.code)], ['ENDED', today(), null, ['ACCOUNT_STILL_ACTIVE']]);
  assert.strictEqual(s.raw.prepare('SELECT COUNT(*) AS n FROM employee_assignments WHERE employee_id = ? AND end_date IS NULL').get(e).n, 0);
  for (const [m, p, b] of [['PUT', `/api/hr/employees/${e}`, { position: 'x1' }], ['POST', `/api/hr/employees/${e}/status`, { status: 'ACTIVE' }], ['POST', `/api/hr/employees/${e}/assignments`, { cinemaId: 2, reason: 'Rehire?' }],
    ['POST', `/api/hr/employees/${e}/end`, { endDate: today(), reason: 'Again' }], ['POST', `/api/hr/employees/${e}/account-link`, { userId: 2 }]]) {
    const r = await s.call(HRA, m, p, b); assert.strictEqual(r.body.code, 'ALREADY_ENDED', `${m} ${p}`);
  }
  assert.throws(() => s.raw.prepare("UPDATE employees SET status = 'ACTIVE', end_date = NULL WHERE employee_id = ?").run(e), /final/);
  assert.strictEqual((await s.call(HRA, 'POST', `/api/hr/employees/${e}/status`, { status: 'ENDED' })).body.code, 'USE_END', 'status cannot be used to end employment');
  // the notification for the Superadmin, derived from the rows; nobody else gets it
  const n = await s.call(SUPER, 'GET', '/api/notifications');
  const item = n.body.items.find((i) => i.type === 'HR_ACCOUNT_STILL_ACTIVE');
  assert.deepStrictEqual([item.key, item.kind, item.params.employeeNo, item.section], [`hr-account-open:${e}`, 'action', `LC-${String(e).padStart(4, '0')}`, 'ACCESS']);
  assert.ok(!(await s.call(MGR1, 'GET', '/api/notifications')).text.includes('HR_ACCOUNT'));
  assert.deepStrictEqual(JSON.parse(s.audits('HR_EMPLOYEE_ENDED')[0].detail_json).accountStillActive, true);
  s.raw.prepare("UPDATE users SET status = 'DEACTIVATED' WHERE user_id = ?").run(POS1); // the Superadmin deactivates it through the lifecycle
  s.tick();
  assert.ok(!(await s.call(SUPER, 'GET', '/api/notifications')).body.items.some((i) => i.type === 'HR_ACCOUNT_STILL_ACTIVE'), 'cleared once the account is no longer ACTIVE');
});

test('on leave and active are the only manual statuses; the on-leave state is audited', async (t) => {
  const s = await setup(t);
  const e = await s.mk();
  assert.strictEqual((await s.call(HRA, 'POST', `/api/hr/employees/${e}/status`, { status: 'ON_LEAVE' })).status, 200);
  assert.strictEqual((await s.call(HRA, 'POST', `/api/hr/employees/${e}/status`, { status: 'ON_LEAVE' })).body.unchanged, true);
  assert.strictEqual((await s.call(HRA, 'POST', `/api/hr/employees/${e}/status`, { status: 'WORKING' })).status, 400);
  assert.deepStrictEqual(JSON.parse(s.audits('HR_EMPLOYEE_STATUS_CHANGED')[0].detail_json), { from: 'ACTIVE', to: 'ON_LEAVE' });
  assert.strictEqual((await s.call(MGR1, 'GET', '/api/hr/employees')).body.employees[0].status, 'ON_LEAVE');
  const hist = (await s.call(HRA, 'GET', `/api/hr/employees/${e}/history`)).body.events.map((x) => x.action);
  assert.deepStrictEqual(hist.slice(0, 2), ['HR_EMPLOYEE_STATUS_CHANGED', 'HR_EMPLOYEE_CREATED']);
});

test('before the HR SQL is run the HR routes answer 503 HR_NOT_SET_UP, not a 500', async (t) => {
  const s = await setup(t);
  s.raw.exec('DROP TABLE employee_assignments; DROP TABLE employees;');
  for (const [who, m, p, b] of [[HRA, 'GET', '/api/hr/employees'], [MGR1, 'GET', '/api/hr/employees'], [HRA, 'GET', '/api/hr/employees/link-candidates'], [HRA, 'POST', '/api/hr/employees', { fullName: 'Valid Name', position: 'Cashier', department: 'CONCESSIONS', hireDate: '2026-01-05', cinemaId: 1 }]]) {
    const r = await s.call(who, m, p, b); assert.deepStrictEqual([r.status, r.body.code], [503, 'HR_NOT_SET_UP'], `${m} ${p}`);
  }
  assert.strictEqual((await s.call(SUPER, 'GET', '/api/notifications')).status, 200, 'the bell keeps working without the HR tables');
});
