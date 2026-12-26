// HR-1 on a real Postgres engine (PGlite, in memory): the REAL postgres adapter (placeholders, RETURNING, bigint counts as text like node-postgres,
// transactions) under the REAL routes, on the schema the migration files build. It covers what the SQLite tests cannot: the Postgres dialect, the
// migration as TEST will receive it, and the Superadmin self-record cases (an exception that must never reach the account itself).
// No network, no credentials, never Neon. Sequential only (PGlite has one connection).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const express = require('express');

process.env.JWT_SECRET ||= 'test-only-secret';
for (const k of ['HR_WRITE_LIMIT_PER_MIN', 'HR_READ_LIMIT_PER_MIN', 'LIFECYCLE_LIMIT_PER_MIN']) process.env[k] = '100000';
const sql = (f) => fs.readFileSync(path.join(__dirname, '..', '..', 'sql', f), 'utf8');

const POS1 = 1, POS3 = 3, MGR1 = 4, HEAD = 5, SUPER = 6, CUST = 7, TICKET = 9, MGR2 = 10, HRA = 11, HRB = 12, DEACT = 13, SUPER2 = 14;
const ROLE = { 1: 'POS_STAFF', 3: 'POS_STAFF', 4: 'MANAGER', 5: 'MANAGER', 6: 'SUPERADMIN', 7: 'CUSTOMER', 9: 'TICKET_STAFF', 10: 'MANAGER', 11: 'HR', 12: 'HR', 13: 'POS_STAFF', 14: 'SUPERADMIN' };
const PHONE = '+855 12 345 678', EPHONE = '+855 98 765 432', ENAME = 'Sokha Chan';
const PRIVATE_KEYS = ['phone', 'emergencyName', 'emergencyPhone', 'hireDate', 'endDate', 'userId', 'account', 'warnings', 'employmentType', 'createdAt', 'assignmentId', 'assignmentStart'];

