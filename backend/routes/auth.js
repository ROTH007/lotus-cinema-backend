const express = require('express');
const bcrypt = require('bcryptjs');
const { OAuth2Client } = require('google-auth-library');
const { getDb } = require('../db');
const { sign, auth, authForPasswordChange } = require('../config/auth');
const { evaluateAccount, assertSecurityFields, AccountCheckUnavailable, isOn } = require('../accounts/account');
const { hashPassword, verifyPassword, checkNewPassword } = require('../utils/password');
const { createLoginThrottle } = require('../utils/loginThrottle');
const { securityEvent, fingerprint } = require('../utils/securityLog');

const { asyncRouter } = require('../utils/asyncHandler');
const router = asyncRouter(express.Router());

const throttle = createLoginThrottle();
// Compared when the account does not exist or has no password, so a missing account costs the same time as a wrong password.
const DUMMY_HASH = bcrypt.hashSync(require('crypto').randomBytes(12).toString('hex'), 10);
const TOO_MANY = 'Too many sign-in attempts. Please wait a few minutes and try again.';
// The account's security columns are missing or the database could not be read: refuse, never guess.
const unavailable = (res, e) => {
  console.error('[auth] account check unavailable:', e && e.message);
  return res.status(503).json({ error: 'Could not check your account. Please try again.', code: 'ACCOUNT_CHECK_UNAVAILABLE' });
};
const session = (user) => ({ token: sign(user), user: publicUser(user), mustChangePassword: isOn(user.must_change_password) });

// POST /api/auth/register  (always creates a CUSTOMER)
router.post('/register', async (req, res) => {
  const { username, email, password, fullName, phone } = req.body || {};
  if (typeof username !== 'string' || typeof email !== 'string' || !username || !email || typeof password !== 'string' || !password)
    return res.status(400).json({ error: 'Username, email and password are required' });
  const weak = checkNewPassword(password, [username, email]);
  if (weak) return res.status(400).json(weak);
  const db = getDb();
  const exists = await db
    .prepare('SELECT 1 FROM users WHERE email = ? OR username = ?')
    .get(email, username);
  if (exists) return res.status(409).json({ error: 'Email or username already in use' });

  const info = await db
    .prepare(
      'INSERT INTO users (username,email,password_hash,role,full_name,phone) VALUES (?,?,?,?,?,?)'
    )
    .run(username, email, await hashPassword(password), 'CUSTOMER', fullName || null, phone || null);

  const user = await db
    .prepare('SELECT * FROM users WHERE user_id = ?').get(info.lastInsertRowid);
  try { assertSecurityFields(user); } catch (e) { return unavailable(res, e); }
  res.json(session(user));
});

// POST /api/auth/login  (works for both manager and customer)
// Every failure says the same thing, whether the account is missing, has no password (Google sign-in) or the password is wrong.
router.post('/login', async (req, res) => {
  const { email, password } = req.body || {};
  if (typeof email !== 'string' || typeof password !== 'string' || !email || !password)
    return res.status(400).json({ error: 'Email and password are required' });
  const db = getDb();
  // allow login by email OR username
  const user = await db
    .prepare('SELECT * FROM users WHERE email = ? OR username = ?')
    .get(email, email);
  if (user) { try { assertSecurityFields(user); } catch (e) { return unavailable(res, e); } }
  // One counter per account however it was typed (email or username); a name nobody has is counted by what was typed.
  const account = user ? `u:${user.user_id}` : `n:${email.trim().toLowerCase().slice(0, 200)}`;
  const who = { userId: user ? Number(user.user_id) : null, ip: req.ip };
  const staff = !!user && user.role !== 'CUSTOMER'; // staff accounts also go to the audit log
  const detail = { account: fingerprint(email) };

  const gate = throttle.check(req.ip, account);
  if (gate.blocked) {
    securityEvent('LOGIN_THROTTLED', { ...who, severity: 'WARN', detail: { ...detail, scope: gate.scope } });
    res.set('Retry-After', String(gate.retryAfter));
    return res.status(429).json({ error: TOO_MANY });
  }

  const match = await verifyPassword(password, user && user.password_hash ? user.password_hash : DUMMY_HASH);
  if (!user || !user.password_hash || !match) {
    const locked = throttle.fail(req.ip, account);
    await securityEvent('LOGIN_FAILED', { ...who, severity: 'WARN', detail, record: staff });
    if (locked) await securityEvent('LOGIN_LOCKED', { ...who, severity: 'ALERT', detail: { ...detail, scope: locked }, record: true });
    return res.status(401).json({ error: 'Wrong email or password' });
  }
  // The right password, so it is safe to say why the account cannot be used. A temporary-password account may sign in (to
  // replace the password, nothing else: `auth` enforces that on every route); an expired temporary password may not.
  const denied = evaluateAccount(user, null, { allowPasswordChange: true });
  if (denied) {
    await securityEvent('LOGIN_BLOCKED_STATUS', { ...who, severity: 'WARN', detail: { ...detail, code: denied.code }, record: staff });
    return res.status(denied.status).json({ error: denied.error, code: denied.code });
  }
  throttle.ok(req.ip, account);
  await securityEvent('LOGIN_OK', { ...who, detail: { role: user.role, temporaryPassword: isOn(user.must_change_password) }, record: staff });
  res.json(session(user));
});

