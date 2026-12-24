// Staff account lifecycle: suspend, reactivate, deactivate, reset password, revoke sessions, and the read side (impact, history).
// ONE implementation. The routes (routes/usersLifecycle.js) are thin; the HR Portal will call these same functions, so nothing
// is rebuilt there. Who may act is decided in canManage() only.
//
// Rules, all enforced here on the server:
//   * a reason of 10 to 500 characters, always;
//   * the actor's own password again (reauthentication) for reactivate, deactivate, reset, and for ANY action on a Superadmin;
//   * the target's username typed for deactivate, reset and reactivating a deactivated account;
//   * never on yourself; never remove the last ACTIVE Superadmin (checked inside the transaction, with the rows locked on
//     Postgres, and again by the users_account_guard trigger); a Superadmin's password is never reset here;
//   * every action ends the account's sessions (token_version + 1) and is never undone by reactivating;
//   * nothing is deleted: the row, its sales, bookings, void requests and audit rows stay exactly as they were;
//   * the audit row is written in the same transaction as the change, and never holds a password.
const { getDb } = require('../db');
const { ROLES } = require('../config/roles');
const { auditUser } = require('../utils/audit');
const { securityEvent } = require('../utils/securityLog');
const { isMissingColumn, isMissingTable } = require('../utils/dbErrors');
const { hashPassword, verifyPassword, checkNewPassword, generateTemporaryPassword } = require('../utils/password');
const { createLoginThrottle } = require('../utils/loginThrottle');
const { isOn } = require('./account');

const REASON_MIN = 10;
const REASON_MAX = 500;
const TEMP_PASSWORD_HOURS = 72;
const STAFF_ROLES = [ROLES.MANAGER, ROLES.TICKET_STAFF, ROLES.POS_STAFF, ROLES.HR, ROLES.SUPERADMIN];

// An error that carries the HTTP answer. Thrown inside the transaction so everything rolls back.
class LifecycleError extends Error {
  constructor(status, code, error, extra = {}) {
    super(error);
    this.status = status;
    this.body = { error, code, ...extra };
  }
}
const fail = (status, code, error, extra) => new LifecycleError(status, code, error, extra);

// Wrong reauthentication passwords are counted per actor and IP, like sign-in.
const reauthThrottle = createLoginThrottle({ pairMax: 5, accountMax: 10, ipMax: 30 });

const nowIso = () => new Date().toISOString();
const lock = () => (require('../db').USE_POSTGRES ? ' FOR UPDATE' : '');
const needsReauth = (action, target) => ['reactivate', 'deactivate', 'reset-password'].includes(action) || target.role === ROLES.SUPERADMIN;

// The single permission decision. The HR Portal will extend it with its own capability; today it is Superadmin only.
function canManage(actor) {
  return !!actor && actor.role === ROLES.SUPERADMIN;
}

const view = (r) => ({
  id: Number(r.user_id),
  username: r.username,
  role: r.role,
  status: r.status,
  statusReason: r.status_reason || null,
  statusChangedAt: r.status_changed_at || null,
  mustChangePassword: isOn(r.must_change_password),
  passwordExpiresAt: r.password_expires_at || null,
});

const TARGET_COLUMNS = 'user_id, username, email, role, cinema_id, status, token_version, must_change_password, password_expires_at, status_reason, status_changed_at';

async function readTarget(db, id, forUpdate) {
  const row = await db.prepare(`SELECT ${TARGET_COLUMNS} FROM users WHERE user_id = ?${forUpdate ? lock() : ''}`).get(id);
  if (!row || !STAFF_ROLES.includes(row.role)) throw fail(404, 'NOT_FOUND', 'Staff account not found');
  return row;
}

