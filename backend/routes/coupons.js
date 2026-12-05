// Coupons.
//   POST /api/coupons/check  public  { code } -> { valid, pct, reason }
//     valid:true  -> { valid: true, code, pct }
//     valid:false -> { valid: false, code, pct: 0, reason }   (unknown, inactive,
//                    not started yet, or expired — dates are Cambodia days)
//     Rate limit: 10 requests per minute per IP -> 429.
// Manager CRUD for coupons comes in a later phase.
const express = require('express');
const { getDb } = require('../db');
const { asyncRouter } = require('../utils/asyncHandler');
const { checkCoupon } = require('../utils/pricing');
const { rateLimit } = require('../utils/rateLimit');

const router = asyncRouter(express.Router());

router.post('/check', rateLimit({ max: 10, windowMs: 60 * 1000 }), async (req, res) => {
  const r = await checkCoupon(getDb(), req.body?.code);
  if (r.valid) return res.json({ valid: true, code: r.code, pct: r.pct });
  res.json({ valid: false, code: r.code, pct: 0, reason: r.reason });
});

module.exports = router;
