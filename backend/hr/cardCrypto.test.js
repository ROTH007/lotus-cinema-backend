// HR-4a: card tokens and the pepper rules (hr/cardCrypto.js).
const test = require('node:test');
const assert = require('node:assert');
const C = require('./cardCrypto');

const P1 = 'a'.repeat(40), P2 = 'b'.repeat(40);
const env = (o) => ({ HR_CARD_TOKEN_PEPPER: P1, ...o });

test('a token is LC1. + 43 random characters; only a 64-hex keyed hash is derived; two tokens never repeat', () => {
  const seen = new Set();
  for (let i = 0; i < 500; i++) {
    const t = C.newCardToken(env());
    assert.ok(C.TOKEN_RE.test(t.token) && t.token.length === 47, t.token);
    assert.ok(/^[0-9a-f]{64}$/.test(t.hash) && !t.hash.includes(t.token.slice(4, 14)) && t.pepperId === 'p1');
    assert.ok(!seen.has(t.token) && !seen.has(t.hash)); seen.add(t.token); seen.add(t.hash);
  }
});

test('the hash depends on the pepper: a database copy without the pepper cannot be turned into a working token, and a different pepper does not match', () => {
  const t = C.newCardToken(env());
  const [own] = C.hashCandidates(t.token, env());
  assert.strictEqual(own.hash, t.hash);
  const [other] = C.hashCandidates(t.token, env({ HR_CARD_TOKEN_PEPPER: P2 }));
  assert.notStrictEqual(other.hash, t.hash);
  assert.deepStrictEqual(C.hashCandidates('LC1.short', env()), [], 'not shaped like a token: nothing to look up');
  assert.deepStrictEqual(C.hashCandidates(null, env()), []); assert.deepStrictEqual(C.hashCandidates('LC1.' + 'é'.repeat(43), env()), []);
});

test('pepper rotation: a card made with the old pepper is still recognised while the old one is configured as PREV; new cards use the new one', () => {
  const old = C.newCardToken(env({ HR_CARD_PEPPER_ID: 'p1' }));
  const rotated = env({ HR_CARD_TOKEN_PEPPER: P2, HR_CARD_PEPPER_ID: 'p2', HR_CARD_TOKEN_PEPPER_PREV: P1, HR_CARD_PEPPER_PREV_ID: 'p1' });
  const cands = C.hashCandidates(old.token, rotated);
  assert.deepStrictEqual(cands.map((c) => c.pepperId), ['p2', 'p1']);
  assert.ok(cands.some((c) => c.hash === old.hash && c.pepperId === 'p1'), 'found under the previous pepper, by its label');
  assert.strictEqual(C.newCardToken(rotated).pepperId, 'p2');
  const after = C.hashCandidates(old.token, env({ HR_CARD_TOKEN_PEPPER: P2, HR_CARD_PEPPER_ID: 'p2' }));
  assert.ok(!after.some((c) => c.hash === old.hash), 'once the previous pepper is removed the old card no longer matches: reissue first');
});

test('a missing, short or inconsistent pepper is a configuration error, never a silent fallback', () => {
  for (const e of [{}, { HR_CARD_TOKEN_PEPPER: 'short' }, env({ HR_CARD_PEPPER_ID: 'bad label!' }), env({ HR_CARD_TOKEN_PEPPER_PREV: 'short' }), env({ HR_CARD_TOKEN_PEPPER_PREV: P2, HR_CARD_PEPPER_PREV_ID: 'p1' }), env({ HR_CARD_TOKEN_PEPPER_PREV: P1, HR_CARD_PEPPER_PREV_ID: 'p0' })]) {
    assert.throws(() => C.newCardToken(e), (x) => x instanceof C.CardConfigError && x.code === 'CARD_NOT_CONFIGURED', JSON.stringify(e).slice(0, 80));
    assert.strictEqual(C.configured(e), false);
  }
  assert.strictEqual(C.configured(env()), true);
});