// Void requests the account asked for or holds the refund for, still open. A database without the recovery columns or the POS
// tables has none; any other error propagates (fail closed).
async function openVoidRequests(db, userId) {
  const count = async (sql, p) => Number((await db.prepare(sql).get(...p)).n);
  try {
    return {
      pending: await count("SELECT COUNT(*) AS n FROM pos_void_requests WHERE status = 'PENDING' AND requested_by = ?", [userId]),
      // the holder of an approved refund is the person it was assigned to, else the cashier who asked
      awaitingRefund: await count("SELECT COUNT(*) AS n FROM pos_void_requests WHERE status = 'APPROVED' AND COALESCE(assigned_to, requested_by) = ?", [userId]),
    };
  } catch (e) {
    if (isMissingTable(e)) return { pending: 0, awaitingRefund: 0 };
    if (isMissingColumn(e) && /assigned_to/i.test(String(e.message)))
      return {
        pending: await count("SELECT COUNT(*) AS n FROM pos_void_requests WHERE status = 'PENDING' AND requested_by = ?", [userId]),
        awaitingRefund: await count("SELECT COUNT(*) AS n FROM pos_void_requests WHERE status = 'APPROVED' AND requested_by = ?", [userId]),
      };
    throw e;
  }
}

async function activeSuperadmins(db, forUpdate) {
  return (await db.prepare(`SELECT user_id FROM users WHERE role = 'SUPERADMIN' AND status = 'ACTIVE' ORDER BY user_id${forUpdate ? lock() : ''}`).all()).map((r) => Number(r.user_id));
}

const reasonOf = (v) => {
  const s = typeof v === 'string' ? v.trim() : '';
  if (s.length < REASON_MIN || s.length > REASON_MAX) throw fail(400, 'REASON_REQUIRED', `Say why: a reason of ${REASON_MIN} to ${REASON_MAX} characters.`);
  return s;
};

// The actor proves who they are again. Counted and throttled; the password is never stored or logged.
async function reauthenticate(db, actor, password, ip) {
  const key = `reauth:u:${actor.id}`;
  const gate = reauthThrottle.check(ip, key);
  if (gate.blocked) throw fail(429, 'TOO_MANY_ATTEMPTS', 'Too many wrong passwords. Wait a few minutes and try again.', { retryAfter: gate.retryAfter });
  const row = await db.prepare('SELECT password_hash FROM users WHERE user_id = ?').get(actor.id);
  if (!row || !row.password_hash) throw fail(403, 'REAUTH_UNAVAILABLE', 'This action needs your own password, and this account has none (Google sign-in only). Ask another Superadmin.');
  if (typeof password !== 'string' || !password || !(await verifyPassword(password, row.password_hash))) {
    reauthThrottle.fail(ip, key);
    await securityEvent('REAUTH_FAILED', { userId: actor.id, ip, severity: 'WARN', record: true });
    throw fail(403, 'REAUTH_FAILED', 'Your password is not right.'); // 403, not 401: the browser must not sign the Superadmin out
  }
  reauthThrottle.ok(ip, key);
}

// A temporary password: the one the Superadmin typed (checked against the policy) or a generated one.
function temporaryPasswordFrom(input, target) {
  if (input.temporaryPassword !== undefined && input.temporaryPassword !== null && input.temporaryPassword !== '') {
    const weak = checkNewPassword(input.temporaryPassword, [target.username, target.email]);
    if (weak) throw fail(400, weak.code, weak.error);
    return { password: input.temporaryPassword, generated: false };
  }
  if (input.generate === true) return { password: generateTemporaryPassword(), generated: true };
  throw fail(400, 'TEMPORARY_PASSWORD_REQUIRED', 'Choose a temporary password: type one (15 characters or more) or let the system generate one.');
}

/**
 * action: 'suspend' | 'reactivate' | 'deactivate' | 'reset-password' | 'revoke-sessions'
 * actor: { id, role } (from req.account). input: the request body. ctx: { ip }.
 * Returns { user, temporaryPassword?, impact }.
 */
