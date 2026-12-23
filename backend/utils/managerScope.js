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
const { ROLES } = require('../config/roles');

// Sets req.userRole and req.scope = { cinemaId: number | null }. Use after `auth`.
function scopedRole(...allowed) {
  if (allowed.length === 0) throw new Error('scopedRole needs at least one role');
  return async function scopeGate(req, res, next) {
    const id = req.user && req.user.id;
    const row = req.account; // read by `auth` in the same request; without it nothing is let through
    if (!Number.isInteger(id) || id <= 0 || !row || Number(row.user_id) !== id) return res.status(401).json({ error: 'Not logged in' });
    if (row.cinemaColumn === false) console.warn('managerScope: users.cinema_id is missing (run sql/users_cinema_scope.postgres.sql). Every manager is treated as a head manager.');
    if (!allowed.includes(row.role)) return res.status(403).json({ error: 'Not allowed for your role.' });
    const cinemaId = row.role === ROLES.MANAGER && row.cinema_id != null ? Number(row.cinema_id) : null;
    req.userRole = row.role;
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
