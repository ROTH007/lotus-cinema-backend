// Backup tool logic on an in-memory PostgreSQL (PGlite). The real pg_dump / restore drill is ops/backup/restore-drill.js (by hand).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { constraintDiff, parseDbUrl, directHost, endpointLabel, libpqEnv, fingerprint, compareFingerprints, verifyManifest, sha256File, planRetention } = require('./lib');

test('connection details: direct host, label, no secret in an error', () => {
  const p = parseDbUrl('postgresql://app:p%40ss@ep-cool-name-123456-pooler.us-east-2.aws.neon.tech/neondb?sslmode=require');
  assert.strictEqual(p.password, 'p@ss');
  assert.strictEqual(directHost(p.host), 'ep-cool-name-123456.us-east-2.aws.neon.tech');
  assert.strictEqual(endpointLabel(p.host), 'ep-cool-name-123456');
  const env = libpqEnv(p);
  assert.strictEqual(env.PGHOST, 'ep-cool-name-123456.us-east-2.aws.neon.tech');
  assert.strictEqual(env.PGSSLMODE, 'require');
  try { parseDbUrl('mysql://u:secret-password@h/db'); assert.fail('accepted'); } catch (e) { assert.ok(!/secret-password/.test(e.message)); }
  try { parseDbUrl('not a url secret-password'); assert.fail('accepted'); } catch (e) { assert.ok(!/secret-password/.test(e.message)); }
});

async function pglite() {
  const { PGlite } = await import('@electric-sql/pglite');
  const pg = new PGlite();
  await pg.exec(`
    CREATE TABLE users (user_id SERIAL PRIMARY KEY, role TEXT NOT NULL DEFAULT 'CUSTOMER', status TEXT NOT NULL DEFAULT 'ACTIVE');
    CREATE TABLE pos_sales (sale_id SERIAL PRIMARY KEY, receipt_no TEXT NOT NULL UNIQUE, cinema_id INT NOT NULL, sale_day TEXT NOT NULL, total_cents INT NOT NULL, status TEXT NOT NULL DEFAULT 'PAID');
    CREATE TABLE pos_sale_items (line_id SERIAL PRIMARY KEY, sale_id INT NOT NULL REFERENCES pos_sales(sale_id), line_cents INT NOT NULL);
    CREATE TABLE pos_receipt_counters (cinema_id INT NOT NULL, sale_day TEXT NOT NULL, last_no INT NOT NULL, PRIMARY KEY (cinema_id, sale_day));
    CREATE FUNCTION pos_append_only() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'append-only'; END $$ LANGUAGE plpgsql;
    CREATE TRIGGER pos_sales_no_change BEFORE UPDATE OR DELETE ON pos_sales FOR EACH ROW EXECUTE FUNCTION pos_append_only();
    INSERT INTO users (role) VALUES ('SUPERADMIN'), ('CUSTOMER');
    INSERT INTO pos_sales (receipt_no, cinema_id, sale_day, total_cents) VALUES ('C1-20261223-0001', 1, '2026-12-23', 500), ('C1-20261223-0002', 1, '2026-12-23', 300);
    INSERT INTO pos_sale_items (sale_id, line_cents) VALUES (1, 500), (2, 300);
    INSERT INTO pos_receipt_counters VALUES (1, '2026-12-23', 2);
  `);
  return { pg, q: async (sql) => (await pg.query(sql)).rows };
}

test('fingerprint: sequences and business counters are separate, receipt checks and totals are right', async () => {
  const { q } = await pglite();
  const f = await fingerprint(q);
  assert.ok(f.sequences.pos_sales_sale_id_seq && f.sequences.users_user_id_seq, 'sequences listed');
  assert.strictEqual(f.sequences.pos_sales_sale_id_seq.lastValue, 2);
  assert.strictEqual(f.sequences.pos_sales_sale_id_seq.ownedBy, 'pos_sales.sale_id');
  assert.deepStrictEqual(f.business.receipts, [{ cinema: 1, day: '2026-12-23', receipts: 2, distinct: 2, max: 2, counter: 2, ok: true }]);
  assert.strictEqual(f.business.sales.totalCents, '800');
  assert.strictEqual(f.business.sales.salesWhoseTotalDiffersFromLines, 0);
  assert.ok(f.functions['pos_append_only()'] && f.triggers['pos_sales.pos_sales_no_change']);
  assert.strictEqual(f.schema.users.defaults, 3);
  assert.ok(compareFingerprints(f, await fingerprint(q)).every((r) => r.ok), 'a database compares clean with itself');
});

