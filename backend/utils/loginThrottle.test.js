const test = require('node:test');
const assert = require('node:assert');
const { createLoginThrottle } = require('./loginThrottle');

function make(opts = {}) {
  let t = 1_000_000;
  const th = createLoginThrottle({ pairMax: 3, accountMax: 5, ipMax: 6, windowMs: 1000, now: () => t, ...opts });
  return { th, tick: (ms) => { t += ms; } };
}

test('one IP guessing at one account is stopped after pairMax failures, and the limit expires', () => {
  const { th, tick } = make();
  for (let i = 0; i < 3; i++) { assert.strictEqual(th.check('1.1.1.1', 'u:1').blocked, false); th.fail('1.1.1.1', 'u:1'); }
  const r = th.check('1.1.1.1', 'u:1');
  assert.deepStrictEqual([r.blocked, r.scope], [true, 'pair']);
  assert.ok(r.retryAfter >= 1);
  tick(1001);
  assert.strictEqual(th.check('1.1.1.1', 'u:1').blocked, false);
});

test('another IP is not blocked by the first one (a cinema router is not punished for a stranger)', () => {
  const { th } = make();
  for (let i = 0; i < 3; i++) th.fail('1.1.1.1', 'u:1');
  assert.strictEqual(th.check('2.2.2.2', 'u:1').blocked, false);
});

test('failures spread over many IPs stop at the account limit, except an IP that signed in to it before', () => {
  const { th } = make();
  th.ok('9.9.9.9', 'u:1'); // the owner, at the cinema
  for (let i = 0; i < 5; i++) th.fail(`7.7.7.${i}`, 'u:1');
  assert.strictEqual(th.check('7.7.7.99', 'u:1').scope, 'account');
  assert.strictEqual(th.check('9.9.9.9', 'u:1').blocked, false);
});

test('one IP trying many accounts is stopped at the IP limit; one typo each from a shared router is not', () => {
  const { th } = make();
  for (let i = 0; i < 5; i++) th.fail('3.3.3.3', `u:${i}`); // 5 tills, one typo each
  assert.strictEqual(th.check('3.3.3.3', 'u:9').blocked, false);
  th.fail('3.3.3.3', 'u:5');
  assert.strictEqual(th.check('3.3.3.3', 'u:9').scope, 'ip');
});

test('fail() names the scope that just reached its limit, once', () => {
  const { th } = make();
  const seen = [1, 2, 3, 4].map(() => th.fail('1.1.1.1', 'u:1'));
  assert.deepStrictEqual(seen, [null, null, 'pair', null]);
});

test('a good sign-in clears the pair counter', () => {
  const { th } = make();
  th.fail('1.1.1.1', 'u:1'); th.fail('1.1.1.1', 'u:1');
  th.ok('1.1.1.1', 'u:1');
  th.fail('1.1.1.1', 'u:1'); th.fail('1.1.1.1', 'u:1');
  assert.strictEqual(th.check('1.1.1.1', 'u:1').blocked, false);
});
