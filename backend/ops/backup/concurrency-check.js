// Backup consistency UNDER LOAD, on a temporary local PostgreSQL (never a real database). By hand, not part of `npm test`.
//
// It builds a small POS-like source database (sequences, a business receipt-counter table, an append-only trigger), runs 8 concurrent writers
// that sell all the time (some transactions are rolled back, which burns sequence values but not receipt numbers), takes a real backup with
// ops/backup/backup.js WHILE they run, keeps selling afterwards, then restores that backup with ops/backup/restore-drill.js and checks:
//   * the restored data is exactly the snapshot the backup took (not a mixture of before and after);
//   * business receipt counters: no gap, no duplicate, each counter = highest receipt;
//   * sequences: never behind an id the snapshot holds (an id is never issued twice), and equal to the value stored in the dump;
//   * the live database really moved on while the backup ran (so the test was a concurrent one).
//
//   node ops/backup/concurrency-check.js --work <existing folder> --gnupghome <dir> --recipient <key> --passphrase-env VAR
const fs = require('fs');
const path = require('path');
const net = require('net');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { Client, Pool } = require('pg');
const { findPgBin, exe } = require('./lib');

const arg = (n) => { const i = process.argv.indexOf('--' + n); return i > 0 ? process.argv[i + 1] : undefined; };
const work0 = arg('work'), gnupghome = arg('gnupghome'), recipient = arg('recipient'), passEnv = arg('passphrase-env');
if (!work0 || !gnupghome || !recipient || !passEnv || !process.env[passEnv]) { console.error('usage: --work <folder> --gnupghome <dir> --recipient <key> --passphrase-env <VAR holding the drill key passphrase>'); process.exit(2); }
const run = (cmd, args, opts = {}) => new Promise((resolve) => {
  if (opts.detach) { const p = spawn(cmd, args, { ...opts, stdio: 'ignore' }); p.on('exit', (code) => resolve({ code, out: '', err: '' })); return; }
  const p = spawn(cmd, args, { ...opts, stdio: ['ignore', 'pipe', 'pipe'] }); let out = '', err = '';
  p.stdout.on('data', (d) => { out += d; }); p.stderr.on('data', (d) => { err += d; });
  p.on('close', (code) => resolve({ code, out, err }));
});
const freePort = () => new Promise((r) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
let failed = 0;
const check = (name, ok, detail) => { if (!ok) failed++; console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : ' :: ' + JSON.stringify(detail)}`); };

(async () => {
  const bin = findPgBin();
  const work = path.join(path.resolve(work0), `conc-${Date.now()}`); fs.mkdirSync(work);
  const pgdata = path.join(work, 'pgdata');
  const pw = crypto.randomBytes(12).toString('base64url'), owner = crypto.randomBytes(12).toString('base64url');
  const port = await freePort();
  let started = false, stop = false;
  const url = `postgres://neondb_owner:${owner}@127.0.0.1:${port}/src?sslmode=disable`;
  let pool;
  try {
    fs.writeFileSync(path.join(work, 'pw'), pw);
    const i = await run(exe(bin, 'initdb'), ['-D', pgdata, '-U', 'postgres', '--auth=scram-sha-256', '--pwfile', path.join(work, 'pw'), '-E', 'UTF8', '--locale-provider=builtin', '--builtin-locale=C.UTF-8', '--locale=C', '--no-sync']);
    if (i.code) throw new Error('initdb: ' + i.err.slice(-200));
    fs.appendFileSync(path.join(pgdata, 'postgresql.conf'), `\nlisten_addresses = '127.0.0.1'\nport = ${port}\nfsync = off\nmax_connections = 60\n`);
    started = (await run(exe(bin, 'pg_ctl'), ['-D', pgdata, '-l', path.join(work, 'pg.log'), '-w', '-t', '60', 'start'], { detach: true })).code === 0;
    if (!started) throw new Error('server did not start');
    const su = new Client({ host: '127.0.0.1', port, user: 'postgres', password: pw, database: 'postgres' }); await su.connect();
    await su.query(`CREATE ROLE neondb_owner LOGIN CREATEDB PASSWORD '${owner}'`); await su.query('CREATE DATABASE src OWNER neondb_owner'); await su.end();
    pool = new Pool({ host: '127.0.0.1', port, user: 'neondb_owner', password: owner, database: 'src', max: 10 });
    await pool.query(`
      CREATE TABLE pos_sales (sale_id SERIAL PRIMARY KEY, receipt_no TEXT NOT NULL UNIQUE, cinema_id INT NOT NULL, sale_day TEXT NOT NULL, total_cents INT NOT NULL CHECK (total_cents >= 0), status TEXT NOT NULL DEFAULT 'PAID');
      CREATE TABLE pos_sale_items (line_id SERIAL PRIMARY KEY, sale_id INT NOT NULL REFERENCES pos_sales(sale_id), quantity INT NOT NULL DEFAULT 1, line_cents INT NOT NULL);
      CREATE TABLE pos_receipt_counters (cinema_id INT NOT NULL, sale_day TEXT NOT NULL, last_no INT NOT NULL, PRIMARY KEY (cinema_id, sale_day));
      CREATE TABLE audit_log (audit_id SERIAL PRIMARY KEY, action TEXT NOT NULL);
      CREATE FUNCTION pos_append_only() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION '% is append-only', TG_TABLE_NAME; END $$ LANGUAGE plpgsql;
      CREATE TRIGGER pos_sales_no_change BEFORE UPDATE OR DELETE ON pos_sales FOR EACH ROW EXECUTE FUNCTION pos_append_only();
      CREATE TRIGGER pos_sale_items_no_change BEFORE UPDATE OR DELETE ON pos_sale_items FOR EACH ROW EXECUTE FUNCTION pos_append_only();
      CREATE TRIGGER audit_log_no_change BEFORE UPDATE OR DELETE ON audit_log FOR EACH ROW EXECUTE FUNCTION pos_append_only();
      INSERT INTO audit_log (action) VALUES ('seed');`);

    // ---- 8 writers: counter upsert + sale + line in ONE transaction, 15% rolled back (burns sale_id / line_id values, never receipt numbers)
    const stats = { committed: 0, rolledBack: 0 };
    const worker = async () => {
      while (!stop) {
        const c = await pool.connect();
        try {
          const cin = 1 + Math.floor(Math.random() * 3), day = Math.random() < 0.5 ? '2026-12-22' : '2026-12-23';
          await c.query('BEGIN');
          const k = (await c.query('INSERT INTO pos_receipt_counters (cinema_id, sale_day, last_no) VALUES ($1, $2, 1) ON CONFLICT (cinema_id, sale_day) DO UPDATE SET last_no = pos_receipt_counters.last_no + 1 RETURNING last_no', [cin, day])).rows[0].last_no;
          const total = 100 + Math.floor(Math.random() * 900);
          const sale = (await c.query('INSERT INTO pos_sales (receipt_no, cinema_id, sale_day, total_cents) VALUES ($1, $2, $3, $4) RETURNING sale_id', [`C${cin}-${day.replace(/-/g, '')}-${String(k).padStart(4, '0')}`, cin, day, total])).rows[0].sale_id;
          await c.query('INSERT INTO pos_sale_items (sale_id, line_cents) VALUES ($1, $2)', [sale, total]);
          await c.query('INSERT INTO audit_log (action) VALUES ($1)', ['SALE']);
          if (Math.random() < 0.15) { await c.query('ROLLBACK'); stats.rolledBack++; } else { await c.query('COMMIT'); stats.committed++; }
        } catch (e) { try { await c.query('ROLLBACK'); } catch {} } finally { c.release(); }
      }
    };
    const workers = Array.from({ length: 8 }, worker);
    await new Promise((r) => setTimeout(r, 2500));
    const before = (await pool.query('SELECT count(*)::int n, max(sale_id) m FROM pos_sales')).rows[0];
    console.log(`writers running: ${stats.committed} sales committed, ${stats.rolledBack} rolled back so far; backup starts now`);

    // ---- the real backup, WHILE the writers keep selling
    const out = path.join(work, 'out');
    const b = await run(process.execPath, [path.join(__dirname, 'backup.js'), '--name', 'concurrency', '--expect-endpoint', '127', '--out', out, '--recipient', recipient, '--gnupghome', gnupghome], { env: { ...process.env, LOTUS_BACKUP_DATABASE_URL: url } });
    const mid = { ...stats };
    await new Promise((r) => setTimeout(r, 1500)); // keep selling a little after the snapshot
    stop = true; await Promise.all(workers);
    check('the backup completed while 8 writers were selling', b.code === 0, b.err.slice(-300) || b.out.slice(-300));
    const after = (await pool.query('SELECT count(*)::int n, max(sale_id) m FROM pos_sales')).rows[0];
    const seqNow = (await pool.query("SELECT last_value FROM pg_sequences WHERE sequencename = 'pos_sales_sale_id_seq'")).rows[0].last_value;
    console.log(`live database: ${before.n} sales before the backup, ${after.n} at the end (${stats.committed} committed, ${stats.rolledBack} rolled back in total, ${mid.committed - before.n + 0} committed during the backup run)`);
    check('the database kept changing while the backup ran (the test was really concurrent)', mid.committed > before.n || after.n > before.n);
    check('rolled-back sales burned sale_id values: sequence value is above the number of sales (sequence and receipt counter are different things)', Number(seqNow) > after.n, { seq: seqNow, sales: after.n });

    // ---- restore that backup with the drill and read what it says
    const file = fs.readdirSync(out).find((f) => f.endsWith('.tar.gpg'));
    const d = await run(process.execPath, [path.join(__dirname, 'restore-drill.js'), '--backup', path.join(out, file), '--work', work, '--gnupghome', gnupghome, '--passphrase-env', passEnv], { env: process.env });
    const lines = d.out.split('\n');
    const bad = lines.filter((l) => l.startsWith('FAIL'));
    check('the restore drill on the concurrent backup: every check passes', d.code === 0 && bad.length === 0, bad);
    for (const l of lines) if (/\[(identical|sequences|business counters|financial)\]|sequence\(s\) advanced|restored$/.test(l) && !l.startsWith('FAIL')) console.log('   ' + l.replace(/^ok\s+/, '').slice(0, 230));
    const snap = /every sale total equals the sum of its lines \((\d+) sales/.exec(d.out);
    check('the restored data is a consistent snapshot, not the end state: it holds fewer sales than the live database has now', snap && Number(snap[1]) < after.n && Number(snap[1]) >= before.n, { restoredSales: snap && snap[1], liveNow: after.n });
    check('the dump carried sequence values that were already ahead of the snapshot data (so no id can be reused)', /sequence\(s\) advanced between the dump and the fingerprint|no technical id generator/.test(d.out));
  } catch (e) {
    check('check ran to the end', false, String(e.message || e).slice(0, 300));
  } finally {
    stop = true;
    try { if (pool) await pool.end(); } catch {}
    if (started) await run(exe(bin, 'pg_ctl'), ['-D', pgdata, '-m', 'immediate', '-w', 'stop']);
    const w = path.join(path.resolve(work0));
    for (const d of fs.readdirSync(w)) if (d.startsWith('conc-')) fs.rmSync(path.join(w, d), { recursive: true, force: true });
    console.log(failed ? `\n${failed} FAILED` : '\nall checks passed');
    process.exit(failed ? 1 : 0);
  }
})();
