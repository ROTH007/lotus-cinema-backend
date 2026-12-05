-- Homepage promo popups (Manager → Popup) — PostgreSQL / Neon.
-- Run ONCE by hand, e.g. in the Neon SQL editor. Safe to re-run:
-- IF NOT EXISTS skips tables that are already there. Changes no other table.
--
-- Dates are 'YYYY-MM-DD' text (whole days, Cambodia time), like show_date
-- in the app. Uploaded images are stored as base64 text (max 1 MB before
-- encoding, enforced by the API).

CREATE TABLE IF NOT EXISTS promo_popups (
  popup_id   SERIAL PRIMARY KEY,
  title      VARCHAR(120)  NOT NULL,
  image_url  VARCHAR(1000) NOT NULL,
  link_url   VARCHAR(500),
  is_active  SMALLINT      NOT NULL DEFAULT 0 CHECK (is_active IN (0, 1)),
  start_at   VARCHAR(10),
  end_at     VARCHAR(10),
  sort_order INTEGER       NOT NULL DEFAULT 0,
  created_at TIMESTAMP     NOT NULL DEFAULT (NOW() AT TIME ZONE 'UTC')
);

CREATE TABLE IF NOT EXISTS promo_popup_images (
  image_id   SERIAL PRIMARY KEY,
  mime       VARCHAR(20) NOT NULL CHECK (mime IN ('image/jpeg', 'image/png', 'image/webp')),
  data       TEXT        NOT NULL,
  created_at TIMESTAMP   NOT NULL DEFAULT (NOW() AT TIME ZONE 'UTC')
);
