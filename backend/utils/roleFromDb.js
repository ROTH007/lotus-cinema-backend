// Role check that reads the user's role from the users table on every request.
// The role inside the JWT is never used here, so a stale token cannot keep
// access after a role change. Use after `auth` (which sets req.user):
//   router.post('/x', auth, requireRoleFromDb(ROLES.SUPERADMIN), handler)
//
// Fails closed: a missing user, a bad id, or no account loaded by `auth` all deny access.
const { ALL_ROLES } = require('../config/roles');
const { securityEvent } = require('./securityLog');

function requireRoleFromDb(...allowed) {
  if (allowed.length === 0) throw new Error('requireRoleFromDb needs at least one role');
  for (const role of allowed) {
    if (!ALL_ROLES.includes(role)) throw new Error(`requireRoleFromDb: unknown role "${role}"`);
  }

  return async function roleFromDbGate(req, res, next) {
    // `auth` has already read the account from the database (status, session version, role). Without it, nothing is let through.
    const id = req.user && req.user.id;
    const row = req.account;
    if (!Number.isInteger(id) || id <= 0 || !row || Number(row.user_id) !== id) return res.status(401).json({ error: 'Not logged in' });
    if (!allowed.includes(row.role)) {
      securityEvent('ACCESS_DENIED', { userId: id, ip: req.ip, severity: 'WARN', detail: { role: row.role, method: req.method, path: req.baseUrl + req.path } });
      return res.status(403).json({ error: 'Not allowed for your role.' });
    }

    req.userRole = row.role;
    next();
  };
}

module.exports = { requireRoleFromDb };
