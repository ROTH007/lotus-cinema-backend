// Shared parts of the backup tool: connection handling, the database FINGERPRINT, manifest checks, retention rule.
// No secret is ever printed or written here: connection details travel only in the environment of a child process.
const fs = require('fs');
const crypto = require('crypto');
const path = require('path');

/* ---------------- connection ---------------- */

// postgres://user:pass@host:port/db?sslmode=... -> parts. Throws a message WITHOUT the url.
function parseDbUrl(url) {
  let u;
  try { u = new URL(url); } catch { throw new Error('the database url is not a valid URL'); }
  if (!/^postgres(ql)?:$/.test(u.protocol)) throw new Error('the database url is not a postgres url');
  return { host: u.hostname, port: u.port || '5432', user: decodeURIComponent(u.username), password: decodeURIComponent(u.password), database: u.pathname.replace(/^\//, ''), sslmode: u.searchParams.get('sslmode') || 'require' };
}
// pg_dump must talk to the DIRECT endpoint: a pooled (pgbouncer, transaction mode) connection cannot hold a dump snapshot.
const directHost = (host) => host.replace(/-pooler(?=\.)/, '');
const endpointLabel = (host) => directHost(host).split('.')[0];
const libpqEnv = (p) => ({ PGHOST: directHost(p.host), PGPORT: p.port, PGUSER: p.user, PGPASSWORD: p.password, PGDATABASE: p.database, PGSSLMODE: p.sslmode === 'disable' ? 'disable' : 'require', PGCONNECT_TIMEOUT: '30' });

/* ---------------- fingerprint ---------------- */

const ident = (s) => `"${String(s).replace(/"/g, '""')}"`;
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');

// `q(sql)` -> array of row objects (a pg client or PGlite, wrapped). Everything is read inside ONE repeatable-read snapshot by the caller.
async function fingerprint(q) {
  const one = async (sql) => (await q(sql))[0];
  const exists = async (t) => (await one(`SELECT to_regclass('public.${t}') IS NOT NULL AS e`)).e;
  const f = {};
  const s = await one("SELECT current_setting('server_version') v, current_setting('server_encoding') enc, current_setting('TimeZone') tz, (SELECT datcollate || '/' || datctype || '/' || datlocprovider::text FROM pg_database WHERE datname = current_database()) coll");
  // the md5 of a table is computed with COLLATE "C" so it does not depend on the locale; the source locale is recorded for the restore drill
  f.server = { version: s.v, encoding: s.enc, timeZone: s.tz, collation: s.coll };
  f.extensions = (await q('SELECT extname || \' \' || extversion AS e FROM pg_extension ORDER BY 1')).map((r) => r.e);

  // table DATA: count + md5 of the rows in text form, order-independent
  f.tables = {};
  const tables = (await q("SELECT c.relname FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r','p') ORDER BY 1")).map((r) => r.relname);
  for (const t of tables) {
    const r = await one(`SELECT count(*)::int n, md5(coalesce(string_agg(x::text, E'\\n' ORDER BY x::text COLLATE "C"), '')) h FROM public.${ident(t)} x`);
    f.tables[t] = { rows: r.n, md5: r.h };
  }
  // SCHEMA, per table: columns (type, null, default expression), constraints, indexes, owner and privileges
  f.schema = {};
  for (const t of tables) {
    const reg = `public.${ident(t)}`;
    const cols = await one(`SELECT md5(coalesce(string_agg(a.attname || ':' || format_type(a.atttypid, a.atttypmod) || ':' || a.attnotnull || ':' || coalesce(pg_get_expr(d.adbin, d.adrelid), '') || ':' || a.attgenerated::text || ':' || a.attidentity::text, E'\\n' ORDER BY a.attnum), '')) h, count(*)::int n, count(d.adbin)::int defaults
      FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum WHERE a.attrelid = '${reg}'::regclass AND a.attnum > 0 AND NOT a.attisdropped`);
    const conList = (await q(`SELECT conname || ' | ' || contype::text || ' | ' || convalidated::text || ' | ' || pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE conrelid = '${reg}'::regclass ORDER BY conname COLLATE "C"`)).map((r) => r.d);
    const con = await one(`SELECT count(*)::int n, md5(coalesce(string_agg(conname || ':' || contype::text || ':' || convalidated::text || ':' || pg_get_constraintdef(oid), E'\\n' ORDER BY conname COLLATE "C"), '')) h FROM pg_constraint WHERE conrelid = '${reg}'::regclass`);
    const idx = await one(`SELECT count(*)::int n, md5(coalesce(string_agg(indexdef, E'\\n' ORDER BY indexname COLLATE "C"), '')) h FROM pg_indexes WHERE schemaname = 'public' AND tablename = ${"'" + t.replace(/'/g, "''") + "'"}`);
    const own = await one(`SELECT relowner::regrole::text AS owner, coalesce(relacl::text, '') acl FROM pg_class WHERE oid = '${reg}'::regclass`);
    f.schema[t] = { columns: cols.n, columnsMd5: cols.h, defaults: cols.defaults, constraints: con.n, constraintsMd5: con.h, constraintList: conList, indexes: idx.n, indexesMd5: idx.h, owner: own.owner, acl: own.acl };
  }
  // functions and triggers: the append-only and guard rules live here
  f.functions = Object.fromEntries((await q("SELECT p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')' AS k, md5(pg_get_functiondef(p.oid)) h, p.prosecdef sd, p.proowner::regrole::text o FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.prokind = 'f' ORDER BY 1")).map((r) => [r.k, { md5: r.h, securityDefiner: r.sd, owner: r.o }]));
  f.triggers = Object.fromEntries((await q("SELECT t.tgname k, t.tgrelid::regclass::text tbl, t.tgenabled en, md5(pg_get_triggerdef(t.oid)) h FROM pg_trigger t WHERE NOT t.tgisinternal ORDER BY 1, 2")).map((r) => [`${r.tbl}.${r.k}`, { enabled: r.en, md5: r.h }]));
  // SEQUENCES: technical id generators (sale_id, user_id, audit_id ...). NOT the business receipt counters (below).
  f.sequences = Object.fromEntries((await q("SELECT s.sequencename k, s.last_value, s.increment_by inc, s.min_value mn, s.max_value mx, s.cycle cy, s.data_type dt, s.sequenceowner so, (SELECT d.refobjid::regclass::text || '.' || a.attname FROM pg_depend d JOIN pg_attribute a ON a.attrelid = d.refobjid AND a.attnum = d.refobjsubid WHERE d.objid = c.oid AND d.deptype IN ('a','i') LIMIT 1) owned_by, coalesce(c.relacl::text, '') acl FROM pg_sequences s JOIN pg_class c ON c.relname = s.sequencename AND c.relnamespace = 'public'::regnamespace WHERE s.schemaname = 'public' ORDER BY 1")).map((r) => [r.k, { lastValue: r.last_value === null ? null : Number(r.last_value), increment: Number(r.inc), min: String(r.mn), max: String(r.mx), cycle: r.cy, type: r.dt, ownedBy: r.owned_by, owner: r.so, acl: r.acl }]));
  // ROLES: only what this database refers to (the managed service's own roles are listed but cannot be recreated, see the runbook)
  f.roles = (await q("SELECT rolname n, rolcanlogin l, rolsuper su, rolcreatedb cd, rolcreaterole cr, rolinherit inh, rolreplication rep, rolbypassrls bp FROM pg_roles WHERE rolname !~ '^pg_' ORDER BY 1")).map((r) => ({ name: r.n, login: r.l, superuser: r.su, createdb: r.cd, createrole: r.cr, inherit: r.inh, replication: r.rep, bypassRls: r.bp }));
  f.memberships = (await q("SELECT r.rolname role, m.rolname member FROM pg_auth_members am JOIN pg_roles r ON r.oid = am.roleid JOIN pg_roles m ON m.oid = am.member WHERE r.rolname !~ '^pg_' ORDER BY 1, 2")).map((r) => `${r.member} in ${r.role}`);
  f.defaultAcl = (await q("SELECT defaclrole::regrole::text r, defaclobjtype::text t, defaclacl::text a FROM pg_default_acl ORDER BY 1, 2")).map((r) => `${r.r} ${r.t} ${r.a}`);

  // BUSINESS counters (separate from sequences): one receipt counter per cinema and day, written by the application
  f.business = {};
  if (await exists('pos_sales')) {
    f.business.receipts = (await q(`SELECT s.cinema_id c, s.sale_day d, count(*)::int n, count(DISTINCT s.receipt_no)::int dn, max(substring(s.receipt_no from '[0-9]+$')::int) mx,
        (SELECT last_no FROM public.pos_receipt_counters k WHERE k.cinema_id = s.cinema_id AND k.sale_day = s.sale_day) counter FROM public.pos_sales s GROUP BY 1, 2 ORDER BY 1, 2`)).map((r) => ({ cinema: r.c, day: r.d, receipts: r.n, distinct: r.dn, max: r.mx, counter: r.counter, ok: r.n === r.dn && r.n === r.mx && r.counter === r.mx }));
    f.business.receiptCountersWithoutSales = (await one('SELECT count(*)::int n FROM public.pos_receipt_counters k WHERE NOT EXISTS (SELECT 1 FROM public.pos_sales s WHERE s.cinema_id = k.cinema_id AND s.sale_day = k.sale_day)')).n;
    const fin = await one(`SELECT count(*)::int sales, count(*) FILTER (WHERE status = 'VOIDED')::int voided, coalesce(sum(total_cents), 0)::bigint total,
        (SELECT count(*)::int FROM public.pos_sales s WHERE s.total_cents <> coalesce((SELECT sum(line_cents) FROM public.pos_sale_items i WHERE i.sale_id = s.sale_id), 0)) total_ne_lines,
        (SELECT coalesce(sum(line_cents), 0)::bigint FROM public.pos_sale_items) lines FROM public.pos_sales`);
    f.business.sales = { count: fin.sales, voided: fin.voided, totalCents: String(fin.total), lineCents: String(fin.lines), salesWhoseTotalDiffersFromLines: fin.total_ne_lines };
  }
  if (await exists('pos_voids')) {
    f.business.voidReceipts = (await q(`SELECT v.cinema_id c, v.void_day d, count(*)::int n, count(DISTINCT v.void_receipt_no)::int dn, max(substring(v.void_receipt_no from '[0-9]+$')::int) mx,
        (SELECT last_no FROM public.pos_void_counters k WHERE k.cinema_id = v.cinema_id AND k.void_day = v.void_day) counter FROM public.pos_voids v GROUP BY 1, 2 ORDER BY 1, 2`)).map((r) => ({ cinema: r.c, day: r.d, voids: r.n, distinct: r.dn, max: r.mx, counter: r.counter, ok: r.n === r.dn && r.n === r.mx && r.counter === r.mx }));
    const v = await one(`SELECT count(*)::int voids, coalesce(sum(refund_cents), 0)::bigint refunds,
        (SELECT count(*)::int FROM public.pos_voids v JOIN public.pos_sales s ON s.sale_id = v.sale_id WHERE v.refund_cents <> s.total_cents OR s.status <> 'VOIDED') refund_or_status_mismatch,
        (SELECT count(*)::int FROM public.pos_voids v JOIN public.pos_void_requests r ON r.request_id = v.request_id WHERE r.status <> 'COMPLETED') void_without_completed_request,
        (SELECT count(*)::int FROM public.pos_sales s WHERE s.status = 'VOIDED' AND NOT EXISTS (SELECT 1 FROM public.pos_voids v WHERE v.sale_id = s.sale_id)) voided_sale_without_void FROM public.pos_voids`);
    f.business.voids = { count: v.voids, refundCents: String(v.refunds), refundOrStatusMismatch: v.refund_or_status_mismatch, voidWithoutCompletedRequest: v.void_without_completed_request, voidedSaleWithoutVoid: v.voided_sale_without_void };
    f.business.voidRequestsByStatus = Object.fromEntries((await q('SELECT status, count(*)::int n FROM public.pos_void_requests GROUP BY 1 ORDER BY 1')).map((r) => [r.status, r.n]));
  }
  if (await exists('audit_log')) { const a = await one('SELECT count(*)::int n, coalesce(max(audit_id), 0)::bigint mx FROM public.audit_log'); f.business.audit = { rows: a.n, maxId: String(a.mx) }; }
  if (await exists('users')) {
    const hasStatus = (await one("SELECT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'users' AND column_name = 'status') e")).e;
    f.business.accounts = hasStatus
      ? { byRoleStatus: Object.fromEntries((await q('SELECT role || \'/\' || status AS k, count(*)::int n FROM public.users GROUP BY 1 ORDER BY 1')).map((r) => [r.k, r.n])), activeSuperadmins: (await one("SELECT count(*)::int n FROM public.users WHERE role = 'SUPERADMIN' AND status = 'ACTIVE'")).n }
      : { note: 'account lifecycle columns not present' };
  }
  return f;
}


// PostgreSQL may re-render the SAME check expression after a dump/restore (e.g. `ANY ((ARRAY['a'::varchar])::text[])` becomes `ANY (ARRAY[('a'::varchar)::text])`).
// A pair counts as cosmetic only if: same name, same type (check), same validity, and identical text once casts, spaces and brackets are removed
// (every literal, column and operator must still match). Anything else is a real difference.
const squash = (def) => def.replace(/::(character varying|text(\[\])?)/g, '').replace(/[()\s]/g, '');
function constraintDiff(src, res) {
  const parse = (l) => { const [name, type, valid, ...rest] = l.split(' | '); return { name, type, valid, def: rest.join(' | '), line: l }; };
  const onlySrc = src.filter((x) => !res.includes(x)).map(parse), onlyRes = res.filter((x) => !src.includes(x)).map(parse);
  const cosmetic = [], leftSrc = [];
  for (const s of onlySrc) {
    const i = onlyRes.findIndex((r) => r.name === s.name && r.type === 'c' && s.type === 'c' && r.valid === s.valid && squash(r.def) === squash(s.def));
    if (i >= 0) { cosmetic.push(s.name); onlyRes.splice(i, 1); } else leftSrc.push(s);
  }
  return { cosmetic, real: [...leftSrc, ...onlyRes], real_detail: { onlyInSource: leftSrc.map((x) => x.line), onlyInRestored: onlyRes.map((x) => x.line) } };
}

// every difference, by name. `a` is the source (backup time), `b` the restored copy.
function compareFingerprints(a, b) {
  const out = [];
  const add = (check, ok, detail) => out.push({ check, ok, ...(ok ? {} : { detail }) });
  const eq = (x, y) => JSON.stringify(x) === JSON.stringify(y);
  const names = (o) => Object.keys(o).sort();
  add('same set of tables', eq(names(a.tables), names(b.tables)), { missing: names(a.tables).filter((t) => !b.tables[t]), extra: names(b.tables).filter((t) => !a.tables[t]) });
  const badData = names(a.tables).filter((t) => !eq(a.tables[t], b.tables[t]));
  add(`table data identical (row count + md5) in all ${names(a.tables).length} tables`, badData.length === 0, badData.map((t) => ({ table: t, source: a.tables[t], restored: b.tables[t] })));
  for (const [key, label] of [['columnsMd5', 'column definitions and DEFAULT expressions'], ['constraintsMd5', 'constraints (primary, unique, check, foreign key)'], ['indexesMd5', 'indexes'], ['owner', 'table owners'], ['acl', 'table privileges (ACL)']]) {
    const bad = names(a.schema).filter((t) => !b.schema[t] || a.schema[t][key] !== b.schema[t][key]);
    if (key !== 'constraintsMd5') { add(`${label} identical`, bad.length === 0, bad); continue; }
    const real = [], cosmetic = [];
    for (const t of bad) {
      const d = constraintDiff((a.schema[t] || {}).constraintList || [], ((b.schema[t] || {}).constraintList || []));
      if (d.real.length) real.push({ table: t, ...d.real_detail }); cosmetic.push(...d.cosmetic.map((c) => `${t}.${c}`));
    }
    add(`${label} identical${cosmetic.length ? ` (${cosmetic.length} CHECK constraint(s) are written differently by PostgreSQL after a restore but mean the same: ${cosmetic.join(', ')})` : ''}`, real.length === 0, real);
  }
  add('number of columns, defaults, constraints and indexes per table identical', names(a.schema).every((t) => b.schema[t] && ['columns', 'defaults', 'constraints', 'indexes'].every((k) => a.schema[t][k] === b.schema[t][k])), 'count differs');
  add(`all ${names(a.functions).length} functions identical (md5 of the definition)`, eq(a.functions, b.functions), { source: names(a.functions), restored: names(b.functions) });
  add(`all ${names(a.triggers).length} triggers present, enabled and identical`, eq(a.triggers, b.triggers), { source: a.triggers, restored: b.triggers });
  add(`all ${names(a.sequences).length} SEQUENCES have the exact source last value, owner column and settings (technical id generators)`, eq(a.sequences, b.sequences), names(a.sequences).filter((k) => !eq(a.sequences[k], b.sequences[k])).map((k) => ({ sequence: k, source: a.sequences[k], restored: b.sequences[k] })));
  add('extensions identical', eq(a.extensions, b.extensions), { source: a.extensions, restored: b.extensions });
  add('business receipt counters, void counters, financial totals and audit totals identical', eq(a.business, b.business), 'see sections');
  return out;
}

/* ---------------- files ---------------- */

const sha256File = (file) => new Promise((resolve, reject) => { const h = crypto.createHash('sha256'); fs.createReadStream(file).on('data', (d) => h.update(d)).on('end', () => resolve(h.digest('hex'))).on('error', reject); });

// MANIFEST lists every file of the archive with its size and SHA-256.
async function verifyManifest(dir) {
  const m = JSON.parse(fs.readFileSync(path.join(dir, 'MANIFEST.json'), 'utf8'));
  const problems = [];
  for (const [name, info] of Object.entries(m.files)) {
    const p = path.join(dir, name);
    if (!fs.existsSync(p)) { problems.push(`${name}: missing`); continue; }
    if (fs.statSync(p).size !== info.bytes) problems.push(`${name}: size differs`);
    else if ((await sha256File(p)) !== info.sha256) problems.push(`${name}: SHA-256 differs`);
  }
  return { manifest: m, problems };
}

/* ---------------- retention (a RULE only: this tool never deletes a backup) ---------------- */

// backups: [{ name, at: Date, kind: 'routine' | 'pre-migration' }]. daily 14, weekly 8, monthly 12, pre-migration 90 days.
function planRetention(backups, now = new Date()) {
  const day = 86400e3, keep = new Map();
  const mark = (b, why) => { if (!keep.has(b.name)) keep.set(b.name, []); keep.get(b.name).push(why); };
  const sorted = [...backups].sort((x, y) => y.at - x.at);
  const firstPer = (keyOf, limit, why) => { const seen = new Set(); for (const b of sorted) { const k = keyOf(b.at); if (seen.has(k)) continue; seen.add(k); if (seen.size <= limit) mark(b, why); } };
  firstPer((d) => d.toISOString().slice(0, 10), 14, 'daily');
  firstPer((d) => { const t = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate())); const dow = (t.getUTCDay() + 6) % 7; t.setUTCDate(t.getUTCDate() - dow); return t.toISOString().slice(0, 10); }, 8, 'weekly');
  firstPer((d) => d.toISOString().slice(0, 7), 12, 'monthly');
  for (const b of sorted) if (b.kind === 'pre-migration' && now - b.at <= 90 * day) mark(b, 'pre-migration (90 days)');
  return { keep: sorted.filter((b) => keep.has(b.name)).map((b) => ({ name: b.name, why: keep.get(b.name) })), expired: sorted.filter((b) => !keep.has(b.name)).map((b) => b.name) };
}

