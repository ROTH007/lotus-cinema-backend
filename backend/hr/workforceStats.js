// HR-5a: workforce figures for the HR Overview and the Live dashboard. READ-ONLY and DERIVED from tables that already exist (employees, employee_assignments, shifts,
// attendance, employee_cards, employee_photos, card_scans): no table, no migration, no stored figure, and none of the HR-3 attendance rules is changed (state comes from
// attendanceRules.derive, the same function the attendance board uses).
// Rules that matter:
//  - ON DUTY comes from OPEN attendance records (checked in, not checked out, not excused), never from the roster alone: a person who was planned but did not check in is
//    "not arrived", a person who checked in is on duty. An open record whose shift ended more than 2 h ago is INCOMPLETE (needs a correction): it is counted apart, never as on duty.
//  - A person is counted ONCE: every "now" bucket is a set of employees. The priority is on duty > not arrived > later today, so someone who is on duty is never also "not arrived".
//    The total is distinct people; a branch row is distinct people of that branch (an open record belongs to the branch of its SHIFT, like the attendance board).
//  - OVERNIGHT: the open-record query has no date filter, so a night shift that began yesterday is on duty today exactly once. A night shift belongs to the day it STARTS in the
//    day and week tallies (the same rule the board uses), so it is never counted on two days.
//  - UNAVAILABLE is not ZERO: a function that cannot read its table throws; the caller turns that into null and names the part in `unavailable`.
//  - BOUNDED: every query has a date window or a branch filter and a row cap (MAX_ROWS = 20 000, about 2 800 people over a week). Over the cap the part THROWS (the caller says
//    "not available"): a partial total is never shown as if it were the whole.
const S = require('./shiftRules');
const A = require('./attendanceRules');

const MAX_ROWS = 20000;
const capped = (rows) => { if (rows.length > MAX_ROWS) throw new Error('too many rows to count safely'); return rows; };
const SHIFT = 's.shift_id, s.employee_id, s.cinema_id, s.kind, s.shift_date, s.start_time, s.end_date, s.end_time';
const REC = 'a.clock_in_at, a.clock_out_at, a.mark';
const num = (v) => Number(v || 0);
const rec = (r) => (r.clock_in_at || r.mark ? { clockIn: r.clock_in_at || null, clockOut: r.clock_out_at || null, mark: r.mark || null } : null);

// ---------------------------------------------------------------- who is working now
// `now` is the Phnom Penh wall clock 'YYYY-MM-DDTHH:MM'. cinemaId null = every branch.
// OPEN attendance records (checked in, not out, not excused) of people still employed; no date filter, so a night shift that began yesterday is included
async function openRows(db, cinemaId) {
  return db.prepare(`SELECT a.employee_id, a.cinema_id, a.clock_in_at, ${SHIFT} FROM attendance a JOIN shifts s ON s.shift_id = a.shift_id JOIN employees e ON e.employee_id = a.employee_id
    WHERE a.status = 'ACTIVE' AND a.clock_in_at IS NOT NULL AND a.clock_out_at IS NULL AND a.mark IS NULL AND e.status <> 'ENDED'${cinemaId == null ? '' : ' AND a.cinema_id = ?'} ORDER BY a.clock_in_at LIMIT ${MAX_ROWS + 1}`).all(...(cinemaId == null ? [] : [Number(cinemaId)]));
}

