// The public branch of a showtime: showtime -> hall -> cinema -> branches.cinema_id.
// Only active branches. Two active branches on one cinema: the first in sort order wins.
const { isMissingTable, isMissingColumn } = require('./dbErrors');

// Map of cinema_id -> branch. Empty while the branches table has not been created (see routes/branches.js).
async function branchesByCinema(db) {
  // status needs the sql/branch_status migration; without it every branch reads as ACTIVE.
  const sql = (cols) =>
    `SELECT branch_id, name, name_km, address, address_km, map_url, cinema_id${cols} FROM branches
     WHERE is_active = 1 AND cinema_id IS NOT NULL ORDER BY sort_order, branch_id`;
  let rows;
  try {
    try {
      rows = await db.prepare(sql(', status')).all();
    } catch (e) {
      if (!isMissingColumn(e)) throw e;
      rows = await db.prepare(sql('')).all();
    }
  } catch (e) {
    if (isMissingTable(e)) return new Map();
    throw e;
  }
  const map = new Map();
  for (const r of rows) {
    if (map.has(Number(r.cinema_id))) continue;
    map.set(Number(r.cinema_id), {
      id: Number(r.branch_id),
      name: r.name,
      nameKm: r.name_km || r.name,
      address: r.address,
      addressKm: r.address_km || r.address,
      mapUrl: r.map_url || '',
      status: r.status || 'ACTIVE',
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

module.exports = { branchesByCinema, closedCinemas, hiddenCinemas, CLOSED_BODY };
