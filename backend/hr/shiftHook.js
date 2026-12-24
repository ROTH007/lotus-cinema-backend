// What HR-1 routes (transfer, same-day correction, end employment) need to know about HR-2 shifts, and how shift cancellations are audited.
// Nothing here runs unless the shifts table exists: before the HR-2 SQL is run on a database, shiftsAvailable() answers false and HR-1 behaves as it did.
const { isMissingTable } = require('../utils/dbErrors');
const { shopNow } = require('../utils/shopTime');
const { auditUser } = require('../utils/audit');

// Probed OUTSIDE any transaction (a failed statement inside a Postgres transaction would abort it).
async function shiftsAvailable(db) {
  try { await db.prepare('SELECT 1 AS x FROM shifts LIMIT 1').get(); return true; }
  catch (e) { if (isMissingTable(e)) return false; throw e; }
}

// Inside the transaction, first thing: serializes with a concurrent shift save for the same person (the shifts trigger takes the same lock),
// so a shift cannot slip in at a branch the person is just being moved away from. SQLite is single-writer: nothing to do.
async function lockEmployee(db, employeeId) {
  if (require('../db').USE_POSTGRES) await db.prepare('SELECT pg_advisory_xact_lock(7001, ?) AS l').get(employeeId);
}

// PLANNED shifts of one person that have not ended yet, starting on or after `fromDay`; optionally only at one branch.
async function pendingShifts(db, { employeeId, cinemaId, fromDay, attendance }) {
  const p = [employeeId, fromDay, shopNow()];
  let where = "employee_id = ? AND status = 'PLANNED' AND shift_date >= ? AND (end_date || 'T' || end_time) > ?";
  if (cinemaId != null) { where += ' AND cinema_id = ?'; p.push(cinemaId); }
  // HR-3: a shift someone has already checked in to is running, not "left behind": the plan is not rewritten under a record
  if (attendance) where += " AND NOT EXISTS (SELECT 1 FROM attendance a WHERE a.shift_id = shifts.shift_id AND a.status = 'ACTIVE' AND a.clock_in_at IS NOT NULL)";
  return db.prepare(`SELECT shift_id, cinema_id, kind, shift_date, start_time, end_date, end_time FROM shifts WHERE ${where} ORDER BY shift_date, start_time`).all(...p);
}

const brief = (r) => ({ id: Number(r.shift_id), kind: r.kind, date: r.shift_date, startTime: r.start_time, endDate: r.end_date, endTime: r.end_time });

// Cancels the given rows (never deletes) and writes ONE audit row for the person. Returns how many were cancelled. Call inside a transaction.
async function cancelShifts(db, rows, { actorId, reason, ip, employeeId }) {
  const at = new Date().toISOString();
  for (const r of rows) {
    const info = await db.prepare("UPDATE shifts SET status = 'CANCELLED', cancelled_by = ?, cancelled_at = ?, cancel_reason = ?, version = version + 1, updated_by = ?, updated_at = ? WHERE shift_id = ? AND status = 'PLANNED'")
      .run(actorId, at, reason, actorId, at, r.shift_id);
    if (!info.changes) { const e = new Error('shift: a shift changed while it was being cancelled'); e.code = 'SHIFT_RACE'; throw e; }
  }
  if (rows.length) {
    await auditUser(db, actorId, rows.length === 1 ? 'HR_SHIFT_CANCELLED' : 'HR_SHIFTS_CANCELLED', 'employee', employeeId,
      rows.length === 1 ? { ...brief(rows[0]), cinemaId: Number(rows[0].cinema_id), reason } : { count: rows.length, reason, shifts: rows.map(brief) }, 'WARN', ip);
  }
  return rows.length;
}

module.exports = { shiftsAvailable, lockEmployee, pendingShifts, cancelShifts, brief };
