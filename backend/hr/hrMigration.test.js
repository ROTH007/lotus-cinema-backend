// sql/hr_phase1.postgres.sql and its rollback on a real Postgres engine (PGlite, in memory), on top of what TEST looks like today.
// No network, no credentials, never Neon.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const schema = require('./schema');
const ROOT = path.join(__dirname, '..', '..');
const sql = (f) => fs.readFileSync(path.join(ROOT, 'sql', f), 'utf8');

test('the committed SQL files are exactly what hr/schema.js generates (no drift)', () => {
  assert.strictEqual(sql('hr_phase1.postgres.sql'), schema.postgresSql());
  assert.strictEqual(sql('hr_phase1.rollback.postgres.sql'), schema.rollbackSql());
});

test('HR-1 migration on Postgres: applies without touching a row, is idempotent, enforces the rules in the database, and rolls back only when empty', { timeout: 240000 }, async () => {
  const { PGlite } = await import('@electric-sql/pglite');
  const pg = new PGlite();
  const one = async (q, p) => (await pg.query(q, p)).rows[0];
  const fails = async (q, re, label) => {
    let msg = null;
    try { await pg.exec(q); } catch (e) { msg = e.message; await pg.exec('ROLLBACK').catch(() => {}); }
    assert.ok(msg && re.test(msg), `${label || q.slice(0, 80)} -> ${msg}`);
  };

  await pg.exec(`
    CREATE TABLE cinemas (cinema_id SERIAL PRIMARY KEY, name TEXT); INSERT INTO cinemas (name) VALUES ('Aeon'),('Chip');
    CREATE TABLE users (user_id SERIAL PRIMARY KEY, username TEXT NOT NULL UNIQUE, role TEXT DEFAULT 'CUSTOMER', cinema_id INTEGER REFERENCES cinemas(cinema_id), status TEXT NOT NULL DEFAULT 'ACTIVE');
    ALTER TABLE users ADD CONSTRAINT users_role_check CHECK (role IN ('CUSTOMER','MANAGER','TICKET_STAFF','POS_STAFF','SUPERADMIN'));
    INSERT INTO users (username, role, cinema_id) VALUES ('boss','SUPERADMIN',NULL),('till','POS_STAFF',1),('cust','CUSTOMER',NULL),('mgr','MANAGER',2);
  `);
  const usersBefore = JSON.stringify((await pg.query('SELECT * FROM users ORDER BY user_id')).rows);

  await pg.exec(sql('hr_phase1.postgres.sql'));
  await pg.exec(sql('hr_phase1.postgres.sql')); // safe to re-run
  assert.strictEqual(JSON.stringify((await pg.query('SELECT * FROM users ORDER BY user_id')).rows), usersBefore, 'no existing row changed');
  assert.deepStrictEqual((await pg.query("SELECT column_name FROM information_schema.columns WHERE table_name = 'users' ORDER BY ordinal_position")).rows.map((r) => r.column_name), ['user_id', 'username', 'role', 'cinema_id', 'status'], 'no column added to users');

  // the HR role, company-wide
  await pg.exec("INSERT INTO users (username, role) VALUES ('hr1','HR')");
  await fails("INSERT INTO users (username, role) VALUES ('x','BOGUS')", /users_role_check/);
  await fails("INSERT INTO users (username, role, cinema_id) VALUES ('hrc','HR',1)", /users_hr_scope_check/, 'HR tied to a cinema');
  await pg.exec("INSERT INTO users (username, role) VALUES ('hr2','HR')");
  const U = async (n) => (await one('SELECT user_id FROM users WHERE username = $1', [n])).user_id;
  const [boss, till, cust, hr1] = [await U('boss'), await U('till'), await U('cust'), await U('hr1')];

  const emp = async (name, extra = '') => (await one(`INSERT INTO employees (full_name, position, department, hire_date, created_by, created_at${extra ? ', user_id' : ''}) VALUES ('${name}', 'Cashier', 'CONCESSIONS', '2026-01-05', ${hr1}, 'now'${extra ? `, ${extra}` : ''}) RETURNING employee_id`)).employee_id;
  const asg = (e, cinema, start) => pg.exec(`INSERT INTO employee_assignments (employee_id, cinema_id, start_date, reason, created_by, created_at) VALUES (${e}, ${cinema}, '${start}', 'Hired', ${hr1}, 'now')`);

  // employees: checks and guards
  await fails("INSERT INTO employees (full_name, position, department, hire_date, created_by, created_at) VALUES ('A', 'Cashier', 'CONCESSIONS', '2026-01-05', 1, 'now')", /full_name/, 'short name');
  await fails("INSERT INTO employees (full_name, position, department, hire_date, created_by, created_at) VALUES ('Valid', 'Cashier', 'KITCHEN', '2026-01-05', 1, 'now')", /department/);
  await fails("INSERT INTO employees (full_name, position, department, hire_date, created_by, created_at, status) VALUES ('Valid', 'Cashier', 'CONCESSIONS', '2026-01-05', 1, 'now', 'ENDED')", /check|ACTIVE/, 'an employee cannot be inserted ended');
  const e1 = await emp('Chan Dara', till);
  await fails(`INSERT INTO employees (full_name, position, department, hire_date, created_by, created_at, user_id) VALUES ('Second', 'Cashier', 'CONCESSIONS', '2026-01-05', ${hr1}, 'now', ${till})`, /employees_user_id_key|unique/i, 'one account, one employee');
  await fails(`INSERT INTO employees (full_name, position, department, hire_date, created_by, created_at, user_id) VALUES ('Cust', 'Cashier', 'CONCESSIONS', '2026-01-05', ${hr1}, 'now', ${cust})`, /customer account cannot be linked/);
  const e2 = await emp('Sok Visal');
  await fails(`UPDATE employees SET user_id = ${cust} WHERE employee_id = ${e2}`, /customer account cannot be linked/);
  await pg.exec(`UPDATE employees SET user_id = ${boss} WHERE employee_id = ${e2}`);
  await pg.exec(`UPDATE employees SET user_id = NULL WHERE employee_id = ${e2}`);
  await fails(`UPDATE employees SET hire_date = '2026-01-06' WHERE employee_id = ${e2}`, /hire date does not change/);
  await fails(`DELETE FROM employees WHERE employee_id = ${e2}`, /never deleted/);

  // assignments: one open, no overlap, history frozen
  await asg(e1, 1, '2026-01-05');
  await fails(`INSERT INTO employee_assignments (employee_id, cinema_id, start_date, reason, created_by, created_at) VALUES (${e1}, 2, '2026-02-01', 'Second open', ${hr1}, 'now')`, /overlaps/);
  await pg.exec(`UPDATE employee_assignments SET end_date = '2026-03-09', closed_by = ${hr1}, closed_at = 'now' WHERE employee_id = ${e1}`);
  await fails(`INSERT INTO employee_assignments (employee_id, cinema_id, start_date, reason, created_by, created_at) VALUES (${e1}, 2, '2026-03-05', 'Overlaps the closed one', ${hr1}, 'now')`, /overlaps/);
  await asg(e1, 2, '2026-03-10');
  const open = (await pg.query(`SELECT assignment_id FROM employee_assignments WHERE employee_id = ${e1} AND end_date IS NULL`)).rows;
  assert.strictEqual(open.length, 1);
  assert.ok((await one("SELECT indexdef FROM pg_indexes WHERE indexname = 'one_open_assignment'")).indexdef.includes('voided_at IS NULL'), 'the unique open index ignores voided rows');
  await fails(`UPDATE employee_assignments SET cinema_id = 1 WHERE assignment_id = ${open[0].assignment_id}`, /never rewritten/);
  await fails(`UPDATE employee_assignments SET end_date = '2026-03-09', closed_by = 1, closed_at = 'x' WHERE employee_id = ${e1} AND end_date IS NOT NULL`, /never changes again/);
  await fails(`UPDATE employee_assignments SET end_date = '2026-03-12' WHERE assignment_id = ${open[0].assignment_id}`, /check|closed_at/i, 'closing needs closed_by and closed_at');
  await fails('DELETE FROM employee_assignments', /never deleted/);
  await fails(`UPDATE employee_assignments SET end_date = '2026-03-01', closed_by = 1, closed_at = 'x' WHERE assignment_id = ${open[0].assignment_id}`, /check/i, 'ends before it starts');

  // same-day correction: void the open row, insert the replacement with the same start date
  await pg.exec(`UPDATE employee_assignments SET voided_by = ${hr1}, voided_at = 'now', void_reason = 'Entered the wrong branch' WHERE assignment_id = ${open[0].assignment_id}`);
  await fails(`UPDATE employee_assignments SET voided_by = ${hr1}, voided_at = 'now', void_reason = 'Voiding twice is refused' WHERE assignment_id = ${open[0].assignment_id}`, /never changes again/);
  await fails(`UPDATE employee_assignments SET voided_by = ${hr1}, voided_at = 'now', void_reason = 'short' WHERE employee_id = ${e1} AND end_date IS NOT NULL`, /void_reason|never changes/);
  await pg.exec(`INSERT INTO employee_assignments (employee_id, cinema_id, start_date, reason, created_by, created_at, corrects_assignment_id) VALUES (${e1}, 1, '2026-03-10', 'Correction: it is Aeon', ${hr1}, 'now', ${open[0].assignment_id})`);
  assert.strictEqual((await one(`SELECT COUNT(*)::int AS n FROM employee_assignments WHERE employee_id = ${e1} AND end_date IS NULL AND voided_at IS NULL`)).n, 1);
  assert.strictEqual((await one(`SELECT COUNT(*)::int AS n FROM employee_assignments WHERE employee_id = ${e1}`)).n, 3, 'nothing deleted');
  const other = await emp('Another');
  await asg(other, 1, '2026-01-05');
  await fails(`INSERT INTO employee_assignments (employee_id, cinema_id, start_date, reason, created_by, created_at, corrects_assignment_id) VALUES (${other}, 2, '2999-01-01', 'Bad correction', ${hr1}, 'now', ${open[0].assignment_id})`, /overlaps|replaces a voided/);

  // ending: the assignment closes first, then the employment; ended is final and takes no new assignment
  await fails(`UPDATE employees SET status = 'ENDED', end_date = '2026-06-01' WHERE employee_id = ${e1}`, /assignment is open/);
  await pg.exec(`UPDATE employee_assignments SET end_date = '2026-06-01', closed_by = ${hr1}, closed_at = 'now' WHERE employee_id = ${e1} AND end_date IS NULL AND voided_at IS NULL`);
  await pg.exec(`UPDATE employees SET status = 'ENDED', end_date = '2026-06-01' WHERE employee_id = ${e1}`);
  await fails(`UPDATE employees SET status = 'ACTIVE', end_date = NULL WHERE employee_id = ${e1}`, /final/);
  await fails(`INSERT INTO employee_assignments (employee_id, cinema_id, start_date, reason, created_by, created_at) VALUES (${e1}, 1, '2026-07-01', 'Rehire', ${hr1}, 'now')`, /ended employee/);
  await fails(`UPDATE employees SET status = 'ENDED' WHERE employee_id = ${other}`, /check|end_date|assignment is open/i, 'ended needs an end date and no open assignment');

  // rollback: refuses while HR data or HR accounts exist; works on an empty install and restores the 5-role check
  await fails(sql('hr_phase1.rollback.postgres.sql'), /Employees or assignments exist/);
  await pg.exec('ALTER TABLE employee_assignments DISABLE TRIGGER ALL; ALTER TABLE employees DISABLE TRIGGER ALL; DELETE FROM employee_assignments; DELETE FROM employees; ALTER TABLE employees ENABLE TRIGGER ALL; ALTER TABLE employee_assignments ENABLE TRIGGER ALL;');
  await fails(sql('hr_phase1.rollback.postgres.sql'), /HR accounts exist/);
  await pg.exec("DELETE FROM users WHERE role = 'HR'");
  await pg.exec(sql('hr_phase1.rollback.postgres.sql'));
  assert.deepStrictEqual((await pg.query("SELECT to_regclass('employees') AS a, to_regclass('employee_assignments') AS b")).rows[0], { a: null, b: null });
  await fails("INSERT INTO users (username, role) VALUES ('hr3','HR')", /users_role_check/, 'the HR role is gone again');
  assert.strictEqual((await one("SELECT COUNT(*)::int AS n FROM pg_constraint WHERE conname = 'users_hr_scope_check'")).n, 0);
  await pg.exec(sql('hr_phase1.postgres.sql')); // and it can be applied again
});
