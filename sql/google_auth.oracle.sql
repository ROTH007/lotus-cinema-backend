-- Google sign-in (Oracle 12c+).  *** UNTESTED ***
-- Run ONCE by hand in SQL Developer, as the schema that owns USERS.
-- Changes only the users table; no rows are touched.
--   ORA-01430 on an ADD = that column already exists (harmless).
--   ORA-01451 on the MODIFY = password_hash is already nullable (harmless).
--   ORA-00955 on the INDEX = it already exists (harmless).

ALTER TABLE users ADD (google_id VARCHAR2(255 CHAR));
ALTER TABLE users ADD (picture_url VARCHAR2(500 CHAR));
ALTER TABLE users MODIFY (password_hash NULL);
CREATE UNIQUE INDEX idx_users_google_id ON users (google_id);