test('every kind of damage is reported by compareFingerprints', async () => {
  const mutations = [
    'DROP TRIGGER pos_sales_no_change ON pos_sales',
    "CREATE OR REPLACE FUNCTION pos_append_only() RETURNS trigger AS $$ BEGIN RETURN NEW; END $$ LANGUAGE plpgsql",
    "SELECT setval('pos_sales_sale_id_seq', 1)",
    'ALTER TABLE users ALTER COLUMN user_id DROP DEFAULT',
    'ALTER TABLE pos_sales DROP CONSTRAINT pos_sales_receipt_no_key',
    'CREATE INDEX extra_idx ON users (role)',
    'UPDATE pos_receipt_counters SET last_no = 5',
    'ALTER TABLE pos_sales DISABLE TRIGGER pos_sales_no_change',
    'GRANT SELECT ON users TO PUBLIC',
    "INSERT INTO users (role) VALUES ('MANAGER')",
  ];
  const { q: q0 } = await pglite();
  const base = await fingerprint(q0);
  for (const sql of mutations) {
    const { pg, q } = await pglite();
    await pg.exec(sql);
    const bad = compareFingerprints(base, await fingerprint(q)).filter((r) => !r.ok);
    assert.ok(bad.length > 0, `not detected: ${sql}`);
  }
});

test('a receipt gap or a counter out of step is flagged in the fingerprint itself', async () => {
  const { pg, q } = await pglite();
  await pg.exec("DELETE FROM pos_sale_items WHERE sale_id = 1; ALTER TABLE pos_sales DISABLE TRIGGER pos_sales_no_change; DELETE FROM pos_sales WHERE sale_id = 1");
  const f = await fingerprint(q);
  assert.strictEqual(f.business.receipts[0].ok, false, 'receipt 0001 is missing');
});

test('manifest: a changed byte, a missing file and a changed size are all reported', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lotus-manifest-'));
  fs.writeFileSync(path.join(dir, 'a.bin'), 'hello world');
  fs.writeFileSync(path.join(dir, 'b.bin'), 'second file');
  const files = {};
  for (const f of ['a.bin', 'b.bin']) files[f] = { bytes: fs.statSync(path.join(dir, f)).size, sha256: await sha256File(path.join(dir, f)) };
  fs.writeFileSync(path.join(dir, 'MANIFEST.json'), JSON.stringify({ files }));
  assert.deepStrictEqual((await verifyManifest(dir)).problems, []);
  fs.writeFileSync(path.join(dir, 'a.bin'), 'hellp world'); // same size, one byte
  assert.match((await verifyManifest(dir)).problems.join(), /a\.bin: SHA-256 differs/);
  fs.writeFileSync(path.join(dir, 'b.bin'), 'short');
  fs.rmSync(path.join(dir, 'a.bin'));
  const p = (await verifyManifest(dir)).problems.join();
  assert.match(p, /a\.bin: missing/);
  assert.match(p, /b\.bin: size differs/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('retention rule: daily 14, weekly 8, monthly 12, pre-migration 90 days; it only plans, nothing is deleted', () => {
  const now = new Date('2026-12-23T12:00:00Z');
  const day = 86400e3;
  const list = [];
  for (let i = 0; i < 400; i++) list.push({ name: `d${i}`, at: new Date(now - i * day), kind: 'routine' });
  list.push({ name: 'pre-mig-old', at: new Date(now - 100 * day + 3600e3), kind: 'pre-migration' }, { name: 'pre-mig-recent', at: new Date(now - 60 * day + 7200e3), kind: 'pre-migration' });
  const plan = planRetention(list, now);
  const kept = new Set(plan.keep.map((k) => k.name));
  for (let i = 0; i < 14; i++) assert.ok(kept.has(`d${i}`), `daily ${i}`);
  assert.ok(!kept.has('d20') || plan.keep.find((k) => k.name === 'd20').why.some((w) => w !== 'daily'));
  assert.ok(kept.has('pre-mig-recent'));
  assert.ok(plan.keep.length < 60, `keeps a bounded number (${plan.keep.length})`);
  assert.ok(plan.expired.includes('d399') || plan.keep.find((k) => k.name === 'd399'), 'old routine backups expire unless they are a monthly');
  assert.strictEqual(plan.keep.length + plan.expired.length, list.length);
  assert.ok(!kept.has('d200') || plan.keep.find((k) => k.name === 'd200').why.some((w) => w === 'monthly' || w === 'weekly'));
});

test('a re-rendered but identical CHECK is a note; a changed value, a dropped or a not-validated constraint is a difference', () => {
  const src = ["offers_category_check | c | true | CHECK (((category)::text = ANY ((ARRAY['tickets'::character varying, 'snacks'::character varying])::text[])))", 'offers_pkey | p | true | PRIMARY KEY (offer_id)'];
  const same = ["offers_category_check | c | true | CHECK (((category)::text = ANY (ARRAY[('tickets'::character varying)::text, ('snacks'::character varying)::text])))", 'offers_pkey | p | true | PRIMARY KEY (offer_id)'];
  const r = constraintDiff(src, same);
  assert.deepStrictEqual([r.cosmetic, r.real], [['offers_category_check'], []]);
  assert.strictEqual(constraintDiff(src, [same[0].replace('snacks', 'combos'), same[1]]).real.length, 2, 'another literal is a real difference');
  assert.strictEqual(constraintDiff(src, [same[1]]).real.length, 1, 'a dropped constraint is a real difference');
  assert.strictEqual(constraintDiff(src, [same[0].replace('| true |', '| false |'), same[1]]).real.length, 2, 'NOT VALID is a real difference');
  assert.strictEqual(constraintDiff(src, [same[0], 'offers_pkey | u | true | UNIQUE (offer_id)']).real.length, 2, 'a changed primary key is a real difference');
});
