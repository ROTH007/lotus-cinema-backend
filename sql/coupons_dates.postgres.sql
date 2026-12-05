-- Coupon validity dates — PostgreSQL / Neon.
-- NOT RUN YET. Run by hand when you decide (e.g. Neon SQL editor), after a
-- Neon snapshot/backup. Safe to re-run: IF NOT EXISTS. Changes only `coupons`.
--
-- Dates are 'YYYY-MM-DD' text (whole days, Cambodia time), like the popup
-- and showtime dates. NULL = no limit. Existing coupons keep working (NULL).
-- The code reads these columns only if they exist, so the backend works
-- before and after this file is run.

ALTER TABLE coupons ADD COLUMN IF NOT EXISTS start_at VARCHAR(10);
ALTER TABLE coupons ADD COLUMN IF NOT EXISTS end_at   VARCHAR(10);

-- Rollback (only after the backend that uses them is reverted):
--   ALTER TABLE coupons DROP COLUMN IF EXISTS end_at;
--   ALTER TABLE coupons DROP COLUMN IF EXISTS start_at;