test('HR-1 routes on Postgres through the real adapter: dialect, privacy tiers, history, and the Superadmin self-record cases', { timeout: 240000 }, async (t) => {
  const { PGlite } = await import('@electric-sql/pglite');
  const pg = new PGlite({ parsers: { 20: (v) => v, 1700: (v) => v } }); // bigint and numeric as text, as node-postgres returns them
  const run = async (text, values) => { const r = await pg.query(text, values); return { rows: r.rows, rowCount: r.affectedRows || r.rows.length }; };
  class Pool { on() {} async connect() { return { query: run, release() {} }; } query(text, values) { return run(text, values); } }
  const pgPath = require.resolve('pg');
  require.cache[pgPath] = { id: pgPath, filename: pgPath, loaded: true, exports: { Pool } };
  const adapter = require('../db/postgres-adapter');
  await adapter.initPool();
  const db = adapter.makeDb();
  require.cache[require.resolve('../db')] = { exports: { getDb: () => db, USE_POSTGRES: true, USE_ORACLE: false }, loaded: true };
  const { sign } = require('../config/auth');
  const { shopDay } = require('../utils/shopTime');
  const createNotificationsRouter = require('./notifications');

  // what TEST has before HR-1: users with the Google and cinema columns, POS 3A/3C/3C2, the account lifecycle, audit_log with its checks
  await pg.exec(`
    CREATE TABLE cinemas (cinema_id SERIAL PRIMARY KEY, name TEXT); INSERT INTO cinemas (name) VALUES ('Aeon'),('Chip');
    CREATE TABLE users (user_id SERIAL PRIMARY KEY, username TEXT NOT NULL UNIQUE, email TEXT NOT NULL UNIQUE, password_hash TEXT, role TEXT DEFAULT 'CUSTOMER',
      full_name TEXT, phone TEXT, created_at TEXT, google_id TEXT UNIQUE, picture_url TEXT, cinema_id INTEGER REFERENCES cinemas(cinema_id));
    ALTER TABLE users ADD CONSTRAINT users_role_check CHECK (role IN ('CUSTOMER','MANAGER','TICKET_STAFF','POS_STAFF','SUPERADMIN'));
    CREATE TABLE concessions (item_id SERIAL PRIMARY KEY, name TEXT, name_km TEXT, category TEXT, item_size TEXT, price REAL, image_url TEXT, description TEXT, available INTEGER DEFAULT 1);
    CREATE TABLE branches (branch_id SERIAL PRIMARY KEY, name TEXT, name_km TEXT, address TEXT, address_km TEXT, map_url TEXT, cinema_id INTEGER, is_active INTEGER DEFAULT 1, status TEXT NOT NULL DEFAULT 'ACTIVE', sort_order INTEGER DEFAULT 0);
    INSERT INTO branches (name, cinema_id) VALUES ('Aeon Mall', 1), ('Chip Mong', 2);
    CREATE TABLE audit_log (audit_id SERIAL PRIMARY KEY, actor_type TEXT NOT NULL CHECK (actor_type IN ('USER','DEVICE','SYSTEM')), actor_id INTEGER, action TEXT NOT NULL, entity TEXT NOT NULL,
      entity_id INTEGER, severity TEXT NOT NULL DEFAULT 'INFO' CHECK (severity IN ('INFO','WARN','ALERT')), detail_json TEXT, ip TEXT, created_at TEXT NOT NULL);
  `);
  for (const f of ['pos_phase3a.postgres.sql', 'pos_phase3c_voids.postgres.sql', 'pos_phase3c2_recovery.postgres.sql', 'account_lifecycle.postgres.sql']) await pg.exec(sql(f));
  await pg.exec(`INSERT INTO users (user_id, username, email, role, cinema_id, status) VALUES
    (1,'cashA','a@x.test','POS_STAFF',1,'ACTIVE'),(3,'cashC','c@x.test','POS_STAFF',2,'ACTIVE'),(4,'mgr1','m1@x.test','MANAGER',1,'ACTIVE'),(5,'head','h@x.test','MANAGER',NULL,'ACTIVE'),
    (6,'boss','b@x.test','SUPERADMIN',NULL,'ACTIVE'),(7,'cust','cu@x.test','CUSTOMER',NULL,'ACTIVE'),(9,'tix','t@x.test','TICKET_STAFF',NULL,'ACTIVE'),(10,'mgr2','m2@x.test','MANAGER',2,'ACTIVE'),
    (13,'deact','d@x.test','POS_STAFF',1,'DEACTIVATED'),(14,'boss2','b2@x.test','SUPERADMIN',NULL,'ACTIVE')`);

  const clock = { t: Date.now() };
  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json());
  app.use('/api/hr', require('./hr'));
  app.use('/api/notifications', createNotificationsRouter({ systemWarnings: async () => [], now: () => clock.t }));
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;

  let n = 0; const bad = [];
  const ok = (cond, label, extra) => { n++; if (!cond) { bad.push(`${label}${extra === undefined ? '' : ' ' + JSON.stringify(extra)}`); console.log('FAIL', bad[bad.length - 1]); } }; // printed at once: a later crash must not hide it
  // o.tv: the session version in the token; o.role: the role the token CLAIMS (the server ignores it)
  const call = async (who, method, p, body, o = {}) => {
    const headers = { 'Content-Type': 'application/json' };
    if (who) headers.Authorization = `Bearer ${sign({ user_id: who, username: 'x', role: o.role || ROLE[who], token_version: o.tv || 0 })}`;
    const res = await fetch(base + p, { method, headers, body: method === 'GET' ? undefined : body && JSON.stringify(body) });
    const text = await res.text(); let json = null; try { json = JSON.parse(text); } catch { /* not json */ }
    return { status: res.status, body: json, text };
  };
  const rows = async (q, p) => (await pg.query(q, p)).rows;
  const usersSnap = async () => JSON.stringify(await rows('SELECT * FROM users ORDER BY user_id'));
  // HR data and HR audit rows only: a refused request is itself logged as a security event, which is not a write to HR
  const counts = async () => JSON.stringify((await rows("SELECT (SELECT COUNT(*) FROM employees) e, (SELECT COUNT(*) FROM employee_assignments) a, (SELECT COUNT(*) FROM audit_log WHERE action LIKE 'HR\\_%') l"))[0]);
  const today = () => shopDay(new Date());
  const tick = () => { clock.t += 20_000; }; // past the 15 s notification cache
  const code = (r) => [r.status, r.body && r.body.code];

  // ---- before the HR SQL is run: 503 HR_NOT_SET_UP, the Postgres way ("relation ... does not exist"), and the bell keeps working
  for (const [who, m, p] of [[SUPER, 'GET', '/api/hr/employees'], [MGR1, 'GET', '/api/hr/employees'], [SUPER, 'GET', '/api/hr/employees/link-candidates']]) ok(JSON.stringify(code(await call(who, m, p))) === '[503,"HR_NOT_SET_UP"]', `before the HR SQL: ${m} ${p}`);
  ok((await call(SUPER, 'GET', '/api/notifications')).status === 200, 'the bell works before the HR SQL');

  // ---- the migration on top of that, then HR accounts
  const usersBefore = await usersSnap();
  await pg.exec(sql('hr_phase1.postgres.sql'));
  ok((await usersSnap()) === usersBefore, 'the migration changed no users row');
  await pg.exec("INSERT INTO users (user_id, username, email, role, cinema_id, status) VALUES (11,'hrA','ha@x.test','HR',NULL,'ACTIVE'),(12,'hrB','hb@x.test','HR',NULL,'ACTIVE')");

  // ---- create: lastInsertRowid through RETURNING, the first assignment, audit without private values
  const mk = async (over = {}, who = HRA) => {
    const r = await call(who, 'POST', '/api/hr/employees', { fullName: 'Chan Dara', position: 'Cashier', department: 'CONCESSIONS', hireDate: '2026-01-05', cinemaId: 1, phone: PHONE, emergencyName: ENAME, emergencyPhone: EPHONE, ...over });
    ok(r.status === 201 && Number.isInteger(r.body.id) && r.body.number === `LC-${String(r.body.id).padStart(4, '0')}`, `create ${over.fullName || ''}`, [r.status, r.text.slice(0, 100)]);
    return r.body && r.body.id;
  };
  const alice = await mk({ fullName: 'Alice Aeon', fullNameKm: 'អាលីស', cinemaId: 1, userId: POS1 });
  const bob = await mk({ fullName: 'Bob Chip', cinemaId: 2 });
  const carol = await mk({ fullName: 'Carol Office', cinemaId: null, department: 'HEAD_OFFICE', position: 'Accountant' });
  const dan = await mk({ fullName: 'Dan Gone', cinemaId: 1 });
  const first = await rows('SELECT cinema_id, start_date, end_date, reason FROM employee_assignments WHERE employee_id = $1', [alice]);
  ok(first.length === 1 && first[0].cinema_id === 1 && first[0].start_date === '2026-01-05' && first[0].end_date === null && first[0].reason === 'Hired', 'the first assignment came with the employee', first);
  ok((await call(HRA, 'POST', `/api/hr/employees/${dan}/end`, { endDate: today(), reason: 'Resigned' })).status === 200, 'end Dan');
  ok(JSON.stringify(code(await call(HRA, 'POST', '/api/hr/employees', { fullName: 'Valid Name', position: 'Cashier', department: 'CONCESSIONS', hireDate: '2026-02-30', cinemaId: 1 }))) === '[400,"BAD_INPUT"]', 'a day that does not exist is a 400, not a 500');
  ok((await rows('SELECT COUNT(*)::int AS n FROM employees'))[0].n === 4, 'a refused creation left nothing behind');

  // ---- the two tiers and the scopes
  const hr = await call(HRA, 'GET', '/api/hr/employees');
  ok(hr.status === 200 && hr.body.total === 4 && typeof hr.body.total === 'number', 'HR list: total is a number although Postgres counts in bigint', hr.body && hr.body.total);
  const full = hr.body.employees.find((e) => e.fullName === 'Alice Aeon');
  ok(full && full.phone === PHONE && full.emergencyPhone === EPHONE && full.hireDate === '2026-01-05' && full.account.username === 'cashA' && full.account.role === 'POS_STAFF' && full.hasAccount === true, 'HR sees the private tier', full);
  const mgr = await call(MGR1, 'GET', '/api/hr/employees');
  ok(JSON.stringify(mgr.body.employees.map((e) => e.fullName)) === '["Alice Aeon"]', 'branch manager: own cinema only, ended staff left out');
  ok(PRIVATE_KEYS.every((k) => !(k in mgr.body.employees[0])), 'branch manager: no private key');
  ok([PHONE, EPHONE, ENAME, '2026-01-05', 'cashA', 'POS_STAFF', 'warnings'].every((s) => !mgr.text.includes(s)), 'branch manager: no private value anywhere in the answer');
  for (const id of [bob, carol, dan, 9999]) ok((await call(MGR1, 'GET', `/api/hr/employees/${id}`)).status === 404, `branch manager: employee ${id} is 404`);
  ok((await call(MGR1, 'GET', `/api/hr/employees/${alice}`)).status === 200, 'branch manager: own cinema employee is readable');
  ok((await call(MGR1, 'GET', '/api/hr/employees?cinemaId=2')).status === 403 && (await call(MGR1, 'GET', '/api/hr/employees?cinemaId=head')).status === 403, 'branch manager: another cinema and head office are refused');
  ok(JSON.stringify((await call(MGR2, 'GET', '/api/hr/employees')).body.employees.map((e) => e.fullName)) === '["Bob Chip"]', 'the other branch manager sees only theirs');
  const head = await call(HEAD, 'GET', '/api/hr/employees');
  ok(JSON.stringify(head.body.employees.map((e) => e.fullName)) === '["Alice Aeon","Bob Chip"]' && (await call(HEAD, 'GET', `/api/hr/employees/${carol}`)).status === 404, 'head manager: every branch, never head office, never ended');
  for (const who of [null, CUST, POS1, TICKET]) ok([401, 403].includes((await call(who, 'GET', '/api/hr/employees')).status), `no HR for ${who}`);
  for (const who of [MGR1, HEAD, POS1, CUST, null]) ok([401, 403].includes((await call(who, 'POST', `/api/hr/employees/${alice}/status`, { status: 'ON_LEAVE' })).status), `no HR write for ${who}`);
  await new Promise((r) => setTimeout(r, 40));
  const viewed = (await rows("SELECT COUNT(*)::int AS n FROM audit_log WHERE action = 'HR_PRIVATE_VIEWED'"))[0].n;
  ok(viewed === 0, 'listing and roster reads are not logged as private views', viewed);
  await call(HRA, 'GET', `/api/hr/employees/${alice}`); await call(SUPER, 'GET', `/api/hr/employees/${alice}`); await call(MGR1, 'GET', `/api/hr/employees/${alice}`);
  await new Promise((r) => setTimeout(r, 40));
  ok((await rows("SELECT COUNT(*)::int AS n FROM audit_log WHERE action = 'HR_PRIVATE_VIEWED'"))[0].n === 2, 'opening a private profile is logged (HR and Superadmin), a roster read by a manager is not');

  // ---- search and filters: LIKE ... ESCAPE, placeholders, pagination
  const get = async (q) => (await call(HRA, 'GET', `/api/hr/employees${q}`)).body;
  ok((await get('?q=alice')).total === 1 && (await get('?q=' + encodeURIComponent('អាលីស'))).total === 1, 'search by name in either language');
  ok((await get(`?q=LC-${String(bob).padStart(4, '0')}`)).employees[0].id === bob, 'search by employee number');
  ok((await get('?q=%25')).total === 0 && (await get('?q=_')).total === 0, 'a % or _ in the search is not a wildcard');
  ok((await get('?cinemaId=2')).total === 1 && (await get('?cinemaId=head')).total === 1 && (await get('?status=ENDED')).total === 1 && (await get('?department=HEAD_OFFICE')).total === 1, 'filters: branch, head office, status, department');
  ok((await get('?account=none')).total === 3 && (await get('?account=linked')).total === 1, 'filters: with and without an account');
  ok((await call(HRA, 'GET', '/api/hr/employees?status=BOGUS')).status === 400, 'an unknown status is a 400');
  const p2 = await get('?page=2'); ok(p2.employees.length === 0 && p2.total === 4 && p2.page === 2, 'a page past the end is empty, the total stays');

  // ---- transfers keep history (UPDATE then INSERT in one transaction), the same-day rule and the correction
  const tina = await mk({ fullName: 'Tina Transfer', cinemaId: 1 });
  ok((await call(HRA, 'POST', `/api/hr/employees/${tina}/assignments`, { cinemaId: 2, effectiveDate: '2026-03-10', reason: 'Opened a new hall' })).status === 201, 'transfer from a date');
  const hist = (await call(HRA, 'GET', `/api/hr/employees/${tina}/assignments`)).body.assignments;
  ok(JSON.stringify(hist.map((h) => [h.branch.cinemaId, h.startDate, h.endDate])) === '[[1,"2026-01-05","2026-03-09"],[2,"2026-03-10",null]]', 'the old row closes the day before, the new one opens', hist);
  ok((await call(HRA, 'POST', `/api/hr/employees/${tina}/assignments`, { cinemaId: 1, effectiveDate: '2026-03-10', reason: 'Back again' })).body.code === 'SAME_DAY_TRANSFER', 'a same-day transfer points at the correction');
  const fix = await call(HRA, 'POST', `/api/hr/employees/${tina}/assignments/correct`, { cinemaId: 1, reason: 'Entered the wrong branch, it is Aeon' });
  ok(fix.status === 201, 'correction', fix.text);
  const h2 = (await call(HRA, 'GET', `/api/hr/employees/${tina}/assignments`)).body.assignments;
  ok(h2.length === 3 && h2[1].voided && h2[1].voided.by === 'hrA' && h2[2].correctsId === h2[1].id && h2[2].startDate === h2[1].startDate && h2[2].endDate === null, 'void and replace: three rows, same start, who and why kept', h2);
  ok((await rows('SELECT COUNT(*)::int AS n FROM employee_assignments WHERE employee_id = $1 AND end_date IS NULL AND voided_at IS NULL', [tina]))[0].n === 1, 'exactly one live open assignment');
  // an assignment entered yesterday: HR cannot correct it, a Superadmin can
  const lateEmp = (await rows(`INSERT INTO employees (full_name, position, department, hire_date, created_by, created_at) VALUES ('Late Noticed', 'Cleaner', 'CLEANING', '2026-01-05', ${HRA}, '2026-01-05T01:00:00Z') RETURNING employee_id`))[0].employee_id;
  await pg.exec(`INSERT INTO employee_assignments (employee_id, cinema_id, start_date, reason, created_by, created_at) VALUES (${lateEmp}, 1, '2026-01-05', 'Hired', ${HRA}, '2026-01-05T01:00:00Z')`);
  ok(JSON.stringify(code(await call(HRA, 'POST', `/api/hr/employees/${lateEmp}/assignments/correct`, { cinemaId: 2, reason: 'Wrong branch noticed days later' }))) === '[409,"CORRECTION_WINDOW"]', 'HR cannot correct an entry from another day');
  ok((await call(SUPER, 'POST', `/api/hr/employees/${lateEmp}/assignments/correct`, { cinemaId: 2, reason: 'Wrong branch noticed days later' })).status === 201, 'a Superadmin can');

  // ---- the warning for an account whose cinema differs, and the attention filter equals the badges
  ok((await get('?attention=1')).total === 0, 'nobody needs attention yet');
  ok((await call(HRA, 'POST', `/api/hr/employees/${alice}/assignments`, { cinemaId: 2, reason: 'Moved to Chip Mong' })).status === 201, 'move Alice to the other cinema');
  const att = await get('?attention=1');
  ok(JSON.stringify(att.employees.map((e) => e.id)) === JSON.stringify([alice]) && JSON.stringify(att.employees[0].warnings) === '[{"code":"ACCOUNT_BRANCH_DIFFERS","accountCinemaId":1,"assignmentCinemaId":2}]', 'ACCOUNT_BRANCH_DIFFERS', att.employees);
  ok(JSON.stringify((await get('')).employees.filter((e) => e.warnings.length).map((e) => e.id)) === JSON.stringify(att.employees.map((e) => e.id)), 'the SQL filter and the badges are one rule on Postgres');
  ok(!(await call(MGR1, 'GET', '/api/hr/employees')).body.employees.some((e) => e.fullName === 'Alice Aeon'), 'access still follows users.cinema_id: the manager of cinema 1 no longer sees Alice, who now works in cinema 2');

  // ---- linking grants nothing; the rules; candidates
  const e2 = await mk({ fullName: 'Second Person' });
  const refuse = async (who, userId, status, c, id = e2) => { const r = await call(who, 'POST', `/api/hr/employees/${id}/account-link`, { userId }); ok(JSON.stringify(code(r)) === JSON.stringify([status, c]), `${who} links ${userId}`, code(r)); };
  const before = await usersSnap();
  await refuse(HRA, POS1, 409, 'ACCOUNT_ALREADY_LINKED'); await refuse(HRA, SUPER, 403, 'ACCOUNT_NEEDS_SUPERADMIN'); await refuse(HRA, HRB, 403, 'ACCOUNT_NEEDS_SUPERADMIN'); await refuse(HRA, HRA, 409, 'SELF_RECORD');
  await refuse(HRA, CUST, 409, 'ACCOUNT_NOT_LINKABLE'); await refuse(HRA, DEACT, 409, 'ACCOUNT_NOT_LINKABLE'); await refuse(HRA, 9999, 404, 'ACCOUNT_NOT_FOUND'); await refuse(SUPER, CUST, 409, 'ACCOUNT_NOT_LINKABLE');
  ok((await call(HRA, 'POST', `/api/hr/employees/${e2}/account-link`, { userId: MGR1 })).status === 200, 'HR links a manager account');
  ok((await usersSnap()) === before, 'linking changed not one column of any users row');
  ok((await call(HRA, 'POST', `/api/hr/employees/${e2}/account-unlink`, {})).status === 200 && (await usersSnap()) === before, 'unlinking neither');
  const cands = (await call(HRA, 'GET', '/api/hr/employees/link-candidates?q=cash')).body.accounts.map((a) => a.username);
  ok(JSON.stringify(cands) === '["cashC"]', 'link candidates for HR: only unlinked staff of the three linkable roles', cands);
  const superCands = (await call(SUPER, 'GET', '/api/hr/employees/link-candidates')).body.accounts.map((a) => a.username);
  ok(superCands.includes('boss') && superCands.includes('hrB') && !superCands.includes('deact') && !superCands.includes('cust'), 'a Superadmin is also offered HR and Superadmin accounts, never deactivated or customer', superCands);

  // ---- ending is final; the Superadmin item appears and clears
  const leaver = await mk({ fullName: 'Leaver Tix', cinemaId: 1, userId: TICKET });
  const end = await call(HRA, 'POST', `/api/hr/employees/${leaver}/end`, { endDate: today(), reason: 'Resigned' });
  ok(end.status === 200 && end.body.accountStillActive === true, 'end an employment whose account is still active', end.text);
  ok(JSON.stringify(code(await call(HRA, 'PUT', `/api/hr/employees/${leaver}`, { position: 'x1' }))) === '[409,"ALREADY_ENDED"]' && (await call(HRA, 'POST', `/api/hr/employees/${leaver}/assignments`, { cinemaId: 2, reason: 'Rehire?' })).body.code === 'ALREADY_ENDED', 'an ended record is final');
  tick();
  const bell = (await call(SUPER, 'GET', '/api/notifications')).body.items.find((i) => i.type === 'HR_ACCOUNT_STILL_ACTIVE');
  ok(bell && bell.key === `hr-account-open:${leaver}` && bell.params.employeeNo === `LC-${String(leaver).padStart(4, '0')}`, 'the Superadmin bell shows the ended employee with an active account', bell);
  const hrBell = await call(HRA, 'GET', '/api/notifications'); // HR-5b: HR has the bell too (HR items only, sent to the HR page, not to Manager Access)
  ok(hrBell.status === 200 && hrBell.body.items.some((i) => i.key === `hr-account-open:${leaver}` && i.section === 'HR_STAFF') && hrBell.body.items.every((i) => i.type.startsWith('HR_')) && !(await call(MGR1, 'GET', '/api/notifications')).text.includes('HR_ACCOUNT'), 'HR sees the item (HR items only); a branch manager never gets it');
  await pg.exec(`UPDATE users SET status = 'DEACTIVATED' WHERE user_id = ${TICKET}`); // the Superadmin deactivates it through the lifecycle
  tick();
  ok(!(await call(SUPER, 'GET', '/api/notifications')).body.items.some((i) => i.type === 'HR_ACCOUNT_STILL_ACTIVE'), 'the item clears once the account is not ACTIVE');
  const events = (await call(HRA, 'GET', `/api/hr/employees/${leaver}/history`)).body.events.map((e) => e.action);
  ok(events[0] === 'HR_EMPLOYEE_ENDED' && events.includes('HR_EMPLOYEE_CREATED'), 'the history of an employee reads from audit_log', events);

  // ================== the Superadmin's own record: the exception must never reach the account ==================
  const ownRec = await mk({ fullName: 'Boss Owner', department: 'MANAGEMENT', position: 'Owner', cinemaId: null }, SUPER);
  const accountsBefore = await usersSnap();
  ok((await call(SUPER, 'POST', `/api/hr/employees/${ownRec}/account-link`, { userId: SUPER })).status === 200, 'a Superadmin may link their own account (the exception)');
  ok((await call(SUPER, 'POST', `/api/hr/employees/${e2}/account-link`, { userId: SUPER })).body.code === 'ACCOUNT_ALREADY_LINKED', 'one account still serves one employee: the exception adds no second record');
  for (const [m, p, b, want] of [['PUT', '', { position: 'Founder', phone: '+855 11 000 111' }, 200], ['POST', '/status', { status: 'ON_LEAVE' }, 200], ['POST', '/status', { status: 'ACTIVE' }, 200],
    ['POST', '/assignments', { cinemaId: 1, reason: 'Opening the Aeon desk' }, 201], ['POST', '/assignments/correct', { cinemaId: 2, reason: 'Entered the wrong branch, it is Chip' }, 201]]) {
    const r = await call(SUPER, m, `/api/hr/employees/${ownRec}${p}`, b); ok(r.status === want, `a Superadmin on their own record: ${m} ${p}`, [r.status, r.text.slice(0, 80)]);
  }
  ok((await usersSnap()) === accountsBefore, 'nothing a Superadmin did to their own record changed one column of any account (role, cinema, status, session version, password hash)');
  ok((await call(SUPER, 'GET', '/api/hr/employees')).status === 200, 'and their session is neither ended nor extended');
  // the other side: an HR officer gets none of it, and cannot touch the account link of a Superadmin
  const hrOnSuper = await call(HRA, 'POST', `/api/hr/employees/${ownRec}/account-unlink`, {});
  ok(JSON.stringify(code(hrOnSuper)) === '[403,"ACCOUNT_NEEDS_SUPERADMIN"]', 'HR cannot unlink a Superadmin account');
  ok((await call(HRA, 'PUT', `/api/hr/employees/${ownRec}`, { position: 'Owner and founder' })).status === 200 && (await usersSnap()) === accountsBefore, 'HR may keep the HR data of that record, and the account stays byte for byte the same');
  const hrOwn = await mk({ fullName: 'Hour Hra', department: 'HEAD_OFFICE', position: 'HR officer', cinemaId: null }, SUPER);
  ok((await call(SUPER, 'POST', `/api/hr/employees/${hrOwn}/account-link`, { userId: HRA })).status === 200, 'a Superadmin links an HR account');
  for (const [m, p, b] of [['PUT', '', { position: 'Director' }], ['POST', '/status', { status: 'ON_LEAVE' }], ['POST', '/end', { endDate: today(), reason: 'Self' }], ['POST', '/assignments', { cinemaId: 1, reason: 'Self move' }], ['POST', '/assignments/correct', { cinemaId: 1, reason: 'Self correction here' }], ['POST', '/account-unlink', {}]])
    ok(JSON.stringify(code(await call(HRA, m, `/api/hr/employees/${hrOwn}${p}`, b))) === '[409,"SELF_RECORD"]', `an HR officer cannot ${m} ${p || 'edit'} on the record linked to their own account`);
  ok((await call(HRA, 'POST', '/api/hr/employees', { fullName: 'Valid Name', position: 'Cashier', department: 'CONCESSIONS', hireDate: '2026-01-05', cinemaId: 1, userId: HRA })).body.code === 'SELF_RECORD', 'nor create a record for their own account');
  // the exception follows the role stored in the database, never the role a token claims
  await pg.exec(`UPDATE users SET role = 'HR' WHERE user_id = ${SUPER}`); // demoted while boss2 stays an active Superadmin; the old token still says SUPERADMIN
  const stale = (m, p, b) => call(SUPER, m, p, b, { role: 'SUPERADMIN' });
  for (const [m, p, b] of [['POST', `/api/hr/employees/${ownRec}/status`, { status: 'ON_LEAVE' }], ['PUT', `/api/hr/employees/${ownRec}`, { position: 'Again' }], ['POST', `/api/hr/employees/${ownRec}/account-unlink`, {}], ['POST', `/api/hr/employees/${e2}/account-link`, { userId: SUPER }]])
    ok((await stale(m, p, b)).body.code === 'SELF_RECORD', `a demoted Superadmin with an old token is an HR officer: ${m} ${p}`);
  const demotedBell = await stale('GET', '/api/notifications');
  ok(demotedBell.status === 200 && demotedBell.body.items.every((i) => i.type.startsWith('HR_')) && (await stale('POST', `/api/hr/employees/${e2}/account-link`, { userId: SUPER2 })).body.code === 'ACCOUNT_NEEDS_SUPERADMIN', 'and loses the Superadmin-only parts at once');
  await pg.exec(`UPDATE users SET role = 'SUPERADMIN' WHERE user_id = ${SUPER}`);
  // ending their own record neither closes nor weakens the account; the bell says so
  const endOwn = await call(SUPER, 'POST', `/api/hr/employees/${ownRec}/end`, { endDate: today(), reason: 'Handing over the desk' });
  ok(endOwn.status === 200 && endOwn.body.accountStillActive === true, 'a Superadmin may end their own record', endOwn.text);
  ok((await usersSnap()) === accountsBefore, 'ending it left the account exactly as it was: active, same role, same session version');
  tick();
  ok((await call(SUPER, 'GET', '/api/notifications')).body.items.some((i) => i.key === `hr-account-open:${ownRec}`), 'the bell tells the other Superadmins that the account is still open');
  // a suspended Superadmin gets nothing, own record included
  const state = await counts();
  await pg.exec(`UPDATE users SET status = 'SUSPENDED', token_version = token_version + 1 WHERE user_id = ${SUPER}`); // as the lifecycle does
  const oldTok = await call(SUPER, 'PUT', `/api/hr/employees/${hrOwn}`, { position: 'x' });
  const newTok = await call(SUPER, 'POST', `/api/hr/employees/${hrOwn}/account-unlink`, {}, { tv: 1 });
  ok(oldTok.status === 401 && newTok.status === 403 && newTok.body.code === 'ACCOUNT_SUSPENDED', 'a suspended Superadmin is refused with the old and with a fresh token', [oldTok.status, newTok.status, newTok.body && newTok.body.code]);
  ok((await counts()) === state, 'and nothing was written');

  // ---- audit holds ids and field names, never a private value
  const audit = JSON.stringify(await rows('SELECT detail_json FROM audit_log'));
  for (const secret of [PHONE, EPHONE, ENAME, 'អាលីស', '+855 11 000 111']) ok(!audit.includes(secret), `audit holds ${secret}`);

  assert.strictEqual(bad.length, 0, `${bad.length} of ${n} checks failed:\n${bad.join('\n')}`);
  console.log(`hrPg: ${n} checks passed`);
});
