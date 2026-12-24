// sql/hr_phase2.postgres.sql and its rollback on a real Postgres engine (PGlite, in memory), on top of the HR-1 migration. No network, never Neon.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const schema = require('./shiftSchema');
const ROOT = path.join(__dirname, '..', '..');
const sql = (f) => fs.readFileSync(path.join(ROOT, 'sql', f), 'utf8');

test('the committed HR-2 SQL files are exactly what hr/shiftSchema.js generates (no drift)', () => {
  assert.strictEqual(sql('hr_phase2.postgres.sql'), schema.postgresSql());
  assert.strictEqual(sql('hr_phase2.rollback.postgres.sql'), schema.rollbackSql());
});

async function base() {
  const { PGlite } = await import('@electric-sql/pglite');
  const pg = new PGlite();
  await pg.exec(`
    CREATE TABLE cinemas (cinema_id SERIAL PRIMARY KEY, name TEXT); INSERT INTO cinemas (name) VALUES ('Aeon'),('Chip');
    CREATE TABLE users (user_id SERIAL PRIMARY KEY, username TEXT NOT NULL UNIQUE, role TEXT DEFAULT 'CUSTOMER', cinema_id INTEGER REFERENCES cinemas(cinema_id), status TEXT NOT NULL DEFAULT 'ACTIVE');
    ALTER TABLE users ADD CONSTRAINT users_role_check CHECK (role IN ('CUSTOMER','MANAGER','TICKET_STAFF','POS_STAFF','SUPERADMIN'));
    INSERT INTO users (user_id, username, role) VALUES (1, 'boss', 'SUPERADMIN');
  `);
  await pg.exec(sql('hr_phase1.postgres.sql'));
  return pg;
}

