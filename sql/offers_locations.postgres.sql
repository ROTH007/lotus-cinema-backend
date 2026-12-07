-- Offers and Locations — PostgreSQL / Neon.
-- NOT RUN YET. Run by hand when you decide (e.g. Neon SQL editor), in this order:
--   1. sql/site_images.postgres.sql      (uploaded images)
--   2. sql/coupons_dates.postgres.sql    (coupon start/end dates)
--   3. this file
-- Take a Neon snapshot first. Safe to re-run: IF NOT EXISTS. Changes no existing table.
-- Starts empty: the Offers and Locations pages show their empty states until the
-- manager adds rows in Manager -> Offers / Locations.
--
-- Dates are 'YYYY-MM-DD' text (whole days, Cambodia time). NULL = no limit.
-- The code never writes created_at; the column default fills it.

CREATE TABLE IF NOT EXISTS offers (
  offer_id       SERIAL PRIMARY KEY,
  title          VARCHAR(120)  NOT NULL,
  title_km       VARCHAR(120),
  description    VARCHAR(1000),
  description_km VARCHAR(1000),
  terms          VARCHAR(1000),
  terms_km       VARCHAR(1000),
  category       VARCHAR(10)   NOT NULL DEFAULT 'tickets' CHECK (category IN ('tickets', 'snacks', 'combos')),
  discount_label VARCHAR(30),
  is_featured    SMALLINT      NOT NULL DEFAULT 0 CHECK (is_featured IN (0, 1)),
  image_url      VARCHAR(1000),
  coupon_id      INTEGER REFERENCES coupons(coupon_id),
  start_at       VARCHAR(10),
  end_at         VARCHAR(10),
  is_active      SMALLINT      NOT NULL DEFAULT 0 CHECK (is_active IN (0, 1)),
  sort_order     INTEGER       NOT NULL DEFAULT 0,
  created_at     TIMESTAMP     NOT NULL DEFAULT (NOW() AT TIME ZONE 'UTC')
);

CREATE TABLE IF NOT EXISTS branches (
  branch_id  SERIAL PRIMARY KEY,
  name       VARCHAR(120)  NOT NULL,
  name_km    VARCHAR(120),
  address    VARCHAR(300)  NOT NULL,
  address_km VARCHAR(300),
  phone      VARCHAR(30),
  hours      VARCHAR(100),
  hours_km   VARCHAR(100),
  image_url  VARCHAR(1000),
  map_url    VARCHAR(1000),
  cinema_id  INTEGER REFERENCES cinemas(cinema_id),
  is_active  SMALLINT      NOT NULL DEFAULT 0 CHECK (is_active IN (0, 1)),
  sort_order INTEGER       NOT NULL DEFAULT 0,
  created_at TIMESTAMP     NOT NULL DEFAULT (NOW() AT TIME ZONE 'UTC')
);

-- Rollback (only after the backend that uses them is reverted):
--   DROP TABLE IF EXISTS branches;
--   DROP TABLE IF EXISTS offers;
