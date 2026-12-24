// What HR-1 / HR-2 routes need to know about HR-3 attendance. Nothing here runs unless the attendance table exists: before the HR-3 SQL is run on a
// database, attendanceAvailable() answers false and HR-1 and HR-2 behave exactly as they did.
const { isMissingTable } = require('../utils/dbErrors');

// Probed OUTSIDE any transaction (a failed statement inside a Postgres transaction would abort it).
async function attendanceAvailable(db) {
  try { await db.prepare('SELECT 1 AS x FROM attendance LIMIT 1').get(); return true; }
  catch (e) { if (isMissingTable(e)) return false; throw e; }
}

// How many of these shifts have a live record with a real check-in. Such a shift can no longer be edited or cancelled: the plan is not rewritten
// under a record. (An excused shift has no check-in and stays editable.) Call inside the transaction, after lockEmployee.
async function shiftsWithCheckIn(db, shiftIds) {
  if (!shiftIds.length) return 0;
  const r = await db.prepare(`SELECT COUNT(*) AS n FROM attendance WHERE status = 'ACTIVE' AND clock_in_at IS NOT NULL AND shift_id IN (${shiftIds.map(() => '?').join(',')})`).get(...shiftIds);
  return Number(r.n);
}

// The person's open record (checked in, not out), if any. Ending the employment while someone is clocked in is refused.
function openRecord(db, employeeId) {
  return db.prepare(`SELECT a.attendance_id, a.shift_id, a.clock_in_at, s.shift_date, s.start_time, s.end_date, s.end_time FROM attendance a JOIN shifts s ON s.shift_id = a.shift_id
    WHERE a.employee_id = ? AND a.status = 'ACTIVE' AND a.clock_in_at IS NOT NULL AND a.clock_out_at IS NULL ORDER BY a.clock_in_at LIMIT 1`).get(employeeId);
}

module.exports = { attendanceAvailable, shiftsWithCheckIn, openRecord };
