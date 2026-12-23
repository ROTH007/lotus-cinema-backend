// Process-local metrics and the deep health check. In-memory only, injected clock, no network, no .env.
const test = require('node:test');
const assert = require('node:assert');
const { createOps, groupOf, percentile, BUCKETS_MS } = require('./ops');
const { createHealth } = require('./health');

const clock = (start = 1_800_000_000_000) => { let t = start; return { now: () => t, advance: (ms) => { t += ms; } }; };

/* ---------------- ops ---------------- */

test('requests are counted by status class and latency bucket; the monitor and the status screen are not counted', () => {
  const c = clock(); const ops = createOps({ now: c.now, eventLoop: false });
  ops.record('/api/movies?x=1', 200, 8); ops.record('/api/movies', 200, 30); ops.record('/api/pos/sales/12', 404, 40); ops.record('/api/bookings', 500, 3000);
  ops.record('/api/health/deep', 200, 1); ops.record('/api/health', 200, 1); ops.record('/api/ops/summary', 200, 1);
  const h = ops.httpView(c.now());
  assert.deepStrictEqual([h.requests, h.clientErrors, h.serverErrors, h.errorRatePct], [4, 1, 1, 25]);
  assert.deepStrictEqual(h.groups.map((g) => g.group).sort(), ['bookings', 'movies', 'pos']);
  assert.strictEqual(h.groups.find((g) => g.group === 'movies').requests, 2);
  assert.strictEqual(h.groups.find((g) => g.group === 'bookings').serverErrors, 1);
  assert.strictEqual(h.latency.p50Ms, 50, 'approximate: the bucket upper bound');
  assert.strictEqual(h.latency.p95Ms, 5000);
});

test('the group is the part of the API, never an id or a query string', () => {
  assert.strictEqual(groupOf('/api/pos/sales/12/void-requests?x=1'), 'pos');
  assert.strictEqual(groupOf('/api/Auth/login'), 'auth');
  assert.strictEqual(groupOf('/something-else'), 'other');
  const ops = createOps({ eventLoop: false });
  for (let i = 0; i < 80; i++) ops.record(`/api/g${i}/x`, 200, 5);
  assert.ok(ops.httpView().groups.length <= 25, 'the number of groups is capped');
});

test('the recent window is 15 minutes: older requests drop out', () => {
  const c = clock(); const ops = createOps({ now: c.now, eventLoop: false });
  ops.record('/api/movies', 500, 10, c.now());
  c.advance(10 * 60_000); ops.record('/api/movies', 200, 10, c.now());
  assert.deepStrictEqual([ops.httpView(c.now()).requests, ops.httpView(c.now()).serverErrors], [2, 1]);
  c.advance(6 * 60_000); // the first one is 16 minutes old now
  assert.deepStrictEqual([ops.httpView(c.now()).requests, ops.httpView(c.now()).serverErrors], [1, 0]);
  c.advance(20 * 60_000);
  assert.strictEqual(ops.httpView(c.now()).requests, 0);
  assert.strictEqual(ops.httpView(c.now()).latency.p95Ms, null, 'no requests: no percentile');
});

test('a server restart starts every figure again from zero (a new process has a new module state)', () => {
  const c = clock(); const a = createOps({ now: c.now, eventLoop: false });
  a.record('/api/movies', 500, 10); a.recordError(); a.touchTill(7, 1); a.sweepOk();
  const restarted = createOps({ now: c.now, eventLoop: false });
  const h = restarted.httpView(c.now());
  assert.deepStrictEqual([h.requests, h.serverErrors, h.unhandledErrorsSinceStart], [0, 0, 0]);
  assert.deepStrictEqual(restarted.tillList(c.now()), []);
  assert.strictEqual(restarted.processView(c.now()).uptimeSeconds, 0);
  assert.strictEqual(restarted.sweepView(true, c.now()), 'starting');
});

test('percentile: bucket upper bounds, the last bucket reports its lower bound', () => {
  const hist = new Array(BUCKETS_MS.length + 1).fill(0);
  assert.strictEqual(percentile(hist, 0.5), null);
  hist[0] = 90; hist[BUCKETS_MS.length] = 10;
  assert.strictEqual(percentile(hist, 0.5), 10);
  assert.strictEqual(percentile(hist, 0.95), 5000);
});

test('hold sweep state: n/a without Bakong, starting, ok, failing after 3 failures or 5 quiet minutes', () => {
  const c = clock(); const ops = createOps({ now: c.now, eventLoop: false });
  assert.strictEqual(ops.sweepView(false, c.now()), 'n/a');
  assert.strictEqual(ops.sweepView(true, c.now()), 'starting');
  ops.sweepOk(c.now()); assert.strictEqual(ops.sweepView(true, c.now()), 'ok');
  c.advance(4 * 60_000); assert.strictEqual(ops.sweepView(true, c.now()), 'ok');
  c.advance(2 * 60_000); assert.strictEqual(ops.sweepView(true, c.now()), 'failing', 'no success for more than 5 minutes');
  ops.sweepOk(c.now()); ops.sweepFail(); ops.sweepFail();
  assert.strictEqual(ops.sweepView(true, c.now()), 'ok'); ops.sweepFail();
  assert.strictEqual(ops.sweepView(true, c.now()), 'failing', 'three failures in a row');
  ops.sweepOk(c.now()); assert.strictEqual(ops.sweepView(true, c.now()), 'ok', 'one success clears it');
});

