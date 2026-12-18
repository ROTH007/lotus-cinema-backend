// Who may use a manager route, and which cinema they are limited to. Read from the users table on every
// request, never from the token (like utils/roleFromDb.js), so a demotion or a new cinema applies at once.
//
//   MANAGER with cinema_id NULL   head manager: sees everything, as before
//   MANAGER with a cinema_id      branch manager: only that cinema (req.scope.cinemaId)
//   SUPERADMIN                    never scoped (req.scope.cinemaId is null); each route says if it lets them in
//
// Fails closed: no id -> 401, no such user -> 401, wrong role -> 403, any database error -> 503.
// The one exception: a database without users.cinema_id (the sql/users_cinema_scope migration is not run yet)
// reads as a head manager, with a warning in the log. It is detected only by isMissingColumn.
const { getDb } = require('../db');
const { ROLES } = require('../config/roles');
const { isMissingColumn } = require('./dbErrors');

async function readUser(id) {
  try {
    const row = await getDb().prepare('SELECT role, cinema_id FROM users WHERE user_id = ?').get(id);
    return { row, cinemaColumn: true };
  } catch (e) {
    if (!isMissingColumn(e)) throw e;
    console.warn('managerScope: users.cinema_id is missing (run sql/users_cinema_scope.postgres.sql). Every manager is treated as a head manager.');
    return { row: await getDb().prepare('SELECT role FROM users WHERE user_id = ?').get(id), cinemaColumn: false };
  }
}

// Sets req.userRole and req.scope = { cinemaId: number | null }. Use after `auth`.
function scopedRole(...allowed) {
  if (allowed.length === 0) throw new Error('scopedRole needs at least one role');
  return async function scopeGate(req, res, next) {
    const id = req.user && req.user.id;
    if (!Number.isInteger(id) || id <= 0) return res.status(401).json({ error: 'Not logged in' });
    let found;
    try {
      found = await readUser(id);
    } catch {
      return res.status(503).json({ error: 'Could not check your access. Please try again.' });
    }
    if (!found.row) return res.status(401).json({ error: 'Not logged in' });
    if (!allowed.includes(found.row.role)) return res.status(403).json({ error: 'Not allowed for your role.' });
    const cinemaId = found.row.role === ROLES.MANAGER && found.row.cinema_id != null ? Number(found.row.cinema_id) : null;
    req.userRole = found.row.role;
    req.scope = { cinemaId };
    next();
  };
}

const managerScope = scopedRole(ROLES.MANAGER);

// Head manager only: a branch manager gets 403 (catalogue writes, banners, coupons, ...).
const headManagerOnly = [
  managerScope,
  (req, res, next) =>
    req.scope.cinemaId === null ? next() : res.status(403).json({ error: 'Head manager access only.', code: 'HEAD_MANAGER_ONLY' }),
];

// True when the user may act on this cinema: a head manager (or superadmin) on any, a branch manager on theirs.
const inScope = (req, cinemaId) => req.scope.cinemaId === null || Number(cinemaId) === req.scope.cinemaId;

const OUT_OF_SCOPE = { error: 'This belongs to another cinema.', code: 'OTHER_CINEMA' };

module.exports = { scopedRole, managerScope, headManagerOnly, inScope, OUT_OF_SCOPE };
