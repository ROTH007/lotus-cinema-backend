# HR portal, HR-1 (employee profiles and branch assignments)

Local only until approved: the migration is written, not run. SQL: `sql/hr_phase1.postgres.sql` and `sql/hr_phase1.rollback.postgres.sql`, both GENERATED from `backend/hr/schema.js` (`node hr/schema.js [--rollback]`; a test fails if the files drift). The SQLite demo creates the tables itself. Postgres needs the SQL run by hand, on an isolated test branch after a snapshot.

## What it is
An employee is an HR record. A sign-in account is optional (`employees.user_id`, unique) and stays in `users`. HR never changes passwords, status, sessions or roles: that stays in the account lifecycle (Superadmin only). Nothing in the system authorizes anyone from the HR tables; a login's scope is still `users.role` + `users.cinema_id`.

- New role `HR`: company-wide (never tied to a cinema), refused by every non-HR route. Created in Manager Access like other staff roles.
- Tables: `employees`, `employee_assignments` (append-only branch history). The employee number is `LC-` + the id padded to 4 digits, not stored.
- The `users_role_check` constraint gains HR and `users_hr_scope_check` keeps HR cinema-free. No column is added to `users`.

## API (`/api/hr`)
`GET meta`, `GET employees` (+ filters), `GET employees/:id`, `POST employees`, `PUT employees/:id`, `POST employees/:id/status | end | assignments | assignments/correct | account-link | account-unlink`, `GET employees/:id/assignments | history`, `GET employees/link-candidates`. Limits: 120 reads and 30 writes a minute per user. Nothing is cached (`no-store`).

| Who | Can |
|---|---|
| SUPERADMIN, HR | everything above; private fields (phone, emergency contact, dates, account details, history) |
| MANAGER (own cinema; head manager: all branches, never head office) | roster only: number, names, position, department, status, current branch, has-account. 404 for anyone else |
| everyone else | refused |

Private fields are removed by the SQL column list, not hidden in the UI. Audit rows hold ids and field names, never phone numbers.

## Rules
- Link: HR may link MANAGER, TICKET_STAFF and POS_STAFF accounts; a SUPERADMIN or HR account needs a Superadmin. Customer and deactivated accounts cannot be linked (also a database trigger). Linking writes only `employees.user_id`.
- An HR officer never changes the record linked to their own account (`SELF_RECORD`).
- Transfer: effective date after the current assignment started, not in the future; the old row ends the day before. Rows are never edited or deleted (database triggers).
- Same-day correction: the CURRENT assignment's branch can be replaced. The wrong row is voided (kept, with who and why), the replacement keeps the same start date, nothing overlaps (database trigger, unique open index). HR: only on the day it was entered; Superadmin: any day.
- End employment is final; a rehire is a new record. An ended employee whose account is still ACTIVE raises a Superadmin item in the bell (derived, clears itself).
- A warning is shown when a linked MANAGER/POS_STAFF account's cinema differs from the employee's current branch. It is not auto-fixed: the sign-in keeps the account's cinema.

## Limits
Hire date cannot change; same-day correction changes the branch only (not the start date); no photos, national ID, salary or documents (V1 scope); attendance, shifts and cards are HR-2 and later.
