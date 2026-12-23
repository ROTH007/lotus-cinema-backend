// Encrypted logical backup of ONE PostgreSQL database, read-only. See docs/backup-restore.md.
//
//   node ops/backup/backup.js --name test --expect-endpoint ep-xxxx-xxxx-xxxxxxxx \
//        --env-file <path to the .env holding the url> --url-var DATABASE_URL \
//        --out <folder for the encrypted file> --recipient <gpg key id, fingerprint or e-mail> [--gnupghome <dir>]
//
// What it does, in this order, inside ONE repeatable-read snapshot (the dump and the fingerprint describe the same instant):
//   1. checks the endpoint is the one you named (refuses otherwise), uses the DIRECT host (never the pooled one);
//   2. pg_dump --format=custom (schema, data, sequence values, defaults, constraints, indexes, functions, triggers, owners, privileges);
//   3. a FINGERPRINT of the database (row hashes, schema hashes, sequences, business receipt counters, financial totals);
//   4. a MANIFEST with the SHA-256 of every file, packs them, and ENCRYPTS the archive to the public key of --recipient.
// The plain files exist only in a work folder next to the output and are removed as soon as the encrypted file is written.
// It never prints a password or the url, never writes a private key or passphrase, never restores or deletes anything.
const fs = require('fs');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const { Client } = require('pg');
const { parseDbUrl, directHost, endpointLabel, libpqEnv, fingerprint, sha256File, findPgBin, exe, gpgBin, gpgPath } = require('./lib');

const arg = (n) => { const i = process.argv.indexOf('--' + n); return i > 0 ? process.argv[i + 1] : undefined; };
const fail = (m) => { console.error('backup refused: ' + m); process.exit(2); };
const run = (cmd, args, opts = {}) => new Promise((resolve, reject) => {
  const p = spawn(cmd, args, { ...opts, stdio: ['ignore', 'pipe', 'pipe'] });
  let err = ''; p.stderr.on('data', (d) => { err += d; }); p.stdout.on('data', () => {});
  p.on('error', reject); p.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`${path.basename(cmd)} exited ${code}: ${err.trim().split('\n').slice(-3).join(' | ')}`))));
});

