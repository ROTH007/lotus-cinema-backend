# In-app notifications (Phase 3E.4)

`GET /api/notifications` (POS_STAFF, MANAGER, SUPERADMIN; everyone else 403, no token 401). Nothing is stored: the list is derived on each
miss from rows that already exist, and a signed-in browser keeps its own read marks (`localStorage`, per user id and per event `key`).

| Who | Needs action | Information (last 7 days) |
|---|---|---|
| Superadmin | closure requests waiting; void requests waiting (not their own); system warnings | |
| Manager | void requests waiting in their cinema (head manager: all), not their own | the decision on their closure request, for a branch still in their scope |
| Cashier | an approved refund they hold now (the requester, or whoever it was reassigned to) | their request rejected, revoked, expired, withdrawn; "handed to another cashier" |

System warnings (Superadmin only, from the cached monitoring figures, no extra queries): database down, health degraded, security burst
(the existing per-hour thresholds), kiosks offline, kiosks on an agent older than 0.2.0, server just restarted.

- Role, cinema and account status are read from the database on every request. The 15 s cache is keyed by user + role + cinema, so a demotion,
  a move to another branch or a suspension is never answered from the old cache. At most 3 queries on a miss; 30 requests a minute per user.
- The answer has ids, receipt numbers, branch names and codes only: no reason, note, amount, e-mail or customer data.
- A source whose table is missing (not migrated) is skipped and named in `unavailable`; the request still answers.
- Each event has a stable `key` (`void-pending:12`, `void-refund:12:<assignedAt>`, `closure-pending:3`, `sys:KIOSK_OFFLINE:4,7`). A reassignment or a new
  offline kiosk is a new key, so it is unread again.
- The screen asks once a minute, only while the tab is visible, online and used in the last 10 minutes; it backs off after failures and stops on 401/403.
- Limits: read state is per browser, not per device; up to 20 items per source; a pending request that nobody decides stays listed until someone does.
