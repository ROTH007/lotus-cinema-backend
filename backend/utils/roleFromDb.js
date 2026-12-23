// Role check that reads the user's role from the users table on every request.
// The role inside the JWT is never used here, so a stale token cannot keep
// access after a role change. Use after `auth` (which sets req.user):
//   router.post('/x', auth, requireRoleFromDb(ROLES.SUPERADMIN), handler)
//
// Fails closed: a missing user, a bad id, or a database error all deny access.
const { getDb } = require('../db');
const { ALL_ROLES } = require('../config/roles');
const { securityEvent } = require('./securityLog');

function requireRoleFromDb(...allowed) {
  if (allowed.length === 0) throw new Error('requireRoleFromDb needs at least one role');
  for (const role of allowed) {
    if (!ALL_ROLES.includes(role)) throw new Error(`requireRoleFromDb: unknown role "${role}"`);
  }

  return async function roleFromDbGate(req, res, next) {
    // Only the signed token's id is trusted to identify the user. Its role claim is ignored.
    const id = req.user && req.user.id;
    if (!Number.isInteger(id) || id <= 0) return res.status(401).json({ error: 'Not logged in' });

    let row;
    try {
      row = await getDb().prepare('SELECT role FROM users WHERE user_id = ?').get(id);
    } catch {
      return res.status(503).json({ error: 'Could not check your access. Please try again.' });
    }

    if (!row) return res.status(401).json({ error: 'Not logged in' });
    if (!allowed.includes(row.role)) {
      securityEvent('ACCESS_DENIED', { userId: id, ip: req.ip, severity: 'WARN', detail: { role: row.role, method: req.method, path: req.baseUrl + req.path } });
      return res.status(403).json({ error: 'Not allowed for your role.' });
    }

    req.userRole = row.role;
    next();
  };
}

module.exports = { requireRoleFromDb };
