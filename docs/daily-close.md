# Daily close report, Level 1 (Phase 3E.5): read-only

`GET /api/pos/reports/daily-close?date=YYYY-MM-DD[&cinemaId]` (MANAGER, SUPERADMIN; cashiers, ticket staff, customers refused). Reads only: no write, no table,
no lock. It is the existing POS report (`pos/report.js`) for one day, plus per-cinema rows and what is outstanding now.

- **Dates:** Asia/Phnom_Penh (UTC+7). `date` defaults to today there; a malformed or future date is a 400. `sale_day` is the day checkout started; `void_day` is the day the cash
  actually went back, so a refund of an earlier day's sale counts on the refund day (a day's net can be below zero). Sales and refunds are not edited in normal use (the database blocks edits to them), so a past day's figures are not expected to change; that is not a financial guarantee, and the day is not locked.
- **Not locked:** `financiallyLocked` is always `false`. No day is closed, locked or posted by this report; there is no such step yet.
- **Scope:** a branch manager is pinned to their cinema (another `cinemaId` is 403, no `byCinema`); a head manager and the Superadmin see all with `byCinema`
  (every cinema listed, zeros included; the rows add up to the totals), or one cinema with `cinemaId`.
- **`openItems`:** void requests waiting and approved refunds whose cash has not gone back, read at `asOf` (now), for the same scope. They belong to that moment, not to the
  requested day, are in no total, and count on the day the cash is refunded.
- POS cash sales only; online ticket bookings are not included. No polling: the screen asks when opened or when the day changes.
- Limit: a sale whose checkout started just before midnight is dated by the second it started.
