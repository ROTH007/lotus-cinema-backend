// Account lifecycle against a REAL Postgres connection pool: the migration, the last-active-Superadmin race, the double submit, the
// database trigger on its own, the rollback, and how long the account lookup in `auth` takes. Not part of `npm test`.
//
// It WRITES (it applies sql/account_lifecycle.postgres.sql and creates two test Superadmins that can never be deleted), so run it only
// on an isolated, disposable test database, never on shared TEST data and never on production. It refuses to start without the flag.
//
//   TEST_DATABASE_URL=<isolated database> node accounts/pgPoolCheck.js --isolated-test-database --expect-endpoint=<ep-... of the isolated branch>
//
// The database comes from TEST_DATABASE_URL only, and the script refuses unless the host starts with the endpoint you name.
// It prints counts and timings, never a connection string or a password.
process.env.USE_POSTGRES = 'true';
process.env.JWT_SECRET ||= 'pool-check-only';
if (!process.argv.includes('--isolated-test-database')) { console.error('Refusing to run: pass --isolated-test-database to confirm this is a disposable database.'); process.exit(2); }
{
  const expect = (process.argv.find((a) => a.startsWith('--expect-endpoint=')) || '').split('=')[1];
  if (!process.env.TEST_DATABASE_URL) { console.error('Refusing to run: set TEST_DATABASE_URL.'); process.exit(2); }
  if (!expect) { console.error('Refusing to run: pass --expect-endpoint=<ep-... of the isolated branch>.'); process.exit(2); }
  const host = new URL(process.env.TEST_DATABASE_URL).hostname;
  if (!host.startsWith(expect)) { console.error(`Refusing to run: TEST_DATABASE_URL points at ${host.split('.')[0]}, not ${expect}.`); process.exit(2); }
  process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
  console.log(`target verified: ${host.split('.')[0]}`);
}
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const bcryptjs = require('bcryptjs');

const ROOT = path.join(__dirname, '..', '..');
const sqlFile = (f) => fs.readFileSync(path.join(ROOT, 'sql', f), 'utf8');
const PW = 'pool-check-password-1';
const ms = (t0) => Number(process.hrtime.bigint() - t0) / 1e6;
const pct = (a, p) => a.slice().sort((x, y) => x - y)[Math.min(a.length - 1, Math.floor((p / 100) * a.length))];
let ok = 0;
const startedAt = new Date().toISOString();
const check = (label, cond, extra) => { if (!cond) { console.log('FAIL', label, extra === undefined ? '' : JSON.stringify(extra)); process.exitCode = 1; } else ok++; };

