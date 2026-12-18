-- Undo sql/users_cinema_scope.postgres.sql. Run it only if that migration was applied and must be withdrawn.
-- Every scoped manager becomes a head manager again once the column is gone, so assign nobody before running it.
DROP INDEX IF EXISTS users_cinema_id_idx;
ALTER TABLE users DROP CONSTRAINT IF EXISTS users_cinema_id_fkey;
ALTER TABLE users DROP COLUMN IF EXISTS cinema_id;