async function staffOnDuty(db, { cinemaId = null, now }) {
  const today = now.slice(0, 10), yesterday = S.addDays(today, -1);
  const branchShift = cinemaId == null ? '' : ' AND s.cinema_id = ?';
  const arg = cinemaId == null ? [] : [Number(cinemaId)];

  const open = await openRows(db, cinemaId);
  // shifts that overlap today: started yesterday (night shift) or today, and not over before today
  const today_ = await db.prepare(`SELECT ${SHIFT}, ${REC} FROM shifts s JOIN employees e ON e.employee_id = s.employee_id LEFT JOIN attendance a ON a.shift_id = s.shift_id AND a.status = 'ACTIVE'
    WHERE s.kind = 'WORK' AND s.status = 'PLANNED' AND s.shift_date >= ? AND s.shift_date <= ? AND s.end_date >= ? AND e.status <> 'ENDED'${branchShift} LIMIT ${MAX_ROWS + 1}`).all(yesterday, today, today, ...arg);
  capped(open); capped(today_);

  const duty = new Map(), late = new Map(), finished = new Map(), notArrived = new Map(), later = new Map(), absent = new Map(), incomplete = new Map();
  const bump = (m, emp, cin) => { if (!m.has(emp)) m.set(emp, cin); };
  for (const r of open) {
    const emp = Number(r.employee_id), cin = Number(r.cinema_id);
    const d = A.derive(S.fromRow(r), { clockIn: r.clock_in_at, clockOut: null, mark: null }, now);
    if (d.state === 'INCOMPLETE') { incomplete.set(Number(r.shift_id), cin); continue; } // counted per record: each needs its own correction
    bump(duty, emp, cin);
    if (d.state === 'LATE' && r.clock_in_at.slice(0, 10) === today) bump(late, emp, cin);
  }
  for (const r of today_) {
    const emp = Number(r.employee_id), cin = Number(r.cinema_id), rc = rec(r);
    const d = A.derive(S.fromRow(r), rc, now);
    if (d.state === 'LATE' && rc && rc.clockIn.slice(0, 10) === today) bump(late, emp, cin);
    if (rc && rc.clockOut && rc.clockOut.slice(0, 10) === today && (d.state === 'PRESENT' || d.state === 'LATE')) bump(finished, emp, cin);
    if (d.state === 'NOT_ARRIVED') bump(notArrived, emp, cin);
    else if (d.state === 'SCHEDULED' && r.shift_date === today) bump(later, emp, cin);
    else if (d.state === 'ABSENT' && r.end_date === today) bump(absent, emp, cin);
  }
  // one person, one "now" bucket: on duty wins, then not arrived
  for (const emp of duty.keys()) { notArrived.delete(emp); later.delete(emp); }
  for (const emp of notArrived.keys()) later.delete(emp);
  // an absent shift of someone who is working another shift now is not an absence worth showing
  for (const emp of duty.keys()) absent.delete(emp);

  const count = (m, cin) => { let n = 0; for (const c of m.values()) if (cin === undefined || c === cin) n += 1; return n; };
  const ids = new Set([...duty, ...late, ...finished, ...notArrived, ...later, ...absent, ...incomplete].map(([, c]) => c));
  const byBranch = [...ids].sort((x, y) => x - y).map((c) => ({ cinemaId: c, onDuty: count(duty, c), late: count(late, c), notArrived: count(notArrived, c), later: count(later, c), finished: count(finished, c), absent: count(absent, c), incomplete: count(incomplete, c) }));
  return { onDuty: count(duty), late: count(late), notArrived: count(notArrived), later: count(later), finished: count(finished), absent: count(absent), incomplete: count(incomplete), byBranch };
}

