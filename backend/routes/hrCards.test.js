// HR-4a employee ID cards and private photos on the real routes and the real schema (in-memory SQLite, same schema code as the Postgres migration). No network, no .env.
// Opaque keyed-hash tokens that are shown once, atomic reissue, revocation (HR / Superadmin / a branch manager for their own staff), automatic revocation when employment
// ends, private photos with server-side metadata removal, and the "no HR-4a SQL yet" / "no pepper yet" cases. Postgres dialect and migration: hr/hrCardMigration.test.js.
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const express = require('express');

process.env.JWT_SECRET ||= 'test-only-secret';
for (const k of ['POS_SELL_LIMIT_PER_MIN', 'POS_VOID_LIMIT_PER_MIN', 'HR_WRITE_LIMIT_PER_MIN', 'HR_READ_LIMIT_PER_MIN', 'LIFECYCLE_LIMIT_PER_MIN']) process.env[k] = '100000';
const PEPPER = 'test-pepper-0123456789-0123456789-abcdef';
process.env.HR_CARD_TOKEN_PEPPER = PEPPER;
let db;
require.cache[require.resolve('../db')] = { exports: { getDb: () => db, USE_POSTGRES: false, USE_ORACLE: false }, loaded: true };
const { sign } = require('../config/auth');
const { freshDb } = require('./posTestKit');
const hrSchema = require('../hr/schema');
const cardSchema = require('../hr/cardSchema');
const { jpeg, png, webp, jseg, EXIF } = require('../utils/imageFixtures');

const MGR1 = 4, HEAD = 5, SUPER = 6, TICKET = 9, MGR2 = 10, HRA = 11;
const ROLE = { 4: 'MANAGER', 5: 'MANAGER', 6: 'SUPERADMIN', 9: 'TICKET_STAFF', 10: 'MANAGER', 11: 'HR' };
const PHONE = '+855 12 345 678';
const GPS_JPEG = () => jpeg({ extra: [jseg(0xe1, EXIF), jseg(0xfe, Buffer.from('Chan Dara phone 012345678'))], tail: Buffer.from('HIDDEN-TAIL') });
const hmac = (t) => crypto.createHmac('sha256', PEPPER).update(t).digest('hex');

async function setup(t, { cards = true } = {}) {
  db = freshDb();
  db.raw.pragma('foreign_keys = ON');
  for (const [c, type] of [['email', 'TEXT'], ['password_hash', 'TEXT'], ['phone', 'TEXT'], ['password_expires_at', 'TEXT'], ['password_changed_at', 'TEXT']]) if (!db.raw.prepare('PRAGMA table_info(users)').all().some((x) => x.name === c)) db.raw.exec(`ALTER TABLE users ADD COLUMN ${c} ${type}`);
  db.raw.exec(hrSchema.tables('INTEGER PRIMARY KEY AUTOINCREMENT') + hrSchema.SQLITE_TRIGGERS);
  if (cards) db.raw.exec(cardSchema.tables('INTEGER PRIMARY KEY AUTOINCREMENT') + cardSchema.SQLITE_TRIGGERS);
  db.raw.exec("INSERT INTO users (user_id, username, role, cinema_id, status) VALUES (11,'hrA','HR',NULL,'ACTIVE')");
  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json());
  app.use('/api/hr', require('./hrCards'));
  app.use('/api/hr', require('./hr'));
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  t.after(() => { server.close(); process.env.HR_CARD_TOKEN_PEPPER = PEPPER; });
  const base = `http://127.0.0.1:${server.address().port}`;
  const bearer = (who) => (who ? { Authorization: `Bearer ${sign({ user_id: who, username: 'x', role: ROLE[who] })}` } : {});
  const call = async (who, method, p, body) => {
    const res = await fetch(base + p, { method, headers: { 'Content-Type': 'application/json', ...bearer(who) }, body: method === 'GET' ? undefined : JSON.stringify(body || {}) });
    const text = await res.text(); let json = null; try { json = JSON.parse(text); } catch { /* not json */ }
    return { status: res.status, body: json, text, headers: res.headers };
  };
  const put = async (who, p, buf, type = 'application/octet-stream') => {
    const res = await fetch(base + p, { method: 'PUT', headers: { 'Content-Type': type, ...bearer(who) }, body: buf });
    const text = await res.text(); let json = null; try { json = JSON.parse(text); } catch { /* not json */ }
    return { status: res.status, body: json, text, headers: res.headers };
  };
  const getRaw = async (who, p) => { const res = await fetch(base + p, { headers: bearer(who) }); return { status: res.status, headers: res.headers, buf: Buffer.from(await res.arrayBuffer()) }; };
  const s = {
    raw: db.raw, call, put, getRaw,
    emp: async (over = {}) => { const r = await call(HRA, 'POST', '/api/hr/employees', { fullName: 'Chan Dara', position: 'Usher', department: 'FRONT_OF_HOUSE', hireDate: '2026-01-05', cinemaId: 1, phone: PHONE, ...over }); assert.strictEqual(r.status, 201, r.text); return r.body.id; },
    photo: async (e, who = HRA, buf = jpeg()) => { const r = await put(who, `/api/hr/employees/${e}/photo`, buf); assert.strictEqual(r.status, 201, r.text); return r; },
    issue: (who, e) => call(who, 'POST', `/api/hr/employees/${e}/card`),
    reissue: (who, e, reason = 'Lost on the bus') => call(who, 'POST', `/api/hr/employees/${e}/card/reissue`, { reason }),
    revoke: (who, e, reason = 'Reported lost') => call(who, 'POST', `/api/hr/employees/${e}/card/revoke`, { reason }),
    audits: (action) => s.raw.prepare('SELECT * FROM audit_log WHERE action = ? ORDER BY audit_id').all(action),
    dump: () => { // every text value of every table, to prove a token is nowhere
      const out = [];
      for (const { name } of s.raw.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()) for (const row of s.raw.prepare(`SELECT * FROM "${name}"`).all()) out.push(JSON.stringify(row));
      return out.join('\n');
    },
  };
  return s;
}
const TOKEN = /^LC1\.[A-Za-z0-9_-]{43}$/;

