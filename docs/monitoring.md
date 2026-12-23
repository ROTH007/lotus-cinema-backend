# System monitoring

Nothing here contains a secret, a host name or an account. Code: [backend/utils/ops.js](../backend/utils/ops.js), [health.js](../backend/utils/health.js), [routes/ops.js](../backend/routes/ops.js), [utils/kioskState.js](../backend/utils/kioskState.js); screen: Superadmin → System Status.

## Endpoints
| Endpoint | Who | What |
|---|---|---|
| `GET /api/health` | anyone | `{ok, mode}`. The process answers. **Never touches the database**, so it also says "up" when the database is down |
| `GET /api/health/deep` | anyone (rate limited per IP) | `{ok, db, accountSecurity, sweep, version}` and nothing else. 200 when healthy, 503 when not. Tests the database with a 2 second limit |
| `GET /api/ops/summary` | SUPERADMIN (role read from the database) | health detail, process, requests and latency, event loop, connection pool, security events, kiosks, tills |
| `GET /api/ops/tills` | MANAGER (own cinema only), SUPERADMIN (all) | when each till last made a request |
| `POST /api/kiosk/heartbeat` | a kiosk agent (device signature, counter, lock and revoke checks like every kiosk call) | records the contact; answers `{ok, serverTime, status}` |

## What protects the database
The deep check answer is cached for 10 seconds and shared by everyone who asks in that time; callers that arrive together share one check; a query that has not come back is not repeated while it is outstanding (a hung database costs at most one waiting connection); the route is rate limited. The status screen's database parts (security events, kiosks) are cached for 15 seconds, till names are cached, and the whole screen refreshes every 30 seconds only while its tab is visible.

## Process-local figures reset on restart
Request counts, latency, error counts, event-loop delay, hold-sweep state and till activity live in the memory of the server process. They start again from zero when it restarts (a deploy, a crash, or a free host waking the service), and each instance counts for itself. Security events and kiosk states come from the database and are not reset. The response says so (`scope.processLocal`) and so does the screen. Nothing is written to the database; there are no new tables.

## Kiosk states (from `kiosk_devices.last_seen_at`, set by any signed kiosk request)
`LOCKED` (a manager locked it) · `INACTIVE` (not set up, waiting for a branch, revoked) · `UNKNOWN` (agent older than 0.2.0, sends no heartbeat: update it) · `ONLINE` (heard within 3 minutes) · `STALE` (3 to 10 minutes) · `OFFLINE` (more than 10 minutes, or never). Online means the agent on that PC reached the server; it does not say the printer or scanner works.

## Till activity
`ACTIVE` (request in the last 2 minutes) · `IDLE` (2 to 15) · `QUIET` (more). It is the time of the till's last request. A quiet till may be idle, closed or offline: it is not a connectivity measure.

## Not covered
External uptime monitors, error-tracking services and alerting channels are not set up; they are separate decisions (the free hosting plan sleeps when idle and shares monthly hours, so frequent pings cost hours and keep the database awake). `ops/monitoring-drill.js` reproduces the failure simulations on a temporary local database.
