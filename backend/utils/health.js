// GET /api/health/deep: is the database really answering? Public, so the body says almost nothing:
//   { ok, db: 'up'|'down', accountSecurity: 'ready'|'missing'|'unknown', sweep: 'ok'|'starting'|'failing'|'n/a', version }
// No names, counts, hosts, errors or timings. The detail (including the database round-trip time) is for the Superadmin at /api/ops/summary.
//
// It must not become a way to hammer the database or to pile queries on a hung one:
//   * the answer is cached for 10 seconds and every caller in that time shares it;
//   * callers that arrive while a check is running share that check (one query, not many);
//   * the database gets 2 seconds; a query that has not come back is NOT repeated while it is still outstanding, so a hung
//     database costs at most one waiting connection;
//   * the route is rate limited per IP.
const TTL_MS = 10_000;
const TIMEOUT_MS = 2_000;

function createHealth({ getDb, ops, sweepEnabled = () => false, version = '', now = () => Date.now(), ttlMs = TTL_MS, timeoutMs = TIMEOUT_MS }) {
  let cached = null; // { at, value }
  let inflight = null;
  let outstanding = false; // a database query from an earlier check has not come back yet

  const withTimeout = (p, ms) => new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(Object.assign(new Error('timeout'), { code: 'TIMEOUT' })), ms);
    p.then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e); });
  });

  async function run() {
    const t0 = now();
    const value = { ok: false, db: 'down', accountSecurity: 'unknown', sweep: ops.sweepView(sweepEnabled(), now()), version: version || 'dev' };
    let dbMs = null;
    if (!outstanding) {
      outstanding = true;
      const db = getDb();
      // both statements run one after the other on the same 2 second budget; `outstanding` clears when they really finish
      const work = (async () => {
        await db.prepare('SELECT 1 AS ok').get();
        value.db = 'up';
        dbMs = now() - t0;
        try {
          await db.prepare('SELECT status, token_version, must_change_password, password_expires_at FROM users WHERE 1 = 0').get();
          value.accountSecurity = 'ready';
        } catch (e) {
          // a missing column is a real finding (the app fails closed without it); any other error leaves it unknown
          value.accountSecurity = /column|ORA-00904|no such/i.test(String(e && e.message)) ? 'missing' : 'unknown';
        }
      })();
      work.then(() => { outstanding = false; }, () => { outstanding = false; });
      try { await withTimeout(work, timeoutMs); } catch { value.db = 'down'; }
    }
    value.ok = value.db === 'up' && value.accountSecurity !== 'missing' && value.sweep !== 'failing';
    ops.setDeep({ at: now(), ok: value.ok, db: value.db, dbMs, accountSecurity: value.accountSecurity });
    return value;
  }

  async function check() {
    const t = now();
    if (cached && t - cached.at < ttlMs) return cached.value;
    if (inflight) return inflight;
    inflight = run().then((value) => { cached = { at: now(), value }; return value; }).finally(() => { inflight = null; });
    return inflight;
  }

  // Express handler: 200 when ok, 503 otherwise; never cacheable by a browser or proxy.
  const handler = async (req, res) => {
    const v = await check();
    res.set('Cache-Control', 'no-store').status(v.ok ? 200 : 503).json(v);
  };
  return { check, handler, reset: () => { cached = null; } };
}

module.exports = { createHealth, TTL_MS, TIMEOUT_MS };