async function perform(action, actor, targetId, input = {}, ctx = {}) {
  const db = getDb();
  if (!canManage(actor)) throw fail(403, 'NOT_ALLOWED', 'Only a Superadmin can manage accounts.');
  if (!Number.isInteger(targetId) || targetId <= 0) throw fail(400, 'BAD_ID', 'Invalid user id');
  if (require('../db').USE_ORACLE) throw fail(501, 'LIFECYCLE_NOT_SUPPORTED_ON_ORACLE', 'Account actions are not available on this database. Account status is still enforced.');
  if (targetId === actor.id) throw fail(400, 'SELF_ACTION', 'You cannot do this to your own account. To end your other sessions, change your password.');
  const reason = reasonOf(input.reason);

  // Cheap checks first, on a plain read; everything that matters is checked again inside the transaction.
  const first = await readTarget(db, targetId, false);
  if (action === 'reset-password' && first.role === ROLES.SUPERADMIN) throw fail(409, 'SUPERADMIN_LOCKED', 'A Superadmin password cannot be reset here.');
  const typedRequired = action === 'deactivate' || action === 'reset-password' || (action === 'reactivate' && first.status === 'DEACTIVATED');
  if (typedRequired && input.confirmUsername !== first.username) throw fail(400, 'CONFIRMATION_MISMATCH', 'Type the account name exactly to confirm.');
  if (needsReauth(action, first)) await reauthenticate(db, actor, input.actorPassword, ctx.ip);

  let temp = null; // { password, generated }
  let tempHash = null;
  if (action === 'reset-password' || (action === 'reactivate' && first.status === 'DEACTIVATED')) {
    temp = temporaryPasswordFrom(input, first);
  } else if (action === 'reactivate' && (input.generate === true || input.temporaryPassword)) {
    temp = temporaryPasswordFrom(input, first); // reactivating a suspended account may also replace the password
  }
  if (temp) tempHash = await hashPassword(temp.password); // slow work stays outside the transaction

  const at = nowIso();
  let impact;
  let after;
  const removesSuperadmin = first.role === ROLES.SUPERADMIN && (action === 'suspend' || action === 'deactivate');
  await db.transaction(async () => {
    // Lock order matters: the active Superadmin rows first, in id order (exactly what the database trigger does), THEN the target.
    // The other way round, two Superadmins removing each other deadlock (found on a real connection pool).
    const active = removesSuperadmin ? await activeSuperadmins(db, true) : [];
    const t = await readTarget(db, targetId, true);
    const from = t.status;
    const allowedFrom = { suspend: ['ACTIVE'], reactivate: ['SUSPENDED', 'DEACTIVATED'], deactivate: ['ACTIVE', 'SUSPENDED'], 'reset-password': ['ACTIVE', 'SUSPENDED'], 'revoke-sessions': ['ACTIVE', 'SUSPENDED'] }[action];
    if (!allowedFrom.includes(from)) throw fail(409, 'BAD_STATE', `This account is ${from.toLowerCase()}; that action does not apply.`, { status: from });
    if (removesSuperadmin) {
      if (active.includes(Number(t.user_id)) && active.length <= 1) throw fail(409, 'LAST_SUPERADMIN', 'This is the last active Superadmin. Make another Superadmin active first.');
    }
    impact = await openVoidRequests(db, targetId);
    if (action === 'deactivate' && (impact.pending > 0 || impact.awaitingRefund > 0))
      throw fail(409, 'HAS_OPEN_VOID_REQUESTS', 'This account still has open void requests. Suspend it now, resolve them in Voids, then deactivate.', { impact });

    const sets = ['token_version = token_version + 1'];
    const params = [];
    const add = (sql, v) => { sets.push(sql); if (v !== undefined) params.push(v); };
    if (action === 'suspend' || action === 'deactivate' || action === 'reactivate') {
      add('status = ?', action === 'suspend' ? 'SUSPENDED' : action === 'deactivate' ? 'DEACTIVATED' : 'ACTIVE');
      add('status_reason = ?', reason);
      add('status_changed_at = ?', at);
      add('status_changed_by = ?', actor.id);
    }
    if (temp) {
      add('password_hash = ?', tempHash);
      sets.push('must_change_password = 1');
      add('password_expires_at = ?', new Date(Date.now() + TEMP_PASSWORD_HOURS * 3600 * 1000).toISOString());
      add('password_changed_at = ?', at);
    }
    const done = await db.prepare(`UPDATE users SET ${sets.join(', ')} WHERE user_id = ? AND status = ?`).run(...params, targetId, from);
    if (done.changes !== 1) throw fail(409, 'CHANGED', 'The account changed at the same moment. Look again.');
    const name = { suspend: 'ACCOUNT_SUSPENDED', reactivate: 'ACCOUNT_REACTIVATED', deactivate: 'ACCOUNT_DEACTIVATED', 'reset-password': 'ACCOUNT_PASSWORD_RESET', 'revoke-sessions': 'ACCOUNT_SESSIONS_REVOKED' }[action];
    await auditUser(db, actor.id, name, 'user', targetId, {
      reason, from, to: action === 'reset-password' || action === 'revoke-sessions' ? from : { suspend: 'SUSPENDED', deactivate: 'DEACTIVATED', reactivate: 'ACTIVE' }[action],
      targetRole: t.role, sessionsEnded: true, passwordReplaced: !!temp, temporaryPasswordGenerated: temp ? temp.generated : undefined, reauthenticated: needsReauth(action, t), openVoidRequests: impact,
    }, t.role === ROLES.SUPERADMIN ? 'ALERT' : 'WARN', ctx.ip || null);
    after = await readTarget(db, targetId, false);
  })();

  securityEvent(action.toUpperCase().replace('-', '_'), { userId: actor.id, ip: ctx.ip, severity: 'WARN', detail: { targetUserId: targetId } });
  return { user: view(after), impact, ...(temp ? { temporaryPassword: temp.password, temporaryPasswordExpiresAt: after.password_expires_at, generated: temp.generated } : {}) };
}

