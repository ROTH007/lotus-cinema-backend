// Browser-facing hardening for server.js: no framework banner, and CORS limited to exact origins.
//
// CORS_ORIGINS = comma-separated exact origins, e.g. https://app.example.com,https://other.example.com
// (scheme + host + port, no path, no wildcard). Not set, or nothing valid in it: only the local dev servers are allowed.
// A request with no Origin header (curl, server-to-server, the kiosk agent) is not a browser cross-site call and is not affected.
// CORS only decides what a browser may read; the API uses bearer tokens, so this is hardening, not the access control.
const cors = require('cors');

const DEV_ORIGINS = [5173, 5174, 5175, 5176].flatMap((p) => [`http://localhost:${p}`, `http://127.0.0.1:${p}`]);

function allowedOrigins(env = process.env) {
  const asked = (env.CORS_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean);
  const valid = asked.filter((s) => {
    try { return new URL(s).origin === s && s !== 'null'; } catch { return false; }
  });
  if (valid.length !== asked.length) console.error('CORS_ORIGINS: ignored entries that are not exact origins (scheme://host[:port], no path or wildcard).');
  return valid.length ? valid : DEV_ORIGINS;
}

function applySecurity(app, env = process.env) {
  app.disable('x-powered-by');
  const allowed = new Set(allowedOrigins(env));
  app.use(cors({ origin: (origin, cb) => cb(null, allowed.has(origin)) }));
}

module.exports = { applySecurity, allowedOrigins };
