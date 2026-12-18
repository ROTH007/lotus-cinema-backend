const express = require('express');
const { getDb } = require('../db');
const { auth } = require('../config/auth');
const { managerScope } = require('../utils/managerScope');

const { asyncRouter } = require('../utils/asyncHandler');
const router = asyncRouter(express.Router());
// The role and the cinema come from the users table on every request (utils/managerScope.js).
// A branch manager (req.scope.cinemaId set) gets only that cinema's rows; a head manager gets everything.
router.use(auth, managerScope);

// SQL pieces for "only this cinema". Head manager: nothing is added. `st` is showtimes, `h` is halls.
const cinemaOf = (req) => req.scope.cinemaId;
const hallJoin = (req) => (cinemaOf(req) === null ? '' : 'JOIN halls h ON h.hall_id = st.hall_id AND h.cinema_id = ?');
const hallArgs = (req) => (cinemaOf(req) === null ? [] : [cinemaOf(req)]);
const andCinema = (req) => (cinemaOf(req) === null ? '' : ' AND h.cinema_id = ?');
// A booking's cinema, through its showtime and hall (bookings alias b).
const bookingHall = (req) =>
  cinemaOf(req) === null ? '' : 'JOIN showtimes st ON st.showtime_id = b.showtime_id JOIN halls h ON h.hall_id = st.hall_id AND h.cinema_id = ?';

/*
 * NOTE ON COLUMN NAMES
 * The Oracle adapter lower-cases every column name it returns, so the
 * React side always sees `booking_ref`, `title`, `total_price` … .
 * Earlier versions of this file used UPPERCASE aliases (AS TITLE) which
 * worked on SQLite but came back undefined on Oracle — that's what made
 * the Bookings tab render a blank screen.
 */

// GET /api/manager/dashboard
router.get('/dashboard', async (req, res) => {
  const db = getDb();

  const scoped = cinemaOf(req) !== null;
  const args = hallArgs(req);
  const totals = {
    moviesShowing: (
      scoped
        ? await db
            .prepare(
              `SELECT COUNT(DISTINCT m.movie_id) n FROM movies m
               JOIN showtimes st ON st.movie_id = m.movie_id JOIN halls h ON h.hall_id = st.hall_id
               WHERE m.status='NOW_SHOWING' AND h.cinema_id = ?`
            )
            .get(...args)
        : await db.prepare("SELECT COUNT(*) n FROM movies WHERE status='NOW_SHOWING'").get()
    ).n,
    totalBookings: (
      await db
        .prepare(`SELECT COUNT(*) n FROM bookings b ${bookingHall(req)} WHERE b.status='CONFIRMED'`)
        .get(...args)
    ).n,
    // A branch manager sees the customers who booked at their cinema, not everyone who signed up.
    totalCustomers: (
      scoped
        ? await db
            .prepare(`SELECT COUNT(DISTINCT b.user_id) n FROM bookings b ${bookingHall(req)}`)
            .get(...args)
        : await db.prepare("SELECT COUNT(*) n FROM users WHERE role='CUSTOMER'").get()
    ).n,
    totalRevenue: (
      await db
        .prepare(`SELECT COALESCE(SUM(b.total_price),0) s FROM bookings b ${bookingHall(req)} WHERE b.status='CONFIRMED'`)
        .get(...args)
    ).s,
  };

  const byMovie = await db
    .prepare(
      `SELECT m.title,
              COUNT(bs.booking_seat_id) AS seats_sold,
              COALESCE(SUM(ss.price),0) AS revenue
       FROM movies m
       JOIN showtimes st     ON st.movie_id     = m.movie_id
       ${hallJoin(req)}
       JOIN show_seats ss    ON ss.showtime_id  = st.showtime_id
       JOIN booking_seats bs ON bs.show_seat_id = ss.show_seat_id
       JOIN bookings b       ON b.booking_id    = bs.booking_id AND b.status='CONFIRMED'
       GROUP BY m.movie_id, m.title
       ORDER BY revenue DESC`
    )
    .all(...args);

  const byDay = await db
    .prepare(
      `SELECT substr(b.created_at,1,10) AS day,
              COUNT(*) AS bookings,
              SUM(b.total_price) AS revenue
       FROM bookings b ${bookingHall(req)}
       WHERE b.status='CONFIRMED'
       GROUP BY substr(b.created_at,1,10)
       ORDER BY day`
    )
    .all(...args);

  res.json({ totals, byMovie, byDay });
});

