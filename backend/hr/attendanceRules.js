// Pure rules of HR-3 attendance: no database, no clock except where a caller passes one in. Everything is Phnom Penh wall-clock text 'YYYY-MM-DDTHH:MM'
// (minute precision), the same form shifts store, so "has it ended", "how late" and "how long" are plain arithmetic, night shifts included.
//
// A record belongs to ONE planned WORK shift. What happened is DERIVED from the shift, the record and `now`; absence is never stored (no record = no check-in).
// The numbers in RULES are PROVISIONAL operational defaults chosen by the owner for the branches, not legal advice, not payroll. They flag, they never
// decide pay: hours are raw (clock-out minus clock-in), planned hours are the shift's own minutes.
const S = require('./shiftRules');

const RULES = Object.freeze({
  lateGraceMinutes: 10,          // later than start + 10 min = LATE
  checkInOpensMinutes: 60,       // a live check-in opens 60 min before the start
  closeAfterEndMinutes: 120,     // a live check-out closes 2 h after the end; an open record older than that is INCOMPLETE
  earlyLeaveMinutes: 15,         // out more than 15 min before the end = EARLY_LEAVE flag
  overPlanMinutes: 60,           // worked more than 60 min beyond the plan = OVER_PLAN flag
  overLongMinutes: 720,          // worked more than 12 h = OVER_12H flag
  correctBeforeStartMinutes: 360, correctAfterEndMinutes: 720, maxRecordMinutes: 960, // what a correction may state
  managerCorrectionDays: 3,      // a branch manager corrects a shift that ended at most 3 days ago; HR, Superadmin and the head manager any age
  provisional: true,
});
const STATES = ['SCHEDULED', 'NOT_ARRIVED', 'PRESENT', 'LATE', 'INCOMPLETE', 'ABSENT', 'EXCUSED'];

const STAMP = /^\d{4}-\d{2}-\d{2}T([01]\d|2[0-3]):[0-5]\d$/;
const isStamp = (s) => typeof s === 'string' && STAMP.test(s) && S.isDay(s.slice(0, 10));
const abs = (stamp) => S.dayIndex(stamp.slice(0, 10)) * 1440 + S.toMin(stamp.slice(11, 16)); // minutes since 1970-01-01 00:00 Phnom Penh

// The state of one shift. shift = shiftRules.fromRow(...); rec = { clockIn, clockOut, mark } of the ACTIVE record or null.
function derive(shift, rec, now, opts = {}) {
  const nowAbs = abs(now), start = shift.startAbs, end = shift.endAbs, grace = RULES.lateGraceMinutes;
  const out = { plannedMinutes: shift.minutes, actualMinutes: null, varianceMinutes: null, lateMinutes: 0, earlyLeaveMinutes: 0, flags: [], open: false, counted: false };
  if (rec && rec.mark === 'EXCUSED') return { ...out, state: 'EXCUSED' };
  if (rec && rec.clockIn) {
    const inAbs = abs(rec.clockIn);
    const late = inAbs > start + grace;
    if (late) out.lateMinutes = inAbs - start;
    if (opts.employeeStatus === 'ON_LEAVE') out.flags.push('ON_LEAVE_BUT_WORKED');
    if (rec.clockOut) {
      const outAbs = abs(rec.clockOut), actual = outAbs - inAbs;
      out.actualMinutes = actual; out.varianceMinutes = actual - shift.minutes; out.counted = true;
      if (outAbs < end - RULES.earlyLeaveMinutes) { out.earlyLeaveMinutes = end - outAbs; out.flags.push('EARLY_LEAVE'); }
      if (actual > shift.minutes + RULES.overPlanMinutes) out.flags.push('OVER_PLAN');
      if (actual > RULES.overLongMinutes) out.flags.push('OVER_12H');
      return { ...out, state: late ? 'LATE' : 'PRESENT' };
    }
    out.open = true;
    if (nowAbs > end + RULES.closeAfterEndMinutes) return { ...out, state: 'INCOMPLETE' };
    return { ...out, state: late ? 'LATE' : 'PRESENT' };
  }
  return { ...out, state: nowAbs >= end ? 'ABSENT' : nowAbs >= start + grace ? 'NOT_ARRIVED' : 'SCHEDULED' };
}

