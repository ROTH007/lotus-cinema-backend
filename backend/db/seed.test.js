// Seeding must never create a user, and no source file may hold a hard-coded password.
// Failure messages name files only; nothing here knows or prints any password.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const Database = require('better-sqlite3');

const root = path.join(__dirname, '..');
const NEUTRAL_LINE = 'no manager user: create one through the database';

function sources(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name.startsWith('.')) continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) sources(full, out);
    else if (e.name.endsWith('.js') && !e.name.endsWith('.test.js')) out.push(full);
  }
  return out;
}

test('no source file hashes a password written in the code', () => {
  const bad = sources(root).filter((f) => /hashSync\(\s*['"`]/.test(fs.readFileSync(f, 'utf8')));
  assert.deepStrictEqual(bad.map((f) => path.relative(root, f)), []);
});

test('neither seed function inserts users, and the demo accounts are gone from the code', () => {
  const src = fs.readFileSync(path.join(root, 'db', 'index.js'), 'utf8');
  for (const name of ['seed', 'seedPg']) {
    const start = src.indexOf(`async function ${name}(`);
    assert.ok(start >= 0, `${name} not found`);
    const next = src.slice(start + 10).search(/\n(async )?function |\n\/\*/);
    const body = src.slice(start, next < 0 ? undefined : start + 10 + next);
    assert.ok(!/INSERT INTO users/i.test(body), `${name} inserts users`);
    assert.ok(body.includes(NEUTRAL_LINE) || src.includes(NEUTRAL_LINE), 'neutral line missing');
  }
  assert.ok(!/\b(sophea|dara)\b|manager@lotus/.test(src));
});

test('a first run on an empty SQLite database seeds the catalogue but creates no user', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lotus-seed-'));
  const file = path.join(dir, 'seed.db');
  try {
    const run = spawnSync(process.execPath, ['-e', "require('./db').initDb().then(() => process.exit(0), (e) => { console.error(e.message); process.exit(1); })"], {
      cwd: root,
      encoding: 'utf8',
      timeout: 120_000,
      env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, LOTUS_DB_FILE: file },
    });
    assert.strictEqual(run.status, 0, run.stderr);
    assert.ok(run.stdout.includes(NEUTRAL_LINE));
    const db = new Database(file, { readonly: true });
    try {
      assert.strictEqual(db.prepare('SELECT COUNT(*) AS n FROM users').get().n, 0);
      assert.ok(db.prepare('SELECT COUNT(*) AS n FROM movies').get().n > 0);
      assert.ok(db.prepare('SELECT COUNT(*) AS n FROM halls').get().n > 0);
    } finally {
      db.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
