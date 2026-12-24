// sql/hr_phase4a.postgres.sql and its rollback on a real Postgres engine (PGlite, in memory), on top of the HR-1, HR-2 and HR-3 migrations. No network, never Neon.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const schema = require('./cardSchema');
const ROOT = path.join(__dirname, '..', '..');
const sql = (f) => fs.readFileSync(path.join(ROOT, 'sql', f), 'utf8');
const MINE = "(proname LIKE 'card\\_%' OR proname LIKE 'photo\\_%')", MINE_TRG = "(tgname LIKE 'card\\_%' OR tgname LIKE 'photo\\_%')";

test('the committed HR-4a SQL files are exactly what hr/cardSchema.js generates (no drift)', () => {
  assert.strictEqual(sql('hr_phase4a.postgres.sql'), schema.postgresSql());
  assert.strictEqual(sql('hr_phase4a.rollback.postgres.sql'), schema.rollbackSql());
});

async function base() {
  const { PGlite } = await import('@electric-sql/pglite');
  const pg = new PGlite();
  await pg.exec(`
    CREATE TABLE cinemas (cinema_id SERIAL PRIMARY KEY, name TEXT); INSERT INTO cinemas (name) VALUES ('Aeon'),('Chip');
    CREATE TABLE users (user_id SERIAL PRIMARY KEY, username TEXT NOT NULL UNIQUE, role TEXT DEFAULT 'CUSTOMER', cinema_id INTEGER REFERENCES cinemas(cinema_id), status TEXT NOT NULL DEFAULT 'ACTIVE');
    ALTER TABLE users ADD CONSTRAINT users_role_check CHECK (role IN ('CUSTOMER','MANAGER','TICKET_STAFF','POS_STAFF','SUPERADMIN'));
    INSERT INTO users (user_id, username, role) VALUES (1, 'boss', 'SUPERADMIN'), (2, 'hr', 'SUPERADMIN');
  `);
  for (const f of ['hr_phase1.postgres.sql', 'hr_phase2.postgres.sql', 'hr_phase3.postgres.sql']) await pg.exec(sql(f));
  return pg;
}
const HASH = (n) => String(n).padStart(64, 'a');

