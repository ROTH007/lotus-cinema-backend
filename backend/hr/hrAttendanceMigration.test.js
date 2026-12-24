// sql/hr_phase3.postgres.sql and its rollback on a real Postgres engine (PGlite, in memory), on top of the HR-1 and HR-2 migrations. No network, never Neon.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const schema = require('./attendanceSchema');
const ROOT = path.join(__dirname, '..', '..');
const sql = (f) => fs.readFileSync(path.join(ROOT, 'sql', f), 'utf8');

test('the committed HR-3 SQL files are exactly what hr/attendanceSchema.js generates (no drift)', () => {
  assert.strictEqual(sql('hr_phase3.postgres.sql'), schema.postgresSql());
  assert.strictEqual(sql('hr_phase3.rollback.postgres.sql'), schema.rollbackSql());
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
  await pg.exec(sql('hr_phase2.postgres.sql'));
  return pg;
}

test('HR-3 migration on Postgres: adds only the attendance table, touches nothing else, is idempotent, enforces the rules, rolls back only when empty', { timeout: 240000 }, async () => {
  const pg = await base();
  const one = async (q, p) => (await pg.query(q, p)).rows[0];
  const fails = async (q, re, label) => {
    let msg = null;
    try { await pg.exec(q); } catch (e) { msg = e.message; await pg.exec('ROLLBACK').catch(() => {}); }
    assert.ok(msg && re.test(msg), `${label || q.slice(0, 100)} -> ${msg}`);
  };
  const emp = async (name) => (await one(`INSERT INTO employees (full_name, position, department, hire_date, created_by, created_at) VALUES ('${name}', 'Usher', 'FRONT_OF_HOUSE', '2026-01-05', 1, 'now') RETURNING employee_id`)).employee_id;
  const asg = (e, cinema) => pg.exec(`INSERT INTO employee_assignments (employee_id, cinema_id, start_date, reason, created_by, created_at) VALUES (${e}, ${cinema}, '2026-01-05', 'Hired', 1, 'now')`);
  const shift = async (e, date, st, endD, et, cinema = 1, kind = 'WORK') => (await one(`INSERT INTO shifts (employee_id, cinema_id, kind, shift_date, start_time, end_date, end_time, created_by, created_at) VALUES (${e}, ${cinema}, '${kind}', '${date}', '${st}', '${endD}', '${et}', 1, 'now') RETURNING shift_id`)).shift_id;
  const e1 = await emp('Chan Dara'), e2 = await emp('Sok Visal'); await asg(e1, 1); await asg(e2, 1);
  const A = await shift(e1, '2026-12-28', '09:00', '2026-12-28', '17:00'), B = await shift(e1, '2026-12-28', '17:00', '2026-12-28', '23:00'), N = await shift(e1, '2026-12-29', '22:00', '2026-12-30', '06:00');
  const O = await shift(e1, '2026-12-31', '00:00', '2027-01-01', '00:00', 1, 'OFF'), X = await shift(e2, '2026-12-28', '09:00', '2026-12-28', '17:00');
  const snapshot = async () => JSON.stringify({
    tables: (await pg.query("SELECT table_name, (SELECT string_agg(column_name || ':' || data_type, ',' ORDER BY ordinal_position) FROM information_schema.columns c WHERE c.table_name = t.table_name) cols FROM information_schema.tables t WHERE table_schema = 'public' AND table_name <> 'attendance' ORDER BY 1")).rows,
    rows: (await pg.query('SELECT (SELECT count(*) FROM employees) e, (SELECT count(*) FROM employee_assignments) a, (SELECT count(*) FROM shifts) s, (SELECT count(*) FROM users) u')).rows,
    constraints: (await pg.query("SELECT conrelid::regclass::text t, conname, pg_get_constraintdef(oid) d FROM pg_constraint WHERE conrelid::regclass::text <> 'attendance' ORDER BY 1, 2")).rows,
    functions: (await pg.query("SELECT proname, md5(prosrc) FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname NOT LIKE 'attendance\\_%' ORDER BY 1")).rows,
    triggers: (await pg.query("SELECT tgname FROM pg_trigger WHERE NOT tgisinternal AND tgname NOT LIKE 'attendance\\_%' ORDER BY 1")).rows,
  });
  const before = await snapshot();
  await pg.exec(sql('hr_phase3.postgres.sql'));
  await pg.exec(sql('hr_phase3.postgres.sql')); // safe to re-run
  assert.strictEqual(await snapshot(), before, 'every existing table, column, constraint, function, trigger and row is exactly as before');
  assert.strictEqual((await one("SELECT count(*)::int n FROM information_schema.tables WHERE table_name = 'attendance'")).n, 1);
  assert.strictEqual((await one("SELECT count(*)::int n FROM pg_indexes WHERE tablename = 'attendance'")).n, 5, 'primary key + 4 indexes');
  assert.ok(/pg_advisory_xact_lock\(7001, NEW\.employee_id\)/.test((await one("SELECT prosrc FROM pg_proc WHERE proname = 'attendance_guard'")).prosrc), 'the same per-person advisory lock as shifts_guard');

  const ins = (shift, e, i, o, extra = '', cols = '') => `INSERT INTO attendance (shift_id, employee_id, cinema_id, clock_in_at, clock_out_at, created_by, created_at${cols}) VALUES (${shift}, ${e}, 1, ${i ? `'${i}'` : 'NULL'}, ${o ? `'${o}'` : 'NULL'}, 1, 'now'${extra})`;
  // structure
  await fails(ins(A, e1, '2026-12-28 09:00', null), /check|constraint/i, 'a stamp without the T');
  await fails(ins(A, e1, '2026-12-28T25:00', null), /check|constraint/i, 'not a time');
  await fails(ins(A, e1, '2026-12-28T09:00', '2026-12-28T09:00'), /check|constraint/i, 'out equal to in');
  await fails(ins(A, e1, null, '2026-12-28T17:00'), /check|constraint/i, 'out without in');
  await fails(ins(A, e1, null, null), /check|constraint/i, 'neither times nor an excuse');
  await fails(ins(A, e1, null, null, ", 'EXCUSED'", ', mark'), /check|constraint/i, 'an excuse needs its reason');
  await fails(ins(A, e1, '2026-12-28T09:00', null, ", 'EXCUSED', 'sick day'", ', mark, excuse_reason'), /check|constraint/i, 'an excuse has no times');
  await fails(ins(A, e1, null, null, ", 'EXCUSED', 'no'", ', mark, excuse_reason'), /check|constraint/i, 'a reason of 3+ characters');
  await fails(ins(A, e1, '2026-12-28T09:00', null, ", 'VOIDED'", ', status'), /entered active|check|constraint/i, 'a record cannot be inserted voided');
  await fails(ins(A, e2, '2026-12-28T09:00', null), /planned work shift of the same employee/, 'another employee\'s shift');
  await fails(ins(O, e1, '2026-12-31T10:00', null), /planned work shift/, 'a day off');
  await fails(ins(99999, e1, '2026-12-28T09:00', null), /planned work shift|foreign key/i, 'no shift');
  // a normal day, back-to-back, a night shift across midnight and across the New Year boundary
  await pg.exec(ins(A, e1, '2026-12-28T09:05', '2026-12-28T17:00'));
  await fails(ins(B, e1, '2026-12-28T16:59', null), /overlaps|still open/, 'one minute of overlap');
  await pg.exec(ins(B, e1, '2026-12-28T17:00', null)); // back to back, left open
  await fails(ins(N, e1, '2026-12-29T22:00', null), /still open/, 'an open record blocks the next one');
  await pg.exec("UPDATE attendance SET clock_out_at = '2026-12-28T22:30', version = version + 1 WHERE shift_id = " + B); // the first clock-out is a plain update
  await pg.exec(ins(N, e1, '2026-12-29T22:00', '2026-12-30T06:00'));
  // versions, corrections, void, delete
  const id = (s) => `(SELECT attendance_id FROM attendance WHERE shift_id = ${s} AND status = 'ACTIVE')`;
  await fails(`UPDATE attendance SET clock_in_at = '2026-12-28T09:10' WHERE shift_id = ${A}`, /version/, 'every change raises the version');
  await fails(`UPDATE attendance SET clock_in_at = '2026-12-28T09:10', version = version + 1 WHERE shift_id = ${A}`, /correction with a reason/, 'times change only through a correction');
  await pg.exec(`UPDATE attendance SET clock_in_at = '2026-12-28T09:10', version = version + 1, corrected_by = 1, corrected_at = 'now', correction_reason = 'Door log says 09:10' WHERE shift_id = ${A}`);
  await fails(`UPDATE attendance SET clock_in_at = '2026-12-28T09:12', version = version + 1, corrected_by = 1, corrected_at = 'later-2', correction_reason = 'short' WHERE shift_id = ${A}`, /check|constraint/i, 'a correction needs a reason of 10+ characters');
  await fails(`UPDATE attendance SET clock_out_at = '2026-12-28T17:30', version = version + 1, corrected_by = 1, corrected_at = 'later-3', correction_reason = 'Door log says 17:30' WHERE shift_id = ${A}`, /still open|overlaps/, 'a correction cannot run into the next record');
  await fails(`UPDATE attendance SET shift_id = ${X}, version = version + 1 WHERE shift_id = ${A}`, /never rewritten/, 'a record never moves to another shift');
  await fails(`DELETE FROM attendance WHERE shift_id = ${A}`, /never deleted/);
  await fails(`UPDATE attendance SET status = 'VOIDED', clock_in_at = '2026-12-28T10:00', voided_by = 1, voided_at = 'now', void_reason = 'Wrong person recorded', version = version + 1 WHERE shift_id = ${A}`, /voiding does not change/, 'a void keeps the times');
  await pg.exec(`UPDATE attendance SET status = 'VOIDED', voided_by = 1, voided_at = 'now', void_reason = 'Wrong person recorded', version = version + 1 WHERE shift_id = ${A}`);
  await fails(`UPDATE attendance SET note = 'x', version = version + 1 WHERE status = 'VOIDED' AND shift_id = ${A}`, /voided record never changes/, 'a void is final');
  await pg.exec(ins(A, e1, '2026-12-28T09:30', '2026-12-28T16:30')); // the shift can be recorded again
  assert.strictEqual((await one(`SELECT count(*)::int n FROM attendance WHERE shift_id = ${A}`)).n, 2);
  // an excuse is voided, not edited
  await pg.exec(ins(X, e2, null, null, ", 'EXCUSED', 'Sick, doctor note'", ', mark, excuse_reason'));
  await fails(`UPDATE attendance SET excuse_reason = 'Other reason', version = version + 1 WHERE shift_id = ${X}`, /voided, not edited/);
  void id;

  // the two floors on the existing tables: a shift with a check-in is not cancelled, a person still checked in is not ended
  assert.deepStrictEqual((await pg.query("SELECT tgname FROM pg_trigger WHERE NOT tgisinternal AND tgname LIKE 'attendance\\_%' ORDER BY 1")).rows.map((r) => r.tgname), ['attendance_employee_guard_trg', 'attendance_guard_trg', 'attendance_shift_guard_trg']);
  const cancel = (s) => `UPDATE shifts SET status = 'CANCELLED', cancelled_by = 1, cancelled_at = 'now', cancel_reason = 'Plan changed' WHERE shift_id = ${s}`;
  await fails(cancel(A), /recorded check-in cannot be cancelled/, 'cancel a shift that has a check-in (record A is checked in and out)');
  await fails(cancel(N), /recorded check-in cannot be cancelled/, 'cancel the finished night shift');
  await pg.exec(cancel(X)); // an excused shift has no check-in: it can be cancelled
  await pg.exec(`UPDATE attendance SET status = 'VOIDED', voided_by = 1, voided_at = 'now', void_reason = 'Recorded by mistake', version = version + 1 WHERE shift_id = ${A} AND status = 'ACTIVE'`);
  await pg.exec(cancel(A)); // voided: no live check-in left
  const e3 = await emp('Kim Sreyneang'); await asg(e3, 1);
  const N3 = await shift(e3, '2026-12-29', '22:00', '2026-12-30', '06:00');
  await pg.exec(ins(N3, e3, '2026-12-29T22:05', null)); // night shift running
  await pg.exec("UPDATE employee_assignments SET end_date = '2026-12-29', closed_by = 1, closed_at = 'now' WHERE employee_id = " + e3); // transfer: close the old branch...
  await pg.exec(`INSERT INTO employee_assignments (employee_id, cinema_id, start_date, reason, created_by, created_at) VALUES (${e3}, 2, '2026-12-30', 'Transfer', 1, 'now')`); // ...open the new one: allowed with an open record
  await pg.exec("UPDATE employee_assignments SET end_date = '2026-12-30', closed_by = 1, closed_at = 'now' WHERE employee_id = " + e3 + ' AND end_date IS NULL');
  const end = (e) => `UPDATE employees SET status = 'ENDED', end_date = '2026-12-30', updated_by = 1, updated_at = 'now' WHERE employee_id = ${e}`;
  await fails(end(e3), /still checked in/, 'end the employment while clocked in');
  await pg.exec(`UPDATE attendance SET clock_out_at = '2026-12-30T06:10', version = version + 1 WHERE shift_id = ${N3}`); // overnight check-out after the transfer
  await pg.exec(end(e3)); // checked out: employment can end
  await pg.exec(`UPDATE attendance SET clock_out_at = '2026-12-30T06:20', version = version + 1, corrected_by = 1, corrected_at = 'later-4', correction_reason = 'Door log says 06:20' WHERE shift_id = ${N3}`); // audited correction for an ended employee
  assert.strictEqual((await one(`SELECT clock_out_at FROM attendance WHERE shift_id = ${N3}`)).clock_out_at, '2026-12-30T06:20');

  // rollback: refuses while rows exist, leaves HR-1 and HR-2 alone
  await fails(sql('hr_phase3.rollback.postgres.sql'), /Attendance records exist/);
  assert.strictEqual((await one("SELECT count(*)::int n FROM information_schema.tables WHERE table_name = 'attendance'")).n, 1, 'still there');
  await pg.close();
});

test('HR-3 rollback on an empty table drops only the attendance objects, and the migration can be applied again', { timeout: 120000 }, async () => {
  const pg = await base();
  await pg.exec(sql('hr_phase3.postgres.sql'));
  const rest = async () => JSON.stringify((await pg.query("SELECT proname FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname NOT LIKE 'attendance\\_%' ORDER BY 1")).rows) + JSON.stringify((await pg.query("SELECT tgname FROM pg_trigger WHERE NOT tgisinternal AND tgname NOT LIKE 'attendance\\_%' ORDER BY 1")).rows) + JSON.stringify((await pg.query("SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_name <> 'attendance' ORDER BY 1")).rows);
  const before = await rest();
  await pg.exec(sql('hr_phase3.rollback.postgres.sql'));
  assert.strictEqual((await pg.query("SELECT count(*)::int n FROM information_schema.tables WHERE table_name = 'attendance'")).rows[0].n, 0);
  assert.strictEqual((await pg.query("SELECT (SELECT count(*) FROM pg_proc WHERE proname LIKE 'attendance\\_%') + (SELECT count(*) FROM pg_trigger WHERE tgname LIKE 'attendance\\_%') AS n")).rows[0].n, 0, 'no attendance function or trigger is left, on shifts and employees too');
  assert.strictEqual(await rest(), before, 'HR-1 and HR-2 objects untouched');
  await pg.exec(sql('hr_phase3.postgres.sql'));
  assert.strictEqual((await pg.query("SELECT count(*)::int n FROM information_schema.tables WHERE table_name = 'attendance'")).rows[0].n, 1);
  await pg.close();
});