// GET /api/manager/customers  — everyone who signed up, with Google name/photo
// (never returns password hashes or the Google id)
router.get('/customers', async (req, res) => {
  // The full customer list is head-manager only; a branch manager reaches customers through /bookings.
  if (cinemaOf(req) !== null) return res.status(403).json({ error: 'Head manager access only.', code: 'HEAD_MANAGER_ONLY' });
  const db = getDb();
  const rows = await db
    .prepare(
      `SELECT u.user_id, u.username, u.email, u.full_name, u.phone, u.role, u.created_at,
              u.picture_url,
              CASE WHEN u.google_id IS NOT NULL THEN 1 ELSE 0 END AS has_google,
              CASE WHEN u.password_hash IS NOT NULL THEN 1 ELSE 0 END AS has_password,
              (SELECT COUNT(*) FROM bookings b WHERE b.user_id = u.user_id) AS bookings
       FROM users u
       ORDER BY u.created_at DESC, u.user_id DESC`
    )
    .all();
  res.json(rows);
});

// GET /api/manager/bookings  (all bookings)
router.get('/bookings', async (req, res) => {
  const db = getDb();
  const rows = await db
    .prepare(
      `SELECT b.booking_id, b.booking_ref, u.username, m.title,
              st.show_date, st.start_time, st.screen_type,
              h.hall_name, h.floor,
              b.subtotal, b.discount, b.total_price, b.status, b.created_at,
              p.method,
              (SELECT COUNT(*) FROM booking_seats bs WHERE bs.booking_id = b.booking_id) AS seats,
              (SELECT COALESCE(SUM(bc.quantity),0) FROM booking_concessions bc
                WHERE bc.booking_id = b.booking_id) AS food_items
       FROM bookings b
       JOIN users u      ON u.user_id      = b.user_id
       JOIN showtimes st ON st.showtime_id = b.showtime_id
       JOIN movies m     ON m.movie_id     = st.movie_id
       JOIN halls h      ON h.hall_id      = st.hall_id
       LEFT JOIN payments p ON p.booking_id = b.booking_id
       WHERE 1 = 1${andCinema(req)}
       ORDER BY b.created_at DESC`
    )
    .all(...hallArgs(req));
  res.json(rows);
});

// GET /api/manager/occupancy  — seats sold per screening
router.get('/occupancy', async (req, res) => {
  const db = getDb();
  const raw = await db
    .prepare(
      `SELECT st.showtime_id, m.title, st.show_date, st.start_time, st.screen_type,
              h.hall_name, h.floor,
              COUNT(ss.show_seat_id) AS total,
              SUM(CASE WHEN ss.status='BOOKED' THEN 1 ELSE 0 END) AS sold,
              COALESCE(SUM(CASE WHEN ss.status='BOOKED' THEN ss.price ELSE 0 END),0) AS revenue
       FROM showtimes st
       JOIN movies m      ON m.movie_id     = st.movie_id
       JOIN halls h       ON h.hall_id      = st.hall_id
       JOIN show_seats ss ON ss.showtime_id = st.showtime_id
       WHERE 1 = 1${andCinema(req)}
       GROUP BY st.showtime_id, m.title, st.show_date, st.start_time,
                st.screen_type, h.hall_name, h.floor
       ORDER BY st.show_date DESC, st.start_time`
    )
    .all(...hallArgs(req));
  const rows = raw.map((r) => ({
    ...r,
    occupancy: r.total ? Math.round((r.sold / r.total) * 100) : 0,
  }));
  res.json(rows);
});

/* ============================================================
 *  REPORTS — seats per room, seat types, screens, food, customers
 * ========================================================== */
