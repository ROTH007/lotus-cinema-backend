// HR-4a routes on a real Postgres engine (PGlite, in memory): the REAL postgres adapter (placeholders, RETURNING ids, bigint as text, transactions, the advisory lock call)
// under the REAL routes, on the schema the migration files build. What the SQLite tests cannot show: the Postgres dialect of the card and photo queries, the plpgsql triggers
// through the adapter (one live card, atomic reissue, automatic revocation on ending), and the "HR-4a SQL not run yet" case with Postgres' own error text.
// Two requests racing for one person cannot happen here (PGlite has ONE connection): the real-pool race stays PENDING, like the HR-1, HR-2 and HR-3 ones. Never Neon.
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const express = require('express');

process.env.JWT_SECRET ||= 'test-only-secret';
for (const k of ['HR_WRITE_LIMIT_PER_MIN', 'HR_READ_LIMIT_PER_MIN', 'LIFECYCLE_LIMIT_PER_MIN']) process.env[k] = '100000';
const PEPPER = 'pg-test-pepper-0123456789-0123456789-abcdef';
process.env.HR_CARD_TOKEN_PEPPER = PEPPER;
const sql = (f) => fs.readFileSync(path.join(__dirname, '..', '..', 'sql', f), 'utf8');
const MGR1 = 4, SUPER = 6, MGR2 = 10, HRA = 11, TICKET = 9;
const ROLE = { 4: 'MANAGER', 6: 'SUPERADMIN', 9: 'TICKET_STAFF', 10: 'MANAGER', 11: 'HR' };

