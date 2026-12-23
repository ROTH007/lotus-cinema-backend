# Lotus Cinema Smart Ticket Kiosk: Phase 2, Stage 1 plan

> **Historical document (note added 2026-12-23).** This is the original Stage 1 plan. The kiosk was built in later stages (device enrolment, cinema binding, staff unlock, manager lock; see the git history of `backend/kiosk/` and `kiosk-agent/`). The status line below describes the plan at the time it was written and is no longer the current state.

**Status: PENDING REVIEW. PLAN ONLY. Stage 2 is NOT approved. Nothing is implemented, no migration is created or applied, nothing is Approved or Delivered.**
Last updated: 2026-12-07 (owner decisions applied; `JWT_SECRET` required in every environment; the FINAL strict no-refund policy in §0A applied across the document; decisions renumbered Q1–Q8; the plan has 6 new tables; final edits: the cancel guard decides from local data only and makes no Bakong call; a payment arriving after a cancel or expiry is a third `REVIEW_REQUIRED` trigger; an `audit_log` record never clears `REVIEW_REQUIRED` and there is no clearing API; new section on the cancellation-vs-payment race; duplicate-payment detection and Bakong verification for the cancel guard stay open).
Written for: the project owner and the engineers who will implement later stages.

Stage 1 rules honoured: no `.env` opened, no Neon connection, no SQL run, no snapshot, no change to `bookings.js`, `bookingHolds.js` or `bakong*.js`.