router.get('/reports', async (req, res) => {
  const db = getDb();

  const byHall = await db
    .prepare(
      `SELECT h.hall_id, h.hall_name, h.floor, h.hall_type, h.capacity,
              c.name AS cinema,
              COUNT(DISTINCT st.showtime_id) AS showtimes,
              COALESCE(SUM(CASE WHEN ss.status='BOOKED' THEN 1 ELSE 0 END),0) AS seats_sold,
              COUNT(ss.show_seat_id) AS seats_offered,
              COALESCE(SUM(CASE WHEN ss.status='BOOKED' THEN ss.price ELSE 0 END),0) AS revenue
       FROM halls h
       JOIN cinemas c          ON c.cinema_id   = h.cinema_id
       LEFT JOIN showtimes st  ON st.hall_id    = h.hall_id
       LEFT JOIN show_seats ss ON ss.showtime_id = st.showtime_id
       WHERE 1 = 1${andCinema(req)}
       GROUP BY h.hall_id, h.hall_name, h.floor, h.hall_type, h.capacity, c.name
       ORDER BY h.floor, h.hall_name`
    )
    .all(...hallArgs(req));

  const bySeatType = await db
    .prepare(
      `SELECT s.seat_type,
              COUNT(ss.show_seat_id) AS offered,
              SUM(CASE WHEN ss.status='BOOKED' THEN 1 ELSE 0 END) AS sold,
              COALESCE(SUM(CASE WHEN ss.status='BOOKED' THEN ss.price ELSE 0 END),0) AS revenue
       FROM show_seats ss
       JOIN seats s ON s.seat_id = ss.seat_id
       JOIN showtimes st ON st.showtime_id = ss.showtime_id
       ${hallJoin(req)}
       GROUP BY s.seat_type`
    )
    .all(...hallArgs(req));

  const byScreen = await db
    .prepare(
      `SELECT st.screen_type,
              COUNT(DISTINCT st.showtime_id) AS showtimes,
              SUM(CASE WHEN ss.status='BOOKED' THEN 1 ELSE 0 END) AS sold,
              COALESCE(SUM(CASE WHEN ss.status='BOOKED' THEN ss.price ELSE 0 END),0) AS revenue
       FROM showtimes st
       ${hallJoin(req)}
       JOIN show_seats ss ON ss.showtime_id = st.showtime_id
       GROUP BY st.screen_type
       ORDER BY revenue DESC`
    )
    .all(...hallArgs(req));

  // The catalogue is shared; for a branch manager only the sales figures are limited to their cinema.
  // (Their sales count confirmed bookings of that cinema only.)
  const scoped = cinemaOf(req) !== null;
  const food = await db
    .prepare(
      scoped
        ? `SELECT c.item_id, c.name, c.name_km, c.category, c.item_size,
                  c.price, c.available,
                  COALESCE(SUM(CASE WHEN h.cinema_id = ? THEN bc.quantity ELSE 0 END),0) AS units_sold,
                  COALESCE(SUM(CASE WHEN h.cinema_id = ? THEN bc.quantity * bc.unit_price ELSE 0 END),0) AS revenue
           FROM concessions c
           LEFT JOIN booking_concessions bc ON bc.item_id = c.item_id
           LEFT JOIN bookings b ON b.booking_id = bc.booking_id AND b.status='CONFIRMED'
           LEFT JOIN showtimes st ON st.showtime_id = b.showtime_id
           LEFT JOIN halls h ON h.hall_id = st.hall_id
           GROUP BY c.item_id, c.name, c.name_km, c.category, c.item_size, c.price, c.available
           ORDER BY revenue DESC`
        : `SELECT c.item_id, c.name, c.name_km, c.category, c.item_size,
                  c.price, c.available,
                  COALESCE(SUM(bc.quantity),0) AS units_sold,
                  COALESCE(SUM(bc.quantity * bc.unit_price),0) AS revenue
           FROM concessions c
           LEFT JOIN booking_concessions bc ON bc.item_id = c.item_id
           LEFT JOIN bookings b ON b.booking_id = bc.booking_id AND b.status='CONFIRMED'
           GROUP BY c.item_id, c.name, c.name_km, c.category, c.item_size, c.price, c.available
           ORDER BY revenue DESC`
    )
    .all(...(scoped ? [cinemaOf(req), cinemaOf(req)] : []));

  const ticketRev = (
    await db
      .prepare(
        `SELECT COALESCE(SUM(ss.price),0) AS s
         FROM booking_seats bs
         JOIN show_seats ss ON ss.show_seat_id = bs.show_seat_id
         JOIN bookings b    ON b.booking_id    = bs.booking_id AND b.status='CONFIRMED'
         ${bookingHall(req)}`
      )
      .get(...hallArgs(req))
  ).s;

  const foodRev = (
    await db
      .prepare(
        `SELECT COALESCE(SUM(bc.quantity * bc.unit_price),0) AS s
         FROM booking_concessions bc
         JOIN bookings b ON b.booking_id = bc.booking_id AND b.status='CONFIRMED'
         ${bookingHall(req)}`
      )
      .get(...hallArgs(req))
  ).s;

  const topCustomers = await db
    .prepare(
      `SELECT u.username, u.email,
              COUNT(b.booking_id) AS bookings,
              COALESCE(SUM(b.total_price),0) AS spent
       FROM users u
       JOIN bookings b ON b.user_id = u.user_id AND b.status='CONFIRMED'
       ${bookingHall(req)}
       GROUP BY u.user_id, u.username, u.email
       ORDER BY spent DESC`
    )
    .all(...hallArgs(req));

  res.json({
    byHall,
    bySeatType,
    byScreen,
    food,
    split: { ticketRevenue: ticketRev, foodRevenue: foodRev },
    topCustomers,
  });
});

module.exports = router;