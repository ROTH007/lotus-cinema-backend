const express = require('express');
const { getDb, createShowtime } = require('../db');
const { auth, managerOnly } = require('../config/auth');
const { hasStarted } = require('../utils/showtimeStart');
const { branchesByCinema, closedCinemas, CLOSED_BODY } = require('../utils/showtimeBranch');
const { showStart, parseRuntime } = require('../kiosk/judge');

const { asyncRouter } = require('../utils/asyncHandler');
const router = asyncRouter(express.Router());

// GET /api/showtimes/:id/seats  -> full seat map for a showtime
router.get('/:id/seats', async (req, res) => {
  const db = getDb();
  const showtime = await db
    .prepare(
      `SELECT st.*, m.title, m.title_km, h.hall_name, h.hall_type, h.floor, h.capacity, h.cinema_id,
              c.name AS cinema, ci.city_name AS city
       FROM showtimes st
       JOIN movies m ON m.movie_id = st.movie_id
       JOIN halls h ON h.hall_id = st.hall_id
       JOIN cinemas c ON c.cinema_id = h.cinema_id
       JOIN cities ci ON ci.city_id = c.city_id
       WHERE st.showtime_id = ?`
    )
    .get(req.params.id);
  if (!showtime) return res.status(404).json({ error: 'Showtime not found' });

  const seats = await db
    .prepare(
      `SELECT ss.show_seat_id, ss.status, ss.price,
              s.seat_row, s.seat_col, s.seat_type
       FROM show_seats ss JOIN seats s ON s.seat_id = ss.seat_id
       WHERE ss.showtime_id = ?
       ORDER BY s.seat_row, s.seat_col`
    )
    .all(req.params.id);

  const branch = (await branchesByCinema(db)).get(Number(showtime.cinema_id)) || null;
  res.json({ showtime: { ...showtime, started: hasStarted(showtime), branch }, seats });
});

// GET /api/showtimes/meta/halls  (for manager showtime form)
router.get('/meta/halls', auth, managerOnly, async (req, res) => {
  const db = getDb();
  const rows = await db
    .prepare(
      `SELECT h.hall_id, h.hall_name, h.hall_type, h.floor, h.capacity, h.cinema_id, c.name AS cinema
       FROM halls h JOIN cinemas c ON c.cinema_id = h.cinema_id
       ORDER BY h.floor, c.name, h.hall_name`
    )
    .all();
  res.json(rows);
});

// GET /api/showtimes/by-date/:date   -> movies playing on a given day (YYYY-MM-DD)
// Public: powers the "Now Showing" date strip on the homepage.
router.get('/by-date/:date', async (req, res) => {
  const db = getDb();
  const closed = [...(await closedCinemas(db)).keys()];
  const openHalls = closed.length
    ? `AND st.hall_id NOT IN (SELECT hall_id FROM halls WHERE cinema_id IN (${closed.map(() => '?').join(',')}))`
    : '';
  const rows = await db
    .prepare(
      // Aliases are lower_snake_case on purpose: the Oracle adapter
      // lower-cases every returned column, so mixed-case aliases like
      // "titleKm" would arrive as "titlekm" and silently be undefined.
      // ARCHIVED films are excluded, but COMING_SOON ones still show —
      // if a manager scheduled it, customers should be able to see it.
      `SELECT m.movie_id AS id, m.title, m.title_km, m.poster_url,
              m.rating, m.runtime, m.release_year, m.status,
              COUNT(st.showtime_id) AS show_count,
              MIN(st.base_price) AS from_price
       FROM movies m
       JOIN showtimes st ON st.movie_id = m.movie_id
       WHERE st.show_date = ? AND m.status <> 'ARCHIVED' ${openHalls}
       GROUP BY m.movie_id, m.title, m.title_km, m.poster_url, m.rating,
                m.runtime, m.release_year, m.status
       ORDER BY m.title`
    )
    .all(req.params.date, ...closed);

  res.json(
    rows.map((r) => ({
      id: r.id,
      title: r.title,
      titleKm: r.title_km,
      poster: r.poster_url,
      rating: r.rating,
      runtime: r.runtime,
      releaseYear: r.release_year,
      status: r.status,
      showCount: r.show_count,
      fromPrice: r.from_price,
    }))
  );
});

