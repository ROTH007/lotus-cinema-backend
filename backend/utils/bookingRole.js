// Who may book tickets: customers only.
// An allowlist on purpose: any other role (MANAGER today, anything added
// later) is refused by default. Use after `auth`:
//   router.post('/', auth, customerOnly, handler)
//
// The role is read from the users table, not from the login token, so a
// role change takes effect straight away.

const BOOKING_ROLE = 'CUSTOMER';
const BOOKING_DENIED = 'Only customers can book tickets.';

async function customerOnly(req, res, next) {
  const user = req.account; // read by `auth` in the same request; without it nothing is let through
  if (!user || Number(user.user_id) !== req.user?.id) return res.status(401).json({ error: 'Not logged in' });
  if (user.role !== BOOKING_ROLE) return res.status(403).json({ error: BOOKING_DENIED });
  next();
}

module.exports = { customerOnly, BOOKING_ROLE, BOOKING_DENIED };