test('HR-4a routes on Postgres through the real adapter: private photo, one-time token, keyed hash, atomic reissue, revoke scope, automatic revocation, the missing-table case', { timeout: 240000 }, async (t) => {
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
  const { jpeg, jseg, EXIF } = require('../utils/imageFixtures');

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
  for (const f of ['pos_phase3a.postgres.sql', 'pos_phase3c_voids.postgres.sql', 'pos_phase3c2_recovery.postgres.sql', 'account_lifecycle.postgres.sql', 'hr_phase1.postgres.sql', 'hr_phase2.postgres.sql']) await pg.exec(sql(f));
  await pg.exec(`INSERT INTO users (user_id, username, email, role, cinema_id, status) VALUES
    (4,'mgr1','m1@x.test','MANAGER',1,'ACTIVE'),(6,'boss','b@x.test','SUPERADMIN',NULL,'ACTIVE'),(9,'tix','t@x.test','TICKET_STAFF',NULL,'ACTIVE'),(10,'mgr2','m2@x.test','MANAGER',2,'ACTIVE'),(11,'hrA','ha@x.test','HR',NULL,'ACTIVE')`);

  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json());
  app.use('/api/hr', require('./hrCards'));
  app.use('/api/hr', require('./hr'));
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  let n = 0; const bad = [];
  const ok = (cond, label, extra) => { n++; if (!cond) { bad.push(`${label}${extra === undefined ? '' : ' ' + JSON.stringify(extra)}`); console.log('FAIL', bad[bad.length - 1]); } };
  const bearer = (who) => (who ? { Authorization: `Bearer ${sign({ user_id: who, username: 'x', role: ROLE[who] })}` } : {});
  const call = async (who, method, p, body) => {
    const res = await fetch(base + p, { method, headers: { 'Content-Type': 'application/json', ...bearer(who) }, body: method === 'GET' ? undefined : JSON.stringify(body || {}) });
    const text = await res.text(); let json = null; try { json = JSON.parse(text); } catch { /* not json */ }
    return { status: res.status, body: json, text };
  };
  const put = async (who, p, buf) => { const res = await fetch(base + p, { method: 'PUT', headers: { 'Content-Type': 'application/octet-stream', ...bearer(who) }, body: buf }); const text = await res.text(); let json = null; try { json = JSON.parse(text); } catch { /* not json */ } return { status: res.status, body: json, text }; };
  const rows = async (q, p) => (await pg.query(q, p)).rows;
  const mkEmp = async (name, cinemaId = 1) => (await call(HRA, 'POST', '/api/hr/employees', { fullName: name, position: 'Usher', department: 'FRONT_OF_HOUSE', hireDate: '2026-01-05', cinemaId })).body.id;

  const e = await mkEmp('Chan Dara'), f = await mkEmp('Sok Visal'), g = await mkEmp('Kim Sreyneang');
  // ---- before the HR-4a SQL: Postgres' own "relation does not exist"; HR-1 keeps working
  const r0 = await call(HRA, 'GET', `/api/hr/employees/${e}/card`);
  ok(r0.status === 503 && r0.body.code === 'CARDS_NOT_SET_UP', 'card state before the HR-4a SQL: 503', [r0.status, r0.text.slice(0, 120)]);
  ok((await put(HRA, `/api/hr/employees/${e}/photo`, jpeg())).body.code === 'CARDS_NOT_SET_UP', 'photo before the HR-4a SQL: 503');
  const endBefore = await call(HRA, 'POST', `/api/hr/employees/${g}/end`, { endDate: new Date().toISOString().slice(0, 10), reason: 'Resigned' });
  ok(endBefore.status === 200, 'ending employment works without the HR-4a tables', endBefore.text.slice(0, 120));
  const usersBefore = JSON.stringify(await rows('SELECT * FROM users ORDER BY user_id'));
  await pg.exec(sql('hr_phase4a.postgres.sql'));
  ok(JSON.stringify(await rows('SELECT * FROM users ORDER BY user_id')) === usersBefore, 'the HR-4a migration changed no users row');

  // ---- photo: cleaned bytes, stored privately, read back
  const up = await put(HRA, `/api/hr/employees/${e}/photo`, jpeg({ extra: [jseg(0xe1, EXIF)], tail: Buffer.from('HIDDEN') }));
  ok(up.status === 201 && up.body.photo.width === 300 && typeof up.body.photo.bytes === 'number' && up.body.metadataRemoved === true, 'photo upload (numbers are numbers)', up.text.slice(0, 200));
  const stored = Buffer.from((await rows('SELECT data FROM employee_photos WHERE employee_id = $1', [e]))[0].data, 'base64');
  ok(!stored.includes(Buffer.from('GPSLatitude')) && !stored.includes(Buffer.from('HIDDEN')) && stored.length === up.body.photo.bytes, 'the stored bytes carry no metadata');
  const got = await fetch(`${base}/api/hr/employees/${e}/photo`, { headers: bearer(HRA) });
  ok(got.status === 200 && got.headers.get('cache-control') === 'private, no-store' && Buffer.from(await got.arrayBuffer()).equals(stored), 'photo read back, private');
  ok((await fetch(`${base}/api/hr/employees/${e}/photo`, { headers: bearer(MGR1) })).status === 403, 'a manager cannot read it');

  // ---- issue: the token once, only the keyed hash stored
  const iss = await call(HRA, 'POST', `/api/hr/employees/${e}/card`);
  ok(iss.status === 201 && /^LC1\.[A-Za-z0-9_-]{43}$/.test(iss.body.token) && typeof iss.body.card.id === 'number', 'issue: 201 with the token', iss.text.slice(0, 160));
  const hash = (await rows('SELECT token_hash FROM employee_cards WHERE employee_id = $1', [e]))[0].token_hash;
  ok(hash === crypto.createHmac('sha256', PEPPER).update(iss.body.token).digest('hex'), 'the stored value is the keyed hash');
  const everything = JSON.stringify(await rows('SELECT * FROM employee_cards')) + JSON.stringify(await rows('SELECT * FROM audit_log'));
  ok(!everything.includes(iss.body.token), 'the token is in no card row and no audit row');
  const view = await call(HRA, 'GET', `/api/hr/employees/${e}/card`);
  ok(view.status === 200 && !view.text.includes(iss.body.token) && !view.text.includes(hash), 'the state answer carries neither the token nor the hash');
  ok((await call(HRA, 'POST', `/api/hr/employees/${e}/card`)).body.code === 'CARD_EXISTS', 'a second card: 409');
  ok((await call(HRA, 'POST', `/api/hr/employees/${f}/card`)).body.code === 'PHOTO_REQUIRED', 'no photo, no card');

  // ---- atomic reissue under the real transaction and the live plpgsql trigger
  const re = await call(HRA, 'POST', `/api/hr/employees/${e}/card/reissue`, { reason: 'Card lost on the bus' });
  const cards = await rows('SELECT card_id, status, revoke_kind, replaces_card_id FROM employee_cards ORDER BY card_id');
  ok(re.status === 201 && re.body.token !== iss.body.token && cards.length === 2 && cards[0].status === 'REVOKED' && cards[0].revoke_kind === 'REISSUED' && cards[1].status === 'ISSUED' && Number(cards[1].replaces_card_id) === Number(cards[0].card_id), 'reissue: old revoked, new issued, linked', cards);
  ok(cards.filter((c) => c.status === 'ISSUED').length === 1, 'exactly one live card');
  // ---- revoke scope
  ok((await call(MGR2, 'POST', `/api/hr/employees/${e}/card/revoke`, { reason: 'Not my branch' })).status === 404, 'a manager of another branch: 404');
  ok((await call(TICKET, 'POST', `/api/hr/employees/${e}/card/revoke`, { reason: 'Not allowed' })).status === 403, 'ticket staff: 403');
  const rv = await call(MGR1, 'POST', `/api/hr/employees/${e}/card/revoke`, { reason: 'Lost during the night' });
  ok(rv.status === 200 && rv.body.card.status === 'REVOKED' && rv.body.card.revokeKind === 'MANUAL', 'the branch manager revokes their own staff\'s card', rv.text.slice(0, 160));
  // ---- automatic revocation on ending
  const h = await mkEmp('Vann Sophea'); await put(HRA, `/api/hr/employees/${h}/photo`, jpeg()); const ih = await call(SUPER, 'POST', `/api/hr/employees/${h}/card`);
  ok(ih.status === 201, 'card for the person who will leave');
  const end = await call(HRA, 'POST', `/api/hr/employees/${h}/end`, { endDate: new Date().toISOString().slice(0, 10), reason: 'Resigned' });
  const ended = (await rows('SELECT status, revoke_kind, revoke_reason, revoked_by, revoked_at FROM employee_cards WHERE employee_id = $1', [h]))[0];
  ok(end.status === 200 && ended.status === 'REVOKED' && ended.revoke_kind === 'EMPLOYMENT_ENDED' && ended.revoke_reason === 'Employment ended' && Number(ended.revoked_by) === HRA && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(ended.revoked_at), 'ending employment revoked the card in the same statement', [end.status, ended]);
  const audit = await rows("SELECT detail_json, severity FROM audit_log WHERE action = 'HR_CARD_REVOKED' ORDER BY audit_id DESC LIMIT 1");
  ok(audit[0] && audit[0].severity === 'WARN' && JSON.parse(audit[0].detail_json).kind === 'EMPLOYMENT_ENDED' && !audit[0].detail_json.includes(ih.body.token), 'audited as EMPLOYMENT_ENDED, without the token');
  ok((await call(HRA, 'POST', `/api/hr/employees/${h}/card`)).body.code === 'ALREADY_ENDED', 'an ended person gets no card');
  ok((await call(HRA, 'POST', `/api/hr/employees/${e}/card`)).status === 201, 'after a revoke a new card can be issued');
  ok(Number((await rows("SELECT count(*) AS n FROM employee_cards WHERE status = 'ISSUED'"))[0].n) === 1, 'one live card in the whole database');
  // ---- the pepper is missing: issue and reissue fail safely (503), nothing is written or revoked, the secret is not echoed
  const k = await mkEmp('Lim Rotha'); await put(HRA, `/api/hr/employees/${k}/photo`, jpeg());
  const liveBefore = await rows("SELECT card_id FROM employee_cards WHERE employee_id = $1 AND status = 'ISSUED'", [e]);
  const cardsBefore = Number((await rows('SELECT count(*) AS n FROM employee_cards'))[0].n);
  delete process.env.HR_CARD_TOKEN_PEPPER;
  const noPep = await call(HRA, 'POST', `/api/hr/employees/${k}/card`);
  const noPepRe = await call(HRA, 'POST', `/api/hr/employees/${e}/card/reissue`, { reason: 'Lost again' });
  const noPepState = await call(HRA, 'GET', `/api/hr/employees/${k}/card`);
  process.env.HR_CARD_TOKEN_PEPPER = PEPPER;
  ok(noPep.status === 503 && noPep.body.code === 'CARD_NOT_CONFIGURED' && noPepRe.status === 503 && noPepRe.body.code === 'CARD_NOT_CONFIGURED', 'no pepper: issue and reissue answer 503 CARD_NOT_CONFIGURED', [noPep.status, noPepRe.status]);
  ok(Number((await rows('SELECT count(*) AS n FROM employee_cards'))[0].n) === cardsBefore && (await rows("SELECT card_id FROM employee_cards WHERE employee_id = $1 AND status = 'ISSUED'", [e]))[0].card_id === liveBefore[0].card_id, 'no pepper: no card written, the live card was not revoked');
  ok(noPepState.status === 200 && noPepState.body.configured === false && !noPep.text.includes(PEPPER), 'no pepper: the state says not configured, the secret is never echoed');
  ok((await call(HRA, 'POST', `/api/hr/employees/${k}/card`)).status === 201, 'with the pepper back, issuing works');
  // ---- malformed images are refused before anything is stored; the photo is private to signed-in HR
  const photosBefore = Number((await rows('SELECT count(*) AS n FROM employee_photos'))[0].n);
  const junk = [['text', Buffer.from('not an image at all, only words')], ['svg', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>1</script></svg>')], ['truncated jpeg', jpeg().subarray(0, 60)], ['empty', Buffer.alloc(0)]];
  for (const [name, buf] of junk) { const r = await put(HRA, `/api/hr/employees/${f}/photo`, buf); ok(r.status >= 400 && r.status < 500 && /^(BAD_IMAGE|BAD_IMAGE_TYPE|NO_IMAGE)$/.test(r.body && r.body.code), `malformed image (${name}) refused`, [r.status, r.text.slice(0, 80)]); }
  ok(Number((await rows('SELECT count(*) AS n FROM employee_photos'))[0].n) === photosBefore, 'refused images stored nothing');
  ok((await fetch(`${base}/api/hr/employees/${e}/photo`)).status === 401, 'the photo is not public: 401 without a session');
  assert.deepStrictEqual(bad, [], `${bad.length} of ${n} checks failed`);
  console.log(`hrCardsPg: ${n} checks`);
});
