// Monitoring drill, in isolated local environments only (a temporary PostgreSQL restored from a backup, a backend and a kiosk agent started
// by this script on random ports). It never connects to Neon, Render or any live service and never touches the kiosk agent running on this PC.
// By hand, not part of `npm test`.
//
//   node ops/monitoring-drill.js --backup <file.tar.gpg> --work <existing folder> --gnupghome <dir> --passphrase-env VAR [--report <file.json>]
//
// What it simulates and measures:
//   A  overhead: database statements caused by the health checks and by the status screen; cost per request of the metrics middleware
//   B  stale heartbeats: a real signed kiosk heartbeat, then silence: the real time until Stale (3 min) and Offline (10 min), and the recovery
//   C  slow responses: a delaying proxy between the backend and the database: the p95 shown on the status screen; then a database that is
//      slower than the 2 second limit: the deep check answers 503 in about 2 seconds and does not pile up connections
//   D  database failure: the database is stopped: time until the deep check says 503 (shallow health still says up), and until it says 200 again
//   E  server restart: process-local figures start from zero; time until the deep check is healthy again
//   F  unauthorized access: every role against every protected route, refusals in the security log, the rate limit
process.env.JWT_SECRET = require('crypto').randomBytes(24).toString('hex'); // one secret for this drill: the tokens it signs and the backends it starts
const fs = require('fs');
const path = require('path');
const net = require('net');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { Client } = require('pg');
const { findPgBin, exe, gpgBin, gpgPath, startTempCluster } = require('./backup/lib');
const { createOps } = require('../utils/ops');
const { createAgent } = require('../../kiosk-agent/agent');
const { hashPassword } = require('../utils/password');
const { sign } = require('../config/auth');

const arg = (n) => { const i = process.argv.indexOf('--' + n); return i > 0 ? process.argv[i + 1] : undefined; };
const backupFile = arg('backup'), workRoot = arg('work'), gnupghome = arg('gnupghome'), passEnv = arg('passphrase-env');
if (!backupFile || !workRoot || !gnupghome || !passEnv || !process.env[passEnv]) { console.error('usage: --backup <file.tar.gpg> --work <folder> --gnupghome <dir> --passphrase-env <VAR>'); process.exit(2); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((r) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
const run = (cmd, args, opts = {}) => new Promise((resolve) => {
  const p = spawn(cmd, args, { ...opts, stdio: ['pipe', 'pipe', 'pipe'] }); let out = '', err = '';
  p.stdout.on('data', (d) => { out += d; }); p.stderr.on('data', (d) => { err += d; }); p.stdin.end(opts.input || '');
  p.on('close', (code) => resolve({ code, out, err }));
});
let ok = 0, bad = 0; const results = []; const numbers = {};
const check = (g, name, cond, detail) => { cond ? ok++ : bad++; results.push({ g, name, ok: !!cond }); console.log(`${cond ? 'ok  ' : 'FAIL'} [${g}] ${name}${cond ? '' : ' :: ' + JSON.stringify(detail).slice(0, 300)}`); return !!cond; };
const note = (k, v) => { numbers[k] = v; console.log(`     measured: ${k} = ${v}`); };
const pct = (a, p) => { const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(p / 100 * s.length))]; };

