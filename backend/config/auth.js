const jwt = require('jsonwebtoken');
const { loadAccount, evaluateAccount, AccountCheckUnavailable } = require('../accounts/account');

// No fallback secret, in any environment: refuse to start without one.
const SECRET = (process.env.JWT_SECRET || '').trim();
if (!SECRET) {
  console.error('JWT_SECRET is not set. Set it in the environment and restart.');
  process.exit(1);
}

// tv: the account's session version. Bumping users.token_version ends every session made before it.
function sign(user) {
  return jwt.sign(
    { id: user.user_id, username: user.username, role: user.role, tv: Number(user.token_version) || 0 },
    SECRET,
    { expiresIn: '7d' }
  );
}

// Every authenticated route. Besides the signature it reads the account: a missing, suspended or deactivated account, a revoked
// session, or a temporary-password session all stop here, whatever the route. A database problem or a missing security column
// answers 503 (never "let it through"). req.user.role comes from the database, never from the token.
// authForPasswordChange is the same, except that it lets a temporary-password session through (the change-password route only).
function makeAuth({ allowPasswordChange = false } = {}) {
  return async function auth(req, res, next) {
    const header = req.headers.authorization || '';
    const token = header.startsWith('Bearer ') ? header.slice(7) : null;
    if (!token) return res.status(401).json({ error: 'Not logged in' });
    let claims;
    try {
      claims = jwt.verify(token, SECRET);
    } catch {
      return res.status(401).json({ error: 'Session expired, please log in again' });
    }
    // A token made for one purpose (kiosk staff) is not a user login.
    if (claims.purpose) return res.status(401).json({ error: 'Not logged in' });
    if (!Number.isInteger(claims.id) || claims.id <= 0) return res.status(401).json({ error: 'Not logged in' });
    let account;
    try {
      account = await loadAccount(claims.id);
    } catch (e) {
      if (!(e instanceof AccountCheckUnavailable)) throw e;
      console.error('[auth] account check unavailable:', e.message);
      return res.status(503).json({ error: 'Could not check your account. Please try again.', code: 'ACCOUNT_CHECK_UNAVAILABLE' });
    }
    const denied = evaluateAccount(account, claims, { allowPasswordChange });
    if (denied) {
      if (denied.code !== 'NOT_LOGGED_IN' && denied.code !== 'PASSWORD_CHANGE_REQUIRED')
        require('../utils/securityLog').securityEvent('ACCESS_DENIED_ACCOUNT', { userId: claims.id, ip: req.ip, severity: 'WARN', detail: { code: denied.code, method: req.method } });
      return res.status(denied.status).json({ error: denied.error, code: denied.code });
    }
    req.user = { id: claims.id, username: claims.username, role: account.role };
    req.account = account;
    next();
  };
}
const auth = makeAuth();
const authForPasswordChange = makeAuth({ allowPasswordChange: true });

function managerOnly(req, res, next) {
  if (req.user?.role !== 'MANAGER')
    return res.status(403).json({ error: 'Manager access only' });
  next();
}

const KIOSK_STAFF = 'kiosk-staff';
const KIOSK_STAFF_SECONDS = 8 * 60 * 60;

const signKioskStaff = () => jwt.sign({ purpose: KIOSK_STAFF }, SECRET, { expiresIn: KIOSK_STAFF_SECONDS });

function requireKioskStaff(req, res, next) {
  const header = req.headers.authorization || '';
  try {
    if (jwt.verify(header.startsWith('Bearer ') ? header.slice(7) : '', SECRET).purpose === KIOSK_STAFF) return next();
  } catch {
    // missing, forged or expired
  }
  res.status(401).json({ error: 'Kiosk staff login required', code: 'STAFF_LOGIN_REQUIRED' });
}

module.exports = { sign, auth, authForPasswordChange, managerOnly, signKioskStaff, requireKioskStaff, KIOSK_STAFF_SECONDS };
