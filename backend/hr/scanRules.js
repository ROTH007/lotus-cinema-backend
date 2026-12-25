// HR-4b: what a valid card scan may do at one branch right now. Pure (no database, no clock of its own): the route reads the rows, this decides.
// It reuses the HR-3 rules, so a scan can never do what the manual buttons would refuse: checkInDecision (opens 60 min before the start, closes at the end) and
// checkOutDecision (needs an open record, at least a minute after the check-in, until 2 h after the end).
//   open     the person's ACTIVE records with a check-in and no check-out, anywhere:   [{ cinemaId, plan, rec: { clockIn, clockOut } }]
//   planned  the person's PLANNED work shifts at THIS branch that have no live record: [{ plan }]            (plan = shiftRules.fromRow)
// Answer: { action: 'IN' | 'OUT', shiftId } or { reason } where reason is a short code for the scan log (never shown as a person's data).
const A = require('./attendanceRules');

const SCAN_DUPLICATE_SECONDS = 60; // the same card within this long of a recorded scan shows that record and offers nothing

function pickAction({ now, cinemaId, open, planned }) {
  const mine = open.filter((o) => Number(o.cinemaId) === Number(cinemaId));
  if (open.length && !mine.length) return { reason: 'OPEN_ELSEWHERE' }; // an open record at another branch: this branch can neither close it nor start another
  if (mine.length) {
    const o = [...mine].sort((a, b) => (a.rec.clockIn < b.rec.clockIn ? 1 : -1))[0]; // the latest check-in
    const d = A.checkOutDecision(o.plan, o.rec, now);
    return d.ok ? { action: 'OUT', shiftId: o.plan.id } : { reason: d.code };
  }
  const ok = planned.filter((p) => A.checkInDecision(p.plan, now).ok).sort((a, b) => a.plan.startAbs - b.plan.startAbs);
  if (ok.length) return { action: 'IN', shiftId: ok[0].plan.id };
  if (!planned.length) return { reason: 'NO_SHIFT' };
  const first = [...planned].sort((a, b) => a.plan.startAbs - b.plan.startAbs)[0];
  return { reason: A.checkInDecision(first.plan, now).code }; // TOO_EARLY or SHIFT_ENDED
}

module.exports = { SCAN_DUPLICATE_SECONDS, pickAction };
