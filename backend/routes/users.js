// Who a branch manager is limited to (users.cinema_id). SUPERADMIN only: this is governance, not operations.
//   GET /api/users/managers          the MANAGER accounts and the cinema each is limited to (null = head manager)
//   PUT /api/users/:id/cinema        { cinemaId: <existing cinema id> | null }  limit a MANAGER to a cinema, or clear it
//
// Only a MANAGER can be given a cinema, and only an existing cinema (or null) can be set. The role is read from the
// database on every request (requireRoleFromDb). Until sql/users_cinema_scope.postgres.sql is run, both answer 503.
const express = require('express');
const { getDb } = require('../db');
const { auth } = require('../config/auth');
const { ROLES } = require('../config/roles');
const { requireRoleFromDb } = require('../utils/roleFromDb');
const { asyncRouter } = require('../utils/asyncHandler');
const { isMissingColumn } = require('../utils/dbErrors');

const router = asyncRouter(express.Router());
const NOT_SET_UP = { error: 'Branch managers are not set up on this database yet. Run the users cinema SQL first.' };
const gate = [auth, requireRoleFromDb(ROLES.SUPERADMIN)];

router.get('/managers', ...gate, async (req, res) => {
  try {
    const rows = await getDb()
      .prepare('SELECT user_id, username, full_name, cinema_id FROM users WHERE role = ? ORDER BY user_id')
      .all(ROLES.MANAGER);
    res.json({
      managers: rows.map((r) => ({
        id: Number(r.user_id),
        username: r.username,
        fullName: r.full_name || '',
        cinemaId: r.cinema_id == null ? null : Number(r.cinema_id),
      })),
    });
  } catch (e) {
    if (isMissingColumn(e)) return res.status(503).json(NOT_SET_UP);
    throw e;
  }
});

router.put('/:id/cinema', ...gate, async (req, res) => {
  const userId = Number(req.params.id);
  if (!Number.isInteger(userId) || userId <= 0) return res.status(400).json({ error: 'Invalid user id' });
  const raw = req.body?.cinemaId;
  const cinemaId = raw === null ? null : Number(raw);
  if (cinemaId !== null && (!Number.isInteger(cinemaId) || cinemaId <= 0))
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

module.exports = router;