async function impactOf(actor, targetId) {
  const db = getDb();
  if (!canManage(actor)) throw fail(403, 'NOT_ALLOWED', 'Only a Superadmin can manage accounts.');
  const t = await readTarget(db, targetId, false);
  const impact = await openVoidRequests(db, targetId);
  const active = t.role === ROLES.SUPERADMIN ? await activeSuperadmins(db, false) : [];
  const lastActiveSuperadmin = t.role === ROLES.SUPERADMIN && active.includes(Number(t.user_id)) && active.length <= 1;
  const blockers = [];
  if (targetId === actor.id) blockers.push('SELF_ACTION');
  if (lastActiveSuperadmin) blockers.push('LAST_SUPERADMIN');
  const deactivateBlockers = (impact.pending || impact.awaitingRefund) ? ['HAS_OPEN_VOID_REQUESTS'] : [];
  return { user: view(t), openVoidRequests: impact, lastActiveSuperadmin, blockers, deactivateBlockers, requiresReauth: ['suspend', 'reactivate', 'deactivate', 'reset-password', 'revoke-sessions'].filter((a) => needsReauth(a, t)), requiresUsername: ['deactivate', 'reset-password'].concat(t.status === 'DEACTIVATED' ? ['reactivate'] : []) };
}

async function historyOf(actor, targetId) {
  const db = getDb();
  if (!canManage(actor)) throw fail(403, 'NOT_ALLOWED', 'Only a Superadmin can manage accounts.');
  await readTarget(db, targetId, false);
  const rows = await db
    .prepare(`SELECT a.audit_id, a.actor_type, a.actor_id, a.action, a.severity, a.detail_json, a.ip, a.created_at, COALESCE(NULLIF(u.full_name, ''), u.username) AS actor_name
      FROM audit_log a LEFT JOIN users u ON u.user_id = a.actor_id
      WHERE a.entity = 'user' AND a.entity_id = ? ORDER BY a.audit_id DESC LIMIT 50`)
    .all(targetId);
  return rows.map((r) => {
    let detail = {};
    try { detail = JSON.parse(r.detail_json || '{}'); } catch { /* an unreadable row is shown without detail */ }
    return { id: Number(r.audit_id), action: r.action, severity: r.severity, at: r.created_at, actor: r.actor_id == null ? null : { id: Number(r.actor_id), name: r.actor_name }, ip: r.ip || null, detail };
  });
}

module.exports = { perform, impactOf, historyOf, canManage, view, LifecycleError, REASON_MIN, REASON_MAX, TEMP_PASSWORD_HOURS };
