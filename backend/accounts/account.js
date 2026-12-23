// The one place that decides whether a signed-in account may do anything at all.
//   loadAccount(id)                  reads the security fields of the account, FAILING CLOSED: a database error or a missing
//                                    security column throws AccountCheckUnavailable (the caller answers 503), it never reads as "fine".
//   evaluateAccount(account, claims) null when the request may go on, else { status, code, error }.
// Used by `auth` (every authenticated route) and by the sign-in routes, so every way in applies the same rules.
const { isMissingColumn } = require('../utils/dbErrors');

class AccountCheckUnavailable extends Error {}

const SECURITY = 'user_id, role, status, token_version, must_change_password, password_expires_at';
const REQUIRED = ['status', 'token_version', 'must_change_password', 'password_expires_at'];

const isOn = (v) => v === 1 || v === true || v === '1';
const nowIso = () => new Date().toISOString();

// Every field the checks need must be present on the row, whichever driver or database returned it. An absent field means the
// migration is missing: refuse, do not guess.
function assertSecurityFields(row) {
  for (const f of REQUIRED) if (!(f in row) || (row[f] === undefined)) throw new AccountCheckUnavailable(`users.${f} is missing (run the account lifecycle migration)`);
}

// cinema_id (branch scope) is read in the same query so the role helpers need no second one. A database that has not got that
// column yet keeps today's behaviour for the SCOPE only (as managerScope always did); the security columns above never get that tolerance.
async function loadAccount(id) {
  const { getDb } = require('../db');
  let row;
  try {
    try {
      row = await getDb().prepare(`SELECT ${SECURITY}, cinema_id FROM users WHERE user_id = ?`).get(id);
      if (row) row.cinemaColumn = true;
    } catch (e) {
      if (!(isMissingColumn(e) && /cinema_id/i.test(String(e.message)))) throw e;
      row = await getDb().prepare(`SELECT ${SECURITY} FROM users WHERE user_id = ?`).get(id);
      if (row) { row.cinema_id = null; row.cinemaColumn = false; }
    }
  } catch (e) {
    throw new AccountCheckUnavailable(e && e.message ? e.message : 'database error');
  }
  if (!row) return null;
  assertSecurityFields(row);
  return row;
}

const REASONS = {
  SESSION_REVOKED: [401, 'Your session was ended. Please sign in again.'],
  ACCOUNT_SUSPENDED: [403, 'This account is suspended. Contact your administrator.'],
  ACCOUNT_DEACTIVATED: [403, 'This account has been deactivated. Contact your administrator.'],
  ACCOUNT_INACTIVE: [403, 'This account cannot be used. Contact your administrator.'],
  PASSWORD_CHANGE_REQUIRED: [403, 'You must set a new password before you can continue.'],
  PASSWORD_EXPIRED: [403, 'The temporary password has expired. Ask your administrator for a new one.'],
};
const deny = (code) => ({ status: REASONS[code][0], code, error: REASONS[code][1] });

// claims: the verified token ({ tv }) or null when there is no token (the sign-in routes). allowPasswordChange: only the
// change-password route passes true, so a temporary-password session can do that and nothing else.
function evaluateAccount(account, claims, { allowPasswordChange = false, now = nowIso() } = {}) {
  if (!account) return { status: 401, code: 'NOT_LOGGED_IN', error: 'Not logged in' };
  if (claims && Number(claims.tv ?? 0) !== Number(account.token_version)) return deny('SESSION_REVOKED');
  if (account.status === 'SUSPENDED') return deny('ACCOUNT_SUSPENDED');
  if (account.status === 'DEACTIVATED') return deny('ACCOUNT_DEACTIVATED');
  if (account.status !== 'ACTIVE') return deny('ACCOUNT_INACTIVE'); // an unknown value fails closed
  if (isOn(account.must_change_password)) {
    if (account.password_expires_at && account.password_expires_at <= now) return deny('PASSWORD_EXPIRED');
    if (!allowPasswordChange) return deny('PASSWORD_CHANGE_REQUIRED');
  }
  return null;
}

module.exports = { loadAccount, evaluateAccount, assertSecurityFields, AccountCheckUnavailable, isOn, SECURITY };
