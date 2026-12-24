// HR-4a: employee card tokens. A token is 32 random bytes (base64url, 43 characters) behind the fixed prefix `LC1.`: it carries NO information (no name, number,
// employee id, branch or URL). Only a keyed hash (HMAC-SHA256 with a server-side pepper) is stored, so a copy of the database cannot be turned into working cards,
// and the token itself is shown ONCE, in the answer to issue / reissue, and never again: not in a later API answer, not in the audit log, not in any log.
//
// PEPPER (environment, never in the database or the repository):
//   HR_CARD_TOKEN_PEPPER       current secret, at least 32 characters         HR_CARD_PEPPER_ID       its short label, default 'p1'  ([A-Za-z0-9_-], <= 16)
//   HR_CARD_TOKEN_PEPPER_PREV  optional: the secret being retired              HR_CARD_PEPPER_PREV_ID  its label, default 'p0'
// Every card stores the label of the pepper that hashed it, so rotation works without touching any card:
//   1. move the current secret + label to the *_PREV pair, set a NEW secret + NEW label as current, redeploy: new cards use the new pepper, cards made with the old one
//      are still recognised (a scan is checked against both);  2. reissue the cards still on the old label (count them: SELECT pepper_id, count(*) FROM employee_cards WHERE status = 'ISSUED' GROUP BY 1);
//   3. when none is left, remove the *_PREV pair. LOSING the pepper (and every copy of it) makes every card unrecognisable: they cannot be repaired, only reissued.
const crypto = require('crypto');

const PREFIX = 'LC1.';
const TOKEN_RE = /^LC1\.[A-Za-z0-9_-]{43}$/;
const LABEL_RE = /^[A-Za-z0-9_-]{1,16}$/;
const MIN_PEPPER = 32;

class CardConfigError extends Error { constructor(m) { super(m); this.code = 'CARD_NOT_CONFIGURED'; } }

// The configured peppers, current first. Anything wrong with them is a configuration error, never a silent fallback.
function peppers(env = process.env) {
  const out = [];
  const cur = env.HR_CARD_TOKEN_PEPPER;
  if (!cur || cur.length < MIN_PEPPER) throw new CardConfigError(`HR_CARD_TOKEN_PEPPER must be set to at least ${MIN_PEPPER} characters`);
  const curId = env.HR_CARD_PEPPER_ID || 'p1';
  if (!LABEL_RE.test(curId)) throw new CardConfigError('HR_CARD_PEPPER_ID is not a valid label');
  out.push({ id: curId, secret: cur });
  const prev = env.HR_CARD_TOKEN_PEPPER_PREV;
  if (prev) {
    const prevId = env.HR_CARD_PEPPER_PREV_ID || 'p0';
    if (prev.length < MIN_PEPPER || !LABEL_RE.test(prevId) || prevId === curId || prev === cur) throw new CardConfigError('the previous pepper is not valid (length, label, or the same as the current one)');
    out.push({ id: prevId, secret: prev });
  }
  return out;
}
const configured = (env = process.env) => { try { peppers(env); return true; } catch { return false; } };

const hmac = (secret, token) => crypto.createHmac('sha256', secret).update(token).digest('hex');

// A new token and what is stored for it.
function newCardToken(env = process.env) {
  const p = peppers(env)[0];
  const token = PREFIX + crypto.randomBytes(32).toString('base64url');
  return { token, hash: hmac(p.secret, token), pepperId: p.id };
}

// For a scanned value: the hash under each configured pepper (the lookup uses `token_hash IN (...)`). [] for anything that is not shaped like a token.
function hashCandidates(token, env = process.env) {
  if (typeof token !== 'string' || !TOKEN_RE.test(token)) return [];
  return peppers(env).map((p) => ({ hash: hmac(p.secret, token), pepperId: p.id }));
}

module.exports = { PREFIX, TOKEN_RE, MIN_PEPPER, CardConfigError, peppers, configured, newCardToken, hashCandidates };
