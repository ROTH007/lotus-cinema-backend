-- Rollback for sql/branch_closure_requests.postgres.sql and sql/users_role_check.postgres.sql.
--
-- Written only. NOT run. Run only after the code that uses these objects is reverted,
-- and only with a separate approval. Take a backup branch first.
--
-- Before dropping users_role_check, any SUPERADMIN account must be demoted by an
-- approved action (this file does not change any user).

DROP INDEX IF EXISTS branch_closure_one_pending;
DROP INDEX IF EXISTS branch_closure_requests_requester;
DROP TABLE IF EXISTS branch_closure_requests;

ALTER TABLE users DROP CONSTRAINT IF EXISTS users_role_check;
