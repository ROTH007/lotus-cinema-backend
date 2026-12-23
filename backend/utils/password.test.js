const test = require('node:test');
const assert = require('node:assert');
const bcrypt = require('bcryptjs');
const { hashPassword, verifyPassword, checkNewPassword, generateTemporaryPassword, MIN_LENGTH, MAX_LENGTH } = require('./password');

test('a new password counts every character: nothing is cut at 72 bytes', async () => {
  const a = 'x'.repeat(72) + 'A';
  const b = 'x'.repeat(72) + 'B';
  const h = await hashPassword(a);
  assert.ok(await verifyPassword(a, h));
  assert.ok(!(await verifyPassword(b, h)), 'a different 73rd character must not match');
  const km = 'ក'.repeat(64); // 64 characters, 192 bytes
  const hk = await hashPassword(km);
  assert.ok(await verifyPassword(km, hk));
  assert.ok(!(await verifyPassword('ក'.repeat(63) + 'ខ', hk)));
});

test('the old truncation would have accepted both (why the pre-hash exists)', () => {
  const a = 'x'.repeat(72) + 'A', b = 'x'.repeat(72) + 'B';
  assert.ok(bcrypt.compareSync(b, bcrypt.hashSync(a, 4)));
});

test('older plain bcrypt hashes still verify; garbage never throws', async () => {
  const old = bcrypt.hashSync('an-old-password', 4);
  assert.ok(await verifyPassword('an-old-password', old));
  assert.ok(!(await verifyPassword('nope', old)));
  for (const bad of [null, undefined, '', 'bs256$', 'bs256$garbage', '$2a$04$short']) assert.strictEqual(await verifyPassword('x', bad), false);
  assert.strictEqual(await verifyPassword(undefined, old), false);
});

test('existing accounts: an old Khmer or over-72-byte password still signs in exactly as before (plain bcrypt, same cut), and is not widened', async () => {
  const khmer = 'ក'.repeat(30), long = 'y'.repeat(80);
  for (const pw of [khmer, long]) {
    const old = bcrypt.hashSync(pw, 4);
    assert.ok(await verifyPassword(pw, old), 'the password the person actually types');
    assert.ok(!(await verifyPassword(pw.slice(0, 5), old)), 'a prefix is not enough');
  }
  assert.ok(await verifyPassword(long + 'tail', bcrypt.hashSync(long, 4)), 'old hashes keep the old rule: text past byte 72 never mattered');
});

test('policy: 15 to 128 characters counted as characters, refused (never cut) outside that', () => {
  assert.strictEqual(checkNewPassword('a'.repeat(MIN_LENGTH)), null);
  assert.strictEqual(checkNewPassword('a'.repeat(MAX_LENGTH)), null);
  assert.strictEqual(checkNewPassword('a'.repeat(64)), null);
  assert.strictEqual(checkNewPassword('a'.repeat(MIN_LENGTH - 1)).code, 'PASSWORD_TOO_SHORT');
  assert.strictEqual(checkNewPassword('a'.repeat(MAX_LENGTH + 1)).code, 'PASSWORD_TOO_LONG');
  assert.strictEqual(checkNewPassword('ក'.repeat(15)), null); // 15 characters, 45 bytes
  assert.strictEqual(checkNewPassword('😀'.repeat(15)), null); // astral characters count once
  assert.strictEqual(checkNewPassword(' '.repeat(20)).code, 'PASSWORD_INVALID');
  assert.strictEqual(checkNewPassword('abc\u0000defghijklmnop').code, 'PASSWORD_INVALID');
  for (const v of [undefined, null, 12345678901234567890, ['a'.repeat(20)], {}]) assert.strictEqual(checkNewPassword(v).code, 'PASSWORD_REQUIRED');
  assert.strictEqual(checkNewPassword('Same-As-Username-1', ['same-as-username-1']).code, 'PASSWORD_REUSED');
});

test('generated passwords: long enough for the policy, unambiguous, different each time', () => {
  const seen = new Set();
  for (let i = 0; i < 200; i++) {
    const p = generateTemporaryPassword();
    assert.strictEqual(p.length, 20);
    assert.ok(/^[a-z2-9]+$/.test(p) && !/[ilo01]/.test(p));
    assert.strictEqual(checkNewPassword(p), null);
    seen.add(p);
  }
  assert.strictEqual(seen.size, 200);
});