test('HR-4a migration on Postgres: adds only the card and photo tables, touches nothing else, is idempotent, enforces the rules, ends employment => card revoked, rolls back only when empty', { timeout: 240000 }, async () => {
  const pg = await base();
  const one = async (q, p) => (await pg.query(q, p)).rows[0];
  const fails = async (q, re, label) => {
    let msg = null;
    try { await pg.exec(q); } catch (e) { msg = e.message; await pg.exec('ROLLBACK').catch(() => {}); }
    assert.ok(msg && re.test(msg), `${label || q.slice(0, 100)} -> ${msg}`);
  };
  const emp = async (name) => (await one(`INSERT INTO employees (full_name, position, department, hire_date, created_by, created_at) VALUES ('${name}', 'Usher', 'FRONT_OF_HOUSE', '2026-01-05', 1, 'now') RETURNING employee_id`)).employee_id;
  const asg = (e) => pg.exec(`INSERT INTO employee_assignments (employee_id, cinema_id, start_date, reason, created_by, created_at) VALUES (${e}, 1, '2026-01-05', 'Hired', 1, 'now')`);
  const e1 = await emp('Chan Dara'), e2 = await emp('Sok Visal'), e3 = await emp('Kim Sreyneang'); for (const e of [e1, e2, e3]) await asg(e);
  const snapshot = async () => JSON.stringify({
    tables: (await pg.query("SELECT table_name, (SELECT string_agg(column_name || ':' || data_type, ',' ORDER BY ordinal_position) FROM information_schema.columns c WHERE c.table_name = t.table_name) cols FROM information_schema.tables t WHERE table_schema = 'public' AND table_name NOT IN ('employee_cards','employee_photos') ORDER BY 1")).rows,
    rows: (await pg.query('SELECT (SELECT count(*) FROM employees) e, (SELECT count(*) FROM employee_assignments) a, (SELECT count(*) FROM shifts) s, (SELECT count(*) FROM attendance) att, (SELECT count(*) FROM users) u')).rows,
    constraints: (await pg.query("SELECT conrelid::regclass::text t, conname, pg_get_constraintdef(oid) d FROM pg_constraint WHERE conrelid::regclass::text NOT IN ('employee_cards','employee_photos') ORDER BY 1, 2")).rows,
    functions: (await pg.query(`SELECT proname, md5(prosrc) FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND NOT ${MINE} ORDER BY 1`)).rows,
    triggers: (await pg.query(`SELECT tgname FROM pg_trigger WHERE NOT tgisinternal AND NOT ${MINE_TRG} ORDER BY 1`)).rows,
  });
  const before = await snapshot();
  await pg.exec(sql('hr_phase4a.postgres.sql'));
  await pg.exec(sql('hr_phase4a.postgres.sql')); // safe to re-run
  assert.strictEqual(await snapshot(), before, 'every existing table, column, constraint, function, trigger and row is exactly as before');
  assert.strictEqual((await one("SELECT count(*)::int n FROM pg_indexes WHERE tablename = 'employee_cards'")).n, 4, 'primary key, unique hash, one issued card per person, lookup by person');
  assert.strictEqual((await one("SELECT count(*)::int n FROM pg_indexes WHERE tablename = 'employee_photos'")).n, 2);
  assert.deepStrictEqual((await pg.query(`SELECT tgname FROM pg_trigger WHERE NOT tgisinternal AND ${MINE_TRG} ORDER BY 1`)).rows.map((r) => r.tgname), ['card_employee_end_trg', 'card_guard_trg', 'photo_guard_trg']);
  assert.ok(/pg_advisory_xact_lock\(7001, NEW\.employee_id\)/.test((await one("SELECT prosrc FROM pg_proc WHERE proname = 'card_guard'")).prosrc), 'the same per-person advisory lock as HR-2 and HR-3');
  assert.strictEqual((await one("SELECT count(*)::int n FROM information_schema.columns WHERE table_name = 'employee_cards' AND column_name IN ('token', 'qr', 'qr_token', 'plain_token')")).n, 0, 'there is no column that could hold a plain token');

  const card = (e, n, extra = '', cols = '') => `INSERT INTO employee_cards (employee_id, token_hash, pepper_id, issued_by, issued_at${cols}) VALUES (${e}, '${HASH(n)}', 'p1', 1, 'now'${extra})`;
  const revoke = (id, kind = 'MANUAL', reason = 'Lost on the bus') => `UPDATE employee_cards SET status = 'REVOKED', revoked_by = 2, revoked_at = 'later', revoke_kind = '${kind}', revoke_reason = '${reason}' WHERE card_id = ${id}`;
  // cards
  await fails(card(e1, 1).replace(HASH(1), 'abc'), /check|constraint/i, 'a hash that is not 64 characters');
  await fails(card(e1, 1).replace("'p1'", "''"), /check|constraint/i, 'an empty pepper label');
  await fails(card(e1, 1, ", 'REVOKED'", ', status'), /entered issued|check|constraint/i, 'a card cannot be entered revoked');
  await pg.exec(card(e1, 1));
  await fails(card(e1, 2), /duplicate key|unique/i, 'a second ISSUED card for one person');
  await fails(card(e2, 1), /duplicate key|unique/i, 'the same hash twice');
  await fails(card(e2, 3, ', 1', ', replaces_card_id'), /replaces a revoked card/, 'replacing a card that is not revoked / not theirs');
  await fails(`UPDATE employee_cards SET token_hash = '${HASH(9)}' WHERE employee_id = ${e1}`, /never rewritten/, 'the hash never changes');
  await fails(`UPDATE employee_cards SET employee_id = ${e2} WHERE employee_id = ${e1}`, /never rewritten/, 'a card never moves to another person');
  await fails(`UPDATE employee_cards SET status = 'REVOKED' WHERE employee_id = ${e1}`, /check|constraint/i, 'a revoke needs who, when, why and how');
  await fails(`DELETE FROM employee_cards WHERE employee_id = ${e1}`, /never deleted/);
  const c1 = (await one(`SELECT card_id FROM employee_cards WHERE employee_id = ${e1}`)).card_id;
  await fails(revoke(c1, 'MANUAL', 'no'), /check|constraint/i, 'a reason of 2 characters');
  await pg.exec(revoke(c1, 'REISSUED', 'Replaced: worn out'));
  await fails(`UPDATE employee_cards SET revoke_reason = 'Edited later' WHERE card_id = ${c1}`, /revoked card never changes/, 'a revoked card is final');
  await pg.exec(card(e1, 2, `, ${c1}`, ', replaces_card_id')); // the atomic reissue pair: the old one is revoked first, then the new one is inserted
  assert.strictEqual((await one(`SELECT count(*)::int n FROM employee_cards WHERE employee_id = ${e1} AND status = 'ISSUED'`)).n, 1);
  // photos
  const photo = (e, extra = '') => `INSERT INTO employee_photos (employee_id, mime, data, size_bytes, width, height, uploaded_by, uploaded_at${extra ? ', ' + extra.split('=')[0] : ''}) VALUES (${e}, 'image/jpeg', 'QUJD', 3, 300, 400, 1, 'now'${extra ? ', ' + extra.split('=')[1] : ''})`;
  await fails(photo(e1).replace('image/jpeg', 'image/gif'), /check|constraint/i, 'only JPG, PNG or WebP');
  await fails(photo(e1).replace(', 3, 300', ', 600000, 300'), /check|constraint/i, 'over 512 KB');
  await pg.exec(photo(e1));
  await fails(photo(e1), /duplicate key|unique/i, 'a second ACTIVE photo');
  const p1 = (await one(`SELECT photo_id FROM employee_photos WHERE employee_id = ${e1}`)).photo_id;
  await fails(`UPDATE employee_photos SET data = 'WFla' WHERE photo_id = ${p1}`, /never rewritten/, 'the bytes never change');
  await fails(`UPDATE employee_photos SET status = 'REPLACED' WHERE photo_id = ${p1}`, /check|constraint/i, 'replaced needs its time');
  await fails(`DELETE FROM employee_photos WHERE photo_id = ${p1}`, /never deleted/);
  await pg.exec(`UPDATE employee_photos SET status = 'REPLACED', replaced_at = 'later' WHERE photo_id = ${p1}`);
  await fails(`UPDATE employee_photos SET note = 1`.replace('note = 1', "mime = 'image/png'") + ` WHERE photo_id = ${p1}`, /never rewritten|replaced photo never changes/, 'a replaced photo is final');
  await pg.exec(photo(e1)); // the replacement
  assert.strictEqual((await one(`SELECT count(*)::int n FROM employee_photos WHERE employee_id = ${e1}`)).n, 2, 'the old photo is kept');
  // ending the employment revokes the card in the same statement (the trigger on employees), with the right who / how; a refused ending leaves the card alone
  await pg.exec(card(e3, 5));
  await fails(`UPDATE employees SET status = 'ENDED', end_date = '2026-06-01', updated_by = 2, updated_at = 'now' WHERE employee_id = ${e3}`, /assignment is open/, 'HR-1 still refuses an ending with an open assignment');
  assert.strictEqual((await one(`SELECT status FROM employee_cards WHERE employee_id = ${e3}`)).status, 'ISSUED', 'the refused statement rolled the revocation back too');
  await pg.exec(`UPDATE employee_assignments SET end_date = '2026-06-01', closed_by = 1, closed_at = 'now' WHERE employee_id = ${e3}`);
  await pg.exec(`UPDATE employees SET status = 'ENDED', end_date = '2026-06-01', updated_by = 2, updated_at = 'now' WHERE employee_id = ${e3}`);
  const ended = await one(`SELECT status, revoke_kind, revoke_reason, revoked_by, revoked_at FROM employee_cards WHERE employee_id = ${e3}`);
  assert.deepStrictEqual({ s: ended.status, k: ended.revoke_kind, r: ended.revoke_reason, by: ended.revoked_by }, { s: 'REVOKED', k: 'EMPLOYMENT_ENDED', r: 'Employment ended', by: 2 });
  assert.ok(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(ended.revoked_at), ended.revoked_at);
  await fails(card(e3, 6), /ended employee gets no card|ended/, 'an ended employee gets no card');
  await fails(photo(e3), /ended employee gets no photo/, 'nor a photo');
  // a person with no card, or whose card was already revoked, ends as before
  await pg.exec(`UPDATE employee_assignments SET end_date = '2026-06-01', closed_by = 1, closed_at = 'now' WHERE employee_id = ${e2}`);
  await pg.exec(`UPDATE employees SET status = 'ENDED', end_date = '2026-06-01', updated_by = 1, updated_at = 'now' WHERE employee_id = ${e2}`);

  // rollback: refuses while rows exist, leaves HR-1, HR-2 and HR-3 alone
  await fails(sql('hr_phase4a.rollback.postgres.sql'), /Card or photo records exist/);
  assert.strictEqual((await one("SELECT count(*)::int n FROM information_schema.tables WHERE table_name IN ('employee_cards','employee_photos')")).n, 2, 'both still there');
  await pg.close();
});