// GET /api/showtimes/calendar/:from/:to  -> showtimes grouped for the manager calendar
router.get('/calendar/:from/:to', auth, managerOnly, async (req, res) => {
  const db = getDb();
  const rows = await db
    .prepare(
      `SELECT st.showtime_id, st.show_date, st.start_time, st.base_price, st.screen_type,
              m.movie_id, m.title, m.status,
              h.hall_id, h.hall_name, h.floor, h.capacity,
              (SELECT COUNT(*) FROM show_seats ss
                WHERE ss.showtime_id = st.showtime_id AND ss.status='BOOKED') AS sold
       FROM showtimes st
       JOIN movies m ON m.movie_id = st.movie_id
       JOIN halls  h ON h.hall_id  = st.hall_id
       WHERE st.show_date >= ? AND st.show_date <= ?
       ORDER BY st.show_date, st.start_time`
    )
    .all(req.params.from, req.params.to);
  res.json(rows);
});

// GET /api/showtimes  -> all showtimes (manager list, newest first)
router.get('/', auth, managerOnly, async (req, res) => {
  const db = getDb();
  const rows = await db
    .prepare(
      `SELECT st.showtime_id, st.show_date, st.start_time, st.base_price, st.screen_type,
              m.title, m.movie_id,
              h.hall_name, h.floor, h.capacity,
              c.name AS cinema,
              (SELECT COUNT(*) FROM show_seats ss
                WHERE ss.showtime_id = st.showtime_id AND ss.status = 'BOOKED') AS sold
       FROM showtimes st
       JOIN movies m ON m.movie_id = st.movie_id
       JOIN halls h ON h.hall_id = st.hall_id
       JOIN cinemas c ON c.cinema_id = h.cinema_id
       ORDER BY st.show_date DESC, st.start_time`
    )
    .all();
  res.json(rows);
});

// DELETE /api/showtimes/:id  -> remove a showtime (only if nothing sold)
router.delete('/:id', auth, managerOnly, async (req, res) => {
  const db = getDb();
  const sold = await db
    .prepare(
      `SELECT COUNT(*) AS n FROM show_seats
       WHERE showtime_id = ? AND status = 'BOOKED'`
    )
    .get(req.params.id);
  if (sold.n > 0)
    return res
      .status(409)
      .json({ error: `Cannot delete — ${sold.n} seat(s) already booked. Cancel those bookings first.` });

  await db.prepare('DELETE FROM show_seats WHERE showtime_id = ?').run(req.params.id);
  await db.prepare('DELETE FROM showtimes WHERE showtime_id = ?').run(req.params.id);
  res.json({ ok: true });
});

const CLEANING_MIN = 15;
const OVERLAP = { error: 'ម៉ោងនេះជាន់គ្នាជាមួយការបញ្ចាំងផ្សេងក្នុងសាលាដដែល', code: 'SHOWTIME_OVERLAP' };
const IN_PAST = { error: 'មិនអាចកំណត់ការបញ្ចាំងក្នុងពេលកន្លងមកបានទេ', code: 'SHOWTIME_IN_PAST' };
const BAD_TIME = { error: 'date must be YYYY-MM-DD and time HH:MM' };

// Does the hall have a show on this date whose time (runtime + cleaning) crosses the new one?
// An unreadable runtime counts as long (parseRuntime's fallback).
// shortcut: same show_date only, and two requests at the very same moment can both pass;
// covering past-midnight shows or that race needs an end time and a database constraint.
async function overlaps(db, movieId, hallId, date, start, exceptId = 0) {
  const end = (from, runtime) => from + (parseRuntime(runtime).minutes + CLEANING_MIN) * 60_000;
  const movie = await db.prepare('SELECT runtime FROM movies WHERE movie_id = ?').get(movieId);
  const newEnd = end(start, movie?.runtime);
  const others = await db
    .prepare(
      `SELECT st.start_time, m.runtime FROM showtimes st JOIN movies m ON m.movie_id = st.movie_id
       WHERE st.hall_id = ? AND st.show_date = ? AND st.showtime_id <> ?`
    )
    .all(hallId, date, exceptId);
  return others.some((o) => {
    const other = showStart(String(date), String(o.start_time));
    return other !== null && start < end(other, o.runtime) && other < newEnd;
  });
}