// A live check-in is stamped by the server NOW. It opens 60 min before the start and ends WITH the shift: a person who turns up after the shift
// has ended is not "checked in" (there is nothing left to work); HR or a manager records what happened as a correction, with a reason.
function checkInDecision(shift, now) {
  const nowAbs = abs(now);
  if (nowAbs < shift.startAbs - RULES.checkInOpensMinutes) return { ok: false, code: 'TOO_EARLY', error: `Check-in opens ${RULES.checkInOpensMinutes} minutes before the shift starts.` };
  if (nowAbs >= shift.endAbs) return { ok: false, code: 'SHIFT_ENDED', error: 'This shift has already ended, so a live check-in is not recorded. Record what happened as a correction, with a reason.' };
  return { ok: true };
}
// Check-out: needs a check-in, once only, at least one minute after it, and only until the end + 2 h (after that the record is INCOMPLETE and is corrected).
function checkOutDecision(shift, rec, now) {
  if (!rec || !rec.clockIn) return { ok: false, code: 'NOT_CHECKED_IN', error: 'This person has not checked in for this shift.' };
  if (rec.clockOut) return { ok: false, code: 'ALREADY_CHECKED_OUT', error: 'This person has already checked out.' };
  const nowAbs = abs(now);
  if (nowAbs > shift.endAbs + RULES.closeAfterEndMinutes) return { ok: false, code: 'CHECKOUT_CLOSED', error: 'The check-out window closed 2 hours after the shift ended. Correct the record with the real times and a reason.' };
  if (nowAbs <= abs(rec.clockIn)) return { ok: false, code: 'TOO_SOON', error: 'Wait a minute: check-out must be after check-in.' };
  return { ok: true };
}
// The times a correction states. clockOut may be null (still working). Nothing in the future; inside the window around the shift; at most 16 h.
function validateCorrection(shift, clockIn, clockOut, now) {
  const nowAbs = abs(now);
  if (!isStamp(clockIn)) return { ok: false, code: 'BAD_INPUT', error: 'clockIn must be a real date and time, YYYY-MM-DDTHH:MM.' };
  const hasOut = clockOut !== null && clockOut !== undefined && clockOut !== '';
  if (hasOut && !isStamp(clockOut)) return { ok: false, code: 'BAD_INPUT', error: 'clockOut must be a real date and time, YYYY-MM-DDTHH:MM, or empty.' };
  const a = abs(clockIn), b = hasOut ? abs(clockOut) : null;
  if (a > nowAbs || (hasOut && b > nowAbs)) return { ok: false, code: 'IN_FUTURE', error: 'A time in the future cannot be recorded.' };
  if (a < shift.startAbs - RULES.correctBeforeStartMinutes || a > shift.endAbs + RULES.correctAfterEndMinutes || (hasOut && b > shift.endAbs + RULES.correctAfterEndMinutes))
    return { ok: false, code: 'OUT_OF_RANGE', error: 'These times are too far from the shift (from 6 hours before the start to 12 hours after the end).' };
  if (hasOut && b <= a) return { ok: false, code: 'BAD_ORDER', error: 'Check-out must be after check-in.' };
  if (hasOut && b - a > RULES.maxRecordMinutes) return { ok: false, code: 'TOO_LONG', error: 'A single record is at most 16 hours.' };
  return { ok: true, clockIn, clockOut: hasOut ? clockOut : null };
}
// A branch manager may change a record of a shift that ended within the last 3 days (or has not ended); `broad` = HR, Superadmin or the head manager.
const inCorrectionWindow = (shift, now, broad) => broad || shift.endAbs >= abs(now) - RULES.managerCorrectionDays * 1440;

const emptyCounts = () => Object.fromEntries(STATES.map((s) => [s, 0]));
// rows: [{ employeeId, date, state, plannedMinutes, actualMinutes, counted }] -> totals per person and per day.
// planned = every planned shift; plannedCounted = planned minutes of the shifts that have a COMPLETE record; variance = actual - plannedCounted (like for like).
function tally(rows) {
  const people = new Map(), days = new Map(), total = { counts: emptyCounts(), plannedMinutes: 0, plannedCountedMinutes: 0, actualMinutes: 0, varianceMinutes: 0 };
  const add = (m, key, r) => {
    const x = m.get(key) || m.set(key, { counts: emptyCounts(), plannedMinutes: 0, plannedCountedMinutes: 0, actualMinutes: 0, varianceMinutes: 0 }).get(key);
    x.counts[r.state] += 1; x.plannedMinutes += r.plannedMinutes;
    if (r.counted) { x.plannedCountedMinutes += r.plannedMinutes; x.actualMinutes += r.actualMinutes; x.varianceMinutes += r.actualMinutes - r.plannedMinutes; }
  };
  for (const r of rows) { add(people, r.employeeId, r); add(days, r.date, r); add(new Map([['t', total]]), 't', r); }
  return { people, days, total };
}

module.exports = { RULES, STATES, isStamp, abs, derive, checkInDecision, checkOutDecision, validateCorrection, inCorrectionWindow, tally };
