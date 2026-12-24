// Who a branch manager is limited to (users.cinema_id), and staff accounts. SUPERADMIN only: this is governance.
//   GET    /api/users/managers         the MANAGER accounts and the cinema each is limited to (null = head manager)
//   PUT    /api/users/:id/cinema       { cinemaId: <existing cinema id> | null }  limit a MANAGER to a cinema, or clear it
//   GET    /api/users/staff            MANAGER, TICKET_STAFF, POS_STAFF, HR and SUPERADMIN accounts
//   POST   /api/users                  create a MANAGER, TICKET_STAFF, POS_STAFF or HR account (never a SUPERADMIN)
//   PUT    /api/users/:id/role         { role, cinemaId? } move a non-SUPERADMIN account to MANAGER, TICKET_STAFF, POS_STAFF, HR or CUSTOMER
//                                      (POS_STAFF needs a cinemaId; every other role but MANAGER ends with none)
//
// The role is read from the database on every request (requireRoleFromDb). A SUPERADMIN cannot create or grant
// SUPERADMIN here, cannot change a SUPERADMIN account, and cannot change their own role.
const express = require('express');
const { getDb } = require('../db');
const { auth } = require('../config/auth');
const { ROLES } = require('../config/roles');
const { requireRoleFromDb } = require('../utils/roleFromDb');
const { asyncRouter } = require('../utils/asyncHandler');
const { isMissingColumn } = require('../utils/dbErrors');
const { securityEvent } = require('../utils/securityLog');
const { hashPassword, checkNewPassword } = require('../utils/password');
const { TEMP_PASSWORD_HOURS } = require('../accounts/lifecycle');

const router = asyncRouter(express.Router());
const NOT_SET_UP = { error: 'Branch managers are not set up on this database yet. Run the users cinema SQL first.' };
const gate = [auth, requireRoleFromDb(ROLES.SUPERADMIN)];
const CREATABLE = [ROLES.MANAGER, ROLES.TICKET_STAFF, ROLES.POS_STAFF, ROLES.HR];
const ASSIGNABLE = [ROLES.MANAGER, ROLES.TICKET_STAFF, ROLES.POS_STAFF, ROLES.HR, ROLES.CUSTOMER];

// The till is not built for Oracle (see server.js): do not make accounts for it there.
const tillBlocked = (role) => role === ROLES.POS_STAFF && require('../db').USE_ORACLE === true;
const TILL_BLOCKED = { error: 'The till is not available on this database.', code: 'POS_NOT_SUPPORTED' };

const cinemaOrNull = (v) => (v === null || v === undefined ? null : Number(v));
const validCinemaId = (v) => Number.isInteger(v) && v > 0;

// A MANAGER may be head (null) or limited to an existing cinema. A POS_STAFF must have an existing cinema.
// Ticket staff are not bound to a cinema yet.
async function cinemaFor(db, role, raw) {
  const cinemaId = cinemaOrNull(raw);
  if (role !== ROLES.MANAGER && role !== ROLES.POS_STAFF)
    return { cinemaId: null, error: cinemaId === null ? null : 'Only a MANAGER or POS_STAFF can be limited to a cinema.' };
  if (cinemaId === null) return role === ROLES.POS_STAFF ? { error: 'A POS_STAFF account needs a cinema.' } : { cinemaId: null };
  if (!validCinemaId(cinemaId)) return { error: 'cinemaId must be a cinema id, or null for a head manager' };
  if (!(await db.prepare('SELECT cinema_id FROM cinemas WHERE cinema_id = ?').get(cinemaId))) return { error: 'Cinema not found' };
  return { cinemaId };
}

const toUser = (r) => ({
  id: Number(r.user_id),
  username: r.username,
  email: r.email || '',
  role: r.role,
  fullName: r.full_name || '',
  cinemaId: r.cinema_id == null ? null : Number(r.cinema_id),
});

router.get('/managers', ...gate, async (req, res) => {
  try {
    const rows = await getDb()
      .prepare('SELECT user_id, username, full_name, cinema_id FROM users WHERE role = ? ORDER BY user_id')
      .all(ROLES.MANAGER);
    res.json({ managers: rows.map(toUser) });
  } catch (e) {
    if (isMissingColumn(e)) return res.status(503).json(NOT_SET_UP);
    throw e;
  }
});

router.get('/staff', ...gate, async (req, res) => {
  try {
    const rows = await getDb()
      .prepare(`SELECT user_id, username, email, role, full_name, cinema_id, status, status_reason, status_changed_at, must_change_password, password_expires_at,
          (SELECT MAX(a.created_at) FROM audit_log a WHERE a.entity = 'user' AND a.entity_id = users.user_id AND a.action = 'LOGIN_OK') AS last_sign_in
        FROM users WHERE role IN (?,?,?,?,?) ORDER BY user_id`)
      .all(ROLES.MANAGER, ROLES.TICKET_STAFF, ROLES.POS_STAFF, ROLES.HR, ROLES.SUPERADMIN);
    res.json({ users: rows.map((r) => ({ ...toUser(r), status: r.status, statusReason: r.status_reason || null, statusChangedAt: r.status_changed_at || null, mustChangePassword: r.must_change_password === 1 || r.must_change_password === true, passwordExpiresAt: r.password_expires_at || null, lastSignInAt: r.last_sign_in || null })) });
  } catch (e) {
    if (isMissingColumn(e)) return res.status(503).json(NOT_SET_UP);
    throw e;
  }
});

