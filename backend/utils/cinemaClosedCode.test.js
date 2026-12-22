// cinemaClosedCode: the one-cinema closed rule, and the row lock it asks for on Postgres.
const test = require('node:test');
const assert = require('node:assert');
const Database = require('better-sqlite3');
const { cinemaClosedCode } = require('./showtimeBranch');

const dbWith = (rows, cols = 'is_active INTEGER, status TEXT') => {
  const raw = new Database(':memory:');
  raw.exec(`CREATE TABLE branches (branch_id INTEGER PRIMARY KEY, cinema_id INTEGER, ${cols})`);
  for (const r of rows) raw.prepare(`INSERT INTO branches (cinema_id, ${Object.keys(r).join(',')}) VALUES (1, ${Object.keys(r).map(() => '?').join(',')})`).run(...Object.values(r));
  return { prepare: (sql) => ({ all: async (...p) => raw.prepare(sql).all(...p) }) };
};
const code = async (rows, opts) => (await cinemaClosedCode(dbWith(rows), 1, opts)).code;

test('open, temporarily closed, inactive, switched off', async () => {
  assert.strictEqual(await code([{ is_active: 1, status: 'ACTIVE' }]), null);
  assert.strictEqual(await code([{ is_active: 1, status: 'TEMPORARILY_CLOSED' }]), 'BRANCH_TEMP_CLOSED');
  assert.strictEqual(await code([{ is_active: 1, status: 'INACTIVE' }]), 'BRANCH_INACTIVE');
  assert.strictEqual(await code([{ is_active: 0, status: 'ACTIVE' }]), 'BRANCH_INACTIVE');
  assert.strictEqual(await code([{ is_active: 0, status: 'TEMPORARILY_CLOSED' }]), 'BRANCH_TEMP_CLOSED');
});

test('two branches on one cinema: an open one wins, then temporarily closed', async () => {
  assert.strictEqual(await code([{ is_active: 0, status: 'INACTIVE' }, { is_active: 1, status: 'ACTIVE' }]), null);
  assert.strictEqual(await code([{ is_active: 0, status: 'INACTIVE' }, { is_active: 1, status: 'TEMPORARILY_CLOSED' }]), 'BRANCH_TEMP_CLOSED');
});

test('a cinema with no branch row is open', async () => {
  assert.strictEqual(await code([]), null);
});

test('no status column (SQLite demo, or before the branch status migration): only is_active counts', async () => {
  const demo = (v) => dbWith([{ is_active: v }], 'is_active INTEGER');
  const a = await cinemaClosedCode(demo(1), 1);
  assert.deepStrictEqual([a.code, a.hasStatus], [null, false]);
  assert.strictEqual((await cinemaClosedCode(demo(0), 1)).code, 'BRANCH_INACTIVE');
  // the answer from the first call is passed back in for the in-transaction call
  assert.strictEqual((await cinemaClosedCode(demo(0), 1, { hasStatus: false })).code, 'BRANCH_INACTIVE');
});

test('no branches table: open', async () => {
  const raw = new Database(':memory:');
  const r = await cinemaClosedCode({ prepare: (sql) => ({ all: async () => raw.prepare(sql).all() }) }, 1);
  assert.deepStrictEqual([r.code, r.hasStatus], [null, null]);
  assert.deepStrictEqual(await cinemaClosedCode({ prepare: () => { throw new Error('must not query'); } }, 1, { hasStatus: null }), { code: null, hasStatus: null });
});

test('lock: true reads the branch rows FOR SHARE, and only then', async () => {
  const seen = [];
  const db = { prepare: (sql) => ({ all: async () => { seen.push(sql); return []; } }) };
  await cinemaClosedCode(db, 1, { hasStatus: true, lock: true });
  await cinemaClosedCode(db, 1, { hasStatus: true });
  assert.match(seen[0], / FOR SHARE$/);
  assert.doesNotMatch(seen[1], /FOR SHARE/);
});

test('a database error other than a missing table or column is not hidden', async () => {
  const db = { prepare: () => ({ all: async () => { throw new Error('connection lost'); } }) };
  await assert.rejects(cinemaClosedCode(db, 1), /connection lost/);
});