(async () => {
  const adapter = require('../db/postgres-adapter');
  await adapter.initPool();
  const pg = adapter.makeDb();
  const pool = adapter.pool;
  require.cache[require.resolve('../db')] = { exports: { getDb: () => pg, USE_POSTGRES: true, USE_ORACLE: false }, loaded: true };
  const { perform } = require('./lifecycle');
  const { hashPassword } = require('../utils/password');
  const q = async (s, p) => (await pool.query(s, p)).rows;

  // ---- before: what is there, and a fingerprint of it
  const OLD = 'user_id, username, email, password_hash, role, full_name, phone, created_at, google_id, picture_url, cinema_id';
  const fingerprint = async () => JSON.stringify((await q(`SELECT ${OLD} FROM users WHERE username NOT LIKE 'lc_check_%' ORDER BY user_id`)));
  const counts = async () => (await q("SELECT (SELECT COUNT(*) FROM pos_sales) s, (SELECT COUNT(*) FROM pos_void_requests) r, (SELECT COUNT(*) FROM pos_voids) v, (SELECT COUNT(*) FROM audit_log) a"))[0];
  const hasCols = async () => Number((await q("SELECT COUNT(*) n FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'users' AND column_name = 'status'"))[0].n) === 1;
  const before = await fingerprint();
  const c0 = await counts();
  console.log(`before: migrated=${await hasCols()} users=${(await q('SELECT COUNT(*) n FROM users'))[0].n} sales=${c0.s} void_requests=${c0.r} voids=${c0.v}`);

  // ---- apply the migration (twice: the second must change nothing)
  if (!(await hasCols())) await pool.query(sqlFile('account_lifecycle.postgres.sql'));
  await pool.query(sqlFile('account_lifecycle.postgres.sql'));
  check('migration applied, existing users untouched', (await fingerprint()) === before);
  const defaults = (await q("SELECT COUNT(*) n FROM users WHERE username NOT LIKE 'lc_check_%' AND status = 'ACTIVE' AND token_version = 0 AND must_change_password = 0"))[0].n;
  check('everyone starts active with version 0', Number(defaults) === Number((await q("SELECT COUNT(*) n FROM users WHERE username NOT LIKE 'lc_check_%'"))[0].n));
  const c1 = await counts();
  check('no sale, void request, void or earlier audit row changed', c1.s === c0.s && c1.r === c0.r && c1.v === c0.v && c1.a === c0.a);

  // ---- two test Superadmins (never deletable) and a known password for the existing one is NOT touched: we use only our own
  const hash = await hashPassword(PW);
  for (const name of ['lc_check_a', 'lc_check_b']) {
    await pool.query("INSERT INTO users (username, email, password_hash, role, status) VALUES ($1, $2, $3, 'SUPERADMIN', 'ACTIVE') ON CONFLICT (username) DO UPDATE SET password_hash = EXCLUDED.password_hash, status = 'ACTIVE'", [name, `${name}@pool-check.invalid`, hash]);
  }
  const ids = Object.fromEntries((await q("SELECT user_id, username FROM users WHERE username LIKE 'lc_check_%'")).map((r) => [r.username, Number(r.user_id)]));
  const A = { id: ids.lc_check_a, role: 'SUPERADMIN' }, B = { id: ids.lc_check_b, role: 'SUPERADMIN' };
  const others = (await q("SELECT user_id FROM users WHERE role = 'SUPERADMIN' AND status = 'ACTIVE' AND username NOT LIKE 'lc_check_%' ORDER BY user_id")).map((r) => Number(r.user_id));
  const body = (extra) => ({ reason: 'pool check: race between two Superadmins', actorPassword: PW, ...extra });
  // leave exactly A and B active: suspend the real Superadmin(s) for the duration (restored at the end)
  for (const id of others) await pool.query("UPDATE users SET status = 'SUSPENDED', token_version = token_version + 1 WHERE user_id = $1", [id]);
  check('exactly two active Superadmins before the race', Number((await q("SELECT COUNT(*) n FROM users WHERE role = 'SUPERADMIN' AND status = 'ACTIVE'"))[0].n) === 2);

  // ---- R1: A and B suspend each other at the same moment, 12 rounds
  let wins = 0, refused = 0, bothWon = 0, zeroActive = 0;
  for (let i = 0; i < 12; i++) {
    const res = await Promise.allSettled([perform('suspend', A, B.id, body(), { ip: '203.0.113.1' }), perform('suspend', B, A.id, body(), { ip: '203.0.113.2' })]);
    const won = res.filter((r) => r.status === 'fulfilled').length;
    wins += won; refused += 2 - won;
    if (won === 2) bothWon++;
    if (Number((await q("SELECT COUNT(*) n FROM users WHERE role = 'SUPERADMIN' AND status = 'ACTIVE'"))[0].n) === 0) zeroActive++;
    for (const r of res) if (r.status === 'rejected') check('the loser got a clean refusal', ['LAST_SUPERADMIN', 'CHANGED', 'BAD_STATE'].includes(r.reason && r.reason.body && r.reason.body.code) || /last active SUPERADMIN/.test(String(r.reason && r.reason.message)), String(r.reason && r.reason.message));
    // put both back for the next round (reactivate from suspended needs the winner's session: do it directly, the rules are not under test here)
    await pool.query("UPDATE users SET status = 'ACTIVE' WHERE user_id IN ($1, $2)", [A.id, B.id]);
  }
  check('R1: never both, never zero', bothWon === 0 && zeroActive === 0, { wins, refused, bothWon, zeroActive });
  console.log(`R1 two Superadmins removing each other, 12 rounds: ${wins} won, ${refused} refused, both won ${bothWon}, zero active ${zeroActive}`);

  // ---- R2: the same action twice at once (double click): exactly one applies
  const t = (await pool.query("INSERT INTO users (username, email, password_hash, role, cinema_id) VALUES ('lc_check_till', 'lc_check_till@pool-check.invalid', $1, 'MANAGER', NULL) ON CONFLICT (username) DO UPDATE SET status = 'ACTIVE' RETURNING user_id", [hash])).rows[0].user_id;
  await pool.query("UPDATE users SET status = 'ACTIVE' WHERE user_id = $1", [t]);
  const dbl = await Promise.allSettled([perform('suspend', A, Number(t), body(), {}), perform('suspend', A, Number(t), body(), {}), perform('suspend', B, Number(t), body(), {})]);
  const applied = dbl.filter((r) => r.status === 'fulfilled').length;
  check('R2: a double submit applies once', applied === 1, dbl.map((r) => r.status));
  const rows = Number((await q("SELECT COUNT(*) n FROM audit_log WHERE entity = 'user' AND entity_id = $1 AND action = 'ACCOUNT_SUSPENDED' AND created_at >= $2", [t, startedAt]))[0].n);
  check('R2: exactly one audit row', rows === 1, { rows });
  console.log(`R2 triple submit: ${applied} applied, audit rows ${rows}`);

  // ---- R4: the trigger on its own: two plain UPDATEs from two connections, no application checks at all
  await pool.query("UPDATE users SET status = 'ACTIVE' WHERE user_id IN ($1, $2)", [A.id, B.id]);
  let raw = { ok: 0, floor: 0, other: 0 };
  for (let i = 0; i < 12; i++) {
    const c1 = await pool.connect(), c2 = await pool.connect();
    try {
      const run = (c, id) => c.query("UPDATE users SET status = 'SUSPENDED' WHERE user_id = $1", [id]).then(() => 'ok', (e) => (/last active SUPERADMIN/.test(e.message) ? 'floor' : 'other:' + e.message));
      const res = await Promise.all([run(c1, A.id), run(c2, B.id)]);
      for (const r of res) r === 'ok' ? raw.ok++ : r === 'floor' ? raw.floor++ : raw.other++;
    } finally { c1.release(); c2.release(); }
    await pool.query("UPDATE users SET status = 'ACTIVE' WHERE user_id IN ($1, $2)", [A.id, B.id]);
  }
  check('R4: the trigger alone lets exactly one of two simultaneous removals through, every round', raw.ok === 12 && raw.floor === 12 && raw.other === 0, raw);
  console.log(`R4 trigger only (no application code), 12 rounds: ${raw.ok} allowed, ${raw.floor} refused by the floor, ${raw.other} other`);

  // ---- the lookup `auth` does on every request
  const lat = [];
  for (let i = 0; i < 300; i++) { const t0 = process.hrtime.bigint(); await pg.prepare('SELECT user_id, role, status, token_version, must_change_password, password_expires_at, cinema_id FROM users WHERE user_id = ?').get(A.id); lat.push(ms(t0)); }
  const ping = [];
  for (let i = 0; i < 300; i++) { const t0 = process.hrtime.bigint(); await pool.query('SELECT 1'); ping.push(ms(t0)); }
  console.log(`auth account lookup over the pool, 300 sequential: p50 ${pct(lat, 50).toFixed(1)} ms, p95 ${pct(lat, 95).toFixed(1)} ms; bare SELECT 1: p50 ${pct(ping, 50).toFixed(1)} ms, p95 ${pct(ping, 95).toFixed(1)} ms`);
  const conc = []; const t1 = process.hrtime.bigint();
  await Promise.all(Array.from({ length: 200 }, async () => { const t0 = process.hrtime.bigint(); await pg.prepare('SELECT user_id, role, status, token_version, must_change_password, password_expires_at, cinema_id FROM users WHERE user_id = ?').get(A.id); conc.push(ms(t0)); }));
  console.log(`200 lookups at once: ${(ms(t1)).toFixed(0)} ms total, p50 ${pct(conc, 50).toFixed(1)} ms, p95 ${pct(conc, 95).toFixed(1)} ms`);

  // ---- clean up the race fixtures, restore the real Superadmin(s)
  await pool.query("UPDATE users SET status = 'ACTIVE' WHERE user_id IN ($1, $2)", [A.id, B.id]);
  for (const id of others) await pool.query("UPDATE users SET status = 'ACTIVE' WHERE user_id = $1", [id]);
  await pool.query("UPDATE users SET status = 'DEACTIVATED' WHERE username = 'lc_check_till'");
  check('the real Superadmin(s) are active again', Number((await q("SELECT COUNT(*) n FROM users WHERE role = 'SUPERADMIN' AND status = 'ACTIVE' AND username NOT LIKE 'lc_check_%'"))[0].n) === others.length);
  check('the data fingerprint is still the same', (await fingerprint()) === before);
  const c2 = await counts();
  check('sales, void requests and voids are unchanged', c2.s === c0.s && c2.r === c0.r && c2.v === c0.v);

  // ---- rollback: refused while something is not active; then it runs; then the migration applies again
  await pool.query("UPDATE users SET status = 'SUSPENDED' WHERE username = 'lc_check_till'");
  let refusedMsg = '';
  try { await pool.query(sqlFile('account_lifecycle.rollback.postgres.sql')); } catch (e) { refusedMsg = e.message; await pool.query('ROLLBACK').catch(() => {}); }
  check('rollback refuses while an account is suspended', /rollback refused/.test(refusedMsg), refusedMsg);
  check('...and the migration is still in place', await hasCols());
  await pool.query("UPDATE users SET status = 'ACTIVE' WHERE username = 'lc_check_till'");
  await pool.query(sqlFile('account_lifecycle.rollback.postgres.sql'));
  check('rollback removed the columns', !(await hasCols()));
  check('...and left every user row as it was', (await fingerprint()) === before);
  await pool.query(sqlFile('account_lifecycle.postgres.sql'));
  check('the migration applies again after a rollback', await hasCols());
  await pool.query("UPDATE users SET status = 'DEACTIVATED' WHERE username LIKE 'lc_check_%' AND role <> 'SUPERADMIN'");
  console.log(`${ok} checks passed${process.exitCode ? ', SOME FAILED' : ''}`);
  await pool.end();
})().catch((e) => { console.error('ERROR', e.message); process.exit(1); });