(async () => {
  const bin = findPgBin(); const gpg = gpgBin();
  const work = path.join(path.resolve(workRoot), `mon-${Date.now()}`); fs.mkdirSync(work);
  let cluster = null, proxy = null; const kids = []; let agentServer = null;
  const ownerPw = crypto.randomBytes(12).toString('base64url');
  try {
    /* ---------- environment: temporary PostgreSQL restored from the backup ---------- */
    const x = path.join(work, 'x'); fs.mkdirSync(x);
    let r = await run(gpg, ['--homedir', gpgPath(gnupghome), '--batch', '--pinentry-mode', 'loopback', '--passphrase-fd', '0', '--yes', '--output', gpgPath(path.join(x, 'a.tar')), '--decrypt', gpgPath(backupFile)], { input: process.env[passEnv] });
    if (r.code) throw new Error('decrypt failed');
    await run('tar', ['-xf', 'a.tar'], { cwd: x });
    const fp = JSON.parse(fs.readFileSync(path.join(x, 'fingerprint.json'), 'utf8'));
    cluster = await startTempCluster({ bin, dir: path.join(work, 'pg') });
    const adminC = (db = 'postgres') => new Client({ host: '127.0.0.1', port: cluster.port, user: 'postgres', password: cluster.superPw, database: db, ssl: { rejectUnauthorized: false } });
    let admin = adminC(); await admin.connect();
    await admin.query(`CREATE ROLE neondb_owner LOGIN NOSUPERUSER CREATEDB CREATEROLE PASSWORD '${ownerPw}'`);
    for (const n of fp.roles.map((q) => q.name).filter((n) => n !== 'neondb_owner' && n !== 'postgres')) await admin.query(`CREATE ROLE "${n}" NOLOGIN`);
    await admin.query("CREATE DATABASE lotus OWNER neondb_owner TEMPLATE template0 ENCODING 'UTF8' LOCALE_PROVIDER builtin BUILTIN_LOCALE 'C.UTF-8' LOCALE 'C'");
    await admin.end();
    r = await run(exe(bin, 'pg_restore'), ['--host', '127.0.0.1', '--port', String(cluster.port), '--username', 'postgres', '--dbname', 'lotus', '--exit-on-error', path.join(x, 'lotus.dump')], { env: { ...process.env, PGPASSWORD: cluster.superPw, PGSSLMODE: 'require' } });
    check('setup', 'a temporary PostgreSQL 18 restored from the backup', r.code === 0, r.err.slice(0, 200));
    const db = new Client({ host: '127.0.0.1', port: cluster.port, user: 'postgres', password: cluster.superPw, database: 'lotus', ssl: { rejectUnauthorized: false } }); db.on('error', () => {}); await db.connect(); // the drill itself stops the database later: that must not crash the drill
    await db.query("ALTER SYSTEM SET log_line_prefix = '%m [%p] %u '"); await db.query("ALTER SYSTEM SET log_statement = 'all'"); await db.query('SELECT pg_reload_conf()');

    // people and one kiosk, all in the throw-away copy
    const pw = crypto.randomBytes(12).toString('base64url') + '-Qa7x';
    const ins = async (u, role, cinema) => (await db.query("INSERT INTO users (username,email,password_hash,role,full_name,cinema_id,password_changed_at) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING user_id", [u, `${u}@drill.invalid`, await hashPassword(pw), role, `Drill ${u}`, cinema, new Date().toISOString()])).rows[0].user_id;
    const ids = { admin: await ins('d_admin', 'SUPERADMIN', null), head: await ins('d_head', 'MANAGER', null), mgr1: await ins('d_mgr1', 'MANAGER', 1), mgr2: await ins('d_mgr2', 'MANAGER', 2), cash: await ins('d_cash', 'POS_STAFF', 1), tix: await ins('d_tix', 'TICKET_STAFF', null), cust: await ins('d_cust', 'CUSTOMER', null) };
    const kp = crypto.generateKeyPairSync('ed25519', { publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
    const dev = (await db.query("INSERT INTO kiosk_devices (label, status, cinema_id, public_key, created_by, created_at) VALUES ('drill kiosk', 'ACTIVE', 1, $1, $2, $3) RETURNING device_id", [kp.publicKey, ids.admin, new Date().toISOString()])).rows[0].device_id;

    const startBackend = async (dbPort, label) => {
      const port = await freePort(); const lines = [];
      const env = { ...process.env, PORT: String(port), USE_POSTGRES: 'true', DATABASE_URL: `postgres://neondb_owner:${encodeURIComponent(ownerPw)}@127.0.0.1:${dbPort}/lotus`, JWT_SECRET: process.env.JWT_SECRET, KIOSK_ENABLED_SERVER: 'true', KIOSK_TOKEN_PEPPER: 'drill-pepper', CORS_ORIGINS: '' };
      delete env.USE_ORACLE; delete env.NODE_ENV;
      const p = spawn(process.execPath, ['server.js'], { cwd: path.join(__dirname, '..'), env, stdio: ['ignore', 'pipe', 'pipe'] });
      p.stdout.on('data', (d) => lines.push(...String(d).split('\n'))); p.stderr.on('data', (d) => lines.push(...String(d).split('\n')));
      kids.push(p);
      const api = `http://127.0.0.1:${port}/api`;
      const t0 = Date.now(); let up = false;
      while (!up && Date.now() - t0 < 40000) { try { up = (await fetch(api + '/health')).ok; } catch { await sleep(250); } }
      if (!up) throw new Error(`${label} backend did not start: ${lines.slice(-5).join(' | ')}`);
      return { proc: p, api, port, lines, env };
    };
    const tokenOf = async (id) => { const u = (await db.query('SELECT * FROM users WHERE user_id = $1', [id])).rows[0]; return sign(u); };
    let ipn = 0;
    const get = async (B, p, token, opts = {}) => { const t0 = Date.now(); ipn++; try { const rr = await fetch(B.api + p, { headers: { 'X-Forwarded-For': opts.ip || `10.9.${(ipn >> 8) & 255}.${ipn & 255}`, ...(token ? { Authorization: `Bearer ${token}` } : {}) }, signal: AbortSignal.timeout(opts.timeout || 15000) }); return { status: rr.status, body: await rr.json().catch(() => null), ms: Date.now() - t0 }; } catch (e) { return { status: 0, error: e.name, ms: Date.now() - t0 }; } };
    // exact statement counting: the temporary server logs every statement with its role; markers bracket what is counted
    const logFile = path.join(work, 'pg', 'postgres.log'); let mk = 0;
    const countStatements = async (fn) => {
      const a = `MARKA${++mk}`, b = `MARKB${mk}`;
      await db.query(`SELECT '${a}'`); await sleep(350);
      const from = fs.statSync(logFile).size;
      const res = await fn(); await sleep(600);
      await db.query(`SELECT '${b}'`); await sleep(350);
      const to = fs.statSync(logFile).size; const buf = Buffer.alloc(to - from); const fd = fs.openSync(logFile, 'r'); fs.readSync(fd, buf, 0, to - from, from); fs.closeSync(fd);
      const lines = buf.toString().split('\n').filter((l) => /\sneondb_owner\s/.test(l) && /(statement|execute [^:]*): /.test(l));
      return { n: lines.length, res };
    };

    let B = await startBackend(cluster.port, 'main');
    const T = { admin: await tokenOf(ids.admin), head: await tokenOf(ids.head), mgr1: await tokenOf(ids.mgr1), mgr2: await tokenOf(ids.mgr2), cash: await tokenOf(ids.cash), tix: await tokenOf(ids.tix), cust: await tokenOf(ids.cust) };
    check('setup', 'the real backend runs on the restored copy and the deep check is healthy', (await get(B, '/health/deep')).status === 200);

    /* ---------- B: start the real agent heartbeat now; the silence clock starts after one beat ---------- */
    agentServer = createAgent({ config: { backendUrl: `http://127.0.0.1:${B.port}`, deviceId: dev, counter: 0 }, privateKey: kp.privateKey });
    const beatStatus = await agentServer.beat();
    let summaryAt = 0;
    const kstate = async () => { const wait = summaryAt + 15600 - Date.now(); if (wait > 0) await sleep(wait); summaryAt = Date.now(); const s = await get(B, '/ops/summary', T.admin); return s.status === 200 && s.body.kiosks ? s.body.kiosks.devices.find((d) => d.id === dev) : null; };
    const mstate = async () => { const m = await get(B, '/manager/kiosks', T.mgr1); return m.status === 200 ? (m.body.find((d) => d.device_id === dev) || {}).state : null; };
    check('heartbeat', 'a real signed heartbeat from the real agent is accepted (200) and the kiosk is ONLINE on the Superadmin and branch-manager views', beatStatus === 200 && (await kstate()).state === 'ONLINE' && (await mstate()) === 'ONLINE', { beatStatus });
    check('heartbeat', 'a branch manager of ANOTHER cinema does not see this kiosk', !((await get(B, '/manager/kiosks', T.mgr2)).body || []).some((d) => d.device_id === dev));
    const lastBeatAt = Date.now(); // silence starts here: nothing sends another heartbeat from now on

    /* ---------- A: overhead ---------- */
    const lat = [];
    await get(B, '/health/deep'); // make sure a cached answer exists, then count inside the same 10 s window
    const c100 = await countStatements(async () => { for (let i = 0; i < 100; i++) lat.push((await get(B, '/health/deep')).ms); });
    note('A deep health: database statements caused by 100 requests inside one 10 s cache window', c100.n);
    note('A deep health: p50 / p95 latency over the network from this PC (ms)', `${pct(lat, 50)} / ${pct(lat, 95)}`);
    check('overhead', '100 deep-health requests inside the cache window cause no database statement at all', c100.n === 0, c100.n);
    await sleep(10500);
    const cFirst = await countStatements(() => get(B, '/health/deep'));
    note('A deep health: statements for the first request after the cache expired (SELECT 1 and the column check)', cFirst.n);
    check('overhead', 'one deep check is two statements', cFirst.n === 2, cFirst.n);
    await sleep(16000); // the health answer (10 s) and the screen's database parts (15 s) must have expired for a true first-call count
    const cSum = await countStatements(() => get(B, '/ops/summary', T.admin));
    note('A status screen: statements for the first, uncached Superadmin summary (sign-in lookup, health, security x2, kiosks, till names x2)', cSum.n);
    const cMore = await countStatements(async () => { for (let i = 0; i < 20; i++) await get(B, '/ops/summary', T.admin); });
    note('A status screen: statements per later refresh (parts cached 15 s: only the sign-in lookup every request makes)', Math.round(cMore.n / 20 * 100) / 100);
    check('overhead', 'the first summary costs at most 9 statements and a refresh costs about one (the sign-in lookup)', cSum.n <= 9 && cMore.n / 20 <= 1.3, { first: cSum.n, per: cMore.n / 20 });
    const ops = createOps({ eventLoop: false }); const t0 = process.hrtime.bigint();
    for (let i = 0; i < 200000; i++) ops.record('/api/movies/12?x=1', 200, 12 + (i % 50));
    const us = Number(process.hrtime.bigint() - t0) / 1e3 / 200000;
    note('A metrics middleware: microseconds per request (record only, in process)', Math.round(us * 100) / 100);
    check('overhead', 'the metrics middleware costs well under 50 microseconds per request', us < 50, us);

    /* ---------- F: unauthorized access (before anything is broken) ---------- */
    const stat403 = {};
    for (const [who, t] of [['none', null], ['garbage', 'not.a.token'], ['customer', T.cust], ['cashier', T.cash], ['ticket staff', T.tix], ['head manager', T.head], ['branch manager', T.mgr1], ['superadmin', T.admin]]) stat403[who] = (await get(B, '/ops/summary', t)).status;
    check('unauthorized', 'summary: 401 without or with a garbage token, 403 for every role but Superadmin, 200 for Superadmin', JSON.stringify(stat403) === JSON.stringify({ none: 401, garbage: 401, customer: 403, cashier: 403, 'ticket staff': 403, 'head manager': 403, 'branch manager': 403, superadmin: 200 }), stat403);
    const tillsStat = {}; for (const [who, t] of [['none', null], ['customer', T.cust], ['cashier', T.cash], ['branch manager', T.mgr1], ['superadmin', T.admin]]) tillsStat[who] = (await get(B, '/ops/tills', t)).status;
    check('unauthorized', 'tills: 401 / 403 for customer and cashier / 200 for managers and Superadmin', JSON.stringify(tillsStat) === JSON.stringify({ none: 401, customer: 403, cashier: 403, 'branch manager': 200, superadmin: 200 }), tillsStat);
    await get(B, '/pos/menu', T.cash); // the cashier's till makes a request
    const tl1 = (await get(B, '/ops/tills', T.mgr1)).body, tl2 = (await get(B, '/ops/tills', T.mgr2)).body;
    check('unauthorized', 'till activity respects branches: manager of cinema 1 sees the cashier of cinema 1, manager of cinema 2 sees none of them', tl1.tills.some((x) => x.userId === ids.cash && x.activity === 'ACTIVE') && !tl2.tills.some((x) => x.userId === ids.cash), { tl1: tl1.tills.length, tl2: tl2.tills.length });
    const denied = B.lines.filter((l) => l.includes('"security":"ACCESS_DENIED"'));
    check('unauthorized', `the 5 refused summary requests are ACCESS_DENIED security events in the server log (${denied.length}), without any token`, denied.length >= 5 && !B.lines.join('\n').match(/Bearer|eyJ[A-Za-z0-9_-]{20,}/), denied.length);
    const body = JSON.stringify((await get(B, '/ops/summary', T.admin)).body);
    check('unauthorized', 'the Superadmin summary contains no secret, hash, connection string, stack trace or e-mail', !/password_hash|bs256\$|\$2[aby]\$|postgres:\/\/|DATABASE_URL|JWT_SECRET|@drill\.invalid|\sat\s[\w.]+\s\(|node_modules|BEGIN (PUBLIC|PRIVATE)/i.test(body), body.slice(0, 200));
    let last; for (let i = 0; i < 40; i++) last = await get(B, '/health/deep', null, { ip: '10.77.0.1' });
    check('unauthorized', 'the deep check is rate limited per IP (429 after 30 a minute) so it cannot be used to hammer the database', last.status === 429, last.status);

    /* ---------- C: slow responses: a delaying proxy between a second backend and the database ---------- */
    let delay = 0;
    proxy = net.createServer((c) => { const u = net.connect(cluster.port, '127.0.0.1'); c.pipe(u); u.on('data', (d) => (delay ? setTimeout(() => c.write(d), delay) : c.write(d))); u.on('end', () => c.end()); u.on('error', () => c.destroy()); c.on('error', () => u.destroy()); c.on('close', () => u.destroy()); });
    await new Promise((rr) => proxy.listen(0, '127.0.0.1', rr));
    const S = await startBackend(proxy.address().port, 'slow');
    const tS = T.admin;
    delay = 400;
    for (let i = 0; i < 12; i++) await get(S, '/movies', null);
    const sum = (await get(S, '/ops/summary', tS)).body;
    const mv = sum.http.groups.find((g) => g.group === 'movies');
    note('C a database round trip of 400 ms: p95 shown for the movies group (ms)', mv && mv.p95Ms);
    check('slow', 'with a slow database the status screen shows the slow p95 (500 ms bucket or more) for that part of the API', mv && mv.p95Ms >= 500, mv);
    await get(S, '/health/deep'); // warm
    delay = 3500;
    await sleep(10500); // let the cached healthy answer expire
    const conns0 = (await db.query("SELECT count(*)::int n FROM pg_stat_activity WHERE usename = 'neondb_owner'")).rows[0].n;
    const t1 = Date.now(); const slowDeep = await get(S, '/health/deep'); const deepMs = Date.now() - t1;
    note('C database slower than the limit: deep check answer time (ms; the limit is 2000)', deepMs);
    check('slow', 'a database slower than 2 seconds: the deep check answers 503 db=down within about 2 seconds', slowDeep.status === 503 && slowDeep.body.db === 'down' && deepMs < 3000, { status: slowDeep.status, deepMs });
    for (let i = 0; i < 4; i++) { await sleep(2500); await get(S, '/health/deep'); }
    const conns1 = (await db.query("SELECT count(*)::int n FROM pg_stat_activity WHERE usename = 'neondb_owner'")).rows[0].n;
    check('slow', 'repeated deep checks against the slow database do not pile up connections', conns1 - conns0 <= 2, { before: conns0, after: conns1 });
    delay = 0;
    await sleep(11000);
    check('slow', 'when the database is fast again the deep check recovers by itself (200)', (await get(S, '/health/deep')).status === 200);
    S.proc.kill(); proxy.close();

    /* ---------- B (continued): stale and offline, measured against the real clock ---------- */
    const waitUntil = async (ms, label) => { const left = lastBeatAt + ms - Date.now(); if (left > 0) { console.log(`     waiting ${Math.round(left / 1000)} s for: ${label}`); await sleep(left); } };
    await waitUntil(3 * 60e3 + 3000, 'STALE (3 minutes without contact)');
    let st = await kstate();
    note('B seconds from the last heartbeat to STALE on the screen', Math.round((Date.now() - lastBeatAt) / 1000));
    check('heartbeat', 'after 3 minutes of silence the kiosk shows STALE (Superadmin and branch manager)', st.state === 'STALE' && (await mstate()) === 'STALE', st);

    /* ---------- D: database failure ---------- */
    const stopAt = Date.now();
    await cluster.stop('immediate');
    let first503 = null, shallowDuring = [];
    while (Date.now() - stopAt < 60000 && first503 === null) {
      const d = await get(B, '/health/deep', null, { timeout: 5000 }); const sh = await get(B, '/health', null, { timeout: 5000 });
      shallowDuring.push(sh.status);
      if (d.status === 503) first503 = Date.now() - stopAt; else await sleep(500);
    }
    note('D database stopped: seconds until the deep check says 503 (polled every 0.5 s; includes the 10 s cache)', first503 === null ? 'never' : Math.round(first503 / 100) / 10);
    check('failure', 'the deep check turns 503 within 15 seconds of the database stopping', first503 !== null && first503 < 15000, first503);
    check('failure', 'the shallow health check still says 200 while the database is down (why a deep check is needed)', shallowDuring.every((x) => x === 200), shallowDuring.slice(0, 5));
    const dd = await get(B, '/health/deep'); check('failure', 'the deep answer reveals no error text, host or password', !/ECONN|127\.0\.0\.1|password|neondb/i.test(JSON.stringify(dd.body)), dd.body);
    const sumDown = await get(B, '/ops/summary', T.admin);
    check('failure', 'with the database down, the signed-in status screen fails closed (503): the account lookup cannot run, so it never shows a guess', sumDown.status === 503 || sumDown.status === 401, sumDown.status);
    const startAt = Date.now(); await cluster.start();
    let back = null;
    while (Date.now() - startAt < 60000 && back === null) { const d = await get(B, '/health/deep', null, { timeout: 5000 }); if (d.status === 200) back = Date.now() - startAt; else await sleep(500); }
    note('D database started again: seconds until the deep check says 200', back === null ? 'never' : Math.round(back / 100) / 10);
    check('failure', 'the deep check recovers by itself within 30 seconds of the database coming back', back !== null && back < 30000, back);
    const db2 = new Client({ host: '127.0.0.1', port: cluster.port, user: 'postgres', password: cluster.superPw, database: 'lotus', ssl: { rejectUnauthorized: false } }); db2.on('error', () => {}); await db2.connect();
    const q2 = (sql, p) => db2.query(sql, p);

    /* ---------- E: server restart ---------- */
    for (let i = 0; i < 5; i++) await get(B, '/movies');
    const beforeRestart = (await get(B, '/ops/summary', T.admin)).body;
    check('restart', 'before the restart the screen has counted requests and the cashier till', beforeRestart.http.requests > 0 && beforeRestart.tills.length > 0, { r: beforeRestart.http.requests, t: beforeRestart.tills.length });
    const killedAt = Date.now(); B.proc.kill();
    await sleep(500);
    const down = await get(B, '/health', null, { timeout: 2000 });
    B = await startBackend(cluster.port, 'restarted');
    const bootSeconds = Math.round((Date.now() - killedAt) / 100) / 10;
    let deepUp = null; const dt = Date.now(); while (deepUp === null && Date.now() - dt < 30000) { const d = await get(B, '/health/deep'); if (d.status === 200) deepUp = Date.now() - killedAt; else await sleep(300); }
    note('E server killed and started again: seconds until the shallow check answers, and until deep is healthy', `${bootSeconds} / ${deepUp === null ? 'never' : Math.round(deepUp / 100) / 10}`);
    check('restart', 'while the process is gone the shallow check cannot answer (the monitor sees an outage)', down.status === 0, down);
    const after = (await get(B, '/ops/summary', T.admin)).body;
    check('restart', 'after the restart the process-local figures start again from zero: uptime under a minute, almost no requests, no till activity', after.scope.uptimeSeconds < 60 && after.http.requests <= 3 && after.tills.length === 0, { up: after.scope.uptimeSeconds, req: after.http.requests, tills: after.tills.length });
    check('restart', 'the screen says so: a process-local note is part of the response', /start again from zero when the process restarts/.test(after.scope.note) && after.scope.processLocal === true);
    check('restart', 'what lives in the database survives the restart: the kiosk keeps its last contact, the security counts are still there', (await kstate()) && after.security && Array.isArray(after.security.counts));

    /* ---------- B (continued): offline, then recovery ---------- */
    await waitUntil(10 * 60e3 + 3000, 'OFFLINE (10 minutes without contact)');
    st = await kstate();
    note('B seconds from the last heartbeat to OFFLINE on the screen', Math.round((Date.now() - lastBeatAt) / 1000));
    check('heartbeat', 'after 10 minutes of silence the kiosk shows OFFLINE', st.state === 'OFFLINE' && (await mstate()) === 'OFFLINE', st);
    // recovery: the agent comes back (counter continues) and is ONLINE at once
    const agent2 = createAgent({ config: { backendUrl: `http://127.0.0.1:${B.port}`, deviceId: dev, counter: (await q2('SELECT last_counter FROM kiosk_devices WHERE device_id = $1', [dev])).rows[0].last_counter }, privateKey: kp.privateKey });
    const rec0 = Date.now(); await agent2.beat();
    check('heartbeat', 'when the agent comes back the kiosk is ONLINE again at its very next heartbeat (branch manager view)', (await mstate()) === 'ONLINE', Date.now() - rec0);
    // a kiosk locked by a manager shows LOCKED, not ONLINE
    await q2("UPDATE kiosk_devices SET locked_until = $1 WHERE device_id = $2", [new Date(Date.now() + 3600e3).toISOString(), dev]);
    check('heartbeat', 'a locked kiosk shows LOCKED, and its heartbeat is refused (423)', (await mstate()) === 'LOCKED' && (await agent2.beat()) === 423);
    await db2.end();
  } catch (e) {
    check('drill', 'the drill ran to the end', false, String(e.message || e));
  } finally {
    for (const k of kids) try { k.kill(); } catch {}
    if (proxy) try { proxy.close(); } catch {}
    if (cluster) await cluster.stop('immediate');
    await sleep(500);
    if (path.dirname(work) === path.resolve(workRoot) && path.basename(work).startsWith('mon-')) fs.rmSync(work, { recursive: true, force: true });
    console.log(`\n${ok} ok, ${bad} failed`);
    const rep = arg('report'); if (rep) fs.writeFileSync(rep, JSON.stringify({ at: new Date().toISOString(), numbers, results }, null, 1));
    process.exit(bad ? 1 : 0);
  }
})();
