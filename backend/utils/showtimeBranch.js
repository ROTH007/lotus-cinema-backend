// The branch of a showtime: showtime -> hall -> cinema -> branches.cinema_id.
// An open branch (is_active = 1) is always listed. A branch that is switched off but marked TEMPORARILY_CLOSED
// or INACTIVE is listed too, so the booking page can say it is closed instead of showing no branch. A plain
// switched-off branch (is_active = 0, status ACTIVE) stays unlisted. Two branches on one cinema: an open one wins,
// then the first in sort order.
const { isMissingTable, isMissingColumn } = require('./dbErrors');

// Map of cinema_id -> branch. Empty while the branches table has not been created (see routes/branches.js).
async function branchesByCinema(db) {
  // status needs the sql/branch_status migration; without it every branch reads as ACTIVE and only is_active counts.
  const sql = (cols, where) =>
    `SELECT branch_id, name, name_km, address, address_km, map_url, cinema_id, is_active${cols} FROM branches
     WHERE cinema_id IS NOT NULL AND ${where} ORDER BY sort_order, branch_id`;
  let rows;
  try {
    try {
      rows = await db.prepare(sql(', status', "(is_active = 1 OR status <> 'ACTIVE')")).all();
    } catch (e) {
      if (!isMissingColumn(e)) throw e;
      rows = await db.prepare(sql('', 'is_active = 1')).all();
    }
  } catch (e) {
    if (isMissingTable(e)) return new Map();
    throw e;
  }
  const isOpen = (r) => Number(r.is_active) === 1 && (r.status || 'ACTIVE') === 'ACTIVE';
  const chosen = new Map(); // cinema_id -> row
  for (const r of rows) {
    const held = chosen.get(Number(r.cinema_id));
    if (!held || (!isOpen(held) && isOpen(r))) chosen.set(Number(r.cinema_id), r);
  }
  const map = new Map();
  for (const [cinemaId, r] of chosen) {
    map.set(cinemaId, {
      id: Number(r.branch_id),
      name: r.name,
      nameKm: r.name_km || r.name,
      address: r.address,
      addressKm: r.address_km || r.address,
      mapUrl: r.map_url || '',
      status: r.status || 'ACTIVE',
      isActive: Number(r.is_active) === 1,
    });
  }
  return map;
}

// Cinemas with no open branch, as Map(cinema_id -> reply code). A cinema with no linked branch stays open.
// A branch is open only when is_active = 1 and status = 'ACTIVE'. A cinema with a TEMPORARILY_CLOSED branch
// answers BRANCH_TEMP_CLOSED, any other closed one BRANCH_INACTIVE. Without the status column (before
// sql/branch_status migration) only is_active counts.
async function closedCinemas(db) {
  let rows;
  try {
    rows = await db.prepare('SELECT cinema_id, is_active, status FROM branches WHERE cinema_id IS NOT NULL').all();
  } catch (e) {
    if (!isMissingColumn(e) && !isMissingTable(e)) throw e;
    if (isMissingTable(e)) return new Map();
    try {
      rows = await db.prepare('SELECT cinema_id, is_active FROM branches WHERE cinema_id IS NOT NULL').all();
    } catch (e2) {
      if (isMissingTable(e2)) return new Map();
      throw e2;
    }
  }
  const state = new Map(); // cinema_id -> 'OPEN' | BRANCH_TEMP_CLOSED | BRANCH_INACTIVE
  for (const r of rows) {
    const id = Number(r.cinema_id);
    const open = Number(r.is_active) === 1 && (r.status === undefined || r.status === null || r.status === 'ACTIVE');
    const next = open ? 'OPEN' : r.status === 'TEMPORARILY_CLOSED' ? 'BRANCH_TEMP_CLOSED' : 'BRANCH_INACTIVE';
    const prev = state.get(id);
    if (prev === 'OPEN' || next === 'OPEN') state.set(id, 'OPEN');
    else if (prev === 'BRANCH_TEMP_CLOSED' || next === 'BRANCH_TEMP_CLOSED') state.set(id, 'BRANCH_TEMP_CLOSED');
    else state.set(id, next);
  }
  for (const [id, v] of state) if (v === 'OPEN') state.delete(id);
  return state;
}

// Is this one cinema closed to new sales right now? null = open, else BRANCH_TEMP_CLOSED / BRANCH_INACTIVE (same rule as
// closedCinemas: an open branch wins, then a temporarily closed one). A cinema with no branch row stays open.
// Call it once outside a transaction with no options: it learns whether branches.status exists (the SQLite demo has none).
// Inside a Postgres transaction call it with { hasStatus, lock: true }: the branch rows are read FOR SHARE, so a closure
// being approved at the same moment either is seen by this sale or waits until the sale commits.
async function cinemaClosedCode(db, cinemaId, { hasStatus, lock = false } = {}) {
  let rows;
  if (hasStatus === undefined) {
    try {
      rows = await db.prepare('SELECT is_active, status FROM branches WHERE cinema_id = ?').all(cinemaId);
      hasStatus = true;
    } catch (e) {
      if (!isMissingColumn(e) && !isMissingTable(e)) throw e;
      if (isMissingTable(e)) return { code: null, hasStatus: null }; // null: no branches table, nothing to check later either
      rows = await db.prepare('SELECT is_active FROM branches WHERE cinema_id = ?').all(cinemaId);
      hasStatus = false;
    }
  } else if (hasStatus === null) {
    return { code: null, hasStatus: null };
  } else {
    rows = await db.prepare(`SELECT is_active${hasStatus ? ', status' : ''} FROM branches WHERE cinema_id = ?${lock ? ' FOR SHARE' : ''}`).all(cinemaId);
  }
  const open = (r) => Number(r.is_active) === 1 && (!hasStatus || r.status === undefined || r.status === null || r.status === 'ACTIVE');
  let code = null;
  if (rows.length && !rows.some(open)) code = rows.some((r) => r.status === 'TEMPORARILY_CLOSED') ? 'BRANCH_TEMP_CLOSED' : 'BRANCH_INACTIVE';
  return { code, hasStatus };
}

// Cinemas hidden from public lists: only the INACTIVE ones. A temporarily closed branch keeps its showtimes listed.
async function hiddenCinemas(db) {
  const closed = await closedCinemas(db);
  return new Set([...closed].filter(([, code]) => code === 'BRANCH_INACTIVE').map(([id]) => id));
}

// The 409 body for a closed cinema's code from closedCinemas().
const CLOSED_BODY = {
  BRANCH_INACTIVE: { error: 'សាខានេះមិនបើកសម្រាប់កក់ទេ', code: 'BRANCH_INACTIVE' },
  BRANCH_TEMP_CLOSED: { error: 'សាខានេះបានបិទបណ្ដោះអាសន្ន។ បច្ចុប្បន្ន មិនអាចធ្វើការកក់ថ្មី ឬបង្កើតការបញ្ចាំងថ្មីនៅសាខានេះបានទេ។ ការបញ្ចាំងដែលមានស្រាប់នៅតែបង្ហាញក្នុងបញ្ជី ហើយអតិថិជនដែលមានសំបុត្រត្រឹមត្រូវនៅតែអាចចូលទស្សនាបានតាមលក្ខខណ្ឌធម្មតា។', code: 'BRANCH_TEMP_CLOSED' },
};

module.exports = { branchesByCinema, closedCinemas, cinemaClosedCode, hiddenCinemas, CLOSED_BODY };
