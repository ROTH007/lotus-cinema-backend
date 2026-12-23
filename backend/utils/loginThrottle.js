/*
 * Sign-in throttle. Counts FAILED attempts only, so a good sign-in is never slowed down.
 * Three counters, so one noisy client cannot lock everyone else out:
 *   pair    (account + IP)  pairMax     stops guessing at one account from one place
 *   account (any IP)        accountMax  stops guessing spread over many IPs. An IP that signed in to that account
 *                                       in the last 24 h is exempt, so an attacker cannot lock the real owner out.
 *   ip      (any account)   ipMax       stops one IP trying many accounts. High on purpose: every till in one
 *                                       cinema shares one router address and must not be blocked for a few typos.
 * A good sign-in clears the pair counter and remembers the IP for that account.
 *
 * shortcut: counters live in this process and reset on restart; with more than one server instance each keeps its own.
 * Move them to the database or Redis when the API runs on several instances.
 */
const MAX_KEYS = 20000; // oldest keys are dropped past this, so random account names cannot grow memory forever

function createLoginThrottle({ pairMax = 8, accountMax = 30, ipMax = 100, windowMs = 15 * 60 * 1000, knownMs = 24 * 60 * 60 * 1000, now = Date.now } = {}) {
  const pairs = new Map();
  const accounts = new Map();
  const ips = new Map();
  const known = new Map(); // `${account}|${ip}` -> time it stops counting

  const sweep = setInterval(() => {
    const t = now();
    for (const m of [pairs, accounts, ips]) for (const [k, v] of m) if (t - v.start >= windowMs) m.delete(k);
    for (const [k, until] of known) if (t >= until) known.delete(k);
  }, windowMs);
  sweep.unref();

  const live = (map, key) => {
    const e = map.get(key);
    if (e && now() - e.start >= windowMs) { map.delete(key); return undefined; }
    return e;
  };
  const bump = (map, key) => {
    let e = live(map, key);
    if (!e) {
      e = { count: 0, start: now() };
      map.set(key, e);
      if (map.size > MAX_KEYS) map.delete(map.keys().next().value);
    }
    e.count += 1;
    return e;
  };
  const isKnown = (account, ip) => (known.get(`${account}|${ip}`) || 0) > now();
  const retryAfter = (e) => Math.max(1, Math.ceil((e.start + windowMs - now()) / 1000));

  return {
    // { blocked: false } or { blocked: true, scope, retryAfter }. Call before checking the password.
    check(ip, account) {
      const pair = live(pairs, `${account}|${ip}`);
      if (pair && pair.count >= pairMax) return { blocked: true, scope: 'pair', retryAfter: retryAfter(pair) };
      const acct = live(accounts, account);
      if (acct && acct.count >= accountMax && !isKnown(account, ip)) return { blocked: true, scope: 'account', retryAfter: retryAfter(acct) };
      const addr = live(ips, ip);
      if (addr && addr.count >= ipMax) return { blocked: true, scope: 'ip', retryAfter: retryAfter(addr) };
      return { blocked: false };
    },
    // Count one wrong password. Returns the scope that has just reached its limit (so it can be logged once), else null.
    fail(ip, account) {
      const hit = [
        ['pair', bump(pairs, `${account}|${ip}`), pairMax],
        ['account', bump(accounts, account), accountMax],
        ['ip', bump(ips, ip), ipMax],
      ].find(([, e, max]) => e.count === max);
      return hit ? hit[0] : null;
    },
    ok(ip, account) {
      pairs.delete(`${account}|${ip}`);
      known.set(`${account}|${ip}`, now() + knownMs);
      if (known.size > MAX_KEYS) known.delete(known.keys().next().value);
    },
  };
}

module.exports = { createLoginThrottle };