test('HR-4a rollback on empty tables drops only the card and photo objects, and the migration can be applied again', { timeout: 120000 }, async () => {
  const pg = await base();
  await pg.exec(sql('hr_phase4a.postgres.sql'));
  const rest = async () => JSON.stringify((await pg.query(`SELECT proname FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND NOT ${MINE} ORDER BY 1`)).rows) + JSON.stringify((await pg.query(`SELECT tgname FROM pg_trigger WHERE NOT tgisinternal AND NOT ${MINE_TRG} ORDER BY 1`)).rows) + JSON.stringify((await pg.query("SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_name NOT IN ('employee_cards','employee_photos') ORDER BY 1")).rows);
  const before = await rest();
  await pg.exec(sql('hr_phase4a.rollback.postgres.sql'));
  assert.strictEqual((await pg.query("SELECT (SELECT count(*) FROM information_schema.tables WHERE table_name IN ('employee_cards','employee_photos')) + (SELECT count(*) FROM pg_proc WHERE proname IN ('card_guard','photo_guard','card_employee_end')) + (SELECT count(*) FROM pg_trigger WHERE tgname IN ('card_guard_trg','photo_guard_trg','card_employee_end_trg')) AS n")).rows[0].n, 0);
  assert.strictEqual(await rest(), before, 'HR-1, HR-2 and HR-3 objects untouched');
  await pg.exec(sql('hr_phase4a.postgres.sql'));
  assert.strictEqual((await pg.query("SELECT count(*)::int n FROM information_schema.tables WHERE table_name IN ('employee_cards','employee_photos')")).rows[0].n, 2);
  await pg.close();
});
