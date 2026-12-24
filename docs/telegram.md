# Telegram (Phase 3E.7)

Send-only messages to ONE private admin chat. No inbound webhook, no commands, no database table, no migration.

## Setup (server environment only)

| Variable | Meaning |
|---|---|
| `TELEGRAM_BOT_TOKEN` | the bot token. Hosting settings only; never in git, logs, answers or the database |
| `TELEGRAM_ADMIN_CHAT_ID` | the one authorized recipient (private chat or private group id) |
| `TELEGRAM_ENV_LABEL` | `TEST` by default (empty also means TEST). Every message starts with `[TEST]`. Only `PRODUCTION` or `LIVE` removes the label |

Without a valid token and chat id the feature is off: no outbound call, no error, the Superadmin screen says "Not set up".

## What it does

- `GET /api/telegram/status`: configured or not, recipient count (1), environment label, last send. Never the token or the chat id.
- `POST /api/telegram/test`: sends a test message.
- `POST /api/telegram/report`: sends today's POS report (same `buildReport` / `openItems` as the Daily close), labelled with the time it was made. POS only; online bookings are not included or added.
- Alerts, sent by the server (once per event key, the same keys as the in-app bell): a void request waiting, a branch closure request waiting, and system warnings at warning or critical level.
- All three routes are SUPERADMIN only (role read from the database), manual sends are limited to 3 a minute per person and one at a time (a second one while one runs is refused with `SEND_IN_PROGRESS`). The recipient and the text never come from the request.

## Safety

- Messages hold counts, branch names and status only: no customer, receipt number, reason, note or per-sale amount.
- A Telegram failure never affects a sale, refund, approval or screen: sends run after the answer, with a 3 s timeout, and never throw. A manual send that fails answers `SEND_FAILED` with no detail.
- The token is part of Telegram's URL: the URL and the error object are never logged. A failed send logs only the kind and an HTTP status or `timeout` / `network`.
- Only `https://api.telegram.org` is used (a local `http://127.0.0.1` stub is accepted for tests; any other base is ignored).

## Limits (process-local)

- Which alerts were already sent is kept in the server's memory (24 h per key). After a restart (a sleeping free Render instance restarts) an item that is still open can be sent once more.
- At most 30 alerts an hour (the rest are dropped and counted); messages go out one at a time, at least 1.1 s apart, at most 20 waiting.
- System-warning alerts are only evaluated while the server is awake and someone has the bell or the Live screen open. There is no scheduler: no automatic daily report.
- Khmer lines are unreviewed.
