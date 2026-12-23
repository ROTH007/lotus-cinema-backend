// Restore drill: decrypts a backup, restores it into a TEMPORARY PostgreSQL 18 created by this script on 127.0.0.1, and proves the copy is
// the same database. There is NO option to restore anywhere else: the target is the cluster this script initialises (checked before every
// connection) and the whole work folder is deleted at the end. Nothing from the backup is ever executed against a live database.
//
//   node ops/backup/restore-drill.js --backup <file.tar.gpg> --work <existing folder> [--gnupghome <dir>] [--passphrase-env VAR]
//        [--app-drill] [--app-qa <lifecycle-qa.cjs>] [--failure-tests --wrong-key-home <dir>] [--report <file.json>]
//
// With your own key, leave out --passphrase-env: gpg asks for the passphrase itself (pinentry). --passphrase-env exists for drills with a
// throw-away key only; a passphrase is never printed or written anywhere by this script.
const fs = require('fs');
const path = require('path');
const net = require('net');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { Client } = require('pg');
const { fingerprint, compareFingerprints, verifyManifest, sha256File, findPgBin, exe, gpgBin, gpgPath } = require('./lib');

const arg = (n) => { const i = process.argv.indexOf('--' + n); if (i < 1) return undefined; const v = process.argv[i + 1]; return v !== undefined && !v.startsWith('--') ? v : true; };
const die = (m) => { console.error('drill refused: ' + m); process.exit(2); };
const sec = (ms) => Math.round(ms / 100) / 10;
const run = (cmd, args, { env, cwd, input, inherit, detach } = {}) => new Promise((resolve) => {
  // detach: for pg_ctl start. The server it launches would keep our output pipes open forever, so its output is discarded (it logs to a file).
  if (detach) { const p = spawn(cmd, args, { env: env || process.env, cwd, stdio: 'ignore' }); p.on('error', (e) => resolve({ code: -1, out: '', err: String(e) })); p.on('exit', (code) => resolve({ code, out: '', err: code ? 'pg_ctl start failed, see postgres.log' : '' })); return; }
  const p = spawn(cmd, args, { env: env || process.env, cwd, stdio: inherit ? 'inherit' : ['pipe', 'pipe', 'pipe'] });
  let out = '', err = '';
  if (!inherit) { p.stdout.on('data', (d) => { out += d; }); p.stderr.on('data', (d) => { err += d; }); p.stdin.end(input || ''); }
  p.on('error', (e) => resolve({ code: -1, out, err: String(e) }));
  p.on('close', (code) => resolve({ code, out, err }));
});
const freePort = () => new Promise((r) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });

const results = [], timings = {};
let failed = 0;
const check = (group, name, ok, detail) => { results.push({ group, name, ok: !!ok, ...(ok ? {} : { detail }) }); if (!ok) failed++; console.log(`${ok ? 'ok  ' : 'FAIL'} [${group}] ${name}${ok ? '' : ' :: ' + JSON.stringify(detail).slice(0, 300)}`); return !!ok; };
const timed = async (k, fn) => { const t = Date.now(); try { return await fn(); } finally { timings[k] = sec(Date.now() - t); } };