router.put('/:id/cinema', ...gate, async (req, res) => {
  const userId = Number(req.params.id);
  if (!Number.isInteger(userId) || userId <= 0) return res.status(400).json({ error: 'Invalid user id' });
  const raw = req.body?.cinemaId;
  const cinemaId = raw === null ? null : Number(raw); // a missing cinemaId is an error here, not a clear
  if (cinemaId !== null && !validCinemaId(cinemaId))
    return res.status(400).json({ error: 'cinemaId must be a cinema id, or null to make a head manager' });

  const db = getDb();
  try {
    const user = await db.prepare('SELECT user_id, role FROM users WHERE user_id = ?').get(userId);
    if (!user) return res.status(404).json({ error: 'User not found' });
    if (user.role !== ROLES.MANAGER)
      return res.status(409).json({ error: 'Only a MANAGER can be limited to a cinema.', code: 'NOT_A_MANAGER' });
    if (cinemaId !== null && !(await db.prepare('SELECT cinema_id FROM cinemas WHERE cinema_id = ?').get(cinemaId)))
      return res.status(404).json({ error: 'Cinema not found' });

    // The role is part of the condition, so a user who stopped being a MANAGER since the read above is left alone.
    const r = await db.prepare('UPDATE users SET cinema_id = ? WHERE user_id = ? AND role = ?').run(cinemaId, userId, ROLES.MANAGER);
    if (r.changes !== 1) return res.status(409).json({ error: 'Only a MANAGER can be limited to a cinema.', code: 'NOT_A_MANAGER' });
    res.json({ ok: true, userId, cinemaId });
  } catch (e) {
    if (isMissingColumn(e)) return res.status(503).json(NOT_SET_UP);
    throw e;
  }
});

router.post('/', ...gate, async (req, res) => {
  const { username, email, password, fullName, phone, role, cinemaId } = req.body || {};
  if (!username || !email || !password) return res.status(400).json({ error: 'Username, email and password are required' });
  if (typeof username !== 'string' || typeof email !== 'string') return res.status(400).json({ error: 'Username and email must be text' });
  const weak = checkNewPassword(password, [username, email]);
  if (weak) return res.status(400).json(weak);
  if (!CREATABLE.includes(role)) return res.status(400).json({ error: 'role must be MANAGER, TICKET_STAFF, POS_STAFF or HR' });
  if (tillBlocked(role)) return res.status(400).json(TILL_BLOCKED);

  const db = getDb();
  const cinema = await cinemaFor(db, role, cinemaId);
  if (cinema.error) return res.status(400).json({ error: cinema.error });
  if (await db.prepare('SELECT 1 FROM users WHERE email = ? OR username = ?').get(email, username))
    return res.status(409).json({ error: 'Email or username already in use' });

  try {
    const info = await db
      .prepare('INSERT INTO users (username,email,password_hash,role,full_name,phone,cinema_id,must_change_password,password_expires_at,password_changed_at) VALUES (?,?,?,?,?,?,?,1,?,?)')
      .run(username, email, await hashPassword(password), role, fullName || null, phone || null, cinema.cinemaId,
        new Date(Date.now() + TEMP_PASSWORD_HOURS * 3600 * 1000).toISOString(), new Date().toISOString());
    const newId = Number(info.lastInsertRowid);
    await securityEvent('USER_CREATED', { userId: req.user.id, entityId: newId, ip: req.ip, record: true, detail: { newUserId: newId, role, cinemaId: cinema.cinemaId, temporaryPasswordHours: TEMP_PASSWORD_HOURS } });
    res.status(201).json({ ok: true, userId: newId });
  } catch (e) {
    if (isMissingColumn(e)) return res.status(503).json(NOT_SET_UP);
    throw e;
  }
});

router.put('/:id/role', ...gate, async (req, res) => {
  const userId = Number(req.params.id);
  if (!Number.isInteger(userId) || userId <= 0) return res.status(400).json({ error: 'Invalid user id' });
  const { role, cinemaId } = req.body || {};
  if (!ASSIGNABLE.includes(role)) return res.status(400).json({ error: 'role must be MANAGER, TICKET_STAFF, POS_STAFF, HR or CUSTOMER' });
  if (tillBlocked(role)) return res.status(400).json(TILL_BLOCKED);
  if (userId === req.user.id) return res.status(400).json({ error: 'You cannot change your own role.' });

  const db = getDb();
  try {
    const user = await db.prepare('SELECT user_id, role FROM users WHERE user_id = ?').get(userId);
    if (!user) return res.status(404).json({ error: 'User not found' });
    if (user.role === ROLES.SUPERADMIN)
      return res.status(409).json({ error: 'Superadmin accounts cannot be changed here.', code: 'SUPERADMIN_LOCKED' });
    const cinema = await cinemaFor(db, role, cinemaId);
    if (cinema.error) return res.status(400).json({ error: cinema.error });

    // The old role is part of the condition, so a concurrent change is not overwritten silently.
    const r = await db
      .prepare('UPDATE users SET role = ?, cinema_id = ? WHERE user_id = ? AND role = ?')
      .run(role, cinema.cinemaId, userId, user.role);
    if (r.changes !== 1) return res.status(409).json({ error: 'The account changed. Refresh and try again.' });
    await securityEvent('USER_ROLE_CHANGED', { userId: req.user.id, entityId: userId, ip: req.ip, severity: 'WARN', record: true, detail: { targetUserId: userId, from: user.role, to: role, cinemaId: cinema.cinemaId } });
    res.json({ ok: true, userId, role, cinemaId: cinema.cinemaId });
  } catch (e) {
    if (isMissingColumn(e)) return res.status(503).json(NOT_SET_UP);
    throw e;
  }
});

module.exports = router;