## Contents
- [Decisions (Q1–Q8, all RESOLVED 2026-12-07)](#decisions)
- [0A. Business rule: strict no-refund policy](#0a-business-rule-strict-no-refund-policy)
- [0. What exists today](#0-what-exists-today-read-only-inspection)
- [1. Kiosk Agent Service (includes a proposed kiosk UI change)](#1-kiosk-agent-service-architecture-and-local-dev-setup)
- [2. Secure device enrollment (Ed25519) and security notes](#2-secure-device-enrollment-ed25519)
- [3. Local API contracts](#3-local-api-contracts-with-mock-responses)
- [4. Booking verification integration boundaries and eligibility](#4-booking-verification-integration-boundaries)
- [Proposed change (NOT approved, NOT implemented): customer cancellation guard in bookings.js](#proposed-change-not-approved-not-implemented-customer-cancellation-guard-in-bookingsjs)
- [Race condition: cancellation vs payment callback](#race-condition-cancellation-vs-payment-callback)
- [5. Token lifecycle](#5-token-lifecycle)
- [6. Print state machine and failure handling](#6-print-state-machine-and-failure-handling)
- [7. Role plan and JWT_SECRET](#7-role-plan-and-jwt_secret)
- [8. Schema and migration plan (6 tables)](#8-schema-and-migration-plan-plan-only-pending-review-not-applied)
- [9. Stage 1 test plan](#9-stage-1-test-plan-no-database-writes)
- [10. Pre-deploy checklist, approvals and remaining points](#10-pre-deploy-checklist-approvals-and-remaining-points)

---

## Decisions

**សង្ខេបជាភាសាខ្មែរ (Khmer summary):**
ការសម្រេចចិត្ត Q1–Q8 ត្រូវបានអនុវត្តលើឯកសារនេះ ហើយស្ថានភាពនៅតែជា "PENDING REVIEW" (Stage 2 មិនទាន់ត្រូវបានអនុម័ត)។ (1) មានតែ MANAGER ទេដែលបង្កើតគណនី TICKET_STAFF បាន ហើយគ្មានតួនាទីផ្សេងទៀតអាចបង្កើតបានទេ។ (2) Kiosk Agent ជាសេវាក្នុងម៉ាស៊ីន kiosk នីមួយៗ ទុក Ed25519 private key ក្នុង OS secure storage ហើយ browser ទទួលបានតែ session token អាយុខ្លី។ (3) ច្រានចោលការកក់ដែលមានតម្លៃ $0, មិនមែនបង់តាម Bakong KHQR, Bakong បិទ ឬមិនអាចផ្ទៀងផ្ទាត់បាន ហើយបរាជ័យដោយបិទ (fail closed) ជាមួយ 503 ពេល Bakong មិនអាចទាក់ទងបាន/ផ្ទៀងផ្ទាត់មិនបាន ហើយគ្មានផ្លូវលើកលែង។ (4) ការកក់ដែលមានស្ថានភាព PAID ឬ CONFIRMED មិនអាចលុបចោលបានទេ (រួមទាំង Manager ដែរ) ហើយប្រសិនបើមិនអាចផ្ទៀងផ្ទាត់ស្ថានភាពបង់ប្រាក់ ត្រូវរារាំងដោយ fail closed។ ការកក់ $0 ពិតប្រាកដដែលគ្មានប្រតិបត្តិការទូទាត់ (ត្រួតពិនិត្យមុនគេ) អាចលុបចោលបាន ហើយ hold ដែលមិនទាន់បង់ (PENDING) អាចលុបចោលបាន តែនៅពេលទិន្នន័យ local ក្នុងប្រព័ន្ធបង្ហាញថាគ្មានកំណត់ត្រាទូទាត់ប៉ុណ្ណោះ (ប្រសិនបើទិន្នន័យ local ខ្វះ ឬមិនច្បាស់ ត្រូវរារាំង) ហើយ route លុបចោលរបស់អតិថិជនមិនហៅ Bakong ទេ។ នេះគឺជាការលុបចោល hold ដែលមិនទាន់បង់ មិនមែនជាការសងប្រាក់ទេ។ ការផ្ទៀងផ្ទាត់ Bakong សម្រាប់ចំណុចនេះត្រូវពិនិត្យដាច់ដោយឡែកមុនអនុវត្ត។ ការការពារនេះគ្រាន់តែជាសំណើ (មិនទាន់អនុម័ត មិនទាន់អនុវត្ត)។ (5) ការចេញ QR ថ្មីធ្វើឱ្យ token ចាស់អស់ប្រសិទ្ធភាពភ្លាមៗ ហើយរក្សាទុកតែ HMAC-SHA256 hash។ (6) Runtime ខ្វះ ឬ fallback ត្រូវបានរាយការណ៍ក្នុងបញ្ជី console ហើយកត់ `fallback_used = true` (គ្មាន email/push)។ (7) ការផ្ទៀងផ្ទាត់ឧបករណ៍ប្រើ Ed25519 keypair។ (8) Backend ត្រូវការ JWT_SECRET ក្នុងគ្រប់បរិស្ថាន (រួមទាំង development) ហើយ process ត្រូវ exit ប្រសិនបើគ្មាន។ ម្ចាស់កំណត់វានៅក្នុង local configuration ផ្ទាល់ខ្លួន ហើយផ្ទៀងផ្ទាត់តែឈ្មោះ variable ក្នុង Render ដោយដៃ។ (9) គោលនយោបាយគ្មានការសងប្រាក់ចុងក្រោយ (§0A): ការបង់ប្រាក់ដែលជោគជ័យមិនអាចសងវិញបានក្នុងគ្រប់កាលៈទេសៈ។ ការបង់ពីរដង ឬការគិតថ្លៃខុសត្រូវដាក់ជា REVIEW_REQUIRED ហើយរារាំងការព្រីន។ ម្ចាស់អាជីវកម្មដោះស្រាយករណីនៅខាងក្រៅប្រព័ន្ធ ហើយអាចកត់ត្រាលទ្ធផលដោយដៃជា 1 ជួរក្នុង audit_log (អ្នកណា ពេលវេលា UTC booking_id លទ្ធផល និងមូលហេតុយ៉ាងតិច 10 តួអក្សរ) ប៉ុន្តែការកត់ត្រានេះគ្រាន់តែជាកំណត់ត្រាសវនកម្ម មិនលុប REVIEW_REQUIRED ហើយមិនអនុញ្ញាតឱ្យព្រីនទេ ការកក់នៅតែត្រូវបានរារាំង។ គ្មាន API សម្រាប់ clear ទេ ហើយគ្មានយន្តការ clear ស្វ័យប្រវត្តិទេ។ ត្រីគ័រទី 3 នៃ REVIEW_REQUIRED គឺការបង់ប្រាក់ដែលមកដល់បន្ទាប់ពីការកក់ត្រូវបានលុបចោល ឬផុតកំណត់ (មានផ្នែក race condition ថ្មី)។ ហើយការរកឃើញការបង់ពីរដងមិនទាន់ត្រូវបានផ្ទៀងផ្ទាត់ (ត្រូវពិនិត្យជាមួយឯកសារ Bakong API មុនអនុវត្ត)។ បើរោងកុនលុបចោលការបញ្ចាំង ក៏គ្មានការសងប្រាក់ ឬ credit ដោយស្វ័យប្រវត្តិដែរ។ គ្មាន Manager បុគ្គលិក ឬតួនាទីណាអនុម័ត ឬរំលងបានទេ ហើយប្រព័ន្ធគ្មានដំណើរការអនុម័តការសងប្រាក់ទេ។ តារាងថ្មីមាន 6។ (10) ច្បាប់ kiosk: kiosk (ទាំង UI និង agent) មិនត្រូវផ្តួចផ្តើម សន្យា បង្ហាញ ឬលើកឡើងអំពីការសងប្រាក់ឡើយ។ ប៊ូតុង "Cancel" នៅ Phase 1 ត្រូវប្តូរទៅជា "Back" (សំណើ kiosk UI មិនទាន់អនុម័ត មិនទាន់អនុវត្ត)។

| # | Question | Decision (RESOLVED 2026-12-07) | Where applied |
|---|---|---|---|
| Q1 | Who creates `TICKET_STAFF`? | **Only role `MANAGER`** can create `TICKET_STAFF` accounts. No other role can create staff accounts, and no new admin-type role is introduced. | §7 |
| Q2 | Agent on the kiosk? | The **Kiosk Agent Service runs as a separate local service on each kiosk device**. It holds the Ed25519 device private key in OS secure storage. The browser UI never holds device secrets and only receives short-lived session tokens. | §1, §2 |
| Q3 | Which bookings are kiosk-eligible? | **Rejected:** total $0; payment method not Bakong KHQR; Bakong disabled; Bakong unavailable; Bakong result cannot be verified. Fail closed, **503** when Bakong is unreachable or the result cannot be verified. **No exception path in this stage.** A booking flagged `REVIEW_REQUIRED` (§0A item 4) is also not eligible; it stays blocked, and nothing in the system clears the flag (§6). | §3, §4, §6 |
| Q4 | Can a customer or Manager cancel a booking? | **A booking with PAID or CONFIRMED status cannot be cancelled** (not by the customer, not by a Manager). If the payment status cannot be verified, cancellation is blocked (fail closed). **Cancellable:** a genuine $0 booking with no payment transaction (this check runs first), and an unpaid PENDING hold only when **local data** shows no payment record for it (blocked, fail closed, if local data is missing or unclear; the customer cancel route makes **no Bakong call**; this cancels an unpaid hold and is not a refund). Described as a **proposed change only (NOT approved, NOT implemented)**, error code `CANCEL_BLOCKED_PAID`. `bookings.js` is not touched until the owner explicitly approves that implementation. | §0A, Proposed-change section |
| Q5 | Token rotation / re-viewing QR | Issuing a new QR token **immediately invalidates the previous token**; the customer is told the previous QR stops working. Only the **HMAC-SHA256 hash** is stored (pepper from the env variable named `KIOSK_TOKEN_PEPPER`; name only, never its value). No re-displayable (derived) token option. | §5 |
| Q6 | Missing/fallback movie runtime | Reported in a **Manager console list** in this stage. Each fallback use records **`fallback_used = true`** on the ticket record. A fallback is **not** treated as a confirmed runtime. Email/push alerts are **out of scope** for Stage 1. | §5, §8 |
| Q7 | Device authentication | **Ed25519 keypairs.** One-time setup code, device public key registered, private key never leaves the device, revocation supported. | §2 |
| Q8 | `JWT_SECRET` | The backend **requires `JWT_SECRET` in every environment, development included**; startup exits with a clear error if it is missing (this covers production). The owner sets it locally in their own local configuration. The default fallback secret is removed from the plan, and no substitute secret of any kind exists. Pre-deploy item: owner verifies manually in the Render dashboard that the variable **name** exists. Nobody queries Render for values. | §7, §10 |

---

## 0A. Business rule: strict no-refund policy

STRICT NO-REFUND POLICY — FINAL
1. Once a customer has successfully paid for a ticket, the payment is non-refundable under all circumstances.
2. Paid bookings with PAID or CONFIRMED status must not be cancelled. If payment status cannot be verified, fail closed and block cancellation. An unpaid PENDING hold may be cancelled only when local data shows no payment record for the booking; if local data is missing or unclear, fail closed and block. That is the cancellation of an unpaid hold, not a refund.
3. A genuine $0 booking with no payment transaction may be cancelled.
4. Double payments or incorrect charges must be flagged as REVIEW_REQUIRED. Block ticket printing until the case is reviewed by the business owner outside the system. Do not implement a refund workflow.
5. If the cinema cancels a showtime, the customer still receives no refund or automatic credit under this policy. Do not introduce an automatic replacement or compensation workflow.
6. No Manager, staff member or any other role can approve or override a refund. The system has no refund approval workflow.
7. The kiosk never initiates, promises, displays or suggests a refund.

Applied in: §1 (kiosk wording and button), §3 (API), §4 (eligibility), the proposed cancellation guard, the race-condition section, §6 (print states), §7 (roles), §8 (schema) and §9 (tests).

Note on item 4 in this plan: the business owner's review happens outside the system. A manual `audit_log` entry about that review is an audit record only. It does not clear `REVIEW_REQUIRED` and does not authorize printing; a flagged booking stays blocked from kiosk printing (§6).

---

## 0. What exists today (read-only inspection)

| Area | Finding (file:line) |
|---|---|
| Booking create | `routes/bookings.js:44` `POST /` uses `auth, customerOnly`. `:61-66`: status is PENDING/PENDING only when `bakong.enabled()` and method is KHQR/ABA and `total > 0`. **Every other case (Bakong off, other methods, $0 totals) is CONFIRMED/PAID instantly with no payment check.** |
| Weak QR today | `:12` `rand = p + Math.random()...` (~41 bits). `:92` one `tickets.qr_code = rand('TK')` per seat. `GET /:id` (`:193-203`) returns every seat's `qr_code` to the owner. |
| Cancel | `:218-243` owner can cancel any non-CANCELLED booking at any time: sets CANCELLED, frees seats, **deletes `tickets` and `booking_seats`**. No payment check and no printed check. Paid bookings can therefore be cancelled today; the proposed guard (below) is what would stop that. The route is owner-only (`user_id = req.user.id`); no Manager cancel route exists. |
| Quote | `:20` `POST /quote` is public, read-only pricing. Unrelated to the kiosk. |
| Payment confirm | `utils/bookingHolds.js`: `matches()` `:19` (amount/currency/account), `confirm()` `:27-36` (PENDING→PAID/CONFIRMED only), `expire()` `:38-58` (EXPIRED, frees seats, deletes tickets/booking_seats), `settle()` `:66-80` (calls `bakong.checkTransactionByMd5(khqr_string)`, throws if Bakong unreachable, changes nothing then), `releaseExpiredHolds()` `:84` (returns at once if Bakong disabled). Exports `settle, releaseExpiredHolds, matches`. |
| Auth | `config/auth.js:3` (current code) `SECRET = process.env.JWT_SECRET \|\| '<built-in default>'`; this fallback is **removed by the plan** (§7). `:13` `auth` verifies the JWT. `:25` `managerOnly` checks `req.user.role` **from the JWT claim** (7-day token, so a role change is not immediate). |
| Role helper | `utils/bookingRole.js:13` `customerOnly` reads the role **from the users table** on each call (immediate effect). Allowlist style. |
| Rate limiter | `utils/rateLimit.js`: in-memory, fixed window, per `req.ip`, per process, resets on restart (`:6`). Used only on coupon check. |
| users.role | SQLite `db/index.js:199`, `:406`; Postgres `:582`: `role TEXT DEFAULT 'CUSTOMER'`. **No CHECK constraint** in the SQLite demo, the Postgres DDL in `db/index.js`, or any `sql/*.sql` file I searched (`sql/` contains no users DDL). Adding a role value needs no schema change. `routes/auth.js:25` register always writes `'CUSTOMER'`; Google sign-in creates customers too (`:126`). Only `CUSTOMER` and `MANAGER` exist. `routes/manager.js:70` only lists customers; **there is no user-management endpoint**. |
| Showtime | `db/index.js:457-465`: `show_date TEXT`, `start_time TEXT`, no end time. |
| Booking tables | SQLite `:480` bookings, `:492` booking_seats (`UNIQUE(show_seat_id)`), `:498` payments, `:527` tickets. Postgres `:656`, `:668`, `:674`, `:703` (SERIAL, `${NOW}` text timestamps). Timestamps are TEXT everywhere. |
| movies.runtime | `TEXT` (`:421`, `:597`). Seed values in `db/movies.seed.json`: `"3h 2m"`, `"1h 55m"`, `"2h 5m"`, `"2h 30mn"`, **`"12 Ep"`** (series, not a duration). |
| Adapters | `db/postgres-adapter.js:93-110`: INSERT gets `RETURNING *` and the insert id is the **first column ending `_id`**, so new tables must list their primary key first. `db/oracle-adapter.js:152` `pkFor()` has a hard-coded table→PK map (`:159-180`); every new table needs an entry or `lastInsertRowid` is lost on Oracle. |
| Kiosk Phase 1 | `src/kiosk/*` (uncommitted, branch `kiosk-phase1`). Route `/kiosk` in `assets/controls/Body.jsx:39`. `KioskApp.jsx` is a state machine welcome→scanner→verifying→details→printing→success/error. `verifyBooking.js` is pure and uses `mockBookings.js` (DEV-only). Error codes already used: VALID, INVALID_QR, NOT_FOUND, UNPAID, EXPIRED, ALREADY_PRINTED. The booking-details screen has a button labelled "Cancel" (`screens/BookingDetails.jsx:58`) that only leaves the print flow. A read-only search of `src/kiosk` found no text about returning money. |
| Tests | `backend/package.json` scripts: `start`, `dev`, `check` (`check-oracle.js`, **not run**: it talks to a database). Frontend: `dev`, `build`, `lint`, `preview`. **No test runner and no test script exists.** |

**Consequence for this plan:** because `bookings.js`/`bookingHolds.js` must not change, the kiosk is built as a **separate module that reads existing tables and verifies payment on its own**. It does not hook into `confirm()`, `expire()` or `cancel`. Cancel/expiry are detected at read time (§4).

---

## 1. Kiosk Agent Service: architecture and local dev setup

```
 Kiosk browser UI (src/kiosk)  --HTTP 127.0.0.1-->  Kiosk Agent (Node)  --HTTPS-->  Backend /api/kiosk/*
   (untrusted, no device secrets)                    holds Ed25519 private key,       (Render)
   holds only short-lived session token              talks to printer adapter
```

- **One agent per kiosk device (Q2).** A separate local service (`kiosk-agent/`, new folder, own `package.json`, not part of the frontend bundle) running on **each** kiosk machine under the OS service account that owns the key. The number of kiosks is not fixed; each one enrolls its own device record.
- **Binding:** `127.0.0.1` only. Port from `KIOSK_AGENT_PORT` (default proposal 4801). Never `0.0.0.0`.
- **Browser→agent:** `fetch('http://127.0.0.1:4801/agent/v1/...')`. The agent checks `Origin` against a configured allowlist and a `Host` check, and rejects everything else (stops other local web pages from driving the printer).
- **What the browser holds:** only a **short-lived UI session token** (≤10 minutes, issued by the agent, renewed by the agent while the kiosk is running, sent as `X-Kiosk-UI-Token`). It is not a device secret and is useless without the agent. The browser never receives the device private key, the backend device session token, a signature, an idempotency key or printer details.
- **The browser never calls `/api/kiosk/*` on the backend directly.** The agent performs enroll/session/verify/print-start/print-result and generates idempotency keys itself.
- **Token handling:** the scanned QR token goes UI→agent once. The agent keeps it in memory only for the current verify→print flow and returns a short `verifyId` handle. Print uses the handle, not the token.
- **The agent never reads any `.env` file.** Its only configuration sources are the non-secret `agent.json` and OS secure storage (below). `JWT_SECRET` belongs to the backend only and is never given to the agent or the browser.
- **What the agent stores:** the **Ed25519 private key in OS secure storage** (Windows DPAPI/Credential Manager, macOS Keychain, Linux libsecret; fallback is an encrypted file readable only by the service account, outside the repo). Non-secret config (`backendUrl`, `deviceId`, `port`, allowed origin) in `%ProgramData%/LotusKiosk/agent.json` (or the OS equivalent). Nothing secret in the repo, in committed files, or in the Vite bundle.
- **Kiosk wording rule (§0A item 7):** the kiosk (UI and agent) never initiates, promises, displays or suggests any money return, reversal of payment or cancellation of a paid ticket. No kiosk screen, error text or agent message may mention one. Kiosk screens only verify, print, or tell the person to see staff about the print.
- **Proposed kiosk UI change (NOT approved, NOT implemented; requires separate approval):** rename the Phase 1 "Cancel" button on the booking-details screen (`src/kiosk/screens/BookingDetails.jsx:58`, English "Cancel", Khmer "បោះបង់") to **"Back"** (or "Exit"), with a Khmer label matching the existing Back button ("ត្រឡប់"). The button only leaves the print flow and returns to the start; the word "Cancel" could be read as cancelling the booking, which the policy forbids. No kiosk code is changed by this document.
- **Local dev (proposed, nothing created):**
  - `KIOSK_AGENT_MODE=mock`: the agent answers from built-in fixtures, mock printer, no network, no database. This replaces the DEV-only `mockBookings.js` data path later.
  - `KIOSK_AGENT_MODE=dev`: talks to a local backend (`http://localhost:<port>`, SQLite demo) with a locally enrolled test device.
  - Frontend gets `VITE_KIOSK_AGENT_URL` (a URL, not a secret).
  - Production builds must refuse `mock` mode (`KIOSK_ALLOW_MOCK_PRINTER=false`; the backend also rejects `mock:true` evidence).

---

## 2. Secure device enrollment (Ed25519)

Device authentication uses **Ed25519 keypairs (Q7)**. The private key is generated on the kiosk, stored in OS secure storage and **never leaves the device**. The backend stores only the public key, so a database leak cannot impersonate a kiosk. There is no shared-secret alternative in this plan.

1. **Manager creates a device record:** `POST /api/manager/kiosks {label, location}` → returns a **one-time setup code** (128-bit random, shown once, expires in 15 min). Only an HMAC hash of it is stored.
2. **Agent enrolls:** the agent generates the keypair locally, then `POST /api/kiosk/enroll {setupCode, publicKey, deviceLabel, agentVersion}`. The code is single-use; on success the device becomes `ACTIVE`, the **public key is registered** and the setup-code hash is burned. A wrong/expired/used code returns the same generic error and counts against an IP limit.
3. **Device session:** `POST /api/kiosk/session {deviceId, counter, ts, signature}`, where `signature` is an Ed25519 signature over `deviceId|counter|ts` made with the private key. The backend verifies it with the registered public key. `counter` must strictly increase (`last_counter`), and `ts` must be within ±60 s. The reply is a signed backend session token valid ≤10 minutes, bound to `deviceId`, **held by the agent only**. **Every request re-checks the device row**, so revocation is immediate even if a session token is still alive.
4. **Revocation (supported):** `POST /api/manager/kiosks/:id/revoke {reason}` sets `status='REVOKED'` and writes `audit_log`. A revoked device gets 403 `DEVICE_REVOKED` on its next call and cannot create a new session.
5. **Key rotation:** scheduled (e.g. every 90 days) or forced by a Manager flag (`rotate_required`). The agent generates a new keypair and calls `POST /api/kiosk/device/rotate`, signed with the old key and carrying the new public key. The old public key stays valid 5 minutes, then is dropped. A lost or stolen kiosk is revoked and re-enrolled with a new setup code.
6. **Lockout:** repeated bad signatures set `kiosk_devices.locked_until` (stored in the DB, so a restart does not reset it).

**Security notes (device authentication and sessions):**

| Threat | Mitigation |
|---|---|
| Database leak | Only public keys, token HMAC hashes and setup-code hashes are stored. No device secret or token plaintext is in the DB. |
| Stolen/cloned kiosk disk | Private key in OS secure storage (not in files in the repo or bundle); Manager revokes the device at once; re-enroll with a new code. |
| Replay of a signed session request | Strictly increasing `counter` plus `ts` window. |
| Another local web page driving the agent | Loopback bind, `Origin`/`Host` checks, short-lived UI session token. |
| Device secrets in the frontend | None exist there by design; verified by the bundle scan in §9. |
| Setup-code guessing | 128-bit, 15 min, single use, IP rate limit. |
| Compromised agent reporting false "printed" | Evidence checked server-side, `mock:true` rejected in production, UNCERTAIN and staff reconciliation (§6). Residual risk: a fully compromised kiosk can lie. |

---

## 3. Local API contracts (with mock responses)

All errors use the existing shape `{ "error": "<human text>", "code": "<MACHINE_CODE>" }` (the project already uses `{error}` and 409 for seat conflicts at `bookings.js:146`). Kiosk-facing error text must not say whether a token ever existed, and **no response text in this API mentions or promises any money return (§0A)**.

### 3a. Browser UI ↔ Agent (`http://127.0.0.1:4801`)

| Endpoint | Request | Success (mock) | Errors |
|---|---|---|---|
| `GET /agent/v1/status` | — | `{"ready":true,"mode":"mock","printer":"READY","backend":"OK"}` | — |
| `POST /agent/v1/verify` | `{"token":"<qr text>"}` | `{"verifyId":"v_9f2c","ticket":{"movieTitle":"Avatar","movieTitleKm":"…","poster":"https://…","date":"2026-12-08","time":"19:30","hall":"Hall 2","cinema":"Lotus Phnom Penh","seats":["D5","D6"]}}` | 400 `INVALID_TOKEN`, 404 `NOT_FOUND`, 402 `UNPAID`, 410 `EXPIRED` / `TOKEN_ROTATED`, 409 `ALREADY_PRINTED` / `BUSY` / `CANCELLED` / `REVIEW_REQUIRED`, 423 `DEVICE_LOCKED`, 429 `RATE_LIMITED`, 503 `PAYMENT_UNVERIFIED` / `KIOSK_DISABLED` / `BACKEND_UNREACHABLE` |
| `POST /agent/v1/print` | `{"verifyId":"v_9f2c"}` | `{"outcome":"PRINTED"}` | 409 `BUSY`, 409 `ALREADY_PRINTED`, 409 `REVIEW_REQUIRED`, 200 `{"outcome":"UNCERTAIN","message":"Please see our staff"}`, 200 `{"outcome":"FAILED_NEEDS_STAFF"}`, 200 `{"outcome":"RETRYABLE"}` (only when the printer proved nothing was started), 503 |

`verify` never exposes the token again, amounts, email or the booking ref of others. A second `print` with the same `verifyId` (double tap) returns the first result. A `REVIEW_REQUIRED` answer shows only "Please see our staff"; it gives no reason and says nothing about money.

### 3b. Agent ↔ Backend (`/api/kiosk/*`, device session token required except enroll/session)

| Endpoint | Request | Success (mock) | Errors |
|---|---|---|---|
| `POST /api/kiosk/enroll` | `{"setupCode","publicKey","deviceLabel","agentVersion"}` | `{"deviceId":12}` | 400, 404 `BAD_CODE`, 410 `CODE_EXPIRED` |
| `POST /api/kiosk/session` | `{"deviceId":12,"counter":41,"ts":"…","signature":"…"}` | `{"sessionToken":"…","expiresIn":600}` | 401 `DEVICE_AUTH_FAILED`, 403 `DEVICE_REVOKED`, 423 `DEVICE_LOCKED` |
| `POST /api/kiosk/verify` | `{"token":"…"}` | `{"printStatus":"ISSUED","ticket":{…as above…},"expiresAt":"…"}` (read-only, no state change) | 400 `INVALID_TOKEN`, 404 `NOT_FOUND`, 402 `UNPAID`, 410 `EXPIRED` / `TOKEN_ROTATED`, 409 `ALREADY_PRINTED` / `BUSY` / `CANCELLED` / `REVIEW_REQUIRED`, 503 `PAYMENT_UNVERIFIED` / `KIOSK_DISABLED` |
| `POST /api/kiosk/print-start` | `{"token":"…"}` + `Idempotency-Key` | `{"printSessionId":"ps_7a1","deadlineMs":120000}` | same as verify; 409 `BUSY` (another session holds PRINTING) |
| `POST /api/kiosk/print-result` | `{"printSessionId":"ps_7a1","outcome":"COMPLETED\|NOT_STARTED\|UNKNOWN","evidence":{…}}` + `Idempotency-Key` | `{"printStatus":"PRINTED"}` | 404 `UNKNOWN_SESSION`, 409 `STATE_CONFLICT`, 422 `EVIDENCE_REJECTED` |

**Fail-closed rules (Q3):**
- **503 `PAYMENT_UNVERIFIED`** when Bakong is unreachable, times out, or returns a result that cannot be verified (unknown/ambiguous status). A 503 never changes any state.
- **503 `KIOSK_DISABLED`** when `KIOSK_ENABLED` is off or `bakong.enabled()` is false.
- **422 `KIOSK_NOT_ELIGIBLE`** (customer issue endpoint, §3c) when the booking is a $0 total or the payment method is not Bakong KHQR, with a `reason` of `ZERO_TOTAL` or `NOT_BAKONG_KHQR`. There is **no exception path in this stage**.
- **409 `REVIEW_REQUIRED`** when the booking or ticket is flagged for review (§0A item 4, §4, §6). Printing is blocked.
- The 409 style mirrors the existing seat-conflict response: the first request wins, the loser gets a clear 409.

### 3c. Customer, staff and manager endpoints (Stage 2+, listed for completeness)
- Customer (`auth` + `customerOnly`, owner only): `GET /api/bookings/:id/kiosk-ticket` (status/expiry, never the token); `POST /api/bookings/:id/kiosk-ticket/issue` (first QR, verifies payment independently; 422 `KIOSK_NOT_ELIGIBLE`, 409 `REVIEW_REQUIRED`, 503 as above); `POST /api/bookings/:id/kiosk-ticket/reissue` (rotation, `no-store`, 3 per 10 min per user and 5 per hour per booking; 409 `BUSY_OR_STAFF` or `REVIEW_REQUIRED` when the ticket is not in `ISSUED`; the response and screen state that the previous QR no longer works).
- Staff (`TICKET_STAFF` or `MANAGER`, role read from the DB): list `UNCERTAIN`/`FAILED_NEEDS_STAFF`/`REVIEW_REQUIRED`; `retry` (reprint the same ticket), `mark-printed` (after a physical check) and `flag-investigation` (sets `REVIEW_REQUIRED`). Every call needs a `reason`; `retry` and `mark-printed` also need `physicalCheck:true`. `mark-printed` is rejected unless the record has the staff user id, a UTC timestamp and a reason of at least 10 characters (§8, `staff_actions`).
- Manager only: devices (create/revoke/rotate), `TICKET_STAFF` accounts, console list of fallback-runtime tickets (`GET /api/manager/kiosk/fallback-runtime`).
- **No endpoint in this API cancels a paid booking or performs any money action.** **There is NO API endpoint for clearing `REVIEW_REQUIRED`** (none for staff, Manager, kiosk or customer) and no automatic clearing. The business owner may record a decision manually as one row in `audit_log`, but that row is an audit record only: it does not clear the flag and does not authorize printing, and the booking stays blocked (§6). Staff and Manager endpoints change print state only (§0A item 6).

---

## 4. Booking verification integration boundaries

**Unchanged (not edited, not wrapped):** `routes/bookings.js`, `utils/bookingHolds.js` (`settle`, `confirm`, `expire`, `releaseExpiredHolds`), `bakong*.js`, `khqr.js`, `routes/bakong-route.js`, the existing `tickets` table and the customer Ticket page.

**Reused read-only:** `bakong.checkTransactionByMd5(payments.khqr_string)`, `bakong.enabled()`, `bakong.accountId()`, `bookingHolds.matches(tx, payment)` (same amount/currency/account rule), `getDb()`, `auth`, `rateLimit()` (as a secondary layer only), `asyncRouter`, a `customerOnly`-style DB role lookup.

**New:** `backend/kiosk/` module (routes, token util, payment verifier, state machine, sweeper), mounted from `server.js` only when `KIOSK_ENABLED=true`. This is a later stage and a small `server.js` edit.

**Kiosk eligibility (Q3), fail closed, no exception path.** A booking is kiosk-eligible only if **all** of these hold:
1. `KIOSK_ENABLED` is on **and** `bakong.enabled()` is true (otherwise 503 `KIOSK_DISABLED`);
2. `bookings.total_price > 0` (a **$0 total is rejected**, 422 `KIOSK_NOT_ELIGIBLE` / `ZERO_TOTAL`);
3. `payments.method` is **Bakong KHQR** (any other method is rejected, 422 / `NOT_BAKONG_KHQR`);
4. `bookings.status='CONFIRMED'` and `payments.payment_status='PAID'`;
5. a fresh Bakong lookup (`checkTransactionByMd5`) returns `found` and `matches()` passes → row written to `payment_verifications` (`is_binding=1`);
6. no `payment_verifications` row of the booking has `review_status='REVIEW_REQUIRED'` (otherwise 409 `REVIEW_REQUIRED`, no token).

If Bakong is **unavailable** (network/HTTP error) or the **result cannot be verified** (unknown status, malformed answer), the answer is **503 `PAYMENT_UNVERIFIED`**, no token is issued and no state changes. The kiosk module never trusts `payments.payment_status='PAID'` alone.

**Double payments, incorrect charges and late payments (§0A item 4).** The kiosk module sets `review_status='REVIEW_REQUIRED'` on `payment_verifications` rows in exactly **three** cases: (a) verification of a PAID or CONFIRMED booking finds an amount that does not match (`result='MISMATCH'`); (b) staff use `flag-investigation`; (c) a **payment is detected after the booking was already cancelled or expired** (see the race-condition section). If a `kiosk_tickets` row already exists, its `print_status` becomes `REVIEW_REQUIRED` (§6). For (c) the existing `bookings` row is not changed (`bookings.js` and `bookingHolds.js` stay untouched): the flag lives in the kiosk module's own records. Printing is blocked in all three cases. The system builds no refund or money workflow for any of them: the business owner reviews the case outside the system. A manual `audit_log` entry about that review is an audit record only; it does not clear the flag and does not authorize printing. There is no API endpoint that clears the flag and no automatic clearing.

**Not verified:** detecting a **second Bakong transaction for the same booking** is NOT verified. It must be checked against the Bakong API documentation before implementation (open item 7, §10). Until then the plan does not rely on it, and no test in this plan uses real payments (§9).

Bookings that the current code marks PAID instantly (`bookings.js:61-66`: Bakong off, other methods, $0 total) therefore never become kiosk-eligible. There is no Manager exception in this stage.

Re-checks: at issue/reissue, at kiosk `verify` when no binding verification exists, and at `print-start` (idempotent lookup) to catch later problems.

**Cancel/expire without hooks.** `cancel` and `expire()` delete `tickets`/`booking_seats` and set `bookings.status` to CANCELLED/EXPIRED. The kiosk module requires `bookings.status='CONFIRMED'` on every verify/print-start, so a cancelled or expired booking returns 409 `CANCELLED` / 410 `EXPIRED` even though `kiosk_tickets` was not touched. The kiosk sweeper later sets `token_status` accordingly (it only writes kiosk tables). The kiosk itself never cancels any booking.

---

## Proposed change (NOT approved, NOT implemented): customer cancellation guard in bookings.js

**Status: PROPOSAL ONLY. `backend/routes/bookings.js` must NOT be modified until the owner explicitly approves this implementation.** Stage 1 and Stage 2 planning do not authorise it.

**Why:** today `POST /api/bookings/:id/cancel` (`bookings.js:218-243`) lets the owner cancel any booking that is not already CANCELLED, including a booking with a successful payment, before QR scanning, during kiosk verification, or after the ticket has printed. That contradicts the business rule in §0A (items 1 and 2).

**Intended guard (description only, no code).** The guard decides from **local data only**: the booking status, the local payment record (`payments.payment_status`) and the kiosk module's own `payment_verifications` rows. **The customer cancellation route does NOT call Bakong, and no Bakong lookup is added to it.** Evaluate in this order:
1. **Genuine $0 booking with no payment transaction (checked first):** `bookings.total_price = 0`, the payment amount is 0, and local data shows no payment transaction (no `payment_verifications` row carrying a payment reference). **Cancellation is allowed.** Among zero-value cases, only this one may be cancelled: a $0 booking that has any local payment transaction is not a genuine $0 booking and falls through to the rules below.
2. **Local data shows PAID or CONFIRMED** (payment status PAID, or booking status CONFIRMED): **blocked.**
3. **Local data shows that a payment transaction exists** (a `payment_verifications` row for the booking with a payment reference, whatever its flags): **blocked.**
4. **Local data is missing or unclear** (no payment row, an unknown status value, a booking status and payment status that disagree, a failed local read): **blocked** (fail closed).
5. **Unpaid PENDING hold:** **allowed** only when the booking status is PENDING, the local payment status is PENDING, and there is **no local payment record** (no `payment_verifications` row with a payment reference). **This is the cancellation of an unpaid hold only. It is NOT a refund:** no payment is recorded, so nothing is returned, and no message may suggest otherwise.
6. **Anything else:** **blocked.**

A blocked request returns 409 with the single error code **`CANCEL_BLOCKED_PAID`** and a plain message that the booking cannot be cancelled. The message must not mention, promise or suggest any money return. A request for a booking that is already CANCELLED keeps today's idempotent answer.

**Limit of local data:** local data cannot see money that Bakong has received but this system has not yet recorded (for example a payment made just before the customer cancels a PENDING hold). That case is not handled by adding a Bakong call to the cancel route. It is handled by the late-payment review trigger and the proposal in the race-condition section below.

**Open item:** Bakong API verification for the cancellation of an unpaid hold is reviewed **separately, before implementation** (§10, open item 8). Until that review, the guard uses local data only.

**Applies to every ticket state** (no `kiosk_tickets` row yet, `ISSUED`, `PRINTING`, `PRINTED`, `UNCERTAIN`, `FAILED_NEEDS_STAFF`, `REVIEW_REQUIRED`), because the check is on the payment, not on the ticket.

**Managers:** a Manager cancel of a paid booking is also blocked. No Manager cancel route exists today (the cancel route is owner-only), none is added here, and no Manager override exists (§0A item 6).

**Not part of this guard:** print failures never lead to cancellation or any money action. They are resolved only as described in §6.

Until the owner approves and implements the guard: the kiosk refuses cancelled bookings (§4), but a customer can still cancel a paid booking through the existing route.

---

## Race condition: cancellation vs payment callback

**Status: PROPOSAL ONLY. `bookings.js` and `bookingHolds.js` are NOT changed in Stage 1.** Nothing below is approved or implemented.

**Terminology.** No Bakong webhook was found in the code read for this plan; payments are found by polling (`settle()` calls `bakong.checkTransactionByMd5`). "Payment callback" here means the moment a payment result is processed (`settle` → `confirm`).

**The risk.** A cancel or expiry and the processing of a payment can run at the same time. In the code read in this stage:
- the customer cancel route sets `status='CANCELLED'` with an **unconditional** UPDATE (`bookings.js:228`, `WHERE booking_id=?`);
- `confirm()` (`bookingHolds.js:27-36`) and `expire()` (`:38-58`) are **conditional** on the booking still being `PENDING`.

So a paid booking can end up looking cancelled in three ways:
1. the payment is confirmed first, then the cancel route overwrites `CONFIRMED` with `CANCELLED` (the paid booking looks cancelled and its tickets are deleted);
2. the cancel or the expiry wins first, then the payment arrives: the conditional updates change nothing, the money is received, and the booking stays `CANCELLED` or `EXPIRED`;
3. both read `PENDING` at the same moment and the later write wins.

In every case the customer has paid and the booking does not show it.

**Rule in this plan (no money workflow).** A payment that arrives after the booking was already cancelled or expired is the **third review trigger** (next to "amount mismatch" and "staff flag"). The booking is flagged `REVIEW_REQUIRED` and kiosk printing is blocked (§4, §6). The flag lives in the kiosk module's own records (`payment_verifications`, and `kiosk_tickets` if a row exists); the existing `bookings` row is not changed. The system builds no refund or money workflow: the business owner investigates outside the system. For that investigation the system records, all in UTC:
- the payment reference (`tx_hash`, `bakong_md5`) and the amount (`observed_amount`);
- the time the payment was received (`payment_received_at`, only if the Bakong transaction data contains a time; part of the Bakong API review, open item 7);
- the time the booking was cancelled or expired (`booking_closed_at`; for an expired hold `payments.expires_at`; the existing schema stores no cancel time, so for a cancelled booking this is the first time the kiosk module observed it as CANCELLED, labelled `OBSERVED`);
- the detection time (`checked_at`).

**Detection (Stage 2+, only after approval).**
- Case 1 is detected from **local data alone**: booking status `CANCELLED` or `EXPIRED` while the local payment record says `PAID`.
- Cases 2 and 3 need a lookup: a kiosk-module reconciliation job (it writes only kiosk tables) asks Bakong about bookings that are `CANCELLED` or `EXPIRED` and whose payment row has a KHQR string, inside a window after the cancel or expiry. The window length is not decided here. This job is the only new Bakong caller; the customer cancel route still makes no Bakong call.

**Future approach (to be implemented only after approval).**
- **Atomic booking transition:** a single conditional UPDATE that moves a booking from `PENDING` to `CANCELLED` (or `EXPIRED`) **only if it is still `PENDING`** (`UPDATE bookings SET status='CANCELLED' WHERE booking_id=? AND status='PENDING'`). The cancel or expiry succeeds only when exactly one row changed. If no row changed, the booking is no longer `PENDING` (it was confirmed or already closed), the operation stops with a blocked answer, and nothing is overwritten.
- **Conditional, idempotent payment update:** the payment is applied by a conditional UPDATE (`payment_status` moves to `PAID` only if it is still `PENDING`) together with recording the payment reference, so the update is idempotent by payment reference.
- Each conditional UPDATE is atomic on SQLite and Postgres, so no extra lock is needed for this.

**Idempotent payment handling.** The payment reference is the processing key. The same payment reference processed twice has **no second effect**: the second run finds the existing record (a unique reference in `payment_verifications`, §8), returns it, and changes no booking, payment, ticket or review state, and creates no second flag or second record.

**Status.** `bookings.js` and `bookingHolds.js` are untouched in Stage 1, so this section is a proposal only. The atomic transitions and the reconciliation job each need the owner's separate approval (§8, §10).

---

## 5. Token lifecycle

- **Generation:** `crypto.randomBytes(32)` → base64url (43 chars, 256 bits). The QR payload is the bare token, with no URL and no booking ref.
- **Storage (Q5):** only `HMAC-SHA256(KIOSK_TOKEN_PEPPER, token)` (hex). `KIOSK_TOKEN_PEPPER` is read from the environment (name only in this document and in the repo; its value is never written down, printed, logged or stored in the database). Lookup is by hash; comparison is constant-time. A missing pepper in production → the kiosk module refuses to start.
- **Created:** when the owner first requests the QR **after** a successful independent verification (§4) and with no `REVIEW_REQUIRED` flag, inside one transaction with the `kiosk_tickets` row. The plaintext is returned once (`Cache-Control: no-store`).
- **Viewing again from My Tickets = rotation (Q5).** Only hashes are stored, so the server can never show an old token again, and there is **no derived/re-displayable token option**. Requesting the QR again **issues a new token**: new token, new hash, `token_version+1`; the **previous token stops working immediately** (its hash is kept only as `prev_token_hash` so a stale screenshot gets 410 `TOKEN_ROTATED` instead of a generic 404). The customer is told on screen, in the response and (Stage 2+) in the confirmation: "Your previous QR code no longer works. Use this new one." Rotation is one atomic statement guarded by `print_status='ISSUED' AND token_status='ISSUED' AND expires_at>now`. If it affects 0 rows nothing is issued: `PRINTED` → 409 `ALREADY_PRINTED`; `PRINTING/UNCERTAIN/FAILED_NEEDS_STAFF` → 409 `BUSY_OR_STAFF`; `REVIEW_REQUIRED` → 409 `REVIEW_REQUIRED`; expired → 410. **A reissue can never produce a printable token after PRINTED.**
- **Token states:** `ISSUED → USED` (set when `print_status` becomes PRINTED), `ISSUED → REVOKED` (the booking is detected as CANCELLED or EXPIRED at read time; no staff or Manager action sets it), `ISSUED → EXPIRED` (past `expires_at`). Rotation adds no state; it replaces the hash. Terminal states never go back to ISSUED.
- **Expiry:** `expires_at = showtime start + runtime + 30 min`, Asia/Phnom_Penh (UTC+7, no DST), stored as UTC ISO.
  - Start = `show_date` + `start_time` (text). If it cannot be parsed → no token (fail closed), the booking shows "please see our staff", logged WARN.
  - Runtime parser accepts (case-insensitive): `3h 2m`, `2h 30mn`, `1h`, `45m`, `182 min`, `182`. Minutes must be 30–480.
  - **Missing or not a duration (`12 Ep`, empty, null, nonsense, out of range) (Q6):** use the fallback **240 minutes** and set **`fallback_used = true`** on the `kiosk_tickets` record (`expiry_basis='FALLBACK'`). **A fallback is not a confirmed runtime**; the flag is never cleared automatically.
  - **Reporting (Q6):** in this stage the report is a **Manager console list** (`GET /api/manager/kiosk/fallback-runtime`, reading `kiosk_tickets WHERE fallback_used = 1` with movie title, showtime and the stored runtime text) plus an `audit_log` row. **Email/push alerts are out of scope for Stage 1.**
- **Existing bookings without a token:** nothing is backfilled. Old `tickets.qr_code` (`TK…` random strings) are never accepted by the kiosk (404 `NOT_FOUND`). The owner can obtain a kiosk QR through the issue endpoint only if the booking is eligible (§4). Neon held 0 tickets when last checked read-only, so nothing exists to migrate there.
- **Rate limits:** reissue as in §3c. Kiosk verify: per device 30/min and per IP 60/min. Failure lockout state lives in the DB (`failed_count`, `locked_until`); the in-memory `rateLimit()` is only a first filter since it resets on restart.
- **Never in logs:** plaintext tokens, hashes beyond a short prefix, device keys, the pepper.

---

## 6. Print state machine and failure handling

`print_status`: `ISSUED → PRINTING → PRINTED`, plus `UNCERTAIN`, `FAILED_NEEDS_STAFF` and `REVIEW_REQUIRED`.

| Transition | Trigger |
|---|---|
| ISSUED → PRINTING | `print-start`, one atomic `UPDATE … WHERE print_status='ISSUED' AND token_status='ISSUED' AND expires_at>now`; stores `print_session_id`, `print_started_at`, device. Loser gets 409 `BUSY`. Not possible while the state is `REVIEW_REQUIRED`. |
| PRINTING → PRINTED | `print-result` with `outcome=COMPLETED`, matching `print_session_id` and valid evidence, within 120 s. Sets `token_status=USED`. |
| PRINTING → ISSUED | `outcome=NOT_STARTED` (printer proved no byte was sent: offline/cover open before start). `print_attempts+1`. The only automatic-retry case; **max 2** such failures, then `FAILED_NEEDS_STAFF`. |
| PRINTING → UNCERTAIN | no result within **120 s** (server sweeper), `outcome=UNKNOWN`, jam/disconnect mid-job, a result arriving after the timeout, or an agent crash. **Never retried automatically.** |
| PRINTING → FAILED_NEEDS_STAFF | definite non-recoverable fault (out of paper, repeated NOT_STARTED). |
| UNCERTAIN / FAILED_NEEDS_STAFF → PRINTED / ISSUED | `TICKET_STAFF` or `MANAGER` only, with `reason` and `physicalCheck`: `mark-printed` after seeing the paper (→ PRINTED) or `retry` to reprint the **same ticket** (→ ISSUED). Every manual retry writes `staff_actions` + `audit_log` and increments the attempt count. |
| ISSUED / UNCERTAIN / FAILED_NEEDS_STAFF → REVIEW_REQUIRED | one of three triggers: (a) an amount mismatch on a PAID or CONFIRMED booking, (b) staff `flag-investigation` (with a reason), (c) a payment detected after the booking was cancelled or expired (§4, race-condition section). Printing is blocked. |
| REVIEW_REQUIRED → (no exit in the system) | **Nothing in the system clears it.** The business owner reviews the case outside the system and may record the decision manually as **one row in `audit_log`** (who, UTC timestamp, `booking_id`, outcome, reason of at least 10 characters; field mapping in §8). **That row is an audit record only: it does NOT clear `REVIEW_REQUIRED` and does NOT authorize printing.** A booking with `REVIEW_REQUIRED` stays blocked from kiosk printing. **There is NO API endpoint for clearing the flag and no automatic clearing mechanism**; no staff action, Manager action, sweeper or kiosk call moves a ticket out of `REVIEW_REQUIRED`, and the system never reads the `audit_log` row to change any state. |

- **A flag raised while a job is printing:** the in-flight result is still recorded. If the job ends `PRINTED`, the ticket stays `PRINTED` and the case stays flagged in `payment_verifications` for the owner; in every other outcome the ticket becomes `REVIEW_REQUIRED`.
- **No money action in any print state.** `PRINTING`, `PRINTED`, `UNCERTAIN`, `FAILED_NEEDS_STAFF` and `REVIEW_REQUIRED` never allow cancellation of the paid booking or any money action. A failed or uncertain print is resolved only by staff reprinting the same ticket, marking the print as printed after a physical check, or flagging it (`REVIEW_REQUIRED`). A double payment, an incorrect charge or a late payment is reviewed by the business owner outside the system (§0A items 4 and 6).
- **Idempotency:** `kiosk_print_events` has `UNIQUE(kiosk_ticket_id, action, idempotency_key)` and stores the first response. A repeat (double tap, network retry) returns the stored response without touching state or the printer.
- **Late result:** a `COMPLETED` arriving after the state moved to UNCERTAIN is recorded as an event for staff and does **not** change the state automatically.
- **Mark PRINTED only on reliable completion:** the evidence must contain `{printSessionId, jobId, state:'COMPLETED', startedAt, completedAt, printerId, statusFlags:{paperOk, offline:false, error:false}, mock:false}`. `mock:true` is rejected in production. A real thermal printer (Phase 3) must be queried for real-time status after the job; some models cannot report physical delivery, so the system records "reported complete", not "paper received".
- **Staff `mark-printed` record:** the `staff_actions` row must carry the staff user id, a UTC timestamp and a reason of at least 10 characters. A record without any of these, or with a shorter reason, is rejected and the state does not change.
- **Kiosk screens:** NOT_STARTED retry → "Printer not ready, please try again" + Try again; UNCERTAIN → "Please see our staff, do not print again"; FAILED_NEEDS_STAFF and REVIEW_REQUIRED → "Please see our staff" + Back to start. The Phase 1 Error screen has the slots; copy needs new Khmer text. None of these texts, and no other kiosk text, mentions or suggests a money return (§1).
- **Honest limits:** a jam after a "COMPLETED" report, or a result after the server gave up, can only be resolved by a person looking at the paper. That is why UNCERTAIN exists and requires staff.

---

## 7. Role plan and JWT_SECRET

- **Roles (Q1):** `CUSTOMER`, `MANAGER` (existing) and the new `TICKET_STAFF`. `users.role` is free text without a CHECK constraint, so no schema change is needed. **Only `MANAGER` can create `TICKET_STAFF` accounts**, through a new `POST /api/manager/staff`. There is no user-management endpoint today, so this is new code (Stage 2). `register` and Google sign-in stay hard-coded to `CUSTOMER`. No other role is introduced.
- `TICKET_STAFF` may only use the staff endpoints (list, retry, mark-printed, flag-investigation). It **cannot** create users, change roles, enroll/revoke devices, read customer data, or take any money action.
- **No role has a money action.** No Manager, staff member or other role can authorise a money return or reverse a payment, and none can cancel a paid booking. The system has no workflow for it (§0A items 1, 2 and 6).
- **`REVIEW_REQUIRED` is reviewed by the business owner outside the system.** A manual `audit_log` row recording the owner's decision (§6) is an audit record only: it does not clear the flag and does not authorize printing. **No role in this plan, including `MANAGER`, has a screen, API endpoint or action that clears it, and no automated process does.**
- A new staff/manager middleware reads the role **from the users table** (like `customerOnly`), not from the JWT claim, so a demoted or removed account loses access immediately. `managerOnly` (`config/auth.js:25`) trusts the 7-day token and is not reused for staff actions.
- All staff actions require a reason and are written to `staff_actions` and `audit_log`.

**`JWT_SECRET` (Q8):**
- The plan contains **no default or fallback secret**. The current built-in fallback at `config/auth.js:3` is to be removed in Stage 2.
- **Required in every environment, development included:** if `JWT_SECRET` is missing or empty, the process exits with a clear error (e.g. "JWT_SECRET is required") before listening. This includes production, so no separate production detection is needed. No substitute secret of any kind exists. The owner sets the variable locally in their own local configuration (never in the repo and never shared).
- Verification is by the owner only: confirm in the Render dashboard that a variable **named** `JWT_SECRET` exists on the service (see the checklist in §10). **Nobody queries Render for values, and no value is copied, printed or logged.**
- The same name-only rule applies to `KIOSK_TOKEN_PEPPER`.

---

## 8. Schema and migration plan (PLAN ONLY, PENDING REVIEW, not applied)

Conventions: SQLite and Postgres both; the PK is the **first column** and named `<thing>_id` (required by `postgres-adapter.js:106`, which takes the first column ending `_id` from `RETURNING *`); `INTEGER PRIMARY KEY AUTOINCREMENT` (SQLite) / `SERIAL` (Postgres); timestamps `TEXT` ISO-8601 UTC (matches existing); booleans `INTEGER` 0/1. **Oracle is untested** for everything here. `oracle-adapter.js` `pkFor()` needs 6 new entries: `payment_verifications:'verification_id'`, `kiosk_devices:'device_id'`, `kiosk_tickets:'kiosk_ticket_id'`, `kiosk_print_events:'event_id'`, `staff_actions:'action_id'`, `audit_log:'audit_id'`.

**Six new tables** (no existing table is altered): `payment_verifications`, `kiosk_devices`, `kiosk_tickets`, `kiosk_print_events`, `staff_actions`, `audit_log`. No table, column or value in this plan represents a money return, reversal or approval of one.

1. **payment_verifications**: `verification_id` PK; `booking_id` INT NOT NULL FK bookings; `payment_id` INT NOT NULL FK payments; `source` TEXT NOT NULL DEFAULT 'BAKONG'; `result` TEXT NOT NULL CHECK IN ('VERIFIED','NOT_FOUND','MISMATCH','UNREACHABLE'); `expected_amount` REAL; `observed_amount` REAL; `currency` TEXT; `bakong_md5` TEXT; `tx_hash` TEXT; `checked_at` TEXT NOT NULL; `checked_for` TEXT NOT NULL CHECK IN ('ISSUE','VERIFY','PRINT_START','STAFF'); `is_binding` INT NOT NULL DEFAULT 0 CHECK IN (0,1); **`review_status` TEXT NOT NULL DEFAULT 'NONE' CHECK IN ('NONE','REVIEW_REQUIRED')**; `review_flagged_at` TEXT (UTC, set when the flag is raised); `review_trigger` TEXT CHECK IN ('AMOUNT_MISMATCH','STAFF_FLAG','LATE_PAYMENT') (NULL while `review_status='NONE'`); `payment_received_at` TEXT (UTC; from the Bakong transaction data only if it contains a time, otherwise NULL; part of the Bakong API review, open item 7); `booking_closed_at` TEXT (UTC) and `booking_closed_basis` TEXT CHECK IN ('EXPIRES_AT','OBSERVED') (when the booking was cancelled or expired: `payments.expires_at` for an expired hold; the existing schema stores no cancel time, so for a cancelled booking the first time the kiosk module observed it as CANCELLED, labelled `OBSERVED`); `last_checked_at` TEXT (UTC); `detail_json` TEXT. For a late-payment row (`review_trigger='LATE_PAYMENT'`) the record carries the payment reference (`tx_hash`, `bakong_md5`), the amount (`observed_amount`), `payment_received_at`, `booking_closed_at` and the detection time (`checked_at`), all UTC, for manual investigation only; no money workflow exists. Indexes: `(booking_id, checked_at)`; `(review_status)`; partial UNIQUE `(booking_id) WHERE is_binding=1`; partial UNIQUE `(tx_hash) WHERE tx_hash IS NOT NULL AND result='VERIFIED'` (a payment reference has at most one VERIFIED row, so processing the same reference twice finds the existing row and has no second effect; a re-check updates `last_checked_at` instead of inserting a duplicate). No raw account number stored. The system only ever sets `review_status` to `REVIEW_REQUIRED`, in exactly three cases (amount mismatch, staff flag, payment detected after cancellation or expiry; second-transaction detection is not verified, §4); it never sets it back to `NONE`, and no API endpoint does.

2. **kiosk_devices**: `device_id` PK; `label` TEXT NOT NULL UNIQUE; `location` TEXT; `status` TEXT NOT NULL DEFAULT 'PENDING' CHECK IN ('PENDING','ACTIVE','REVOKED'); `public_key` TEXT (Ed25519 public key; never a private key); `prev_public_key` TEXT; `prev_key_valid_until` TEXT; `setup_code_hash` TEXT; `setup_code_expires_at` TEXT; `setup_code_used_at` TEXT; `last_counter` INT NOT NULL DEFAULT 0; `failed_count` INT NOT NULL DEFAULT 0; `locked_until` TEXT; `last_seen_at` TEXT; `agent_version` TEXT; `key_rotated_at` TEXT; `rotate_required` INT NOT NULL DEFAULT 0; `created_by` INT NOT NULL FK users; `created_at` TEXT NOT NULL; `revoked_at` TEXT; `revoked_by` INT FK users; `revoke_reason` TEXT. Indexes: `(status)`; UNIQUE `(setup_code_hash) WHERE setup_code_hash IS NOT NULL`.

3. **kiosk_tickets**: `kiosk_ticket_id` PK; `booking_id` INT NOT NULL UNIQUE FK bookings (no cascade delete; history is kept); `verification_id` INT NOT NULL FK payment_verifications; `token_hash` TEXT NOT NULL UNIQUE (HMAC-SHA256 hex); `prev_token_hash` TEXT; `token_version` INT NOT NULL DEFAULT 1; `token_status` TEXT NOT NULL DEFAULT 'ISSUED' CHECK IN ('ISSUED','REVOKED','EXPIRED','USED'); `print_status` TEXT NOT NULL DEFAULT 'ISSUED' CHECK IN ('ISSUED','PRINTING','PRINTED','UNCERTAIN','FAILED_NEEDS_STAFF','REVIEW_REQUIRED'); `expires_at` TEXT NOT NULL; `expiry_basis` TEXT NOT NULL CHECK IN ('RUNTIME','FALLBACK'); **`fallback_used` INT NOT NULL DEFAULT 0 CHECK IN (0,1)** (1 = true); `print_attempts` INT NOT NULL DEFAULT 0; `print_session_id` TEXT UNIQUE; `print_started_at` TEXT; `printed_at` TEXT; `device_id` INT FK kiosk_devices; `revoked_at` TEXT; `revoke_reason` TEXT; `created_at` TEXT NOT NULL; `rotated_at` TEXT. Indexes: `(print_status)`, `(token_status, expires_at)`, `(fallback_used)`. App invariants: `print_status='PRINTED'` implies `token_status` in (`USED`,`REVOKED`); `fallback_used=1` iff `expiry_basis='FALLBACK'`; no code path leaves `REVIEW_REQUIRED`.

4. **kiosk_print_events**: `event_id` PK; `kiosk_ticket_id` INT NOT NULL FK; `device_id` INT FK; `print_session_id` TEXT; `action` TEXT NOT NULL CHECK IN ('PRINT_START','PRINT_RESULT','SWEEP'); `idempotency_key` TEXT NOT NULL; `request_hash` TEXT; `response_status` INT; `response_json` TEXT; `outcome` TEXT; `evidence_json` TEXT; `created_at` TEXT NOT NULL. UNIQUE `(kiosk_ticket_id, action, idempotency_key)`; index `(kiosk_ticket_id, created_at)`.

5. **staff_actions**: `action_id` PK; `kiosk_ticket_id` INT NOT NULL FK; `actor_user_id` INT NOT NULL FK users (the staff id); `actor_role` TEXT NOT NULL; `action` TEXT NOT NULL CHECK IN ('RETRY','MARK_PRINTED','FLAG_INVESTIGATION'); `reason` TEXT NOT NULL CHECK (length(trim(reason)) >= 10) (Oracle: `LENGTH`/`TRIM`); `physical_check` INT NOT NULL CHECK IN (0,1); `from_print_status` TEXT; `to_print_status` TEXT; `created_at` TEXT NOT NULL (UTC ISO-8601, set by the server, never by the client). Index `(kiosk_ticket_id, created_at)`. **`FLAG_INVESTIGATION` sets `REVIEW_REQUIRED`.** The three values above are the only ones: no value stands for a money return, reversal, cancellation or rejection. **`MARK_PRINTED` rule:** the row must have the staff user id, the UTC timestamp and a reason of at least 10 characters (and `physical_check = 1`); a record without these, or with a shorter reason, is rejected by the application (400 `STAFF_ACTION_INVALID`) and by the NOT NULL/CHECK constraints, and the ticket state does not change.

6. **audit_log** (append-only): `audit_id` PK; `actor_type` TEXT NOT NULL CHECK IN ('USER','DEVICE','SYSTEM'); `actor_id` INT; `action` TEXT NOT NULL; `entity` TEXT NOT NULL; `entity_id` INT; `severity` TEXT NOT NULL DEFAULT 'INFO' CHECK IN ('INFO','WARN','ALERT'); `detail_json` TEXT; `ip` TEXT; `created_at` TEXT NOT NULL. Indexes `(entity, entity_id, created_at)`, `(severity, created_at)`. UPDATE/DELETE blocked by triggers (SQLite `RAISE(ABORT)`, Postgres trigger); the application never updates it. **Manual owner entry for a `REVIEW_REQUIRED` case (audit record only):** the owner may record a decision by hand as one row: `action='REVIEW_OUTCOME_RECORDED'`, `entity='booking'`, `entity_id` = the `booking_id`, `created_at` = the UTC timestamp, and `detail_json` holding who, the outcome (free text) and a reason of at least 10 characters. **This row does not clear `REVIEW_REQUIRED` and does not authorize printing:** no code path reads it, and the booking stays blocked from kiosk printing. No new column and no API endpoint is involved.

**Migration order (nothing run; Stage 2 still needs approval of all of this):**
0. **Neon snapshot** (required, user-approved, taken only before step 1 and never in Stage 1).
1. `payment_verifications`
2. `kiosk_devices`
3. `kiosk_tickets` (depends on 1, 2)
4. `kiosk_print_events` (depends on 2, 3)
5. `staff_actions` (depends on 3)
6. `audit_log`
7. indexes, partial unique indexes, append-only triggers
8. register the 6 `pkFor` entries; deploy the backend with `KIOSK_ENABLED=false`; enable only after local and staging tests pass.

SQLite demo: auto-created by an `ensureKioskSqlite()` in the same style as `ensurePhase3Sqlite` (no manual step). Postgres/Neon: a new `sql/kiosk_phase2.postgres.sql`, run manually after the snapshot. Oracle: file written but marked untested.

**Rollback:** set `KIOSK_ENABLED=false`, deploy the previous backend, export `audit_log` and `staff_actions`, then drop in reverse order (7→1). Restore the snapshot only if anything outside the new tables was touched.

**Stage 2 still needs explicit owner approval of:** the 6 tables; the Neon snapshot (step 0); the `server.js` mount; the `pkFor` edits (and Postgres PK-first convention); the staff endpoint (`POST /api/manager/staff` and the staff role middleware); the late-payment reconciliation job (race-condition section); and, separately, the customer cancellation guard in `bookings.js` (see its own section), the atomic-transition proposal for `bookings.js` and `bookingHolds.js` (race-condition section) and the proposed kiosk UI change (button label, §1). The `config/auth.js` JWT_SECRET startup guard is also a code change that must be approved (§10).

---

## 9. Stage 1 test plan (no database writes)

No test runner exists, so use Node's built-in `node:test` (no new dependency). All tests are pure functions, fixtures or in-memory fakes. No SQLite/Postgres/Neon file or connection is opened, and no existing script is run. Nothing needs a `.env` file; tests pass configuration as arguments or in-process values.

1. **Runtime parser:** table-driven: `3h 2m`→182, `2h 30mn`→150, `1h 55m`→115, `45m`, `182 min`, `182`; `12 Ep`, `""`, `null`, `0`, `9999`, `abc` → fallback 240 with `fallback_used=true` (and never reported as confirmed).
2. **Expiry:** start + runtime + 30 min in Asia/Phnom_Penh, UTC output, midnight rollover, unparseable start → no token.
3. **Token:** length 43, base64url alphabet, 1000 samples unique, HMAC deterministic with a pepper and different with another, constant-time compare, refuses to run without a pepper (test supplies fake peppers in memory).
4. **Token rotation invalidation:** issuing a new token makes the previous one fail lookup immediately and return `TOKEN_ROTATED`; version increments; the rotation guard rejects every state except ISSUED; rotation after PRINTED yields no token; the response carries the "previous QR no longer works" notice.
5. **State machine (pure transition function):** every allowed transition; every other pair rejected; PRINTED/USED/REVOKED terminal; UNCERTAIN never auto-transitions; no transition or staff action maps to cancellation or a money action; no transition leaves `REVIEW_REQUIRED`.
6. **Idempotency decision:** same key returns the stored response, different key on a busy ticket → BUSY, concurrent `print-start` (two simulated callers on an in-memory store) → exactly one wins.
7. **Eligibility, $0 rejection:** a booking with `total_price = 0` → 422 `KIOSK_NOT_ELIGIBLE` / `ZERO_TOTAL`, no token, no Bakong call.
8. **Eligibility, non-Bakong rejection:** methods other than Bakong KHQR (e.g. CARD, CASH, ABA) → 422 `NOT_BAKONG_KHQR`; a booking marked PAID instantly with Bakong off → 503 `KIOSK_DISABLED`.
9. **Bakong unavailable / unverifiable → 503:** fake Bakong client that throws, times out, or returns an unknown/malformed status → 503 `PAYMENT_UNVERIFIED`, state unchanged; only found + `matches()` yields eligible.
10. **Ed25519 signature check:** with a generated test keypair held in memory, a valid signature over `deviceId|counter|ts` passes; a tampered field, a wrong key, a stale `ts` and a non-increasing `counter` fail; a revoked device fails even with a valid signature; no private key is ever present in any response fixture.
11. **`JWT_SECRET` startup refusal:** in a child process with a cleaned environment (no `JWT_SECRET`, in both a production-like and a development-like setting) the auth module exits non-zero with the clear message; with a dummy in-memory value it starts. No default or substitute secret exists in the module. (Runs after the Stage 2 change; for Stage 1 it is a specification test.)
12. **Contract tests:** JSON-schema validation of every mock response in §3, error shape `{error, code}`, no forbidden field (amount, email, password, user id, token hash, device key) in any response fixture.
13. **Agent local server (temp process, loopback only):** binds `127.0.0.1`, rejects wrong `Origin`, missing/expired `X-Kiosk-UI-Token`, and a different Host.
14. **Cancellation guard, paid and zero-value cases (pure function over in-memory local data):** the genuine $0 check runs first: a $0 booking with no payment transaction is allowed; a $0 booking that has a local payment transaction is rejected; local PAID or CONFIRMED is rejected with `CANCEL_BLOCKED_PAID` in every ticket state (none, `ISSUED`, `PRINTING`, `PRINTED`, `UNCERTAIN`, `FAILED_NEEDS_STAFF`, `REVIEW_REQUIRED`); a Manager identity gets the same rejection for a paid booking; the error message contains no money-return wording.
15. **PENDING hold with no local payment record can be cancelled:** a booking with status PENDING, local payment status PENDING and no `payment_verifications` row with a payment reference is allowed; the message describes the cancellation of an unpaid hold (not a refund).
16. **Fail closed on local data:** a PENDING booking whose local data shows a payment transaction, a missing payment row, an unknown status value, or a booking status and payment status that disagree is rejected with `CANCEL_BLOCKED_PAID`.
17. **The customer cancel route makes no Bakong call (mock only):** the guard function has no Bakong dependency in its proposed signature; the test passes a mock Bakong client that fails the test if it is touched, runs every case of tests 14–16, and expects zero calls. This is verified from the proposed design, not by running the real route.
18. **`REVIEW_REQUIRED` blocks printing, three triggers:** a booking flagged `REVIEW_REQUIRED` gets no token on `issue`, 409 `REVIEW_REQUIRED` on kiosk `verify`/`print-start` and on `reissue`; each of the three triggers sets the flag: (a) an amount `MISMATCH` result, (b) `flag-investigation`, (c) a payment after cancellation or expiry; no function in the state module clears the flag. Mocks only; no real payment.
19. **Payment after cancellation (mock only):** a mock payment result for a booking already `CANCELLED` or `EXPIRED` (and the local case of a `CANCELLED` booking whose local payment record says `PAID`) sets `review_status='REVIEW_REQUIRED'` with `review_trigger='LATE_PAYMENT'`, blocks printing, and records the payment reference, the amount, the payment-received time (or NULL), the booking-closed time with its basis (`EXPIRES_AT` or `OBSERVED`) and the detection time, all in UTC; it creates no refund or money record.
20. **Duplicate payment reference (mock only):** the same payment reference processed twice has no second effect: the second run returns the existing record, creates no second `payment_verifications` row, no second flag, and changes no booking, payment or ticket state. The mock does not prove that the real Bakong API can report a second transaction (open item 7, §10).
21. **`REVIEW_REQUIRED` has no API that clears it:** the full route table of the kiosk, staff, manager and customer routers (a fixture list) contains no route that moves a ticket out of `REVIEW_REQUIRED` or sets `review_status` back to `NONE`; the state module has no exit transition; no role in the role matrix has a clearing action.
22. **An `audit_log` row does not unblock printing:** with a `REVIEW_OUTCOME_RECORDED` row present for the booking (any outcome text, any reason of at least 10 characters), `verify`, `print-start` and `reissue` still answer 409 `REVIEW_REQUIRED`, and the ticket state and `review_status` are unchanged; no code path reads the row.
23. **`mark-printed` record validation:** a record missing the staff user id or the UTC timestamp, or with a reason of fewer than 10 characters (also whitespace-padded or whitespace-only), is rejected and the ticket state is unchanged; a complete record with a reason of at least 10 characters passes; only `RETRY`, `MARK_PRINTED` and `FLAG_INVESTIGATION` are accepted action values.
24. **No money wording:** scan every kiosk screen string (including the renamed "Back" button), agent message, API error message and mock response in §3 for money-return or cancellation-of-paid-ticket wording (word list kept in the test); expect zero matches.
25. **Bundle/secret scan:** after `vite build` (writes only `dist/`) grep the bundle for pepper names, private-key markers and `mockBookings` tokens; expect zero. Run the existing `npm run lint`.
26. **Manual review check:** `git diff` shows only `docs/kiosk-phase2-stage1-plan.md` changed.

**No test uses real money, a real Bakong account or a real double payment.** All payment behaviour in tests comes from mocks or test fixtures.

---

## 10. Pre-deploy checklist, approvals and remaining points

**Pre-deploy checklist (before any deployment of kiosk-related code; all unchecked):**
- [ ] Owner confirms JWT_SECRET exists in Render (value not checked or copied)
- [ ] Owner confirms `KIOSK_TOKEN_PEPPER` exists in Render (name only; value not checked or copied)
- [ ] Neon snapshot taken immediately before migration step 1 (owner-approved)
- [ ] `KIOSK_ENABLED=false` on first deploy
- [ ] Bakong working in production and verified independently before `KIOSK_ENABLED=true`
- [ ] Bakong API documentation reviewed for whether a second transaction on the same booking can be detected (open item 7; no real payment test)
- [ ] Bakong API verification for cancelling an unpaid hold reviewed separately (open item 8; the cancel route itself makes no Bakong call)
- [ ] Stage 2 explicitly approved by the owner in writing

**Resolved rules (no open point):**
- **Paid bookings:** non-refundable under all circumstances; bookings whose local data shows PAID or CONFIRMED cannot be cancelled by anyone; the genuine $0 check (a $0 booking with no payment transaction) runs first and is the only zero-value case that may be cancelled (§0A items 1–3 and the proposed guard).
- **Customer cancel route:** the guard decides from **local data only** and makes **no Bakong call**. PAID or CONFIRMED, a local payment transaction, or missing/unclear local data → blocked (fail closed). Only a PENDING unpaid hold with no local payment record, and a genuine $0 booking with no payment transaction, may be cancelled. Cancelling an unpaid hold is not a refund. Error code `CANCEL_BLOCKED_PAID`. The guard is still NOT approved and NOT implemented; `bookings.js` and `bookingHolds.js` stay untouched.
- **`REVIEW_REQUIRED` triggers:** exactly three: (a) amount mismatch, (b) staff flag, (c) a payment detected after the booking was already cancelled or expired. Printing is blocked in all three (§4, §6).
- **`REVIEW_REQUIRED` clearing:** the business owner reviews the case outside the system. A manual `audit_log` row recording the owner's decision (who, UTC timestamp, `booking_id`, outcome, reason of at least 10 characters) is an **audit record only**. It does **not** clear `REVIEW_REQUIRED` and does **not** authorize printing. The booking stays blocked from kiosk printing. There is no clearing API and no automatic clearing mechanism (§3c, §6, §7, §8).
- **Payment after cancellation or expiry:** flagged `REVIEW_REQUIRED`, printing blocked; payment reference, amount and UTC timestamps (payment received, booking cancelled or expired, detection) are recorded for manual investigation; no money workflow (race-condition section, §8).
- **Race between cancellation and payment:** documented as a proposal only (atomic conditional transitions; idempotent payment handling by payment reference). `bookings.js` and `bookingHolds.js` are not changed in Stage 1.
- **Cinema-cancelled showtime:** no refund, no credit and no automatic replacement or compensation workflow (§0A item 5).
- **No role can approve or override a money return** (§0A item 6, §7).
- **Kiosk "Cancel" button:** to be renamed "Back" (or "Exit") as a proposed kiosk UI change, separately approved (§1).
- **`mark-printed` reason:** at least 10 characters, everywhere it appears (§3c, §6, §8, §9).

**Resolved decisions Q1–Q8:** see the Decisions table at the top (all RESOLVED 2026-12-07). The earlier open-questions list is closed.

**Open items that still need an owner decision before or during Stage 2:**

1. **Cancel guard approval.** The guard's rule is fixed (local data only, no Bakong call), but it is still NOT approved or implemented. Until it is, a customer can cancel a paid booking through the existing route.
2. **ABA.** `bookings.js:62` treats ABA like KHQR (PENDING, Bakong check), but Q3 allows only "Bakong KHQR". Confirm ABA bookings are intentionally kiosk-ineligible.
3. **`JWT_SECRET` required everywhere.** After the `config/auth.js` change, any machine that runs the backend (including the owner's local setup and any test run that imports auth) needs `JWT_SECRET` set, or it exits at startup. Whether the owner's current local configuration already defines it was not checked (no `.env` was opened). Tests must supply a dummy value in-process.
4. **`config/auth.js` change.** Removing the fallback and adding the startup exit edits `config/auth.js`. It is outside the Stage 1 files and needs approval with Stage 2.
5. **Fallback list scope.** The Manager console list shows fallback tickets only; fixing the movie's runtime data does not clear `fallback_used` on existing tickets.
6. **Cinema-cancelled showtime, outside the system.** How the business handles a cinema-cancelled showtime outside the system is the owner's decision. The system does not implement it.
7. **Duplicate-payment detection (OPEN, deferred to the Bakong API review).** Detection of a second Bakong transaction for the same booking is NOT verified and must be checked against the Bakong API documentation before implementation. The same review should check whether a Bakong transaction carries a received time. Until then the plan flags only on (a) an amount mismatch, (b) a staff flag and (c) a payment after cancellation or expiry. No test uses real payments or real money; duplicate-case tests use mocks only.
8. **Bakong verification for the cancel guard (OPEN, reviewed separately before implementation).** The customer cancel route uses local data only and makes no Bakong call. Whether any Bakong verification is needed for cancelling an unpaid hold is reviewed separately, before implementation.
9. **Race-condition proposal.** The atomic transitions (`bookings.js`, `bookingHolds.js`) and the late-payment reconciliation job need separate approval. The length of the reconciliation window is not decided, and the existing schema stores no cancellation time (only the first-observed time can be recorded for a cancelled booking).