/* ---------------- tools ---------------- */

function findPgBin() {
  const c = [process.env.LOTUS_PG_BIN, path.join(process.env.USERPROFILE || process.env.HOME || '', 'Lotus', 'tools', 'pg18', 'pgsql', 'bin')].filter(Boolean);
  for (const d of c) if (fs.existsSync(path.join(d, process.platform === 'win32' ? 'pg_dump.exe' : 'pg_dump'))) return d;
  throw new Error('PostgreSQL 18 client tools not found: set LOTUS_PG_BIN to the folder holding pg_dump');
}
// gpg that ships with Git for Windows is an MSYS program: it reads C:\x\y as a RELATIVE path. Give it /c/x/y. (Gpg4win takes Windows paths.)
const gpgBin = () => process.env.LOTUS_GPG || 'gpg';
const gpgPath = (p) => {
  if (process.platform !== 'win32') return p;
  const posixStyle = process.env.LOTUS_GPG_PATHS ? process.env.LOTUS_GPG_PATHS === 'posix' : /[\\/]usr[\\/]bin[\\/]/i.test(gpgBin());
  const full = path.resolve(p);
  return posixStyle ? full.replace(/^([A-Za-z]):/, (_, d) => '/' + d.toLowerCase()).replace(/\\/g, '/') : full;
};
const exe = (dir, name) => path.join(dir, process.platform === 'win32' ? `${name}.exe` : name);


