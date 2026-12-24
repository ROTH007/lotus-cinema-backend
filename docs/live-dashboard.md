# Live dashboard (Phase 3E.6): read-only

`GET /api/dashboard/live` (MANAGER: own cinema, a head manager all; SUPERADMIN: all; everyone else refused). Derived from existing tables and helpers: no table,
no migration, nothing stored, no change to any booking, payment, POS or approval logic.

| Part | Source (reused) | Notes |
|---|---|---|
| `pos` | `buildReport` for today (same as the Daily close), `openItems` | gross, completed refunds, net, sales count; waiting void requests |
| `online` | `bookings` + `payments` | revenue = `CONFIRMED` bookings with a `PAID` payment, created inside today's Phnom Penh window (UTC text bounds); `PENDING` bookings are shown apart as "waiting for payment" and are not revenue |
| `screenings` | showtimes, halls, movies, show_seats | today's `show_date`; UPCOMING / STARTED / ENDED from the Phnom Penh clock and `movies.runtime` (unreadable runtime: never "ended"); seats `BOOKED` / total |
| `branches` | `branchesByCinema` | status, plus each branch's own POS net and online paid figure side by side |
| `operations` | `/api/ops` cached parts (`liveParts`), `openItems`, closure requests | kiosk states, tills active/idle/quiet (process-local), requests waiting |
| `system` | `systemWarnings` | Superadmin only: ok / attention / critical |

- **POS money and online money are never added together** (different systems; a customer who pays online is not a till sale). There is no combined figure.
- A part that cannot be read, or hangs past 4 s, is `null` and named in `unavailable`; the screen shows "not available", never 0. An empty but readable day is a real zero.
- Role and cinema come from the database on every request. The 15 s cache is keyed by role + cinema (never by a different cinema), rate limit 30/min per user.
- The screen refreshes once a minute only while the tab is visible, online and used in the last 10 minutes (`useVisiblePoll`, shared with the notification bell), and says when data is old or a refresh failed.
- Limits: a paid online booking is dated by when it was created (the payment confirmation time is not stored); `BOOKED` is the only sold seat state counted, as in the existing occupancy report; about 20 grouped queries on a cache miss (the POS report helper runs about ten).
