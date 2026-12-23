// Passwords: one place for hashing, checking and the rules for a NEW password.
//
// Why a pre-hash: bcrypt silently ignores everything after the 72nd BYTE (so a 64-character Khmer password, 3 bytes a character,
// would be cut at 24 characters). New hashes are bcrypt(base64(sha256(password))): the whole password counts, any length up to
// MAX_LENGTH, no truncation. A hash that starts with "bs256$" is this scheme; anything else is an older plain bcrypt hash and is
// still accepted (those passwords keep working and are replaced the next time they change).
const crypto = require('crypto');
const bcrypt = require('bcryptjs');

const PREFIX = 'bs256$';
const MIN_LENGTH = 15; // characters (Unicode code points), for every NEW password
const MAX_LENGTH = 128; // refused above this, never cut; well over the 64 characters the product promises
const COST = 10;

const pre = (password) => crypto.createHash('sha256').update(String(password), 'utf8').digest('base64'); // 44 chars, no NUL, under 72 bytes
const length = (s) => Array.from(String(s)).length;

const hashPassword = async (password) => PREFIX + (await bcrypt.hash(pre(password), COST));

// true / false. Never throws on a malformed hash.
async function verifyPassword(password, hash) {
  if (typeof password !== 'string' || typeof hash !== 'string' || !hash) return false;
  try {
    return hash.startsWith(PREFIX) ? await bcrypt.compare(pre(password), hash.slice(PREFIX.length)) : await bcrypt.compare(password, hash);
  } catch {
    return false;
  }
}

// null when fine, else { code, error }. `others` are strings the password must not equal (username, email, the current password).
function checkNewPassword(password, others = []) {
  if (typeof password !== 'string') return { code: 'PASSWORD_REQUIRED', error: 'A password is required.' };
  const n = length(password);
  if (n < MIN_LENGTH) return { code: 'PASSWORD_TOO_SHORT', error: `The password must be at least ${MIN_LENGTH} characters.` };
  if (n > MAX_LENGTH) return { code: 'PASSWORD_TOO_LONG', error: `The password can be at most ${MAX_LENGTH} characters.` };
  if (password.includes('\u0000')) return { code: 'PASSWORD_INVALID', error: 'The password contains a character that is not allowed.' };
  if (password.trim() === '') return { code: 'PASSWORD_INVALID', error: 'The password cannot be only spaces.' };
  const low = password.toLowerCase();
  if (others.some((o) => typeof o === 'string' && o && low === o.toLowerCase())) return { code: 'PASSWORD_REUSED', error: 'Choose a password that is different from your username, email and current password.' };
  return null;
}

// 20 characters from 31 unambiguous symbols (about 99 bits). randomInt is unbiased.
const ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';
function generateTemporaryPassword(len = 20) {
  let out = '';
  for (let i = 0; i < len; i++) out += ALPHABET[crypto.randomInt(ALPHABET.length)];
  return out;
}

module.exports = { hashPassword, verifyPassword, checkNewPassword, generateTemporaryPassword, MIN_LENGTH, MAX_LENGTH, PREFIX };
