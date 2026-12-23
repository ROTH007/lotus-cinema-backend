# Sign-in and browser hardening

## Settings
| Variable | Meaning |
|---|---|
| `CORS_ORIGINS` | Comma-separated exact browser origins allowed to call the API, e.g. `https://app.example.com,https://other.example.com`. Scheme, host and port only: no path, no wildcard (entries that are not exact origins are ignored and logged). **Not set: only `localhost` / `127.0.0.1` on ports 5173–5176 are allowed, so a deployed API with no value refuses every browser origin.** Requests without an `Origin` header (curl, server to server, the kiosk agent) are not affected. |

Set `CORS_ORIGINS` on the host before deploying a build that contains this change, and check the site still loads. CORS only decides what a browser may read. The API authenticates with bearer tokens, so this is hardening, not the access control.

## Sign-in throttle ([backend/utils/loginThrottle.js](../backend/utils/loginThrottle.js))
Only wrong passwords count; a good sign-in is never slowed. Windows are 15 minutes.

| Counter | Limit | Why |
|---|---|---|
| account + IP | 8 | one place guessing at one account |
| account, any IP | 30 | guessing spread over many IPs. An IP that signed in to that account in the last 24 hours is exempt, so an outsider cannot lock the real owner out |
| IP, any account | 100 | one IP trying many accounts. High on purpose: every till in a cinema shares one router address |

A blocked request gets `429` with `Retry-After` and the same message whether or not the account exists. Counters are per server process (see the `shortcut:` note in the file).

## Errors
Wrong password, unknown account and a Google-only account all return the same `401 Wrong email or password`. A missing account costs the same time as a wrong password. A sign-in body that is not two strings is a `400`.

## Security events ([backend/utils/securityLog.js](../backend/utils/securityLog.js))
Each event is one JSON line on stdout (`{"security":"LOGIN_FAILED",...}`) and, for staff accounts and lockouts, a row in the append-only `audit_log` (no migration; if the table is missing the stdout line remains).

| Event | Severity | In `audit_log` |
|---|---|---|
| `LOGIN_OK` | INFO | staff accounts |
| `LOGIN_FAILED` | WARN | staff accounts |
| `LOGIN_THROTTLED` | WARN | no (a blocked request writes nothing, so a flood cannot fill the table) |
| `LOGIN_LOCKED` | ALERT | yes, once when a limit is first reached |
| `GOOGLE_LOGIN_FAILED` | WARN | no |
| `ACCESS_DENIED` (role check refused a signed-in user) | WARN | no |
| `USER_CREATED`, `USER_ROLE_CHANGED` | INFO / WARN | yes |

Never logged: passwords, tokens, or the text typed in the sign-in box (people paste passwords there). A 12-character hash of it identifies repeat attempts.

The server no longer sends `X-Powered-By`.

Account status, session revocation, temporary passwords and the 15-character password rule: see [account-lifecycle.md](account-lifecycle.md). Sign-in throttling and the audit events above apply to those flows too.