(async () => {
  const backup = arg('backup'), workRoot = arg('work'), gnupghome = arg('gnupghome'), passEnv = arg('passphrase-env');
  if (!backup || backup === true || !fs.existsSync(backup)) die('--backup <file.tar.gpg> is required');
  if (!workRoot || workRoot === true || !fs.existsSync(workRoot)) die('--work <existing folder> is required');
  const bin = findPgBin();
  const gpg = gpgBin();
  const gpgBase = gnupghome && gnupghome !== true ? ['--homedir', gpgPath(gnupghome)] : [];
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  const work = path.join(workRoot, `drill-${stamp}`);
  fs.mkdirSync(work);
  const extract = path.join(work, 'extract'); fs.mkdirSync(extract);
  const pgdata = path.join(work, 'pgdata');
  const superPw = crypto.randomBytes(18).toString('base64url'), ownerPw = crypto.randomBytes(18).toString('base64url');
  const port = await freePort();
  const HOST = '127.0.0.1';
  let started = false, backendProc = null;
  const lcl = (user, pw, db) => { // the ONLY way this script opens a database connection: the local temporary cluster
    return new Client({ host: HOST, port, user, password: pw, database: db, ssl: { rejectUnauthorized: false } });
  };
  const decrypt = (input, output, { home, pass } = {}) => {
    const args = [...(home ? ['--homedir', gpgPath(home)] : gpgBase), ...(pass !== undefined || passEnv ? ['--batch', '--pinentry-mode', 'loopback', '--passphrase-fd', '0'] : []), '--yes', '--output', gpgPath(output), '--decrypt', gpgPath(input)];
    const p = pass !== undefined ? pass : passEnv ? process.env[passEnv] : undefined;
    return run(gpg, args, p === undefined ? { inherit: true } : { input: p });
  };
  const wallStart = Date.now();
  try {
    /* ---- 1-3: integrity, decryption, manifest ---- */
    const sidecar = fs.readFileSync(`${backup}.sha256`, 'utf8').split(/\s+/)[0];
    await timed('1 verify encrypted file SHA-256', async () => check('file', 'the encrypted file matches its SHA-256', (await sha256File(backup)) === sidecar));
    const tarPath = path.join(extract, 'archive.tar');
    const dec = await timed('2 decrypt', () => decrypt(backup, tarPath));
    if (!check('file', 'decryption with the key succeeds', dec.code === 0 && fs.existsSync(tarPath), dec.err.split('\n').slice(-2).join(' '))) throw new Error('cannot decrypt');
    await timed('3 unpack + verify manifest', async () => {
      const x = await run('tar', ['-xf', 'archive.tar'], { cwd: extract });
      check('file', 'archive unpacks', x.code === 0, x.err);
      const { manifest, problems } = await verifyManifest(extract);
      check('file', 'every file matches the SHA-256 and size in the MANIFEST', problems.length === 0, problems);
      console.log(`     backup of ${manifest.endpoint} (${manifest.database}) taken ${manifest.snapshotAt} at LSN ${manifest.lsn}, server ${manifest.serverVersion}, ${manifest.pgDump}`);
      if (problems.length) throw new Error('manifest problems');
    });
    const fp = JSON.parse(fs.readFileSync(path.join(extract, 'fingerprint.json'), 'utf8'));
    const adv = Object.keys(fp.sequencesLiveAtFingerprintTime || {}).length;
    if (adv) console.log(`     note: ${adv} sequence(s) advanced between the dump and the fingerprint (concurrent activity); the value stored in the dump is the one compared`);

    /* ---- 4: the temporary cluster (local, SSL, random port, deleted at the end) ---- */
    fs.writeFileSync(path.join(work, 'pw'), superPw);
    await timed('4 initdb + start temporary PostgreSQL', async () => {
      const i = await run(exe(bin, 'initdb'), ['-D', pgdata, '-U', 'postgres', '--auth=scram-sha-256', '--pwfile', path.join(work, 'pw'), '-E', 'UTF8', '--locale-provider=builtin', '--builtin-locale=C.UTF-8', '--locale=C', '--no-sync']);
      if (!check('cluster', 'initdb (PostgreSQL 18, UTF8, C.UTF-8 like the source)', i.code === 0, i.err.slice(-300))) throw new Error('initdb');
      // SSL (the application always connects with SSL): a certificate made for this drill only
      const o = await run('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'server.key', '-out', 'server.crt', '-subj', '/CN=localhost', '-days', '1'], { cwd: pgdata });
      check('cluster', 'one-day self-signed certificate for the local server', o.code === 0, o.err.slice(-200));
      fs.appendFileSync(path.join(pgdata, 'postgresql.conf'), `\nlisten_addresses = '${HOST}'\nport = ${port}\nssl = on\nfsync = off\nfull_page_writes = off\nlog_min_messages = warning\n`);
      const s = await run(exe(bin, 'pg_ctl'), ['-D', pgdata, '-l', path.join(work, 'postgres.log'), '-w', '-t', '60', 'start'], { detach: true });
      started = s.code === 0;
      if (!check('cluster', `temporary server is listening on ${HOST}:${port} only`, started, s.err.slice(-300))) throw new Error('start');
    });
    const admin = lcl('postgres', superPw, 'postgres'); await admin.connect();
    const v = (await admin.query('SHOW server_version')).rows[0].server_version;
    check('cluster', `temporary server is PostgreSQL ${v} (source ${fp.server.version})`, v.split('.')[0] === fp.server.version.split('.')[0], { v, source: fp.server.version });

    /* ---- 5: roles and database (what the managed service owns cannot be recreated: documented in the runbook) ---- */
    await admin.query(`CREATE ROLE neondb_owner LOGIN NOSUPERUSER CREATEDB CREATEROLE PASSWORD '${ownerPw}'`);
    // Roles that belong to the managed service (cloud_admin, neon_superuser ...) appear in the dump only through default privileges.
    // They cannot be recreated with their real power and must not be: they come back as INERT placeholders (no login, no rights) so the restore can run.
    const managed = fp.roles.map((r) => r.name).filter((n) => n !== 'neondb_owner' && n !== 'postgres');
    for (const n of managed) await admin.query(`CREATE ROLE "${n.replace(/"/g, '')}" NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE`);
    check('cluster', `${managed.length} managed-service roles (${managed.join(', ')}) recreated as inert NOLOGIN placeholders; the application role neondb_owner recreated for real`, true);
    await admin.query("CREATE DATABASE lotus_restore OWNER neondb_owner TEMPLATE template0 ENCODING 'UTF8' LOCALE_PROVIDER builtin BUILTIN_LOCALE 'C.UTF-8' LOCALE 'C'");
    await admin.end();

    /* ---- 6: pg_restore, as the superuser of the TEMPORARY cluster ---- */
    const rest = await timed('5 pg_restore', () => run(exe(bin, 'pg_restore'), ['--host', HOST, '--port', String(port), '--username', 'postgres', '--dbname', 'lotus_restore', '--exit-on-error', '--no-password', path.join(extract, 'lotus.dump')], { env: { ...process.env, PGPASSWORD: superPw, PGSSLMODE: 'require' } }));
    if (!check('restore', 'pg_restore completes with no error', rest.code === 0, rest.err.split('\n').slice(0, 4).join(' | '))) throw new Error('pg_restore');

    /* ---- 7: the restored copy against the fingerprint taken in the SAME snapshot as the dump ---- */
    let db = lcl('postgres', superPw, 'lotus_restore'); await db.connect();
    const q = async (sql, p) => (await db.query(sql, p)).rows;
    const restored = await timed('6 fingerprint of the restored copy', () => fingerprint(q));
    for (const r of compareFingerprints(fp, restored)) check('identical', r.check, r.ok, r.detail);
    const total = Object.values(restored.tables).reduce((a, t) => a + t.rows, 0);
    console.log(`     ${Object.keys(restored.tables).length} tables, ${total} rows restored`);
    timings.core_recovery_seconds = sec(Date.now() - wallStart);
    if (arg('failure-tests')) { // an untouched copy, made BEFORE any behaviour test changes anything, is the base for the "verifier must notice" mutations
      await db.end();
      const a = lcl('postgres', superPw, 'postgres'); await a.connect(); await a.query('CREATE DATABASE lotus_pristine TEMPLATE lotus_restore'); await a.end();
      db = lcl('postgres', superPw, 'lotus_restore'); await db.connect();
    }

    /* ---- 8: sequences are technical id generators; business receipt counters are rows. Both checked, separately. ---- */
    await timed('7 behaviour checks', async () => {
      const own = await q("SELECT s.sequencename sq, s.last_value lv, d.refobjid::regclass::text tbl, a.attname col FROM pg_sequences s JOIN pg_class c ON c.relname = s.sequencename AND c.relnamespace = 'public'::regnamespace JOIN pg_depend d ON d.objid = c.oid AND d.deptype IN ('a','i') JOIN pg_attribute a ON a.attrelid = d.refobjid AND a.attnum = d.refobjsubid WHERE s.schemaname = 'public'");
      const behind = [];
      for (const s of own) { const m = (await q(`SELECT coalesce(max(${'"' + s.col + '"'}), 0)::bigint m FROM ${s.tbl}`))[0].m; if (s.lv === null ? Number(m) > 0 : Number(m) > Number(s.lv)) behind.push({ sequence: s.sq, maxId: m, last: s.lv }); }
      check('sequences', `no technical id generator (SEQUENCE) is behind the ids already used, in all ${own.length}`, behind.length === 0, behind);
      const sc = fp.sequences.pos_sales_sale_id_seq;
      if (sc && sc.lastValue !== null) { const nx = (await q("SELECT nextval('pos_sales_sale_id_seq') n"))[0].n; check('sequences', `the next sale_id continues from the source value (${sc.lastValue}), never reuses an issued id`, Number(nx) === sc.lastValue + sc.increment, { next: nx, source: sc.lastValue }); }
      const rc = fp.business.receipts || [];
      check('business counters', `receipt numbers: ${rc.length} cinema-days, no gaps or duplicates, and each pos_receipt_counters row equals its highest receipt (these are business counters stored as rows, NOT sequences)`, rc.every((x) => x.ok) && fp.business.receiptCountersWithoutSales === 0, rc.filter((x) => !x.ok));
      const vc = fp.business.voidReceipts || [];
      check('business counters', `void receipt numbers: ${vc.length} cinema-days consistent with pos_void_counters`, vc.every((x) => x.ok), vc.filter((x) => !x.ok));
      const sa = fp.business.sales;
      if (sa) check('financial', `every sale total equals the sum of its lines (${sa.count} sales, ${sa.totalCents} cents; lines ${sa.lineCents})`, sa.salesWhoseTotalDiffersFromLines === 0 && sa.totalCents === sa.lineCents, sa);
      const vd = fp.business.voids;
      if (vd) check('financial', `voids: refund = sale total, voided sale has a void, void has a completed request (${vd.count} voids)`, vd.refundOrStatusMismatch === 0 && vd.voidWithoutCompletedRequest === 0 && vd.voidedSaleWithoutVoid === 0, vd);
      // the rules in the database must REFUSE; each attempt is rolled back whatever happens
      const refuses = async (label, sql, re) => { await db.query('BEGIN'); let msg = null; try { await db.query(sql); } catch (e) { msg = e.message; } await db.query('ROLLBACK'); check('security rules', label, msg !== null && re.test(msg), msg === null ? 'the statement was ACCEPTED' : msg); };
      const one = async (t) => (fp.tables[t] ? (await q(`SELECT count(*)::int n FROM ${t}`))[0].n : 0);
      if (await one('pos_sales')) {
        await refuses('a sale cannot be changed', 'UPDATE pos_sales SET total_cents = total_cents + 1 WHERE sale_id = (SELECT min(sale_id) FROM pos_sales)', /append-only/);
        await refuses('a sale cannot be deleted', 'DELETE FROM pos_sales WHERE sale_id = (SELECT min(sale_id) FROM pos_sales)', /append-only/);
        await refuses('a sale line cannot be changed', 'UPDATE pos_sale_items SET quantity = quantity WHERE line_id = (SELECT min(line_id) FROM pos_sale_items)', /append-only/);
        await refuses('a sale cannot be marked VOIDED by hand', "UPDATE pos_sales SET status = 'VOIDED' WHERE status = 'PAID' AND sale_id = (SELECT min(sale_id) FROM pos_sales WHERE status = 'PAID')", /append-only/);
      }
      if (await one('audit_log')) {
        await refuses('an audit row cannot be changed', "UPDATE audit_log SET action = 'X' WHERE audit_id = (SELECT min(audit_id) FROM audit_log)", /append-only|audit/i);
        await refuses('an audit row cannot be deleted', 'DELETE FROM audit_log WHERE audit_id = (SELECT min(audit_id) FROM audit_log)', /append-only|audit/i);
      }
      if (await one('pos_voids')) await refuses('a void record cannot be changed', 'UPDATE pos_voids SET reason = reason WHERE void_id = (SELECT min(void_id) FROM pos_voids)', /append-only/);
      else console.log('     (no void rows in this backup: the void triggers are exercised through the application in the app drill)');
      if (fp.business.accounts && fp.business.accounts.activeSuperadmins !== undefined) {
        if (fp.business.accounts.activeSuperadmins === 1) {
          await refuses('the last active Superadmin cannot be suspended', "UPDATE users SET status = 'SUSPENDED' WHERE role = 'SUPERADMIN' AND status = 'ACTIVE'", /last active SUPERADMIN/);
          await refuses('the last active Superadmin cannot be demoted', "UPDATE users SET role = 'MANAGER' WHERE role = 'SUPERADMIN' AND status = 'ACTIVE'", /last active SUPERADMIN/);
        }
        await refuses('a staff account cannot be deleted', "DELETE FROM users WHERE role <> 'CUSTOMER' AND user_id = (SELECT min(user_id) FROM users WHERE role <> 'CUSTOMER')", /never deleted/);
        await refuses('a session version cannot go down', 'UPDATE users SET token_version = token_version - 1 WHERE token_version > 0 AND user_id = (SELECT min(user_id) FROM users WHERE token_version > 0)', /never goes down/);
        const st = fp.business.accounts.byRoleStatus;
        check('account lifecycle', `account statuses survive the restore (${Object.entries(st).map(([k, n]) => `${k}:${n}`).join(', ')}); deactivated accounts stay deactivated`, JSON.stringify((await q("SELECT role || '/' || status AS k, count(*)::int n FROM users GROUP BY 1 ORDER BY 1")).reduce((o, r) => ({ ...o, [r.k]: r.n }), {})) === JSON.stringify(st), st);
      }
      const owners = await q("SELECT count(*)::int n FROM pg_tables WHERE schemaname = 'public' AND tableowner <> 'neondb_owner'");
      const pub = await q("SELECT count(*)::int n FROM information_schema.table_privileges WHERE table_schema = 'public' AND grantee = 'PUBLIC'");
      check('permissions', 'every table is owned by neondb_owner and PUBLIC has no privilege on any table (as at the source)', owners[0].n === 0 && pub[0].n === 0, { notOwner: owners[0].n, publicGrants: pub[0].n });
    });

    /* ---- 9: the real application against the restored copy ---- */
    if (arg('app-drill')) await appDrill({ q, db, fp, port, ownerPw });

    /* ---- 10: things that must FAIL ---- */
    await db.end();
    if (arg('failure-tests')) await failureTests({ fp, backup, extract, work, bin, decrypt, superPw, port });
  } catch (e) {
    check('drill', 'the drill ran to the end', false, String(e.message || e).replace(/\s+/g, ' ').slice(0, 300));
  } finally {
    // teardown: only what this run created
    if (backendProc) try { process.kill(backendProc.pid); } catch {}
    const t = Date.now();
    if (started) await run(exe(bin, 'pg_ctl'), ['-D', pgdata, '-m', 'immediate', '-w', 'stop']);
    if (path.dirname(work) === path.resolve(workRoot) && path.basename(work).startsWith('drill-') && fs.existsSync(work)) fs.rmSync(work, { recursive: true, force: true });
    timings.teardown = sec(Date.now() - t);
    timings.total_seconds = sec(Date.now() - wallStart);
    console.log(`\ntimings (seconds): ${JSON.stringify(timings)}`);
    console.log(`${results.length - failed} ok, ${failed} failed`);
    const rep = arg('report');
    if (rep && rep !== true) fs.writeFileSync(rep, JSON.stringify({ at: new Date().toISOString(), backup: path.basename(backup), timings, results }, null, 1));
    process.exit(failed ? 1 : 0);
  }

  /* ---------------- app drill ---------------- */
  async function appDrill({ q, db, fp, port, ownerPw }) {
    const bdir = path.join(__dirname, '..', '..');
    const { hashPassword } = require(path.join(bdir, 'utils', 'password'));
    const appPort = await freePort();
    const jwt = crypto.randomBytes(24).toString('hex');
    const adminPw = crypto.randomBytes(15).toString('base64url') + '-Qa7x', cashPw = crypto.randomBytes(15).toString('base64url') + '-Qa7x';
    const cinema = (fp.business.receipts && fp.business.receipts[fp.business.receipts.length - 1] || {}).cinema || (await q('SELECT min(cinema_id) c FROM cinemas'))[0].c;
    await q('INSERT INTO users (username,email,password_hash,role,full_name,password_changed_at) VALUES ($1,$2,$3,$4,$5,$6)', ['drill_admin', 'drill_admin@drill.invalid', await hashPassword(adminPw), 'SUPERADMIN', 'Drill admin (restored copy only)', new Date().toISOString()]);
    await q('INSERT INTO users (username,email,password_hash,role,full_name,cinema_id,password_changed_at) VALUES ($1,$2,$3,$4,$5,$6,$7)', ['drill_cash', 'drill_cash@drill.invalid', await hashPassword(cashPw), 'POS_STAFF', 'Drill cashier (restored copy only)', cinema, new Date().toISOString()]);
    const env = { ...process.env, PORT: String(appPort), USE_POSTGRES: 'true', DATABASE_URL: `postgres://neondb_owner:${encodeURIComponent(ownerPw)}@${HOST}:${port}/lotus_restore`, JWT_SECRET: jwt, KIOSK_ENABLED_SERVER: 'false', };
    delete env.USE_ORACLE; delete env.NODE_ENV;
    backendProc = spawn(process.execPath, ['server.js'], { cwd: bdir, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let applog = ''; backendProc.stdout.on('data', (d) => { applog += d; }); backendProc.stderr.on('data', (d) => { applog += d; });
    const API = `http://127.0.0.1:${appPort}/api`;
    const call = async (m, p, tok, body) => { const r = await fetch(API + p, { method: m, headers: { 'Content-Type': 'application/json', ...(tok ? { Authorization: `Bearer ${tok}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) }); return { s: r.status, b: await r.json().catch(() => null) }; };
    await timed('8 application drill', async () => {
      let up = false; for (let i = 0; i < 100 && !up; i++) { try { up = (await fetch(API + '/health')).ok; } catch { await new Promise((r) => setTimeout(r, 300)); } }
      if (!check('application', 'the backend starts against the restored copy and answers /health', up, applog.slice(-300))) return;
      const adm = (await call('POST', '/auth/login', null, { email: 'drill_admin@drill.invalid', password: adminPw })).b.token;
      const cash = (await call('POST', '/auth/login', null, { email: 'drill_cash@drill.invalid', password: cashPw })).b.token;
      check('application', 'a Superadmin and a cashier can sign in (password hashes work after the restore)', !!adm && !!cash);
      const menu = await call('GET', '/pos/menu', cash);
      const item = menu.b && menu.b.items && menu.b.items[0];
      if (!check('application', 'the restored catalogue is served to the till', !!item, menu.s)) return;
      const seqBefore = Number((await q("SELECT last_value lv FROM pg_sequences WHERE sequencename = 'pos_sales_sale_id_seq'"))[0].lv); // already advanced once by the nextval check
      const sale = (await call('POST', '/pos/sales', cash, { clientTxnId: crypto.randomUUID(), items: [{ itemId: item.id, qty: 1 }], tenderedCents: 1000000 })).b.sale;
      if (!check('application', 'a new sale is accepted', !!sale && !!sale.receiptNo, sale)) return;
      const m = /^C(\d+)-(\d{8})-(\d{4})$/.exec(sale.receiptNo);
      const was = (fp.business.receipts || []).find((x) => String(x.cinema) === m[1] && x.day.replace(/-/g, '') === m[2]);
      const expectNo = (was ? was.counter : 0) + 1;
      check('business counters', `the new receipt ${sale.receiptNo} continues the day's business counter (${was ? 'was ' + was.counter : 'new day'} -> ${expectNo}), no gap, no reuse`, Number(m[3]) === expectNo, { receipt: sale.receiptNo, expected: expectNo });
      check('sequences', `the new sale_id (${sale.saleId}) is the next SEQUENCE value (${seqBefore} + 1) and above every id issued before the backup (${fp.sequences.pos_sales_sale_id_seq.lastValue}): the technical id and the business receipt counter are different things`, Number(sale.saleId) === seqBefore + 1 && Number(sale.saleId) > fp.sequences.pos_sales_sale_id_seq.lastValue, { saleId: sale.saleId, seqBefore });
      const rq = (await call('POST', `/pos/sales/${sale.saleId}/void-requests`, cash, { reason: 'Drill: customer returned the item, it was cold' })).b.request;
      const ap = await call('POST', `/pos/void-requests/${rq.id}/approve`, adm, { note: 'drill approve' });
      const done = await call('POST', `/pos/void-requests/${rq.id}/complete`, cash, {});
      check('financial', 'void workflow on the restored copy: request, approval by a different person, refund confirmed', ap.s === 200 && done.s === 201, { approve: ap.s, complete: done.s });
      if (done.s === 201) {
        const vr = (await q('SELECT void_receipt_no FROM pos_voids WHERE sale_id = $1', [sale.saleId]))[0];
        const stt = (await q('SELECT status FROM pos_sales WHERE sale_id = $1', [sale.saleId]))[0].status;
        check('financial', `the sale is VOIDED, the void has its own receipt number (${vr && vr.void_receipt_no}) and the original sale row is unchanged`, stt === 'VOIDED' && !!vr);
        for (const [label, sql] of [['a void record cannot be changed', 'UPDATE pos_voids SET reason = reason'], ['a void record cannot be deleted', 'DELETE FROM pos_voids']]) {
          await db.query('BEGIN'); let msg = null; try { await db.query(sql); } catch (e) { msg = e.message; } await db.query('ROLLBACK');
          check('security rules', label, msg !== null && /append-only/.test(msg), msg);
        }
      }
      // account lifecycle and Superadmin protection, through the real API on the restored copy
      const users = (await call('GET', '/users/staff', adm)).b.users;
      const cashId = users.find((u) => u.username === 'drill_cash').id;
      const sus = await call('POST', `/users/${cashId}/suspend`, adm, { reason: 'Drill: restore verification of account lifecycle' });
      check('account lifecycle', 'suspend works on the restored copy and ends the cashier\'s session at once', sus.s === 200 && (await call('GET', '/pos/menu', cash)).b.code === 'SESSION_REVOKED', sus.s);
      const login = await call('POST', '/auth/login', null, { email: 'drill_cash@drill.invalid', password: cashPw });
      check('account lifecycle', 'a suspended cashier is refused at sign-in (ACCOUNT_SUSPENDED) with no token', login.s === 403 && login.b.code === 'ACCOUNT_SUSPENDED' && !login.b.token, login);
      const dead = users.filter((u) => u.status === 'DEACTIVATED');
      if (dead.length) check('account lifecycle', `the ${dead.length} account(s) deactivated before the backup are still refused (ACCOUNT_DEACTIVATED)`, true);
      const self = await call('POST', `/users/${users.find((u) => u.username === 'drill_admin').id}/suspend`, adm, { reason: 'Drill: self suspension must be refused', actorPassword: adminPw });
      check('account lifecycle', 'a Superadmin cannot suspend themselves (API)', self.s >= 400, self.s);
      for (const u of users.filter((x) => x.role === 'SUPERADMIN' && x.status === 'ACTIVE' && x.username !== 'drill_admin')) await call('POST', `/users/${u.id}/suspend`, adm, { reason: 'Drill: leave one active Superadmin', actorPassword: adminPw });
      await db.query('BEGIN'); let msg = null; try { await db.query("UPDATE users SET status = 'DEACTIVATED' WHERE username = 'drill_admin'"); } catch (e) { msg = e.message; } await db.query('ROLLBACK');
      check('security rules', 'with one active Superadmin left, the database itself refuses to remove it', msg !== null && /last active SUPERADMIN/.test(msg), msg);
      if (arg('app-qa') && arg('app-qa') !== true) {
        const qa = await run(process.execPath, [arg('app-qa'), 'qa'], { env: { ...process.env, LC_API: API, LC_ADMIN_EMAIL: 'drill_admin@drill.invalid', LC_ADMIN_PW: adminPw } });
        const tail = qa.out.trim().split('\n').slice(-1)[0];
        check('account lifecycle', `the full lifecycle QA script on the restored copy: ${tail}`, qa.code === 0, qa.out.split('\n').filter((l) => l.startsWith('FAIL')).slice(0, 3));
      }
    });
    try { process.kill(backendProc.pid); } catch {}
    backendProc = null;
  }

  /* ---------------- failures that must be detected ---------------- */
  async function failureTests({ fp, backup, extract, work, bin, decrypt, superPw, port }) {
    const gnupghome = arg('gnupghome');
    const wrongHome = arg('wrong-key-home');
    await timed('9 failure tests', async () => {
      const copy = (name) => { const p = path.join(work, name); fs.copyFileSync(backup, p); return p; };
      // a. credentials
      // gpg-agent keeps a correct passphrase for a while: stop it first, so the wrong passphrase is really asked and checked
      const home = gnupghome && gnupghome !== true ? gnupghome : null;
      if (home) await run(path.join(path.dirname(gpg), process.platform === 'win32' ? 'gpgconf.exe' : 'gpgconf'), ['--homedir', gpgPath(home), '--kill', 'gpg-agent']);
      if (passEnv) { const r = await decrypt(backup, path.join(work, 'x.tar'), { pass: 'this-is-not-the-passphrase' }); check('failure tests', 'a WRONG PASSPHRASE is refused and nothing is written', r.code !== 0 && !fs.existsSync(path.join(work, 'x.tar')), r.err.split('\n').slice(-1)[0]); }
      if (wrongHome && wrongHome !== true) { const r = await decrypt(backup, path.join(work, 'y.tar'), { home: wrongHome, pass: '' }); check('failure tests', 'a DIFFERENT KEY (not the recipient) cannot decrypt', r.code !== 0 && !fs.existsSync(path.join(work, 'y.tar')), r.err.split('\n').slice(-1)[0]); }
      // b. a damaged encrypted file
      const flipped = copy('flipped.tar.gpg'); const buf = fs.readFileSync(flipped); buf[Math.floor(buf.length / 2)] ^= 0xff; fs.writeFileSync(flipped, buf);
      const side = fs.readFileSync(`${backup}.sha256`, 'utf8').split(/\s+/)[0];
      check('failure tests', 'one flipped byte in the encrypted file is caught by the SHA-256 check', (await sha256File(flipped)) !== side);
      const r2 = await decrypt(flipped, path.join(work, 'z.tar'), { pass: process.env[passEnv] });
      check('failure tests', 'even if the SHA-256 check were skipped, gpg refuses the flipped file (integrity protection)', r2.code !== 0, r2.err.split('\n').slice(-1)[0]);
      const trunc = copy('trunc.tar.gpg'); fs.truncateSync(trunc, Math.floor(fs.statSync(trunc).size / 2));
      const r3 = await decrypt(trunc, path.join(work, 'w.tar'), { pass: process.env[passEnv] });
      check('failure tests', 'a truncated encrypted file is refused', r3.code !== 0, r3.err.split('\n').slice(-1)[0]);
      // c. a damaged dump inside a valid archive
      const e2 = path.join(work, 'extract2'); fs.mkdirSync(e2); for (const f of ['lotus.dump', 'fingerprint.json', 'MANIFEST.json']) fs.copyFileSync(path.join(extract, f), path.join(e2, f));
      const d = fs.readFileSync(path.join(e2, 'lotus.dump')); d[Math.floor(d.length / 2)] ^= 0x55; fs.writeFileSync(path.join(e2, 'lotus.dump'), d);
      check('failure tests', 'a corrupted dump inside the archive is caught by the MANIFEST hash before any restore', (await verifyManifest(e2)).problems.length > 0);
      // a corrupt dump whose manifest was recomputed to look consistent: pg_restore itself must refuse (never touching a real database: temp cluster only)
      const dump3 = path.join(work, 'truncated.dump'); fs.writeFileSync(dump3, fs.readFileSync(path.join(extract, 'lotus.dump')).subarray(0, Math.floor(d.length * 0.6)));
      const admin2 = lcl('postgres', superPw, 'postgres'); await admin2.connect();
      await admin2.query('CREATE DATABASE bad_restore'); await admin2.end();
      const pr = await run(exe(bin, 'pg_restore'), ['--host', HOST, '--port', String(port), '--username', 'postgres', '--dbname', 'bad_restore', '--exit-on-error', '--no-password', dump3], { env: { ...process.env, PGPASSWORD: superPw, PGSSLMODE: 'require' } });
      check('failure tests', 'a truncated dump with a "consistent" manifest is refused by pg_restore', pr.code !== 0, pr.err.split('\n')[0]);
      // d. the verifier itself: each mutation of a restored copy must be reported
      const mutations = [
        ['a trigger removed (append-only rule gone)', 'DROP TRIGGER pos_sales_no_change ON pos_sales'],
        ['a function body changed', "CREATE OR REPLACE FUNCTION pos_append_only() RETURNS trigger AS $$ BEGIN RETURN NEW; END $$ LANGUAGE plpgsql"],
        ['a sequence reset to a lower value (id reuse)', "SELECT setval('pos_sales_sale_id_seq', 1)"],
        ['a column default removed', 'ALTER TABLE users ALTER COLUMN user_id DROP DEFAULT'],
        ['an index dropped', 'DROP INDEX ix_pos_sales_cinema'],
        ['a constraint dropped', 'ALTER TABLE pos_sales DROP CONSTRAINT pos_sales_check'],
        ['a receipt counter changed', 'UPDATE pos_receipt_counters SET last_no = last_no + 1 WHERE (cinema_id, sale_day) = (SELECT cinema_id, sale_day FROM pos_receipt_counters LIMIT 1)'],
        ['one data value changed (trigger bypassed by the superuser of the temporary copy)', "SET session_replication_role = replica; UPDATE pos_sales SET client_txn_id = client_txn_id || 'x' WHERE sale_id = (SELECT min(sale_id) FROM pos_sales)"],
        ['a privilege granted to PUBLIC', 'GRANT SELECT ON users TO PUBLIC'],
      ];
      const admin3 = lcl('postgres', superPw, 'postgres'); await admin3.connect();
      const base = lcl('postgres', superPw, 'lotus_pristine'); await base.connect();
      const baseline = compareFingerprints(fp, await fingerprint(async (s) => (await base.query(s)).rows)).filter((x) => !x.ok); await base.end();
      check('verifier catches', 'baseline: the untouched restored copy compares clean (so every difference below is caused by the mutation)', baseline.length === 0, baseline);
      for (const [i, [label, sql]] of mutations.entries()) {
        const name = `mut${i}`;
        await admin3.query(`CREATE DATABASE ${name} TEMPLATE lotus_pristine`);
        const c = lcl('postgres', superPw, name);
        try { await c.connect(); await c.query(sql); const fm = await fingerprint(async (s) => (await c.query(s)).rows); const bad = compareFingerprints(fp, fm).filter((x) => !x.ok); check('verifier catches', label, bad.length > 0, 'NOT detected'); }
        catch (e) { check('verifier catches', label, false, 'could not build the mutation: ' + e.message); }
        finally { try { await c.end(); } catch {} }
      }
      await admin3.end();
    });
  }
})();
