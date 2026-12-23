// Shared by the POS routes (sales, history, reports and voids): who is asking, and which sales they may see.
const { auth } = require('../config/auth');
const { ROLES } = require('../config/roles');
const ops = require('../utils/ops');

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const bad = (res, status, code, error, extra) => res.status(status).json({ error, code, ...extra });

// Role and cinema from the database. A POS_STAFF without a cinema is refused. Any database problem denies (fail closed).
// req.pos = { userId, role, cinemaId }: cinemaId is the cashier's or branch manager's cinema, null for a head manager or SUPERADMIN.
function posAccess(...allowed) {
  return async function posGate(req, res, next) {
    const id = req.user && req.user.id;
    const row = req.account; // read by `auth` in the same request (role, cinema, status): without it nothing is let through
    if (!Number.isInteger(id) || id <= 0 || !row || Number(row.user_id) !== id) return res.status(401).json({ error: 'Not logged in' });
    if (!allowed.includes(row.role)) return res.status(403).json({ error: 'Not allowed for your role.' });
    const cinemaId = row.role !== ROLES.SUPERADMIN && row.cinema_id != null ? Number(row.cinema_id) : null;
    if (row.role === ROLES.POS_STAFF && cinemaId === null)
      return bad(res, 403, 'NO_CINEMA', 'This till account has no cinema yet. Ask a Superadmin to assign one.');
    req.pos = { userId: id, role: row.role, cinemaId };
    if (row.role === ROLES.POS_STAFF) ops.touchTill(id, cinemaId); // process-local: when this till last made a request (not whether it is connected)
    next();
  };
}

const gate = (...roles) => [auth, posAccess(...roles)];
// WHERE parts for "which sales may this user see, and which did they ask for".
// A cashier sees only their own sales; a branch manager their cinema's; a head manager or SUPERADMIN any (or one by ?cinemaId).
function scopeWhere(req, alias = 's') {
  const w = [];
  const p = [];
  const { role, cinemaId, userId } = req.pos;
  if (cinemaId !== null) {
    w.push(`${alias}.cinema_id = ?`);
    p.push(cinemaId);
  } else if (req.query.cinemaId !== undefined) {
    w.push(`${alias}.cinema_id = ?`);
    p.push(Number(req.query.cinemaId));
  }
  if (role === ROLES.POS_STAFF) {
    w.push(`${alias}.cashier_id = ?`);
    p.push(userId);
  }
  return { w, p };
}

// A branch manager who names another cinema is told so, rather than silently shown their own.
function checkCinemaQuery(req, res) {
  const q = req.query.cinemaId;
  if (q === undefined) return true;
  const n = Number(q);
  if (!Number.isInteger(n) || n <= 0) return bad(res, 400, 'BAD_CINEMA', 'cinemaId must be a cinema id') && false;
  if (req.pos.cinemaId !== null && n !== req.pos.cinemaId) return bad(res, 403, 'OTHER_CINEMA', 'This belongs to another cinema.') && false;
  return true;
}

function dayFilter(req, res, w, p, alias = 's') {
  for (const [key, op] of [['from', '>='], ['to', '<=']]) {
    const v = req.query[key];
    if (v === undefined) continue;
    if (!DAY.test(String(v))) return bad(res, 400, 'BAD_DATE', `${key} must be YYYY-MM-DD`) && false;
    w.push(`${alias}.sale_day ${op} ?`);
    p.push(String(v));
  }
  return true;
}


module.exports = { bad, posAccess, gate, scopeWhere, checkCinemaQuery, dayFilter, DAY };