test('photo: HR uploads (rebuilt without metadata), reads it back privately; nobody else can; bad files are refused', async (t) => {
  const s = await setup(t);
  const e = await s.emp();
  const up = await s.put(HRA, `/api/hr/employees/${e}/photo`, GPS_JPEG());
  assert.strictEqual(up.status, 201, up.text);
  assert.strictEqual(up.body.metadataRemoved, true); assert.strictEqual(up.body.photo.width, 300); assert.strictEqual(up.body.photo.mime, 'image/jpeg');
  const stored = Buffer.from(s.raw.prepare('SELECT data FROM employee_photos WHERE employee_id = ?').get(e).data, 'base64');
  for (const x of ['GPSLatitude', 'Exif', 'Chan Dara', '012345678', 'HIDDEN-TAIL']) assert.ok(!stored.includes(Buffer.from(x)), 'not stored: ' + x);
  const got = await s.getRaw(HRA, `/api/hr/employees/${e}/photo`);
  assert.strictEqual(got.status, 200); assert.ok(got.buf.equals(stored)); assert.strictEqual(got.headers.get('content-type'), 'image/jpeg');
  assert.strictEqual(got.headers.get('cache-control'), 'private, no-store'); assert.strictEqual(got.headers.get('x-content-type-options'), 'nosniff');
  assert.strictEqual((await s.getRaw(SUPER, `/api/hr/employees/${e}/photo`)).status, 200);
  for (const who of [MGR1, HEAD, TICKET, null]) assert.ok([401, 403].includes((await s.getRaw(who, `/api/hr/employees/${e}/photo`)).status), 'private: ' + who);
  assert.strictEqual((await s.put(MGR1, `/api/hr/employees/${e}/photo`, jpeg())).status, 403);
  assert.strictEqual((await s.put(null, `/api/hr/employees/${e}/photo`, jpeg())).status, 401);
  // the audit row names what happened, never the bytes
  const au = s.audits('HR_PHOTO_SET'); assert.strictEqual(au.length, 1); assert.ok(!au[0].detail_json.includes('base64') && /"metadataRemoved":3/.test(au[0].detail_json), au[0].detail_json);
  // refused files
  for (const [name, buf, status, code] of [['text', Buffer.from('not a picture at all, just text'), 415, 'BAD_IMAGE_TYPE'], ['svg', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg><!--xxxxxxxxxxxx-->'), 415, 'BAD_IMAGE_TYPE'], ['tiny', jpeg({ w: 100, h: 100 }), 400, 'IMAGE_TOO_SMALL'], ['huge dimensions', png({ w: 3000, h: 300 }), 400, 'IMAGE_TOO_LARGE'], ['empty', Buffer.alloc(0), 400, 'NO_IMAGE']]) {
    const r = await s.put(HRA, `/api/hr/employees/${e}/photo`, buf); assert.strictEqual(r.status, status, name + ' ' + r.text); assert.strictEqual(r.body.code, code, name);
  }
  assert.strictEqual((await s.put(HRA, `/api/hr/employees/${e}/photo`, Buffer.alloc(700 * 1024, 1))).status, 413, 'over the body limit');
  const big = Buffer.concat([jpeg().subarray(0, -2), Buffer.alloc(530 * 1024, 7), Buffer.from([0xff, 0xd9])]); // valid structure but over 512 KB once rebuilt
  assert.ok([413, 400].includes((await s.put(HRA, `/api/hr/employees/${e}/photo`, big)).status), 'a rebuilt file over 512 KB is refused');
  assert.strictEqual((await s.call(HRA, 'PUT', `/api/hr/employees/${e}/photo`, { image: 'x' })).body.code, 'NO_IMAGE', 'JSON is not an image');
  assert.strictEqual((await s.put(HRA, '/api/hr/employees/99999/photo', jpeg())).status, 404);
  assert.strictEqual((await s.getRaw(HRA, `/api/hr/employees/${await s.emp({ fullName: 'No Photo Yet' })}/photo`)).status, 404);
  // a second photo replaces the first and keeps it
  await s.photo(e, SUPER, png()); const rows = s.raw.prepare('SELECT status, mime FROM employee_photos WHERE employee_id = ? ORDER BY photo_id').all(e);
  assert.deepStrictEqual(rows.map((r) => r.status), ['REPLACED', 'ACTIVE']); assert.strictEqual((await s.getRaw(HRA, `/api/hr/employees/${e}/photo`)).headers.get('content-type'), 'image/png');
  const wp = await s.put(HRA, `/api/hr/employees/${e}/photo`, webp()); assert.strictEqual(wp.status, 201, wp.text);
});

test('issue: needs the photo and the pepper; the token is in that ONE answer only, only its keyed hash is stored, and it is in no audit row, no later answer, no table', async (t) => {
  const s = await setup(t);
  const e = await s.emp();
  const noPhoto = await s.issue(HRA, e); assert.strictEqual(noPhoto.status, 409); assert.strictEqual(noPhoto.body.code, 'PHOTO_REQUIRED');
  await s.photo(e);
  process.env.HR_CARD_TOKEN_PEPPER = 'short';
  const noPepper = await s.issue(HRA, e); assert.strictEqual(noPepper.status, 503); assert.strictEqual(noPepper.body.code, 'CARD_NOT_CONFIGURED'); assert.ok(!/short/.test(noPepper.text), 'the secret is never echoed');
  assert.strictEqual((await s.call(HRA, 'GET', `/api/hr/employees/${e}/card`)).body.configured, false);
  process.env.HR_CARD_TOKEN_PEPPER = PEPPER;
  for (const who of [MGR1, TICKET, null]) assert.ok([401, 403].includes((await s.issue(who, e)).status), 'only HR / Superadmin issue');
  assert.strictEqual(s.raw.prepare('SELECT count(*) n FROM employee_cards').get().n, 0, 'the refused calls wrote nothing');
  const r = await s.issue(HRA, e);
  assert.strictEqual(r.status, 201, r.text); assert.strictEqual(r.headers.get('cache-control'), 'no-store');
  assert.ok(TOKEN.test(r.body.token), r.body.token); assert.deepStrictEqual(Object.keys(r.body).sort(), ['card', 'ok', 'token']);
  assert.strictEqual(r.body.card.status, 'ISSUED'); assert.strictEqual(r.body.card.issuedBy, 'hrA', 'who issued it');
  const row = s.raw.prepare('SELECT * FROM employee_cards WHERE employee_id = ?').get(e);
  assert.strictEqual(row.token_hash, hmac(r.body.token), 'the stored value is the keyed hash'); assert.strictEqual(row.pepper_id, 'p1'); assert.ok(!JSON.stringify(row).includes(r.body.token));
  assert.strictEqual((await s.issue(HRA, e)).body.code, 'CARD_EXISTS');
  // nowhere else
  const all = s.dump(); assert.ok(!all.includes(r.body.token), 'the token is in no table');
  const view = await s.call(HRA, 'GET', `/api/hr/employees/${e}/card`);
  assert.strictEqual(view.status, 200); assert.strictEqual(view.body.configured, true); assert.strictEqual(view.body.card.id, r.body.card.id); assert.strictEqual(view.body.photo.width, 300);
  assert.ok(!view.text.includes(r.body.token) && !view.text.includes(row.token_hash) && !/token/i.test(view.text), 'no later answer carries the token or its hash');
  for (const p of [`/api/hr/employees/${e}`, `/api/hr/employees/${e}/history`, '/api/hr/employees', `/api/hr/employees/${e}/assignments`]) { const x = await s.call(HRA, 'GET', p); assert.ok(!x.text.includes(r.body.token) && !x.text.includes(row.token_hash), p); }
  const au = s.audits('HR_CARD_ISSUED'); assert.strictEqual(au.length, 1);
  assert.ok(!JSON.stringify(s.raw.prepare('SELECT * FROM audit_log').all()).includes(r.body.token) && !JSON.stringify(s.raw.prepare('SELECT * FROM audit_log').all()).includes(row.token_hash), 'not in the audit log');
  assert.strictEqual(au[0].detail_json, JSON.stringify({ cardId: r.body.card.id }));
  assert.strictEqual((await s.call(HRA, 'GET', `/api/hr/employees/${e}/card`).then((x) => x.headers.get('cache-control'))), 'no-store');
  assert.strictEqual((await s.call(MGR1, 'GET', `/api/hr/employees/${e}/card`)).status, 403, 'a manager does not read card details');
});

test('reissue is atomic: the old card dies and the new one lives together, or nothing changes; the old token never works again', async (t) => {
  const s = await setup(t);
  const e = await s.emp(); await s.photo(e);
  assert.strictEqual((await s.reissue(HRA, e)).body.code, 'NO_CARD', 'nothing to replace yet');
  const first = (await s.issue(HRA, e)).body;
  assert.strictEqual((await s.call(HRA, 'POST', `/api/hr/employees/${e}/card/reissue`, {})).status, 400, 'a reason is required');
  assert.strictEqual((await s.call(HRA, 'POST', `/api/hr/employees/${e}/card/reissue`, { reason: 'ab' })).status, 400);
  // a failure in the middle changes nothing: the second step (the new card) is made to fail
  s.raw.exec("CREATE TRIGGER boom BEFORE INSERT ON employee_cards WHEN NEW.replaces_card_id IS NOT NULL BEGIN SELECT RAISE(ABORT, 'card: simulated failure'); END;");
  const bad = await s.reissue(HRA, e);
  assert.strictEqual(bad.status, 409, bad.text); assert.ok(!('token' in bad.body));
  assert.deepStrictEqual(s.raw.prepare('SELECT card_id, status FROM employee_cards').all(), [{ card_id: first.card.id, status: 'ISSUED' }], 'the old card is still the live one, no new row');
  assert.strictEqual(s.audits('HR_CARD_REISSUED').length, 0, 'and no audit row');
  s.raw.exec('DROP TRIGGER boom');
  const second = await s.reissue(HRA, e, 'Card lost on the bus');
  assert.strictEqual(second.status, 201, second.text); assert.ok(TOKEN.test(second.body.token) && second.body.token !== first.token);
  const rows = s.raw.prepare('SELECT card_id, status, revoke_kind, revoke_reason, revoked_by, replaces_card_id, token_hash FROM employee_cards ORDER BY card_id').all();
  assert.strictEqual(rows.length, 2); assert.deepStrictEqual([rows[0].status, rows[0].revoke_kind, rows[0].revoke_reason, rows[0].revoked_by], ['REVOKED', 'REISSUED', 'Card lost on the bus', HRA]);
  assert.deepStrictEqual([rows[1].status, rows[1].replaces_card_id], ['ISSUED', first.card.id]); assert.strictEqual(rows[1].token_hash, hmac(second.body.token));
  assert.strictEqual(rows.filter((r) => r.status === 'ISSUED').length, 1, 'exactly one live card');
  const view = (await s.call(HRA, 'GET', `/api/hr/employees/${e}/card`)).body;
  assert.strictEqual(view.card.id, second.body.card.id); assert.strictEqual(view.history.length, 1); assert.strictEqual(view.history[0].revokeKind, 'REISSUED'); assert.strictEqual(view.history[0].revokeReason, 'Card lost on the bus');
  const all = s.dump(); assert.ok(!all.includes(first.token) && !all.includes(second.body.token), 'neither token is stored anywhere');
  assert.ok(!JSON.stringify(s.raw.prepare('SELECT * FROM audit_log').all()).includes(first.token), 'nor audited');
  const au = s.audits('HR_CARD_REISSUED'); assert.strictEqual(au.length, 1); assert.strictEqual(au[0].severity, 'WARN');
  assert.deepStrictEqual(JSON.parse(au[0].detail_json), { cardId: second.body.card.id, replacedCardId: first.card.id, reason: 'Card lost on the bus' });
});

test('revoke: HR, Superadmin, a head manager, and a branch manager for their OWN staff only; reason required; final; a new card can follow', async (t) => {
  const s = await setup(t);
  const e = await s.emp(); await s.photo(e); const iss = (await s.issue(HRA, e)).body;
  assert.strictEqual((await s.revoke(TICKET, e)).status, 403); assert.strictEqual((await s.revoke(null, e)).status, 401);
  assert.strictEqual((await s.revoke(MGR2, e)).status, 404, 'a manager of another branch gets the same answer as for a missing person');
  assert.strictEqual((await s.revoke(MGR1, e, '')).status, 400, 'a reason is required');
  assert.strictEqual(s.raw.prepare("SELECT status FROM employee_cards").get().status, 'ISSUED', 'the refused calls changed nothing');
  const r = await s.revoke(MGR1, e, 'Lost during the night shift');
  assert.strictEqual(r.status, 200, r.text); assert.strictEqual(r.body.card.status, 'REVOKED'); assert.strictEqual(r.body.card.revokeKind, 'MANUAL'); assert.ok(!('token' in r.body));
  assert.strictEqual((await s.revoke(HRA, e)).body.code, 'NO_CARD', 'revoking twice');
  const au = s.audits('HR_CARD_REVOKED'); assert.strictEqual(au.length, 1); assert.strictEqual(au[0].severity, 'WARN'); assert.deepStrictEqual(JSON.parse(au[0].detail_json), { cardId: iss.card.id, kind: 'MANUAL', reason: 'Lost during the night shift' });
  assert.strictEqual((await s.reissue(HRA, e)).body.code, 'NO_CARD');
  const again = await s.issue(SUPER, e); assert.strictEqual(again.status, 201, 'after a revoke a fresh card can be issued'); assert.ok(again.body.token !== iss.token);
  assert.strictEqual((await s.revoke(HEAD, e, 'Head office recall')).status, 200); assert.strictEqual((await s.revoke(SUPER, e)).body.code, 'NO_CARD');
  const e2 = await s.emp({ fullName: 'Second Person' }); await s.photo(e2); await s.issue(HRA, e2); assert.strictEqual((await s.revoke(SUPER, e2, 'Superadmin recall')).status, 200);
  assert.strictEqual(s.raw.prepare("SELECT count(*) n FROM employee_cards WHERE status = 'ISSUED'").get().n, 0);
  const p = await s.call(HRA, 'POST', `/api/hr/employees/${e}/card/printed`, { layout: 'A4' }); assert.strictEqual(p.body.code, 'NO_CARD', 'printing needs a live card');
});

test('printed: audited with the layout and the card id, never the token; bad layout refused', async (t) => {
  const s = await setup(t);
  const e = await s.emp(); await s.photo(e); const iss = (await s.issue(HRA, e)).body;
  assert.strictEqual((await s.call(HRA, 'POST', `/api/hr/employees/${e}/card/printed`, { layout: 'A3' })).status, 400);
  assert.strictEqual((await s.call(MGR1, 'POST', `/api/hr/employees/${e}/card/printed`, { layout: 'CR80' })).status, 403);
  for (const layout of ['CR80', 'A4']) assert.strictEqual((await s.call(HRA, 'POST', `/api/hr/employees/${e}/card/printed`, { layout })).status, 200);
  const au = s.audits('HR_CARD_PRINTED'); assert.deepStrictEqual(au.map((a) => JSON.parse(a.detail_json)), [{ cardId: iss.card.id, layout: 'CR80' }, { cardId: iss.card.id, layout: 'A4' }]);
});

test('ending employment revokes the card automatically (and audits it); an ended person gets no card or photo; the HR-1 rules still hold', async (t) => {
  const s = await setup(t);
  const e = await s.emp(); await s.photo(e); const iss = (await s.issue(HRA, e)).body;
  const end = await s.call(HRA, 'POST', `/api/hr/employees/${e}/end`, { endDate: new Date().toISOString().slice(0, 10), reason: 'Resigned' });
  assert.strictEqual(end.status, 200, end.text);
  const row = s.raw.prepare('SELECT status, revoke_kind, revoke_reason, revoked_by FROM employee_cards WHERE employee_id = ?').get(e);
  assert.deepStrictEqual({ ...row }, { status: 'REVOKED', revoke_kind: 'EMPLOYMENT_ENDED', revoke_reason: 'Employment ended', revoked_by: HRA });
  const au = s.audits('HR_CARD_REVOKED'); assert.strictEqual(au.length, 1); assert.deepStrictEqual(JSON.parse(au[0].detail_json), { cardId: iss.card.id, kind: 'EMPLOYMENT_ENDED' }); assert.strictEqual(au[0].severity, 'WARN');
  assert.ok(!JSON.stringify(s.raw.prepare('SELECT * FROM audit_log').all()).includes(iss.token), 'no token in the audit log');
  assert.strictEqual((await s.issue(HRA, e)).body.code, 'ALREADY_ENDED'); assert.strictEqual((await s.reissue(HRA, e)).body.code, 'ALREADY_ENDED');
  assert.strictEqual((await s.put(HRA, `/api/hr/employees/${e}/photo`, jpeg())).body.code, 'ALREADY_ENDED');
  assert.strictEqual((await s.call(SUPER, 'GET', `/api/hr/employees/${e}/card`)).body.history[0].revokeKind, 'EMPLOYMENT_ENDED');
  assert.strictEqual((await s.getRaw(HRA, `/api/hr/employees/${e}/photo`)).status, 200, 'HR can still read the photo of a person who left');
  assert.strictEqual((await s.revoke(MGR1, e)).status, 404, 'a branch manager no longer reaches an ended person');
  // the database does it too, without the route (hand-run SQL)
  const e2 = await s.emp({ fullName: 'Raw Sql Person' }); await s.photo(e2); await s.issue(HRA, e2);
  s.raw.prepare("UPDATE employee_assignments SET end_date = '2026-06-01', closed_by = 1, closed_at = 'now' WHERE employee_id = ?").run(e2);
  s.raw.prepare("UPDATE employees SET status = 'ENDED', end_date = '2026-06-01', updated_by = 1, updated_at = 'now' WHERE employee_id = ?").run(e2);
  assert.strictEqual(s.raw.prepare('SELECT revoke_kind FROM employee_cards WHERE employee_id = ?').get(e2).revoke_kind, 'EMPLOYMENT_ENDED');
  // an HR officer cannot issue a card for, or put a photo on, the record linked to their own account
  const own = await s.emp({ fullName: 'Hr Own Record' }); s.raw.prepare('UPDATE employees SET user_id = ? WHERE employee_id = ?').run(HRA, own);
  assert.strictEqual((await s.put(HRA, `/api/hr/employees/${own}/photo`, jpeg())).body.code, 'SELF_RECORD'); assert.strictEqual((await s.photo(own, SUPER)).status, 201);
  assert.strictEqual((await s.issue(HRA, own)).body.code, 'SELF_RECORD'); assert.strictEqual((await s.issue(SUPER, own)).status, 201, 'a Superadmin does it');
});

test('before the HR-4a SQL: the card routes answer 503 and ending employment works exactly as before', async (t) => {
  const s = await setup(t, { cards: false });
  const e = await s.emp();
  for (const r of [await s.call(HRA, 'GET', `/api/hr/employees/${e}/card`), await s.issue(HRA, e), await s.put(HRA, `/api/hr/employees/${e}/photo`, jpeg()), await s.getRaw(HRA, `/api/hr/employees/${e}/photo`).then((x) => ({ status: x.status, body: JSON.parse(x.buf.toString()) }))]) { assert.strictEqual(r.status, 503); assert.strictEqual(r.body.code, 'CARDS_NOT_SET_UP'); }
  const end = await s.call(HRA, 'POST', `/api/hr/employees/${e}/end`, { endDate: new Date().toISOString().slice(0, 10), reason: 'Resigned' });
  assert.strictEqual(end.status, 200, end.text);
});

test('the SQLite demo twin of the database rules refuses what the Postgres triggers refuse (hand-run SQL)', async (t) => {
  const s = await setup(t);
  const e = await s.emp(); await s.photo(e); const iss = (await s.issue(HRA, e)).body;
  const sql = (q) => () => s.raw.exec(q);
  assert.throws(sql(`DELETE FROM employee_cards WHERE card_id = ${iss.card.id}`), /never deleted/);
  assert.throws(sql(`UPDATE employee_cards SET token_hash = '${'b'.repeat(64)}' WHERE card_id = ${iss.card.id}`), /never rewritten/);
  assert.throws(sql(`UPDATE employee_cards SET status = 'REVOKED' WHERE card_id = ${iss.card.id}`), /check|constraint/i);
  await s.revoke(HRA, e);
  assert.throws(sql(`UPDATE employee_cards SET revoke_reason = 'Edited later' WHERE card_id = ${iss.card.id}`), /revoked card never changes/);
  assert.throws(sql(`INSERT INTO employee_cards (employee_id, token_hash, pepper_id, issued_by, issued_at, replaces_card_id) VALUES (${e}, '${'c'.repeat(64)}', 'p1', 1, 'now', 999)`), /replaces a revoked card/);
  assert.throws(sql(`INSERT INTO employee_cards (employee_id, token_hash, pepper_id, issued_by, issued_at, status) VALUES (${e}, '${'d'.repeat(64)}', 'p1', 1, 'now', 'REVOKED')`), /entered issued|check|constraint/i);
  const p = s.raw.prepare("SELECT photo_id FROM employee_photos WHERE employee_id = ? AND status = 'ACTIVE'").get(e).photo_id;
  assert.throws(sql(`DELETE FROM employee_photos WHERE photo_id = ${p}`), /never deleted/);
  assert.throws(sql(`UPDATE employee_photos SET data = 'WFla' WHERE photo_id = ${p}`), /never rewritten/);
  assert.throws(sql(`UPDATE employee_photos SET status = 'REPLACED' WHERE photo_id = ${p}`), /check|constraint/i);
  s.raw.exec(`UPDATE employee_photos SET status = 'REPLACED', replaced_at = 'later' WHERE photo_id = ${p}`);
  assert.throws(sql(`UPDATE employee_photos SET mime = 'image/png' WHERE photo_id = ${p}`), /never rewritten|replaced photo never changes/);
  assert.throws(sql(`UPDATE employee_photos SET status = 'REPLACED', replaced_at = 'again' WHERE photo_id = ${p}`), /replaced photo never changes/);
  s.raw.exec(`UPDATE employee_assignments SET end_date = '2026-06-01', closed_by = 1, closed_at = 'now' WHERE employee_id = ${e}`);
  s.raw.exec(`UPDATE employees SET status = 'ENDED', end_date = '2026-06-01', updated_by = 1, updated_at = 'now' WHERE employee_id = ${e}`);
  assert.throws(sql(`INSERT INTO employee_cards (employee_id, token_hash, pepper_id, issued_by, issued_at) VALUES (${e}, '${'e'.repeat(64)}', 'p1', 1, 'now')`), /ended employee gets no card/);
  assert.throws(sql(`INSERT INTO employee_photos (employee_id, mime, data, size_bytes, width, height, uploaded_by, uploaded_at) VALUES (${e}, 'image/jpeg', 'QUJD', 3, 300, 400, 1, 'now')`), /ended employee gets no photo/);
});
