-- Coupon validity dates — Oracle 12c+.
-- UNTESTED: written to match the Postgres file, never run against Oracle.
-- NOT RUN YET. Oracle has no ADD COLUMN IF NOT EXISTS: if a column already
-- exists you get ORA-01430 (harmless).
--
-- Dates are 'YYYY-MM-DD' text (whole days, Cambodia time). NULL = no limit.

ALTER TABLE coupons ADD (start_at VARCHAR2(10), end_at VARCHAR2(10));

-- Rollback:
--   ALTER TABLE coupons DROP (start_at, end_at);