// POST /api/auth/change-password  { currentPassword, newPassword }
// The only route a temporary-password session may use. Ends every other session of the account and returns a fresh token.
router.post('/change-password', authForPasswordChange, async (req, res) => {
  const { currentPassword, newPassword } = req.body || {};
  if (typeof currentPassword !== 'string' || !currentPassword || typeof newPassword !== 'string')
    return res.status(400).json({ error: 'Current and new password are required', code: 'PASSWORD_REQUIRED' });
  const db = getDb();
  const row = await db.prepare('SELECT user_id, username, email, role, password_hash FROM users WHERE user_id = ?').get(req.user.id);
  const account = `u:${req.user.id}`;
  const gate = throttle.check(req.ip, account);
  if (gate.blocked) {
    res.set('Retry-After', String(gate.retryAfter));
    return res.status(429).json({ error: TOO_MANY });
  }
  if (!row || !row.password_hash || !(await verifyPassword(currentPassword, row.password_hash))) {
    throttle.fail(req.ip, account);
    await securityEvent('PASSWORD_CHANGE_FAILED', { userId: req.user.id, ip: req.ip, severity: 'WARN', record: row && row.role !== 'CUSTOMER' });
    return res.status(403).json({ error: 'The current password is not right.', code: 'WRONG_PASSWORD' }); // 403, not 401: the browser must not sign the person out
  }
  const weak = checkNewPassword(newPassword, [row.username, row.email, currentPassword]);
  if (weak) return res.status(400).json(weak);
  const hash = await hashPassword(newPassword);
  const done = await db
    .prepare('UPDATE users SET password_hash = ?, must_change_password = 0, password_expires_at = NULL, password_changed_at = ?, token_version = token_version + 1 WHERE user_id = ? AND password_hash = ?')
    .run(hash, new Date().toISOString(), req.user.id, row.password_hash);
  if (done.changes !== 1) return res.status(409).json({ error: 'The password changed at the same moment. Try again.', code: 'CHANGED' });
  throttle.ok(req.ip, account);
  await securityEvent('PASSWORD_CHANGED', { userId: req.user.id, ip: req.ip, record: row.role !== 'CUSTOMER' });
  const fresh = await db.prepare('SELECT * FROM users WHERE user_id = ?').get(req.user.id);
  res.json(session(fresh));
});

// ---- Google sign-in ------------------------------------------------------
// The browser gets an ID token from Google; we only trust it after checking
// its signature, expiry, audience (our client id) and issuer.
const googleClient = new OAuth2Client();
const GOOGLE_ISSUERS = ['accounts.google.com', 'https://accounts.google.com'];
const BAD_GOOGLE = 'Google sign-in failed. Please try again.';

// username is NOT NULL UNIQUE, so derive one from the email's local part.
async function freeUsername(db, email) {
  let base = email.split('@')[0].toLowerCase().replace(/[^a-z0-9._-]/g, '').slice(0, 30);
  if (base.length < 3) base = 'user';
  for (let n = 0; n < 50; n++) {
    const name = n === 0 ? base : `${base}${n + 1}`;
    if (!(await db.prepare('SELECT 1 FROM users WHERE username = ?').get(name))) return name;
  }
  return `${base}${Date.now().toString(36)}`;
}

