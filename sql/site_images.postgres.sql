-- Shared uploaded images (POST /api/images) — PostgreSQL / Neon.
-- NOT RUN YET. Run by hand when you decide. Safe to re-run: IF NOT EXISTS.
-- Changes no other table. Same style as promo_popup_images.
-- Images are base64 text, max 1 MB before encoding (enforced by the API).
-- The code never writes created_at; the column default fills it.

CREATE TABLE IF NOT EXISTS site_images (
  image_id   SERIAL PRIMARY KEY,
  mime       VARCHAR(20) NOT NULL CHECK (mime IN ('image/jpeg', 'image/png', 'image/webp')),
  data       TEXT        NOT NULL,
  created_at TIMESTAMP   NOT NULL DEFAULT (NOW() AT TIME ZONE 'UTC')
);

-- Rollback (after the backend that uses it is reverted):
--   DROP TABLE IF EXISTS site_images;
