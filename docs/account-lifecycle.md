# Staff account lifecycle

A Superadmin can suspend, reactivate and deactivate a staff account, reset its password and end its sessions. Nothing is deleted: sales, bookings, void requests and audit rows stay exactly as they were.

## Account status
`users.status` is `ACTIVE`, `SUSPENDED` or `DEACTIVATED`. Only an ACTIVE account can sign in or call any API.
- **Sessions.** `users.token_version` is stored in every token. Suspend, deactivate, reset and "sign out everywhere" raise it, which ends every session made before. It never goes down (a database trigger refuses), so reactivating never brings an old session back.
- **Every route.** `auth` ([backend/config/auth.js](../backend/config/auth.js)) reads the account on every authenticated request and refuses a missing, suspended or deactivated account, a revoked session and a temporary-password session. The role helpers reuse that one read. `backend/accounts/routeWalk.test.js` walks every route of the app and fails if a new one answers without it.
- **Fail closed.** If the security columns are missing or the database cannot be read, the answer is 503 `ACCOUNT_CHECK_UNAVAILABLE`, never "let it through". Sign-in (password and Google) applies the same rules. Apply the migration before the code that needs it.
- **Oracle.** `sql/account_lifecycle.oracle.sql` adds the same columns (written, not run on Oracle). Status is enforced the same way; the actions themselves answer 501 there, and there is no database-level trigger.

## Passwords
New passwords: 15 to 128 characters, counted as characters, refused (never cut) outside that. New hashes are `bcrypt(base64(sha256(password)))`, because plain bcrypt silently ignores everything after 72 bytes; older hashes still verify. A temporary password (reset, new staff account, reactivating a deactivated account) is shown once, works for 72 hours and only to choose a new password: the session it opens can call `POST /api/auth/change-password` and nothing else.

## What an action needs
| | reason | your own password | typed account name |
|---|---|---|---|
| suspend, sign out everywhere | yes | only for a Superadmin target | no |
| reactivate | yes | yes | only for a deactivated account (and it needs a new temporary password) |
| deactivate, reset password | yes | yes | yes |

Never on yourself; never the last active Superadmin (checked in the transaction, with the rows locked, and by a database trigger); a Superadmin's password is not reset here. Deactivate is refused while the account has open void requests; suspend is not (see below).

## Void requests of a suspended or deactivated cashier
They stay open. Approvers reject a pending one, or revoke or reassign an approved one to an active cashier of the same cinema; approving a request for a cashier who cannot complete it is refused. Approved refunds also expire on their own deadline.

## Database
`sql/account_lifecycle.postgres.sql` (apply) and `sql/account_lifecycle.rollback.postgres.sql` (undo; refuses while any account is not ACTIVE or on a temporary password). The rollback keeps `users.token_version` so a revoked session cannot come back when the migration is applied again, and, because the old code ignores session versions, it also refuses whenever any session was ever revoked unless the operator confirms that `JWT_SECRET` was changed (`SET lotus.jwt_secret_rotated = 'yes'`). The SQLite demo adds the columns at start-up. Verified on SQLite, PGlite and an isolated Neon branch (`backend/accounts/pgPoolCheck.js`, by hand).

## Audit
Each action writes an `audit_log` row in the same transaction (`entity = 'user'`, the reason, from and to status, never a password). `GET /api/users/:id/history` lists them.
