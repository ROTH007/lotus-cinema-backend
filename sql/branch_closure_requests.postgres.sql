-- Branch closure and reopening requests (Phase B).
--
-- Written only. NOT run on any database yet. Test needs its own approval,
-- production needs a separate approval. Requires sql/branch_status.postgres.sql first.
-- Rollback: sql/branch_closure_requests.rollback.postgres.sql
--
-- Safe to re-run: every object is created only when missing.

CREATE TABLE IF NOT EXISTS branch_closure_requests (
  request_id   SERIAL PRIMARY KEY,
  branch_id    INTEGER NOT NULL REFERENCES branches(branch_id),
  requested_by INTEGER NOT NULL REFERENCES users(user_id),
  action       TEXT NOT NULL CHECK (action IN ('CLOSE_TEMP', 'REOPEN')),
  reason       TEXT NOT NULL CHECK (length(trim(reason)) >= 10),
  status       TEXT NOT NULL DEFAULT 'PENDING'
               CHECK (status IN ('PENDING', 'APPROVED', 'REJECTED')),
  decided_by   INTEGER REFERENCES users(user_id),
  decided_at   TIMESTAMP,
  created_at   TIMESTAMP NOT NULL DEFAULT (now() AT TIME ZONE 'UTC'),
  -- A request is undecided exactly when it has no decider.
  CHECK ((status = 'PENDING') = (decided_by IS NULL)),
  -- Nobody decides their own request.
  CHECK (decided_by IS NULL OR decided_by <> requested_by)
);

-- At most one open request per branch.
CREATE UNIQUE INDEX IF NOT EXISTS branch_closure_one_pending
  ON branch_closure_requests (branch_id) WHERE status = 'PENDING';

CREATE INDEX IF NOT EXISTS branch_closure_requests_requester
  ON branch_closure_requests (requested_by);
