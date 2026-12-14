const jwt = require('jsonwebtoken');

// No fallback secret, in any environment: refuse to start without one.
const SECRET = (process.env.JWT_SECRET || '').trim();
if (!SECRET) {
  console.error('JWT_SECRET is not set. Set it in the environment and restart.');
  process.exit(1);
}

function sign(user) {
  return jwt.sign(
    { id: user.user_id, username: user.username, role: user.role },
    SECRET,
    { expiresIn: '7d' }
  );
}

function auth(req, res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  if (!token) return res.status(401).json({ error: 'Not logged in' });
  try {
    const user = jwt.verify(token, SECRET);
    // A token made for one purpose (kiosk staff) is not a user login.
    if (user.purpose) return res.status(401).json({ error: 'Not logged in' });
    req.user = user;
    next();
  } catch {
    res.status(401).json({ error: 'Session expired, please log in again' });
  }
}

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

module.exports = { sign, auth, managerOnly, signKioskStaff, requireKioskStaff, KIOSK_STAFF_SECONDS };
