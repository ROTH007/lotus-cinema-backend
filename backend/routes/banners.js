// Homepage banner — which movies are featured, and in what order.
//   GET /api/banners        public  -> featured movies, in order
//   PUT /api/banners        manager -> { movieIds: [3, 7, 1] } replaces the list
// If nothing has been chosen, GET falls back to the first Now Showing
// movies so the homepage never shows an empty banner.
const express = require('express');
const { getDb } = require('../db');
const { auth } = require('../config/auth');
const { headManagerOnly } = require('../utils/managerScope');
const { asyncRouter } = require('../utils/asyncHandler');

const router = asyncRouter(express.Router());
const MAX_BANNERS = 10;
const FALLBACK_COUNT = 8;

const toBanner = (m) => ({
  id: m.movie_id,
  title: m.title,
  titleKm: m.title_km,
  poster: m.poster_url,
  banner: m.banner_url,
  status: m.status,
});

router.get('/', async (req, res) => {
  const db = getDb();
  const chosen = await db
    .prepare(
      `SELECT m.movie_id, m.title, m.title_km, m.poster_url, m.banner_url, m.status
       FROM featured_banners fb JOIN movies m ON m.movie_id = fb.movie_id
       WHERE m.status <> 'ARCHIVED'
       ORDER BY fb.sort_order`
    )
    .all();
  if (chosen.length) return res.json({ custom: true, movies: chosen.map(toBanner) });

  const fallback = await db
    .prepare(
      `SELECT movie_id, title, title_km, poster_url, banner_url, status
       FROM movies
       WHERE status = 'NOW_SHOWING' AND (banner_url IS NOT NULL OR poster_url IS NOT NULL)
       ORDER BY movie_id`
    )
    .all();
  res.json({ custom: false, movies: fallback.slice(0, FALLBACK_COUNT).map(toBanner) });
});

router.put('/', auth, ...headManagerOnly, async (req, res) => {
  const ids = req.body?.movieIds;
  if (!Array.isArray(ids) || ids.some((x) => !Number.isInteger(x) || x <= 0))
    return res.status(400).json({ error: 'movieIds must be an array of movie ids' });
  const unique = [...new Set(ids)];
  if (unique.length > MAX_BANNERS)
    return res.status(400).json({ error: `At most ${MAX_BANNERS} banners` });

  const db = getDb();
  for (const id of unique) {
    const m = await db.prepare('SELECT movie_id FROM movies WHERE movie_id = ?').get(id);
    if (!m) return res.status(400).json({ error: `Movie ${id} not found` });
  }
  await db.transaction(async () => {
    await db.prepare('DELETE FROM featured_banners').run();
    for (let i = 0; i < unique.length; i++)
      await db.prepare('INSERT INTO featured_banners (movie_id, sort_order) VALUES (?, ?)').run(unique[i], i + 1);
  })();
  res.json({ ok: true, count: unique.length });
});

module.exports = router;
