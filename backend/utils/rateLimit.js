/*
 * Tiny in-memory rate limiter (no dependency).
 * rateLimit({ max: 10, windowMs: 60000 }) -> Express middleware.
 * Fixed window per client IP; over the limit -> 429 with Retry-After.
 * countStatus: count only the requests answered with that status (e.g. 401 = failed logins).
 *
 * Limits are per server process and reset on restart. The key is req.ip,
 * which (with app.set("trust proxy", 1) in server.js) is the real client
 * IP from X-Forwarded-For, not the proxy address. Never read the header directly.
 */
// key(req): what one "client" is. Default is the IP; the POS uses the signed-in user, so tills behind one shop router do not share a limit.
function rateLimit({ max = 10, windowMs = 60 * 1000, message = 'Too many requests. Please wait a minute and try again.', countStatus, key } = {}) {
  const hits = new Map(); // ip -> { count, start }

  // drop old windows now and then so the map can't grow forever
  const sweep = setInterval(() => {
    const now = Date.now();
    for (const [ip, h] of hits) if (now - h.start >= windowMs) hits.delete(ip);
  }, windowMs);
  sweep.unref();

  return function rateLimitMiddleware(req, res, next) {
    const ip = (key && key(req)) || req.ip || req.socket?.remoteAddress || 'unknown';
    const now = Date.now();
    let h = hits.get(ip);
    if (!h || now - h.start >= windowMs) {
      h = { count: 0, start: now };
      hits.set(ip, h);
    }
    h.count += 1;
    if (h.count > max) {
      res.set('Retry-After', String(Math.ceil((h.start + windowMs - now) / 1000)));
      return res.status(429).json({ error: message });
    }
    if (countStatus) res.on('finish', () => { if (res.statusCode !== countStatus) h.count -= 1; });
    next();
  };
}

module.exports = { rateLimit };
