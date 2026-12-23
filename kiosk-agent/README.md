# Lotus kiosk agent (test only)

No dependencies. Node 18+.

## Turning the kiosk on (test environment only)

1. On a **test** database branch, take a snapshot, then run `sql/kiosk_phase2.postgres.sql`.
   Do this before deploying this branch: the customer cancel route needs the new tables and blocks every cancel without them.
2. On the **test** backend set (names only, choose your own values):
   `KIOSK_ENABLED_SERVER=true`, `KIOSK_TOKEN_PEPPER`, `KIOSK_ALLOW_MOCK_PRINTER=true`, `BAKONG_MODE=sandbox`.
   Never set the last two in production. The first two stay unset in production until approved.
3. As a manager: `POST /api/manager/kiosks {"label":"Front desk","cinemaId":1}` returns a one-time setup code (15 minutes).
   The kiosk then prints tickets for that cinema only. To set the same kiosk up again, use
   `POST /api/manager/kiosks/:id/setup-code`. Staff must unlock the kiosk screen before it can scan or print.
   To block a kiosk that looks tampered with: `POST /api/manager/kiosks/:id/lock {"reason":"...","lockedUntil":"2030-01-01T00:00:00+07:00"}`;
   `.../:id/unlock` lifts it early.
4. On the kiosk PC: `node agent.js enroll <setupCode> --backend https://<test-backend>` then `node agent.js`.
5. Frontend: `npm run dev -- --port 5175`, open `http://localhost:5175/kiosk`.

## Getting a test QR

1. As a customer, book seats with payment method KHQR.
2. As a manager: `POST /api/kiosk/sandbox/confirm-payment {"bookingId": N}`.
3. As that customer: `POST /api/bookings/N/kiosk-ticket/issue` returns `token`. Show it as a QR code.
   `.../reissue` gives a new token and the old one stops working.

The key and config are in `~/.lotus-kiosk/` (outside the repo). On Windows the key is protected only by
your user account's folder permissions; it is not encrypted with the OS credential store.
The agent accepts requests from `http://localhost:5175` and `http://127.0.0.1:5175`; add
`"allowedOrigins": [...]` to `agent.json` for another address.

## Heartbeat (agent 0.2.0)
While it runs, the agent sends a signed `POST /api/kiosk/heartbeat` every 60 seconds with the same key and counter as every other call, so the server (and Manager > Kiosks, and Superadmin > System Status) can show Online, Stale, Offline or Locked. A failure is logged once per change and never stops the agent. It says the agent reached the server, not that the printer or scanner works. Update the agent on a kiosk PC by stopping it, copying `agent.js`, and starting it again; an agent already running keeps working without a heartbeat (the kiosk then shows "Unknown – update required", never Offline).
