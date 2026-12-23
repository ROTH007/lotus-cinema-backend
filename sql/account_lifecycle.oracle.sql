-- Staff account lifecycle (Oracle 12c+).  *** UNTESTED: written, never run on an Oracle database ***
-- Run ONCE by hand in SQL Developer, as the schema that owns USERS. Changes only the users table; no rows are rewritten.
--   ORA-01430 on an ADD = that column already exists (harmless).
--
-- The server FAILS CLOSED on Oracle: until these columns exist, every signed-in request is answered 503, on purpose.
-- Account status is enforced on Oracle exactly as on Postgres; what Oracle does NOT get is the database-level floor
-- (the last-active-Superadmin trigger and the no-delete trigger): there the rule is the server's alone. For that reason the
-- lifecycle ACTIONS (suspend, deactivate, reset ...) answer 501 on Oracle; reading and enforcing status works.
-- Same meaning of every column as sql/account_lifecycle.postgres.sql.

ALTER TABLE users ADD (status VARCHAR2(12 CHAR) DEFAULT 'ACTIVE' NOT NULL CONSTRAINT users_status_check CHECK (status IN ('ACTIVE','SUSPENDED','DEACTIVATED')));
ALTER TABLE users ADD (token_version NUMBER(10) DEFAULT 0 NOT NULL);
ALTER TABLE users ADD (must_change_password NUMBER(1) DEFAULT 0 NOT NULL CONSTRAINT users_must_change_check CHECK (must_change_password IN (0,1)));
ALTER TABLE users ADD (password_expires_at VARCHAR2(40 CHAR));
ALTER TABLE users ADD (password_changed_at VARCHAR2(40 CHAR));
ALTER TABLE users ADD (status_reason VARCHAR2(500 CHAR));
ALTER TABLE users ADD (status_changed_at VARCHAR2(40 CHAR));
ALTER TABLE users ADD (status_changed_by NUMBER(10));