// POST /api/auth/google  { credential }  ->  same reply as /login
router.post('/google', async (req, res) => {
  const credential = req.body?.credential;
  if (typeof credential !== 'string' || !credential.trim())
    return res.status(400).json({ error: 'Google credential is required' });

  const clientId = process.env.GOOGLE_CLIENT_ID;
  // Without an audience the library would accept a token made for any app.
  if (!clientId) return res.status(503).json({ error: 'Google sign-in is not set up on this server' });

  let payload;
  try {
    const ticket = await googleClient.verifyIdToken({ idToken: credential, audience: clientId });
    payload = ticket.getPayload();
  } catch (e) {
    // Couldn't reach Google for its keys: not the customer's fault, not a bad token.
    if (e?.name === 'GaxiosError' || /ENOTFOUND|ETIMEDOUT|ECONNRESET|EAI_AGAIN/.test(e?.code || ''))
      return res.status(503).json({ error: 'Could not reach Google. Please try again.' });
    securityEvent('GOOGLE_LOGIN_FAILED', { ip: req.ip, severity: 'WARN' });
    return res.status(401).json({ error: BAD_GOOGLE });
  }
  if (!payload || payload.aud !== clientId || !GOOGLE_ISSUERS.includes(payload.iss) || !payload.sub)
    return res.status(401).json({ error: BAD_GOOGLE });
  if (payload.email_verified !== true || !payload.email)
    return res.status(401).json({ error: 'Your Google email is not verified' });

  const db = getDb();
  const email = String(payload.email).toLowerCase();
  // Google profile photo (shown to the manager). Only a plain https link is kept.
  const picture =
    typeof payload.picture === 'string' && payload.picture.startsWith('https://') && payload.picture.length <= 500
      ? payload.picture
      : null;
  const find = async () => {
    const byGoogle = await db.prepare('SELECT * FROM users WHERE google_id = ?').get(payload.sub);
    if (byGoogle) return byGoogle;
    return db.prepare('SELECT * FROM users WHERE LOWER(email) = ?').get(email);
  };

  let user = await find();
  if (user) {
    // Same rules as the password sign-in, checked BEFORE Google is linked to the account or anything is updated.
    try { assertSecurityFields(user); } catch (e) { return unavailable(res, e); }
    const denied = evaluateAccount(user, null); // also refuses an account on a temporary password: it must sign in with that password
    if (denied) {
      await securityEvent('LOGIN_BLOCKED_STATUS', { userId: Number(user.user_id), ip: req.ip, severity: 'WARN', detail: { method: 'google', code: denied.code }, record: user.role !== 'CUSTOMER' });
      return res.status(denied.status).json({ error: denied.error, code: denied.code });
    }
  }
  if (user && user.google_id && user.google_id !== payload.sub)
    return res.status(409).json({ error: 'This email is linked to a different Google account' });
  if (user && !user.google_id) {
    // Existing email/password account: Google vouches for the same email, so link it.
    await db
      .prepare('UPDATE users SET google_id = ?, picture_url = COALESCE(?, picture_url), full_name = COALESCE(full_name, ?) WHERE user_id = ?')
      .run(payload.sub, picture, payload.name || null, user.user_id);
    user = await db.prepare('SELECT * FROM users WHERE user_id = ?').get(user.user_id);
  } else if (user && ((picture && picture !== user.picture_url) || (!user.full_name && payload.name))) {
    // Keep the name/photo up to date with the Google account.
    await db
      .prepare('UPDATE users SET picture_url = COALESCE(?, picture_url), full_name = COALESCE(full_name, ?) WHERE user_id = ?')
      .run(picture, payload.name || null, user.user_id);
    user = await db.prepare('SELECT * FROM users WHERE user_id = ?').get(user.user_id);
  }
  if (!user) {
    try {
      const username = await freeUsername(db, email);
      const info = await db
        .prepare('INSERT INTO users (username,email,password_hash,role,full_name,google_id,picture_url) VALUES (?,?,?,?,?,?,?)')
        .run(username, email, null, 'CUSTOMER', payload.name || null, payload.sub, picture);
      user = await db.prepare('SELECT * FROM users WHERE user_id = ?').get(info.lastInsertRowid);
    } catch (err) {
      // Two sign-ins at once: the other request created the user first.
      user = await find();
      if (!user) throw err;
    }
  }
  try { assertSecurityFields(user); } catch (e) { return unavailable(res, e); }
  res.json(session(user));
});

// GET /api/auth/me
router.get('/me', auth, async (req, res) => {
  const db = getDb();
  const user = await db
    .prepare('SELECT * FROM users WHERE user_id = ?').get(req.user.id);
  if (!user) return res.status(404).json({ error: 'User not found' });
  // The cinema a branch manager is limited to, read fresh from the database (null = head manager or not a manager).
  // Only here, not in publicUser(): the login payload is kept in the browser and must not be trusted for scope.
  res.json({ ...publicUser(user), cinemaId: user.cinema_id == null ? null : Number(user.cinema_id) });
});

function publicUser(u) {
  return {
    id: u.user_id,
    username: u.username,
    email: u.email,
    role: u.role,
    fullName: u.full_name,
  };
}

module.exports = router;