test('till activity: only a request time, with three bands; the meaning is activity, not connectivity', () => {
  const c = clock(); const ops = createOps({ now: c.now, eventLoop: false });
  ops.touchTill(7, 1); ops.touchTill(8, 2);
  assert.strictEqual(ops.tillList(c.now())[0].activity, 'ACTIVE');
  c.advance(119_000); assert.strictEqual(ops.tillList(c.now()).find((x) => x.userId === 7).activity, 'ACTIVE');
  c.advance(2_000); assert.strictEqual(ops.tillList(c.now()).find((x) => x.userId === 7).activity, 'IDLE');
  c.advance(15 * 60_000); assert.strictEqual(ops.tillList(c.now()).find((x) => x.userId === 7).activity, 'QUIET');
  assert.deepStrictEqual(ops.tillList(c.now(), 2).map((x) => x.userId), [8], 'a branch scope shows its own cinema only');
  c.advance(25 * 3600e3); assert.deepStrictEqual(ops.tillList(c.now()), [], 'forgotten after a day');
  assert.ok(Object.keys(ops.tillList(c.now())).length === 0);
});

test('the metrics hold no secret and no user data', () => {
  const ops = createOps({ eventLoop: false });
  ops.record('/api/auth/login?password=hunter2', 401, 5); ops.touchTill(7, 1);
  const dump = JSON.stringify([ops.httpView(), ops.processView(), ops.tillList()]);
  assert.ok(!/hunter2|password|token|authorization/i.test(dump));
});

/* ---------------- deep health ---------------- */

function fakeDb({ behaviour = 'ok', calls = { n: 0 } } = {}) {
  return {
    calls,
    prepare: (sql) => ({
      get: () => {
        calls.n++;
        if (behaviour === 'down') return Promise.reject(new Error('connect ECONNREFUSED 10.0.0.5:5432 password=secret'));
        if (behaviour === 'hang') return new Promise(() => {});
        if (behaviour === 'nocolumn' && /FROM users/.test(sql)) return Promise.reject(new Error('column "status" does not exist'));
        return Promise.resolve({ ok: 1 });
      },
    }),
  };
}
const make = (db, over = {}) => { const c = clock(); const ops = createOps({ now: c.now, eventLoop: false }); return { c, ops, health: createHealth({ getDb: () => db, ops, now: c.now, version: 'abc1234', timeoutMs: 40, ...over }) }; };

test('deep health: database up gives ok with only five public fields', async () => {
  const { health } = make(fakeDb());
  const v = await health.check();
  assert.deepStrictEqual(v, { ok: true, db: 'up', accountSecurity: 'ready', sweep: 'n/a', version: 'abc1234' });
});

test('deep health: database down gives 503 and the answer shows no error text, host or password', async () => {
  const { health } = make(fakeDb({ behaviour: 'down' }));
  const res = { headers: {}, set(k, v) { this.headers[k] = v; return this; }, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } };
  await health.handler({}, res);
  assert.strictEqual(res.code, 503);
  assert.strictEqual(res.body.ok, false); assert.strictEqual(res.body.db, 'down');
  assert.ok(!/ECONNREFUSED|10\.0\.0\.5|password|secret/i.test(JSON.stringify(res.body)));
  assert.strictEqual(res.headers['Cache-Control'], 'no-store');
});

test('deep health: a hung database is answered as down within the time limit, and the hung query is not repeated', async () => {
  const db = fakeDb({ behaviour: 'hang' });
  const { health, c } = make(db, { ttlMs: 1 });
  const t0 = Date.now();
  const v = await health.check();
  assert.strictEqual(v.db, 'down');
  assert.ok(Date.now() - t0 < 500, 'answered quickly (limit 40 ms in this test, 2 s in production)');
  for (let i = 0; i < 5; i++) { c.advance(5000); await health.check(); }
  assert.strictEqual(db.calls.n, 1, 'while the first query has not come back, no second query is started');
});

test('deep health: the answer is cached, and callers that arrive together share one check', async () => {
  const db = fakeDb();
  const { health, c } = make(db);
  const answers = await Promise.all(Array.from({ length: 20 }, () => health.check()));
  assert.ok(answers.every((a) => a.ok));
  assert.strictEqual(db.calls.n, 2, '20 callers: one SELECT 1 and one column check');
  await health.check(); await health.check();
  assert.strictEqual(db.calls.n, 2, 'cached for 10 seconds');
  c.advance(10_001); await health.check();
  assert.strictEqual(db.calls.n, 4, 'a new check after the time is up');
});

test('deep health: missing account-security columns or a failing sweep make it 503; other states do not', async () => {
  const a = make(fakeDb({ behaviour: 'nocolumn' }));
  assert.deepStrictEqual([(await a.health.check()).ok, (await a.health.check()).accountSecurity], [false, 'missing']);
  const b = make(fakeDb(), { sweepEnabled: () => true });
  b.ops.sweepFail(); b.ops.sweepFail(); b.ops.sweepFail();
  const v = await b.health.check();
  assert.deepStrictEqual([v.ok, v.sweep], [false, 'failing']);
  const c2 = make(fakeDb(), { sweepEnabled: () => false });
  assert.strictEqual((await c2.health.check()).ok, true, 'Bakong off: the sweep does not matter');
});

test('deep health records the database round trip for the Superadmin screen only', async () => {
  const { health, ops } = make(fakeDb());
  const v = await health.check();
  assert.ok(!('dbMs' in v) && !('timeMs' in v));
  assert.ok(ops.getDeep() && ops.getDeep().db === 'up' && typeof ops.getDeep().dbMs === 'number');
});