test('HR-2 migration on Postgres: adds only the shifts table, touches nothing else, is idempotent, enforces the rules, rolls back only when empty', { timeout: 240000 }, async () => {
  const pg = await base();
  const one = async (q, p) => (await pg.query(q, p)).rows[0];
  const fails = async (q, re, label) => {
    let msg = null;
    try { await pg.exec(q); } catch (e) { msg = e.message; await pg.exec('ROLLBACK').catch(() => {}); }
    assert.ok(msg && re.test(msg), `${label || q.slice(0, 90)} -> ${msg}`);
  };
  const emp = async (name, hire = '2026-01-05') => (await one(`INSERT INTO employees (full_name, position, department, hire_date, created_by, created_at) VALUES ('${name}', 'Usher', 'FRONT_OF_HOUSE', '${hire}', 1, 'now') RETURNING employee_id`)).employee_id;
  const asg = (e, cinema, start, end) => pg.exec(`INSERT INTO employee_assignments (employee_id, cinema_id, start_date, reason, created_by, created_at) VALUES (${e}, ${cinema}, '${start}', 'Hired', 1, 'now')${end ? `; UPDATE employee_assignments SET end_date = '${end}', closed_by = 1, closed_at = 'now' WHERE employee_id = ${e} AND end_date IS NULL` : ''}`);
  const e1 = await emp('Chan Dara'); await asg(e1, 1, '2026-01-05');
  const snapshot = async () => JSON.stringify({
    tables: (await pg.query("SELECT table_name, (SELECT string_agg(column_name || ':' || data_type, ',' ORDER BY ordinal_position) FROM information_schema.columns c WHERE c.table_name = t.table_name) cols FROM information_schema.tables t WHERE table_schema = 'public' AND table_name <> 'shifts' ORDER BY 1")).rows,
    rows: (await pg.query('SELECT (SELECT count(*) FROM employees) e, (SELECT count(*) FROM employee_assignments) a, (SELECT count(*) FROM users) u')).rows,
    constraints: (await pg.query("SELECT conrelid::regclass::text t, conname, pg_get_constraintdef(oid) d FROM pg_constraint WHERE conrelid::regclass::text <> 'shifts' ORDER BY 1, 2")).rows,
    functions: (await pg.query("SELECT proname, md5(prosrc) FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname <> 'shifts_guard' ORDER BY 1")).rows,
  });
  const before = await snapshot();
  await pg.exec(sql('hr_phase2.postgres.sql'));
  await pg.exec(sql('hr_phase2.postgres.sql')); // safe to re-run
  assert.strictEqual(await snapshot(), before, 'every existing table, column, constraint, function and row is exactly as before');
  assert.strictEqual((await one("SELECT count(*)::int n FROM information_schema.tables WHERE table_name = 'shifts'")).n, 1);
  assert.ok(/pg_advisory_xact_lock\(7001, NEW\.employee_id\)/.test((await one("SELECT prosrc FROM pg_proc WHERE proname = 'shifts_guard'")).prosrc), 'the per-person advisory lock is in the trigger');

  const ins = (e, cinema, date, st, endD, et, kind = 'WORK', extra = '') => `INSERT INTO shifts (employee_id, cinema_id, kind, shift_date, start_time, end_date, end_time, created_by, created_at${extra ? ', ' + extra.split('=')[0] : ''}) VALUES (${e}, ${cinema}, '${kind}', '${date}', '${st}', '${endD}', '${et}', 1, 'now'${extra ? ', ' + extra.split('=')[1] : ''})`;
  await pg.exec(ins(e1, 1, '2026-12-28', '09:00', '2026-12-28', '17:00'));
  await fails(ins(e1, 1, '2026-12-28', '16:59', '2026-12-28', '20:00'), /overlaps/, 'one minute of overlap');
  await fails(ins(e1, 1, '2026-12-27', '22:00', '2026-12-28', '09:01'), /overlaps/, 'a night shift running into the morning shift');
  await pg.exec(ins(e1, 1, '2026-12-28', '17:00', '2026-12-28', '20:00')); // back to back
  await pg.exec(ins(e1, 1, '2026-12-27', '22:00', '2026-12-28', '09:00')); // a night shift ending exactly when the morning shift starts
  await fails(ins(e1, 1, '2026-12-28', '00:00', '2026-12-29', '00:00', 'OFF'), /overlaps/, 'a day off over existing shifts');
  await pg.exec(ins(e1, 1, '2026-12-29', '00:00', '2026-12-30', '00:00', 'OFF'));
  await fails(ins(e1, 1, '2026-12-28', '22:00', '2026-12-29', '06:00'), /overlaps/, 'a night shift running into a day off');
  await fails(ins(e1, 1, '2026-12-29', '10:00', '2026-12-29', '12:00'), /overlaps/, 'a shift on a day off');
  // structural checks
  await fails(ins(e1, 1, '2026-12-31', '17:00', '2026-12-31', '09:00'), /check|constraint/i, 'end before start on the same day');
  await fails(ins(e1, 1, '2026-12-31', '25:00', '2026-12-31', '26:00'), /check|constraint/i, 'not a time');
  await fails(ins(e1, 1, '2026-12-31', '09:00', '2026-12-31', '17:00', 'OFF'), /check|constraint/i, 'a day off is the whole day');
  await fails(ins(e1, 1, '2026-12-31', '09:00', '2026-12-31', '17:00', 'LEAVE'), /check|constraint/i, 'unknown kind');
  await fails(ins(e1, 2, '2026-12-31', '09:00', '2026-12-31', '17:00'), /not assigned to that branch/, 'another branch');
  await fails(ins(e1, 1, '2025-12-31', '09:00', '2025-12-31', '17:00'), /not yet hired|not assigned/, 'before the hire date');
  await fails(ins(e1, 1, '2026-12-31', '09:00', '2026-12-31', '17:00', 'WORK', "status='CANCELLED'"), /planned/, 'a shift cannot be inserted cancelled');
  // transfer: the assignment history decides which branch a shift may be at
  const e2 = await emp('Sok Visal'); await asg(e2, 1, '2026-01-05', '2026-12-30'); await asg(e2, 2, '2026-12-31');
  await pg.exec(ins(e2, 1, '2026-12-30', '09:00', '2026-12-30', '17:00'));
  await fails(ins(e2, 1, '2026-12-31', '09:00', '2026-12-31', '17:00'), /not assigned to that branch/, 'after the transfer');
  await pg.exec(ins(e2, 2, '2026-12-31', '09:00', '2026-12-31', '17:00'));
  // never deleted, never rewritten, versioned edits, cancel is final and frees the time
  await fails('DELETE FROM shifts WHERE shift_id = 1', /never deleted/);
  await fails('UPDATE shifts SET employee_id = ' + e2 + ' WHERE shift_id = 1', /never rewritten/);
  await fails("UPDATE shifts SET end_time = '16:30' WHERE shift_id = 1", /version/, 'an edit must raise the version');
  await pg.exec("UPDATE shifts SET end_time = '16:30', version = 2 WHERE shift_id = 1");
  await fails("UPDATE shifts SET end_time = '18:00', version = 3 WHERE shift_id = 1", /overlaps/, 'an edit into the next shift');
  await fails("UPDATE shifts SET status = 'CANCELLED', end_time = '16:00' WHERE shift_id = 1", /check|constraint|cancelling does not change/i);
  await pg.exec("UPDATE shifts SET status = 'CANCELLED', cancelled_by = 1, cancelled_at = 'now', cancel_reason = 'Plan changed' WHERE shift_id = 1");
  await fails("UPDATE shifts SET note = 'x' WHERE shift_id = 1", /cancelled shift never changes/);
  await pg.exec(ins(e1, 1, '2026-12-28', '09:00', '2026-12-28', '16:00')); // a cancelled shift no longer blocks
  // an ended employee gets no shift, but an existing one can still be cancelled
  await pg.exec("UPDATE employee_assignments SET end_date = '2026-12-30', closed_by = 1, closed_at = 'now' WHERE employee_id = " + e1 + " AND end_date IS NULL");
  await pg.exec("UPDATE employees SET status = 'ENDED', end_date = '2026-12-30' WHERE employee_id = " + e1);
  await fails(ins(e1, 1, '2027-01-02', '09:00', '2027-01-02', '17:00'), /ended|not assigned/, 'ended person');
  await pg.exec("UPDATE shifts SET status = 'CANCELLED', cancelled_by = 1, cancelled_at = 'now', cancel_reason = 'Employment ended', version = version + 1 WHERE employee_id = " + e1 + " AND status = 'PLANNED'");

  // rollback: refuses while shifts exist, leaves HR-1 alone
  await fails(sql('hr_phase2.rollback.postgres.sql'), /Shifts exist/);
  assert.strictEqual((await one("SELECT count(*)::int n FROM information_schema.tables WHERE table_name = 'shifts'")).n, 1, 'still there');
  await pg.close();
});

test('HR-2 rollback on an empty table drops only the shifts objects, and the migration can be applied again', { timeout: 120000 }, async () => {
  const pg = await base();
  await pg.exec(sql('hr_phase2.postgres.sql'));
  const hr1 = async () => JSON.stringify((await pg.query("SELECT proname FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname <> 'shifts_guard' ORDER BY 1")).rows) + JSON.stringify((await pg.query("SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_name <> 'shifts' ORDER BY 1")).rows);
  const before = await hr1();
  await pg.exec(sql('hr_phase2.rollback.postgres.sql'));
  assert.strictEqual((await pg.query("SELECT count(*)::int n FROM information_schema.tables WHERE table_name = 'shifts'")).rows[0].n, 0);
  assert.strictEqual((await pg.query("SELECT count(*)::int n FROM pg_proc WHERE proname = 'shifts_guard'")).rows[0].n, 0);
  assert.strictEqual(await hr1(), before, 'HR-1 objects untouched');
  await pg.exec(sql('hr_phase2.postgres.sql'));
  assert.strictEqual((await pg.query("SELECT count(*)::int n FROM information_schema.tables WHERE table_name = 'shifts'")).rows[0].n, 1);
  await pg.close();
});