/* ---------------- a temporary local PostgreSQL (for drills; never a real database) ---------------- */

// Creates a cluster in `<work>/<name>`, listening on 127.0.0.1 only, on a free port, with a throw-away certificate (the application always
// connects with SSL). stop() shuts it down; the caller deletes the folder.
async function startTempCluster({ bin, dir, ssl = true }) {
  const { spawn } = require('child_process');
  const net = require('net');
  const run = (cmd, args, opts = {}) => new Promise((resolve) => {
    const p = spawn(cmd, args, { ...opts, stdio: opts.detach ? 'ignore' : ['ignore', 'pipe', 'pipe'] });
    let err = ''; if (p.stderr) p.stderr.on('data', (d) => { err += d; });
    p.on('error', (e) => resolve({ code: -1, err: String(e) }));
    p.on(opts.detach ? 'exit' : 'close', (code) => resolve({ code, err }));
  });
  const port = await new Promise((r) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
  const superPw = crypto.randomBytes(18).toString('base64url');
  fs.mkdirSync(dir, { recursive: true });
  const pwfile = path.join(dir, '..', `pw-${path.basename(dir)}`);
  fs.writeFileSync(pwfile, superPw);
  const data = path.join(dir, 'pgdata');
  let r = await run(exe(bin, 'initdb'), ['-D', data, '-U', 'postgres', '--auth=scram-sha-256', '--pwfile', pwfile, '-E', 'UTF8', '--locale-provider=builtin', '--builtin-locale=C.UTF-8', '--locale=C', '--no-sync']);
  if (r.code) throw new Error('initdb failed: ' + r.err.slice(-200));
  if (ssl) {
    r = await run('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'server.key', '-out', 'server.crt', '-subj', '/CN=localhost', '-days', '1'], { cwd: data });
    if (r.code) throw new Error('openssl failed: ' + r.err.slice(-200));
  }
  fs.appendFileSync(path.join(data, 'postgresql.conf'), `\nlisten_addresses = '127.0.0.1'\nport = ${port}\n${ssl ? 'ssl = on\n' : ''}fsync = off\nfull_page_writes = off\nmax_connections = 80\nlog_min_messages = warning\n`);
  const start = () => run(exe(bin, 'pg_ctl'), ['-D', data, '-l', path.join(dir, 'postgres.log'), '-w', '-t', '60', 'start'], { detach: true });
  r = await start();
  if (r.code) throw new Error('postgres did not start');
  fs.rmSync(pwfile, { force: true });
  return { port, superPw, data, start, stop: (mode = 'fast') => run(exe(bin, 'pg_ctl'), ['-D', data, '-m', mode, '-w', 'stop']) };
}

module.exports = { startTempCluster, constraintDiff, parseDbUrl, directHost, endpointLabel, libpqEnv, fingerprint, compareFingerprints, sha256File, verifyManifest, planRetention, findPgBin, exe, sha, gpgBin, gpgPath };