// ---------------------------------------------------------------- shifts by state: today and the last 7 days (the board's own tally)
// A shift belongs to the day it STARTS. `priv` shows ended employees' past shifts like the board does for HR; a manager never sees them.
async function attendanceDays(db, { cinemaId = null, now, priv }) {
  const today = now.slice(0, 10), from = S.addDays(today, -6);
  const branch = cinemaId == null ? '' : ' AND s.cinema_id = ?';
  const rows = await db.prepare(`SELECT ${SHIFT}, e.status AS emp_status, ${REC} FROM shifts s JOIN employees e ON e.employee_id = s.employee_id LEFT JOIN attendance a ON a.shift_id = s.shift_id AND a.status = 'ACTIVE'
    WHERE s.kind = 'WORK' AND s.status = 'PLANNED' AND s.shift_date >= ? AND s.shift_date <= ?${branch}${priv ? '' : " AND e.status <> 'ENDED'"} LIMIT ${MAX_ROWS + 1}`).all(from, today, ...(cinemaId == null ? [] : [Number(cinemaId)]));
  const byCinema = new Map();
  for (const r of capped(rows)) {
    const d = A.derive(S.fromRow(r), rec(r), now, { employeeStatus: r.emp_status });
    const c = Number(r.cinema_id);
    if (!byCinema.has(c)) byCinema.set(c, []);
    byCinema.get(c).push({ employeeId: Number(r.employee_id), date: r.shift_date, state: d.state, plannedMinutes: d.plannedMinutes, actualMinutes: d.actualMinutes, counted: d.actualMinutes !== null });
  }
  const sum = (list) => {
    const t = A.tally(list).total;
    return { shifts: list.length, people: new Set(list.map((x) => x.employeeId)).size, counts: t.counts, plannedMinutes: t.plannedMinutes, plannedCountedMinutes: t.plannedCountedMinutes, actualMinutes: t.actualMinutes, varianceMinutes: t.varianceMinutes };
  };
  const all = [].concat(...byCinema.values());
  const view = (list) => ({ today: sum(list.filter((x) => x.date === today)), week: sum(list) });
  return { day: today, from, to: today, byBranch: [...byCinema.entries()].sort((x, y) => x[0] - y[0]).map(([cinemaId, list]) => ({ cinemaId, ...view(list) })), total: view(all) };
}

// ---------------------------------------------------------------- headcount (current staff = ACTIVE + ON_LEAVE)
// The same two tiers as the employee list: a manager sees their branch's roster-tier counts (no employment type, no ended staff, no history); HR and Superadmin see everything.
async function workforce(db, { priv, cinemaId = null, today }) {
  const where = priv ? '' : cinemaId == null ? " WHERE a.cinema_id IS NOT NULL AND e.status <> 'ENDED'" : " WHERE a.cinema_id = ? AND e.status <> 'ENDED'";
  const type = priv ? ', e.employment_type' : '';
  const rows = await db.prepare(`SELECT e.status, a.cinema_id, e.department${type}, COUNT(*) AS n FROM employees e
    LEFT JOIN employee_assignments a ON a.employee_id = e.employee_id AND a.end_date IS NULL AND a.voided_at IS NULL${where} GROUP BY e.status, a.cinema_id, e.department${type}`).all(...(!priv && cinemaId != null ? [Number(cinemaId)] : []));
  const out = { current: 0, active: 0, onLeave: 0, headOffice: 0, byBranch: [], byDepartment: {}, ...(priv ? { byType: {}, endedTotal: 0 } : {}) };
  const branches = new Map();
  for (const r of rows) {
    const n = num(r.n);
    if (r.status === 'ENDED') { if (priv) out.endedTotal += n; continue; }
    out.current += n; if (r.status === 'ON_LEAVE') out.onLeave += n; else out.active += n;
    out.byDepartment[r.department] = (out.byDepartment[r.department] || 0) + n;
    if (priv) out.byType[r.employment_type] = (out.byType[r.employment_type] || 0) + n;
    if (r.cinema_id == null) out.headOffice += n;
    else { const c = Number(r.cinema_id), b = branches.get(c) || branches.set(c, { cinemaId: c, current: 0, active: 0, onLeave: 0 }).get(c); b.current += n; if (r.status === 'ON_LEAVE') b.onLeave += n; else b.active += n; }
  }
  out.byBranch = [...branches.values()].sort((x, y) => x.cinemaId - y.cinemaId);
  if (priv) {
    const since = S.addDays(today, -29); // the last 30 days, today included
    const one = async (sql, ...a) => num((await db.prepare(sql).get(...a)).n);
    out.lifecycle = {
      sinceDay: since,
      hired: await one('SELECT COUNT(*) AS n FROM employees WHERE hire_date >= ? AND hire_date <= ?', since, today),
      ended: await one("SELECT COUNT(*) AS n FROM employees WHERE status = 'ENDED' AND end_date >= ? AND end_date <= ?", since, today),
      transfers: await one('SELECT COUNT(*) AS n FROM employee_assignments x JOIN employees e ON e.employee_id = x.employee_id WHERE x.voided_at IS NULL AND x.start_date >= ? AND x.start_date <= ? AND x.start_date > e.hire_date', since, today),
    };
  }
  return out;
}

