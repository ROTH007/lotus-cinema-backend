# Continuous integration

Both repositories (this one and the frontend) run GitHub Actions on every push and pull request to `phase2` and `main`, and every Monday.

| Repository | Job | Steps |
|---|---|---|
| backend | Backend tests | refuse to run if a database URL is in the environment; check every `*.test.js` is in `npm test`; `npm ci`; `npm test` |
| backend | Dependency audit (runtime packages) | `npm run audit:gate` |
| frontend | Lint, tests, build | `npm ci`; `npm run lint`; `npm test`; `npm run build` |
| frontend | Dependency audit (runtime packages) | `npm run audit:gate` |

## Rules the workflows follow
- **No secrets and no real database.** The backend suite uses throw-away SQLite files and an in-memory Postgres engine (PGlite, `backend/pos/pgEngine.test.js`). No test reads `DATABASE_URL`, `TEST_DATABASE_URL` or `.env`. The first step fails the job if a variable in the runner looks like a database URL; it prints only the variable's name, never its value. Never add a database URL to a workflow.
- **Least privilege.** Workflow permissions are `{}`; each job asks for `contents: read` only. Checkout does not keep the token (`persist-credentials: false`). No `pull_request_target`.
- **Pinned actions.** Every `uses:` is a full commit SHA with the release in a comment. Update them deliberately, after checking the release notes; never switch to a moving tag.
- **The real-pool concurrency check** (`backend/pos/pgVoidPoolCheck.js`) is manual and local. It needs a credential for an isolated database branch and that must not live in GitHub.

## Dependency gate
`scripts/audit-gate.mjs` runs `npm audit --omit=dev` and compares the result with `audit-baseline.json` (advisory id, package, severity). It fails on any new high or critical advisory, fails if the audit cannot run, and lists baseline entries that were fixed so they can be deleted. To change the baseline: fix the package, then run `node scripts/audit-gate.mjs --write-baseline` and review the diff. Never add an entry without a reason in the commit message.

## Frontend lint
`npm run lint` fails on any new error or warning. The problems that existed when the gate was introduced are recorded in `eslint-suppressions.json` (errors) and capped by `--max-warnings` (warnings); see the frontend `docs/lint-baseline.md`. Fixing one also fails until the baseline is pruned (`npx eslint . --prune-suppressions`, lower the cap), so it only shrinks.

## Run the same checks locally
Backend: `cd backend && npm ci && npm test && npm run audit:gate`.
Frontend: `npm ci && npm run lint && npm test && npm run build && npm run audit:gate`.
`kiosk-agent/agent.test.js` binds `127.0.0.1:4002`; stop any running `node agent.js` first, or those tests fail with `EADDRINUSE`.

## Notes
- GitHub runs scheduled workflows only from the default branch (`main`).
- Branch protection and required checks are repository settings, not files; they are not part of this repository.
