// The public branch of a showtime: showtime -> hall -> cinema -> branches.cinema_id.
// Only active branches. Two active branches on one cinema: the first in sort order wins.
const { isMissingTable } = require('./dbErrors');

// Map of cinema_id -> branch. Empty while the branches table has not been created (see routes/branches.js).
async function branchesByCinema(db) {
  let rows;
  try {
    rows = await db
      .prepare(
        `SELECT branch_id, name, name_km, address, address_km, map_url, cinema_id FROM branches
         WHERE is_active = 1 AND cinema_id IS NOT NULL ORDER BY sort_order, branch_id`
      )
      .all();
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
    });
  }
  return map;
}

// Cinemas whose linked branches are all switched off. A cinema with no linked branch stays open.
async function closedCinemas(db) {
  try {
    const rows = await db
      .prepare('SELECT cinema_id FROM branches WHERE cinema_id IS NOT NULL GROUP BY cinema_id HAVING MAX(is_active) = 0')
      .all();
    return new Set(rows.map((r) => Number(r.cinema_id)));
  } catch (e) {
    if (isMissingTable(e)) return new Set();
    throw e;
  }
}

module.exports = { branchesByCinema, closedCinemas };