// ---------------------------------------------------------------- HR and Superadmin only: what needs a person's attention, and today's scanner activity
// `attentionFrom` / `attentionWhere` come from routes/hr.js, so the count equals the "Needs attention" filter of the employee list.
async function attention(db, { attentionFrom, attentionWhere, branches, today, incomplete, partFails }) {
  const one = async (sql, ...a) => num((await db.prepare(sql).get(...a)).n);
  const out = { accounts: await one(`SELECT COUNT(*) AS n ${attentionFrom} WHERE ${attentionWhere}`), incompleteRecords: incomplete };
  const tomorrow = S.addDays(today, 1);
  const tryPart = async (name, fn) => { try { out[name] = await fn(); } catch (e) { partFails.push(name); out[name] = null; } };
  await tryPart('withoutPhoto', () => one("SELECT COUNT(*) AS n FROM employees e WHERE e.status <> 'ENDED' AND NOT EXISTS (SELECT 1 FROM employee_photos p WHERE p.employee_id = e.employee_id AND p.status = 'ACTIVE')"));
  await tryPart('withoutCard', () => one("SELECT COUNT(*) AS n FROM employees e WHERE e.status <> 'ENDED' AND NOT EXISTS (SELECT 1 FROM employee_cards c WHERE c.employee_id = e.employee_id AND c.status = 'ISSUED')"));
  await tryPart('branchesWithoutShiftTomorrow', async () => {
    const planned = new Set((await db.prepare("SELECT DISTINCT cinema_id FROM shifts WHERE kind = 'WORK' AND status = 'PLANNED' AND shift_date = ?").all(tomorrow)).map((r) => Number(r.cinema_id)));
    return branches.filter((b) => b.status === 'ACTIVE' && !planned.has(b.cinemaId)).map((b) => b.cinemaId);
  });
  return out;
}

async function scannerToday(db, { today }) {
  const since = new Date(Date.parse(`${today}T00:00:00Z`) - 7 * 3600e3).toISOString(); // the start of the Phnom Penh day
  const rows = await db.prepare('SELECT result, COUNT(*) AS n FROM card_scans WHERE created_at >= ? GROUP BY result').all(since);
  const by = Object.fromEntries(rows.map((r) => [r.result, num(r.n)]));
  const g = (...k) => k.reduce((s, x) => s + (by[x] || 0), 0);
  return { recordedIn: g('RECORDED_IN'), recordedOut: g('RECORDED_OUT'), notValid: g('NOT_VALID_UNKNOWN', 'NOT_VALID_REVOKED', 'NOT_VALID_ENDED'), refused: g('CONFIRM_REFUSED'), nothingToRecord: g('NO_ACTION', 'DUPLICATE') };
}

// HR-5b: the INCOMPLETE records (open, and the shift ended more than the close-after window ago) as rows for the bell: ids and dates only, newest shift first.
async function incompleteRecords(db, { cinemaId = null, now, limit = 21 }) {
  const out = [];
  for (const r of capped(await openRows(db, cinemaId))) {
    if (A.derive(S.fromRow(r), { clockIn: r.clock_in_at, clockOut: null, mark: null }, now).state === 'INCOMPLETE') out.push({ shiftId: Number(r.shift_id), employeeId: Number(r.employee_id), cinemaId: Number(r.cinema_id), date: r.shift_date });
  }
  return out.sort((x, y) => (y.date < x.date ? -1 : y.date > x.date ? 1 : y.shiftId - x.shiftId)).slice(0, limit);
}

module.exports = { MAX_ROWS, staffOnDuty, incompleteRecords, attendanceDays, workforce, attention, scannerToday };