// the setval(...) lines pg_dump stored: { sequence: last_value | null (never called) }
function dumpedSequenceValues(dumpFile, bin) {
  return new Promise((resolve, reject) => {
    const out = {}; let buf = '', err = '';
    const p = spawn(exe(bin, 'pg_restore'), ['--data-only', '--file', '-', dumpFile], { stdio: ['ignore', 'pipe', 'pipe'] });
    const eat = (line) => { const m = /^SELECT pg_catalog\.setval\('(?:public\.)?"?([^'"]+)"?', (\d+), (true|false)\);/.exec(line); if (m) out[m[1]] = m[3] === 'true' ? Number(m[2]) : null; };
    p.stdout.on('data', (d) => { buf += d; const lines = buf.split('\n'); buf = lines.pop(); lines.forEach(eat); });
    p.stderr.on('data', (d) => { err += d; });
    p.on('error', reject);
    p.on('close', (code) => { eat(buf); code === 0 ? resolve(out) : reject(new Error('pg_restore --data-only failed: ' + err.slice(-200))); });
  });
}

(async () => {
  const name = arg('name'), expect = arg('expect-endpoint'), envFile = arg('env-file'), urlVar = arg('url-var') || 'DATABASE_URL', out = arg('out'), recipient = arg('recipient'), gnupghome = arg('gnupghome');
  if (!name || !/^[a-z0-9-]+$/.test(name)) fail('--name (letters, digits, dashes) is required');
  if (!expect) fail('--expect-endpoint is required: name the database you mean to back up');
  if (!out) fail('--out is required');
  if (!recipient) fail('--recipient is required: a backup is never written unencrypted');
  let url = process.env.LOTUS_BACKUP_DATABASE_URL;
  if (!url && envFile) url = require('dotenv').parse(fs.readFileSync(envFile))[urlVar];
  if (!url) fail('no database url (set LOTUS_BACKUP_DATABASE_URL, or give --env-file and --url-var)');
  const parts = parseDbUrl(url);
  if (!endpointLabel(parts.host).startsWith(expect)) fail(`the url points at ${endpointLabel(parts.host)}, not ${expect}`);

  const bin = findPgBin();
  const gpg = gpgBin();
  const gpgArgs = gnupghome ? ['--homedir', gpgPath(gnupghome)] : [];
  // the recipient's PUBLIC key must be present; this also proves gpg works before anything is read
  const probe = spawnSync(gpg, [...gpgArgs, '--batch', '--list-keys', '--with-colons', recipient], { encoding: 'utf8' });
  if (probe.status !== 0 || !/^pub:/m.test(probe.stdout)) fail(`no public key found for "${recipient}" (import it first: gpg --import <public key file>)`);

  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  const base = `lotus-${name}-${stamp}`;
  fs.mkdirSync(out, { recursive: true });
  const work = path.join(out, `.work-${base}`);
  fs.mkdirSync(work);
  const t0 = Date.now(); const lap = {};
  const mark = (k, t) => { lap[k] = Math.round((Date.now() - t) / 100) / 10; };

  const client = new Client({ host: directHost(parts.host), port: Number(parts.port), user: parts.user, password: parts.password, database: parts.database, ssl: parts.sslmode === 'disable' ? false : { rejectUnauthorized: false }, application_name: 'lotus-backup' });
  await client.connect();
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const snap = (await client.query('SELECT pg_export_snapshot() AS s, pg_current_wal_lsn()::text AS lsn, now()::text AS at, current_database() AS db, current_setting(\'server_version\') AS v, current_setting(\'server_version_num\')::int AS vn')).rows[0];
    const pgdumpV = spawnSync(exe(bin, 'pg_dump'), ['--version'], { encoding: 'utf8' }).stdout.trim();
    if (Math.floor(snap.vn / 10000) > Number(/PostgreSQL\) (\d+)/.exec(pgdumpV)[1])) fail(`pg_dump (${pgdumpV}) is older than the server (${snap.v})`);

    let t = Date.now();
    await run(exe(bin, 'pg_dump'), ['--format=custom', '--compress=6', `--snapshot=${snap.s}`, '--file', path.join(work, 'lotus.dump')], { env: { ...process.env, ...libpqEnv(parts) } });
    mark('dump', t);

    t = Date.now();
    const fp = await fingerprint(async (sql) => (await client.query(sql)).rows);
    // SEQUENCES are not transactional: a concurrent sale moves them at once, whatever the snapshot. The value inside the dump is the one a
    // restore will set, so the fingerprint must carry THAT value (read back from the dump), not the one the catalog shows a moment later.
    // The dumped value is read after the snapshot was taken, so it is never behind the ids the snapshot holds: ids are never reused.
    const dumped = await dumpedSequenceValues(path.join(work, 'lotus.dump'), bin);
    fp.sequencesLiveAtFingerprintTime = {};
    for (const [n, v] of Object.entries(dumped)) {
      if (!fp.sequences[n]) continue;
      if (fp.sequences[n].lastValue !== v) fp.sequencesLiveAtFingerprintTime[n] = fp.sequences[n].lastValue;
      fp.sequences[n].lastValue = v;
    }
    fs.writeFileSync(path.join(work, 'fingerprint.json'), JSON.stringify(fp, null, 1));
    mark('fingerprint', t);
    await client.query('COMMIT');

    const files = {};
    for (const f of ['lotus.dump', 'fingerprint.json']) files[f] = { bytes: fs.statSync(path.join(work, f)).size, sha256: await sha256File(path.join(work, f)) };
    const manifest = { format: 'lotus-backup-v3', name, createdAtUtc: new Date().toISOString(), snapshotAt: snap.at, lsn: snap.lsn, endpoint: endpointLabel(parts.host), database: snap.db, serverVersion: snap.v, pgDump: pgdumpV, files };
    fs.writeFileSync(path.join(work, 'MANIFEST.json'), JSON.stringify(manifest, null, 1));

    t = Date.now();
    const tar = path.join(work, 'archive.tar');
    await run('tar', ['-cf', 'archive.tar', 'lotus.dump', 'fingerprint.json', 'MANIFEST.json'], { cwd: work }); // relative: GNU tar reads "C:" as a host name
    const encPath = path.join(out, `${base}.tar.gpg`);
    await run(gpg, [...gpgArgs, '--batch', '--yes', '--no-tty', '--trust-model', 'always', '--encrypt', '--recipient', recipient, '--cipher-algo', 'AES256', '--compress-algo', 'none', '--output', gpgPath(encPath), gpgPath(tar)]);
    mark('pack+encrypt', t);

    const encSha = await sha256File(encPath);
    fs.writeFileSync(`${encPath}.sha256`, `${encSha}  ${path.basename(encPath)}\n`);
    // a clear-text note holds NO row data and no business totals: only what is needed to find and check the file
    fs.writeFileSync(path.join(out, `${base}.info.json`), JSON.stringify({ file: path.basename(encPath), sha256: encSha, bytes: fs.statSync(encPath).size, name, createdAtUtc: manifest.createdAtUtc, endpoint: manifest.endpoint, serverVersion: snap.v, pgDump: pgdumpV, tables: Object.keys(fp.tables).length, seconds: lap }, null, 1));
    console.log(`backup written: ${encPath}`);
    console.log(`  ${Object.keys(fp.tables).length} tables, ${Object.values(fp.tables).reduce((a, x) => a + x.rows, 0)} rows, ${Object.keys(fp.sequences).length} sequences, ${Object.keys(fp.functions).length} functions, ${Object.keys(fp.triggers).length} triggers`);
    console.log(`  encrypted ${fs.statSync(encPath).size} bytes, sha256 ${encSha}`);
    console.log(`  seconds: dump ${lap.dump}, fingerprint ${lap.fingerprint}, pack+encrypt ${lap['pack+encrypt']}, total ${Math.round((Date.now() - t0) / 100) / 10}`);
  } finally {
    try { await client.end(); } catch {}
    // remove the plain work folder (it is the one this run created, named .work-<base> inside --out)
    if (path.basename(work) === `.work-${base}` && fs.existsSync(work)) fs.rmSync(work, { recursive: true, force: true });
  }
})().catch((e) => { console.error('backup failed: ' + String(e.message || e).replace(/postgres(ql)?:\/\/[^\s]+/g, '<url>')); process.exit(1); });
