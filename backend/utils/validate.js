// Small input checks shared by the manager routes (offers, branches, coupons).
// Each check returns an error message string, or null when the input is fine.

const OWN_IMAGE = /^\/api\/images\/(\d+)$/;

function isHttps(s) {
  try {
    return new URL(s).protocol === 'https:';
  } catch {
    return false;
  }
}

// "YYYY-MM-DD" that is a real calendar day.
function validDate(s) {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(s + 'T00:00:00Z');
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

// Trimmed string, or '' for anything that is not a string.
const str = (v) => (typeof v === 'string' ? v.trim() : '');

// Optional text up to `max` characters. Returns { value } (null when empty) or { error }.
function optText(v, max, label) {
  const s = str(v);
  if (s.length > max) return { error: `${label} must be ${max} characters or fewer` };
  return { value: s || null };
}

// Required text, 1..max characters.
function reqText(v, max, label) {
  const s = str(v);
  if (!s || s.length > max) return { error: `${label} is required (up to ${max} characters)` };
  return { value: s };
}

// An image reference is one of our own uploads (/api/images/<id>) or an https URL.
// Returns { value } (null when empty) or { error }.
function imageRef(v, { required = false } = {}) {
  const s = str(v);
  if (!s) return required ? { error: 'Image is required' } : { value: null };
  if (OWN_IMAGE.test(s) || (isHttps(s) && s.length <= 1000)) return { value: s };
  return { error: 'Image must be an uploaded image or an https:// URL' };
}

// start/end are optional "YYYY-MM-DD"; end may not be before start.
function dateRange(startAt, endAt) {
  const start = str(startAt) || null;
  const end = str(endAt) || null;
  if (start && !validDate(start)) return { error: 'Start date must be YYYY-MM-DD' };
  if (end && !validDate(end)) return { error: 'End date must be YYYY-MM-DD' };
  if (start && end && end < start) return { error: 'End date is before the start date' };
  return { value: { startAt: start, endAt: end } };
}

function sortOrder(v) {
  const n = v === undefined || v === null || v === '' ? 0 : Number(v);
  if (!Number.isInteger(n) || n < 0 || n > 9999) return { error: 'Sort order must be a whole number from 0 to 9999' };
  return { value: n };
}

const flag = (v) => (v === true || v === 1 || v === '1' ? 1 : 0);

// Runs checks in order; returns the first { error } or { value: merged object }.
// Each step is [key, result] where result is { value } or { error }.
function collect(steps) {
  const out = {};
  for (const [key, r] of steps) {
    if (r.error) return { error: r.error };
    if (key === null) Object.assign(out, r.value); // a group (e.g. date range)
    else out[key] = r.value;
  }
  return { value: out };
}

module.exports = { OWN_IMAGE, isHttps, validDate, str, optText, reqText, imageRef, dateRange, sortOrder, flag, collect };
