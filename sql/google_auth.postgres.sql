-- Google sign-in (Postgres / Neon).
-- Run ONCE by hand (Neon SQL editor), after taking a Neon snapshot.
-- Safe to run twice. Changes only the users table; no rows are touched.
--
-- 1. google_id: the Google account id ("sub") of a linked/Google-only user.
-- 2. picture_url: the Google profile photo, shown in Manager -> Customers.
-- 3. password_hash may be NULL: Google-only accounts have no password.

ALTER TABLE users ADD COLUMN IF NOT EXISTS google_id TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS picture_url TEXT;
ALTER TABLE users ALTER COLUMN password_hash DROP NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_google_id ON users (google_id);
