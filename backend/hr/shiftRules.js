// Pure rules of HR-2 shifts: no database, no clock except where a caller passes one in. Everything is Phnom Penh wall-clock text, like showtimes.
//
// Absolute minutes: a shift is the interval [startAbs, endAbs) in minutes since 1970-01-01 00:00 (Phnom Penh wall clock). A night shift simply
// has endAbs past midnight, so overlap, duration and "which week" need no special case.
//
// HARD rules (the database repeats the structural ones, see hr/shiftSchema.js): real date and HH:MM, 1 h to 12 h, no overlap.
// WARNINGS (never block): rest, weekly hours, no rest day, employee on leave, branch closed. The numbers are PROVISIONAL OPERATIONAL defaults
// chosen by the owner for planning. They are not legal advice and not a compliance guarantee; the roster answer says so (`provisional: true`).
const RULES = Object.freeze({ minMinutes: 60, maxMinutes: 720, restMinutes: 480, weekMaxMinutes: 2880, horizonDays: 90, provisional: true });
const DAY_MS = 86400e3;
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

const isDay = (s) => {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const t = Date.parse(`${s}T00:00:00Z`);
  return !Number.isNaN(t) && new Date(t).toISOString().slice(0, 10) === s; // catches 30 February
};
const addDays = (day, n) => new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);
const dayIndex = (day) => Math.round(Date.parse(`${day}T00:00:00Z`) / DAY_MS);
const toMin = (hhmm) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));
const mondayOf = (day) => addDays(day, -((new Date(`${day}T00:00:00Z`).getUTCDay() + 6) % 7)); // Monday = start of the week
const isMonday = (day) => isDay(day) && mondayOf(day) === day;

// plan('WORK'|'OFF', 'YYYY-MM-DD', 'HH:MM', 'HH:MM') -> { ok:true, ... } | { ok:false, code, error }
//   end <= start means the shift ends the NEXT day (overnight); end == start would be 24 h, which is over the maximum, so it is refused as too long.
//   OFF is a whole day: the times are ignored and fixed to 00:00 -> 00:00 next day.
function plan(kind, date, startTime, endTime) {
  if (!isDay(date)) return { ok: false, code: 'BAD_INPUT', error: 'The date must be a real day, YYYY-MM-DD.' };
  if (kind === 'OFF') return finish(date, '00:00', addDays(date, 1), '00:00', 1440, false, kind);
  if (kind !== 'WORK') return { ok: false, code: 'BAD_INPUT', error: 'kind must be WORK or OFF.' };
  if (typeof startTime !== 'string' || !HHMM.test(startTime) || typeof endTime !== 'string' || !HHMM.test(endTime))
    return { ok: false, code: 'BAD_INPUT', error: 'Start and end must be real times, HH:MM (24-hour).' };
  const s = toMin(startTime), e = toMin(endTime);
  const overnight = e <= s;
  const minutes = (overnight ? e + 1440 : e) - s;
  if (minutes < RULES.minMinutes || minutes > RULES.maxMinutes)
    return { ok: false, code: 'BAD_LENGTH', error: `A shift is ${RULES.minMinutes / 60} to ${RULES.maxMinutes / 60} hours long (this one is ${Math.round((minutes / 60) * 100) / 100}).`, minutes };
  return finish(date, startTime, overnight ? addDays(date, 1) : date, endTime, minutes, overnight, kind);
}
function finish(date, startTime, endDate, endTime, minutes, overnight, kind) {
  const startAbs = dayIndex(date) * 1440 + toMin(startTime);
  return { ok: true, kind, date, startTime, endDate, endTime, minutes, overnight, startAbs, endAbs: startAbs + minutes, startText: `${date}T${startTime}`, endText: `${endDate}T${endTime}` };
}
// the same interval from a stored row
const fromRow = (r) => {
  const startAbs = dayIndex(r.shift_date) * 1440 + toMin(r.start_time);
  const endAbs = dayIndex(r.end_date) * 1440 + toMin(r.end_time);
  return { id: Number(r.shift_id), kind: r.kind, date: r.shift_date, startTime: r.start_time, endDate: r.end_date, endTime: r.end_time, minutes: endAbs - startAbs, overnight: r.end_date !== r.shift_date && r.kind === 'WORK', startAbs, endAbs, startText: `${r.shift_date}T${r.start_time}`, endText: `${r.end_date}T${r.end_time}`, cinemaId: Number(r.cinema_id), employeeId: Number(r.employee_id) };
};
const overlaps = (a, b) => a.startAbs < b.endAbs && b.startAbs < a.endAbs;
const firstOverlap = (list, p, exceptId) => list.find((o) => o.id !== exceptId && overlaps(o, p)) || null;
const clash = (o) => ({ id: o.id || null, kind: o.kind, date: o.date, startTime: o.startTime, endDate: o.endDate, endTime: o.endTime });

// Warnings for ONE employee for the week starting on `weekStart` (a Monday). `list` = all PLANNED shifts of that person (every branch) that start
// from the day before the week to the day after it. A shift belongs to the week of the day it STARTS.
function analyze(list, weekStart, { employeeStatus, branchStatus } = {}) {
  const weekEnd = addDays(weekStart, 6);
  const work = list.filter((s) => s.kind === 'WORK').sort((a, b) => a.startAbs - b.startAbs);
  const inWeek = (s) => s.date >= weekStart && s.date <= weekEnd;
  const weeklyMinutes = work.filter(inWeek).reduce((n, s) => n + s.minutes, 0);
  const warnings = [];
  for (let i = 1; i < work.length; i++) {
    const gap = work[i].startAbs - work[i - 1].endAbs;
    if (gap < RULES.restMinutes && (inWeek(work[i]) || inWeek(work[i - 1]))) warnings.push({ code: 'REST_UNDER_8H', date: work[i].date, gapMinutes: gap });
  }
  if (weeklyMinutes > RULES.weekMaxMinutes) warnings.push({ code: 'OVER_48H_WEEK', minutes: weeklyMinutes });
  if (weeklyMinutes > 0) {
    let free = 0;
    for (let d = 0; d < 7; d++) {
      const a = dayIndex(weekStart) * 1440 + d * 1440, b = a + 1440;
      if (!work.some((s) => s.startAbs < b && a < s.endAbs)) free++;
    }
    if (free === 0) warnings.push({ code: 'NO_REST_DAY' });
  }
  if (employeeStatus === 'ON_LEAVE' && weeklyMinutes > 0) warnings.push({ code: 'EMPLOYEE_ON_LEAVE' });
  if (branchStatus && branchStatus !== 'ACTIVE' && work.some((s) => inWeek(s))) warnings.push({ code: 'BRANCH_CLOSED' });
  return { weeklyMinutes, warnings };
}

module.exports = { RULES, isDay, addDays, dayIndex, toMin, mondayOf, isMonday, plan, fromRow, overlaps, firstOverlap, clash, analyze };
