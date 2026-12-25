// sql/hr_phase4b.postgres.sql and its rollback on a real Postgres engine (PGlite, in memory), on top of the HR-1 to HR-4a migrations. No network, never Neon.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const schema = require('./scanSchema');
const ROOT = path.join(__dirname, '..', '..');
const sql = (f) => fs.readFileSync(path.join(ROOT, 'sql', f), 'utf8');
const MINE = "(proname LIKE 'card\\_scan%')", MINE_TRG = "(tgname LIKE 'card\\_scan%')";

test('the committed HR-4b SQL files are exactly what hr/scanSchema.js generates (no drift)', () => {
  assert.strictEqual(sql('hr_phase4b.postgres.sql'), schema.postgresSql());
  assert.strictEqual(sql('hr_phase4b.rollback.postgres.sql'), schema.rollbackSql());
});

test('HR-4b migration on Postgres: adds only card_scans, touches nothing else, is idempotent, binds a recording to its preview, is append-only, rolls back only when empty', { timeout: 240000 }, async () => {
  const { PGlite } = await import('@electric-sql/pglite');
  const pg = new PGlite();
  await pg.exec(`
    CREATE TABLE cinemas (cinema_id SERIAL PRIMARY KEY, name TEXT); INSERT INTO cinemas (name) VALUES ('Aeon'),('Chip');
    CREATE TABLE users (user_id SERIAL PRIMARY KEY, username TEXT NOT NULL UNIQUE, role TEXT DEFAULT 'CUSTOMER', cinema_id INTEGER REFERENCES cinemas(cinema_id), status TEXT NOT NULL DEFAULT 'ACTIVE');
    ALTER TABLE users ADD CONSTRAINT users_role_check CHECK (role IN ('CUSTOMER','MANAGER','TICKET_STAFF','POS_STAFF','SUPERADMIN'));
    INSERT INTO users (user_id, username, role) VALUES (1, 'boss', 'SUPERADMIN'), (2, 'mgr', 'SUPERADMIN');
  `);
  for (const f of ['hr_phase1.postgres.sql', 'hr_phase2.postgres.sql', 'hr_phase3.postgres.sql', 'hr_phase4a.postgres.sql']) await pg.exec(sql(f));
  const one = async (q) => (await pg.query(q)).rows[0];
  const fails = async (q, re, label) => {
    let msg = null;
    try { await pg.exec(q); } catch (e) { msg = e.message; await pg.exec('ROLLBACK').catch(() => {}); }
    assert.ok(msg && re.test(msg), `${label || q.slice(0, 100)} -> ${msg}`);
  };
  const e1 = (await one("INSERT INTO employees (full_name, position, department, hire_date, created_by, created_at) VALUES ('Chan Dara','Usher','FRONT_OF_HOUSE','2026-01-05',1,'now') RETURNING employee_id")).employee_id;
  await pg.exec(`INSERT INTO employee_assignments (employee_id, cinema_id, start_date, reason, created_by, created_at) VALUES (${e1}, 1, '2026-01-05', 'Hired', 1, 'now')`);
  const shiftId = (await one(`INSERT INTO shifts (employee_id, cinema_id, kind, shift_date, start_time, end_date, end_time, created_by, created_at) VALUES (${e1}, 1, 'WORK', '2027-03-01', '09:00', '2027-03-01', '17:00', 1, 'now') RETURNING shift_id`)).shift_id;
  const cardId = (await one(`INSERT INTO employee_cards (employee_id, token_hash, pepper_id, issued_by, issued_at) VALUES (${e1}, '${'a'.repeat(64)}', 'p1', 1, 'now') RETURNING card_id`)).card_id;
  const attId = (await one(`INSERT INTO attendance (shift_id, employee_id, cinema_id, clock_in_at, in_by, created_by, created_at) VALUES (${shiftId}, ${e1}, 1, '2027-03-01T09:00', 1, 1, 'now') RETURNING attendance_id`)).attendance_id;

  const snapshot = async () => JSON.stringify({
    tables: (await pg.query("SELECT table_name, (SELECT string_agg(column_name || ':' || data_type, ',' ORDER BY ordinal_position) FROM information_schema.columns c WHERE c.table_name = t.table_name) cols FROM information_schema.tables t WHERE table_schema = 'public' AND table_name <> 'card_scans' ORDER BY 1")).rows,
    rows: (await pg.query('SELECT (SELECT count(*) FROM employees) e, (SELECT count(*) FROM shifts) s, (SELECT count(*) FROM attendance) att, (SELECT count(*) FROM employee_cards) c, (SELECT count(*) FROM users) u')).rows,
    constraints: (await pg.query("SELECT conrelid::regclass::text t, conname, pg_get_constraintdef(oid) d FROM pg_constraint WHERE conrelid::regclass::text <> 'card_scans' ORDER BY 1, 2")).rows,
    functions: (await pg.query(`SELECT proname, md5(prosrc) FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND NOT ${MINE} ORDER BY 1`)).rows,
    triggers: (await pg.query(`SELECT tgname FROM pg_trigger WHERE NOT tgisinternal AND NOT ${MINE_TRG} ORDER BY 1`)).rows,
  });
  const before = await snapshot();
  await pg.exec(sql('hr_phase4b.postgres.sql'));
  await pg.exec(sql('hr_phase4b.postgres.sql')); // safe to re-run
  assert.strictEqual(await snapshot(), before, 'every existing table, column, constraint, function, trigger and row is exactly as before');
  assert.strictEqual((await one("SELECT count(*)::int n FROM pg_indexes WHERE tablename = 'card_scans'")).n, 5, 'primary key, ticket hash, ticket used once, by user, by card');
  assert.strictEqual((await one("SELECT count(*)::int n FROM information_schema.columns WHERE table_name = 'card_scans' AND column_name IN ('token', 'qr', 'token_hash', 'photo', 'image', 'video', 'ip')")).n, 0, 'no column could hold a token, a hash, a picture or footage');

  const T = '2027-03-01T08:30:00.000Z', EXP = '2027-03-01T08:31:00.000Z';
  const pv = (extra = '') => `INSERT INTO card_scans (kind, result, scanned_by, cinema_id, card_id, employee_id, shift_id, action, ticket_hash, session_ref, expires_at, created_at${extra ? ', ' + extra.split('|')[0] : ''}) VALUES ('PREVIEW','PREVIEW_ALLOWED', 2, 1, ${cardId}, ${e1}, ${shiftId}, 'IN', '${'b'.repeat(64)}', '${'c'.repeat(64)}', '${EXP}', '${T}'${extra ? ', ' + extra.split('|')[1] : ''}) RETURNING scan_id`;
  const previewId = (await one(pv())).scan_id;
  const rec = (over = {}) => { const f = { kind: "'CONFIRM'", result: "'RECORDED_IN'", scanned_by: 2, cinema_id: 1, card_id: cardId, employee_id: e1, shift_id: shiftId, action: "'IN'", attendance_id: attId, session_ref: `'${'c'.repeat(64)}'`, ticket_ref: previewId, created_at: "'2027-03-01T08:30:30.000Z'", ...over }; return `INSERT INTO card_scans (${Object.keys(f).join(',')}) VALUES (${Object.values(f).join(',')})`; };
  // structure
  await fails(pv().replace("'PREVIEW_ALLOWED'", "'NO_ACTION'"), /check constraint/, 'a ticket on a non-preview row');
  await fails(rec({ ticket_ref: 'NULL' }), /check constraint|must match/, 'a recording without its preview');
  await fails(rec({ result: "'RECORDED_OUT'" }), /check constraint/, 'RECORDED_OUT with action IN');
  await fails(rec({ session_ref: "'short'" }), /check constraint|must match/, 'a session reference is a 64-character hash');
  await fails(`INSERT INTO card_scans (kind, result, scanned_by, cinema_id, created_at, reason) VALUES ('PREVIEW','NO_ACTION',2,1,'now','${'x'.repeat(41)}')`, /check constraint/, 'a reason is a short code');
  // the binding, in the database
  await fails(rec({ session_ref: `'${'d'.repeat(64)}'` }), /must match its preview/, 'another session');
  await fails(rec({ cinema_id: 2 }), /must match its preview/, 'another branch');
  await fails(rec({ scanned_by: 1 }), /must match its preview/, 'another scanner');
  await fails(rec({ action: "'OUT'", result: "'RECORDED_OUT'" }), /must match its preview/, 'another action');
  await fails(rec({ created_at: "'2027-03-01T08:31:00.001Z'" }), /must match its preview/, 'after the 60 seconds');
  await pg.exec(rec());
  await fails(rec(), /duplicate key|ux_scan_ticket_used/, 'the ticket is usable once');
  await pg.exec(rec({ result: "'CONFIRM_REFUSED'", attendance_id: 'NULL', action: "'IN'" }).replace("'CONFIRM_REFUSED'", "'CONFIRM_REFUSED'")); // a refusal may repeat: it does not consume
  // append-only
  await fails('UPDATE card_scans SET reason = \'x\' WHERE scan_id = 1', /append-only/);
  await fails('DELETE FROM card_scans', /append-only/);
  // the existing guards still work next to it
  await fails(`DELETE FROM attendance WHERE attendance_id = ${attId}`, /./, 'attendance is still never deleted');
  await fails(`UPDATE employee_cards SET token_hash = '${'z'.repeat(64)}' WHERE card_id = ${cardId}`, /never rewritten/, 'a card is still never rewritten');
  // rollback: refuses with rows, clean when empty
  await fails(sql('hr_phase4b.rollback.postgres.sql'), /Scan records exist/, 'rollback with scan rows');
  assert.strictEqual((await one("SELECT count(*)::int n FROM information_schema.tables WHERE table_name = 'card_scans'")).n, 1, 'still there');
  const { PGlite: P2 } = await import('@electric-sql/pglite'); void P2;
  await pg.exec('ALTER TABLE card_scans DISABLE TRIGGER card_scan_guard_trg; TRUNCATE card_scans CASCADE; ALTER TABLE card_scans ENABLE TRIGGER card_scan_guard_trg;'); // test-only: empty the log to prove the clean rollback
  await pg.exec(sql('hr_phase4b.rollback.postgres.sql'));
  assert.strictEqual(await snapshot(), before.replace(/"table_name":"card_scans"[^}]*},?/, ''), 'after the rollback everything else is as before');
  assert.strictEqual((await one("SELECT count(*)::int n FROM information_schema.tables WHERE table_name = 'card_scans'")).n, 0);
  assert.strictEqual((await one(`SELECT count(*)::int n FROM pg_proc WHERE ${MINE}`)).n, 0);
  await pg.exec(sql('hr_phase4b.postgres.sql')); // and it can be applied again
});