// PUT /api/showtimes/:id  -> edit time / price / screen type (not the hall)
// Only a move (new date or time) is checked, so the price or format of any show can still be fixed.
// A show that has started, or that anyone holds a booking for, cannot be moved at all.
router.put('/:id', auth, managerOnly, async (req, res) => {
  const { date, time, basePrice, screenType } = req.body || {};
  const db = getDb();
  const id = req.params.id;
  const old = await db.prepare('SELECT movie_id, hall_id, show_date, start_time FROM showtimes WHERE showtime_id = ?').get(id);
  const closed = old && (await closedReply(db, old.hall_id));
  if (closed) return res.status(409).json(closed);
  if (old && (String(date) !== String(old.show_date) || String(time) !== String(old.start_time))) {
    // Any status but these two counts as a booking: an unpaid hold (PENDING) still has a customer.
    const booked = await db
      .prepare("SELECT COUNT(*) AS n FROM bookings WHERE showtime_id = ? AND COALESCE(status, '') NOT IN ('CANCELLED', 'EXPIRED')")
      .get(id);
    if (Number(booked.n) > 0)
      return res.status(409).json({ error: 'មិនអាចប្ដូរម៉ោងការបញ្ចាំងដែលមានអ្នកកក់រួចហើយបានទេ', code: 'SHOWTIME_HAS_BOOKINGS' });
    if (hasStarted(old)) return res.status(400).json(IN_PAST);
    const start = showStart(String(date), String(time));
    if (start === null) return res.status(400).json(BAD_TIME);
    if (start <= Date.now()) return res.status(400).json(IN_PAST);
    if (await overlaps(db, old.movie_id, old.hall_id, date, start, id)) return res.status(409).json(OVERLAP);
  }
  await db
    .prepare(
      `UPDATE showtimes SET show_date = ?, start_time = ?, base_price = ?, screen_type = ?
       WHERE showtime_id = ?`
    )
    .run(date, time, Number(basePrice) || 6, screenType || '2D', req.params.id);
  res.json({ ok: true });
});

const WRONG_HALL = 'សាលនេះមិនមែនជារបស់សាខាដែលបានជ្រើសរើសទេ។';

// True when the client named a branch or a cinema and the hall is not in it.
async function hallOutside(db, hallId, branchId, cinemaId) {
  if (branchId === undefined && cinemaId === undefined) return false;
  const hall = await db.prepare('SELECT cinema_id FROM halls WHERE hall_id = ?').get(hallId);
  if (!hall) return true;
  if (cinemaId !== undefined && Number(hall.cinema_id) !== Number(cinemaId)) return true;
  if (branchId === undefined) return false;
  const branch = await db.prepare('SELECT cinema_id FROM branches WHERE branch_id = ? AND is_active = 1').get(Number(branchId) || 0);
  return !branch || Number(hall.cinema_id) !== Number(branch.cinema_id);
}

// 409 when the hall's cinema has no open branch (inactive or temporarily closed).
async function closedReply(db, hallId) {
  const hall = await db.prepare('SELECT cinema_id FROM halls WHERE hall_id = ?').get(hallId);
  const code = hall && (await closedCinemas(db)).get(Number(hall.cinema_id));
  return code ? CLOSED_BODY[code] : null;
}

// POST /api/showtimes  (manager creates a showtime + seat map)
router.post('/', auth, managerOnly, async (req, res) => {
  const { movieId, hallId, date, time, basePrice, screenType, branchId, cinemaId } = req.body || {};
  if (!movieId || !hallId || !date || !time)
    return res.status(400).json({ error: 'movieId, hallId, date and time are required' });
  if (await hallOutside(getDb(), hallId, branchId, cinemaId))
    return res.status(400).json({ error: WRONG_HALL });
  const closed = await closedReply(getDb(), hallId);
  if (closed) return res.status(409).json(closed);
  const start = showStart(String(date), String(time));
  if (start === null) return res.status(400).json(BAD_TIME);
  if (start <= Date.now()) return res.status(400).json(IN_PAST);
  if (await overlaps(getDb(), movieId, hallId, date, start)) return res.status(409).json(OVERLAP);
  const id = await createShowtime(movieId, hallId, date, time, Number(basePrice) || 6, screenType || '2D');
  res.json({ showtimeId: id });
});

module.exports = router;