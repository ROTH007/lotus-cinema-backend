// The six kiosk tables (plan section 8). One source for both dialects:
// the SQLite demo runs tables('INTEGER PRIMARY KEY AUTOINCREMENT') + SQLITE_TRIGGERS,
// and sql/kiosk_phase2.postgres.sql is generated from postgresSql() (node kiosk/schema.js).
// The primary key is always the first column (postgres-adapter relies on it).
const tables = (pk) => `
CREATE TABLE IF NOT EXISTS payment_verifications (
  verification_id ${pk},
  booking_id INTEGER NOT NULL REFERENCES bookings(booking_id),
  payment_id INTEGER NOT NULL REFERENCES payments(payment_id),
  source TEXT NOT NULL DEFAULT 'BAKONG',
  result TEXT NOT NULL CHECK (result IN ('VERIFIED','NOT_FOUND','MISMATCH','UNREACHABLE')),
  expected_amount REAL,
  observed_amount REAL,
  currency TEXT,
  bakong_md5 TEXT,
  tx_hash TEXT,
  checked_at TEXT NOT NULL,
  checked_for TEXT NOT NULL CHECK (checked_for IN ('ISSUE','VERIFY','PRINT_START','STAFF')),
  is_binding INTEGER NOT NULL DEFAULT 0 CHECK (is_binding IN (0,1)),
  review_status TEXT NOT NULL DEFAULT 'NONE' CHECK (review_status IN ('NONE','REVIEW_REQUIRED')),
  review_flagged_at TEXT,
  review_trigger TEXT CHECK (review_trigger IN ('AMOUNT_MISMATCH','STAFF_FLAG','LATE_PAYMENT')),
  payment_received_at TEXT,
  booking_closed_at TEXT,
  booking_closed_basis TEXT CHECK (booking_closed_basis IN ('EXPIRES_AT','OBSERVED')),
  last_checked_at TEXT,
  detail_json TEXT
);
CREATE INDEX IF NOT EXISTS ix_pv_booking ON payment_verifications (booking_id, checked_at);
CREATE INDEX IF NOT EXISTS ix_pv_review ON payment_verifications (review_status);
CREATE UNIQUE INDEX IF NOT EXISTS ux_pv_binding ON payment_verifications (booking_id) WHERE is_binding = 1;
CREATE UNIQUE INDEX IF NOT EXISTS ux_pv_tx ON payment_verifications (tx_hash) WHERE tx_hash IS NOT NULL AND result = 'VERIFIED';

CREATE TABLE IF NOT EXISTS kiosk_devices (
  device_id ${pk},
  label TEXT NOT NULL UNIQUE,
  location TEXT,
  cinema_id INTEGER REFERENCES cinemas(cinema_id),
  status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','NEEDS_BRANCH','ACTIVE','REVOKED')),
  public_key TEXT,
  prev_public_key TEXT,
  prev_key_valid_until TEXT,
  setup_code_hash TEXT,
  setup_code_expires_at TEXT,
  setup_code_used_at TEXT,
  last_counter INTEGER NOT NULL DEFAULT 0,
  failed_count INTEGER NOT NULL DEFAULT 0,
  locked_until TEXT,
  lock_count INTEGER NOT NULL DEFAULT 0,
  last_failed_at TEXT,
  last_seen_at TEXT,
  agent_version TEXT,
  key_rotated_at TEXT,
  rotate_required INTEGER NOT NULL DEFAULT 0,
  created_by INTEGER NOT NULL REFERENCES users(user_id),
  created_at TEXT NOT NULL,
  revoked_at TEXT,
  revoked_by INTEGER REFERENCES users(user_id),
  revoke_reason TEXT
);
CREATE INDEX IF NOT EXISTS ix_kd_status ON kiosk_devices (status);
CREATE UNIQUE INDEX IF NOT EXISTS ux_kd_setup ON kiosk_devices (setup_code_hash) WHERE setup_code_hash IS NOT NULL;

CREATE TABLE IF NOT EXISTS kiosk_tickets (
  kiosk_ticket_id ${pk},
  booking_id INTEGER NOT NULL UNIQUE REFERENCES bookings(booking_id),
  verification_id INTEGER NOT NULL REFERENCES payment_verifications(verification_id),
  token_hash TEXT NOT NULL UNIQUE,
  prev_token_hash TEXT,
  token_version INTEGER NOT NULL DEFAULT 1,
  token_status TEXT NOT NULL DEFAULT 'ISSUED' CHECK (token_status IN ('ISSUED','REVOKED','EXPIRED','USED')),
  print_status TEXT NOT NULL DEFAULT 'ISSUED' CHECK (print_status IN ('ISSUED','PRINTING','PRINTED','UNCERTAIN','FAILED_NEEDS_STAFF','REVIEW_REQUIRED')),
  expires_at TEXT NOT NULL,
  expiry_basis TEXT NOT NULL CHECK (expiry_basis IN ('RUNTIME','FALLBACK')),
  fallback_used INTEGER NOT NULL DEFAULT 0 CHECK (fallback_used IN (0,1)),
  print_attempts INTEGER NOT NULL DEFAULT 0,
  print_session_id TEXT UNIQUE,
  print_started_at TEXT,
  printed_at TEXT,
  device_id INTEGER REFERENCES kiosk_devices(device_id),
  revoked_at TEXT,
  revoke_reason TEXT,
  created_at TEXT NOT NULL,
  rotated_at TEXT
);
CREATE INDEX IF NOT EXISTS ix_kt_print ON kiosk_tickets (print_status);
CREATE INDEX IF NOT EXISTS ix_kt_token ON kiosk_tickets (token_status, expires_at);
CREATE INDEX IF NOT EXISTS ix_kt_fallback ON kiosk_tickets (fallback_used);

CREATE TABLE IF NOT EXISTS kiosk_print_events (
  event_id ${pk},
  kiosk_ticket_id INTEGER NOT NULL REFERENCES kiosk_tickets(kiosk_ticket_id),
  device_id INTEGER REFERENCES kiosk_devices(device_id),
  print_session_id TEXT,
  action TEXT NOT NULL CHECK (action IN ('PRINT_START','PRINT_RESULT','SWEEP')),
  idempotency_key TEXT NOT NULL,
  request_hash TEXT,
  response_status INTEGER,
  response_json TEXT,
  outcome TEXT,
  evidence_json TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (kiosk_ticket_id, action, idempotency_key)
);
CREATE INDEX IF NOT EXISTS ix_kpe_ticket ON kiosk_print_events (kiosk_ticket_id, created_at);

CREATE TABLE IF NOT EXISTS staff_actions (
  action_id ${pk},
  kiosk_ticket_id INTEGER NOT NULL REFERENCES kiosk_tickets(kiosk_ticket_id),
  actor_user_id INTEGER NOT NULL REFERENCES users(user_id),
  actor_role TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('RETRY','MARK_PRINTED','FLAG_INVESTIGATION')),
  reason TEXT NOT NULL CHECK (length(trim(reason)) >= 10),
  physical_check INTEGER NOT NULL CHECK (physical_check IN (0,1)),
  from_print_status TEXT,
  to_print_status TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_sa_ticket ON staff_actions (kiosk_ticket_id, created_at);

CREATE TABLE IF NOT EXISTS audit_log (
  audit_id ${pk},
  actor_type TEXT NOT NULL CHECK (actor_type IN ('USER','DEVICE','SYSTEM')),
  actor_id INTEGER,
  action TEXT NOT NULL,
  entity TEXT NOT NULL,
  entity_id INTEGER,
  severity TEXT NOT NULL DEFAULT 'INFO' CHECK (severity IN ('INFO','WARN','ALERT')),
  detail_json TEXT,
  ip TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_al_entity ON audit_log (entity, entity_id, created_at);
CREATE INDEX IF NOT EXISTS ix_al_severity ON audit_log (severity, created_at);
`;

const SQLITE_TRIGGERS = `
CREATE TRIGGER IF NOT EXISTS audit_log_no_update BEFORE UPDATE ON audit_log BEGIN SELECT RAISE(ABORT, 'audit_log is append-only'); END;
CREATE TRIGGER IF NOT EXISTS audit_log_no_delete BEFORE DELETE ON audit_log BEGIN SELECT RAISE(ABORT, 'audit_log is append-only'); END;
`;

const POSTGRES_TRIGGERS = `
CREATE OR REPLACE FUNCTION audit_log_append_only() RETURNS trigger AS $$
BEGIN RAISE EXCEPTION 'audit_log is append-only'; END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS audit_log_no_change ON audit_log;
CREATE TRIGGER audit_log_no_change BEFORE UPDATE OR DELETE ON audit_log
  FOR EACH ROW EXECUTE FUNCTION audit_log_append_only();
`;

const postgresSql = () =>
  `-- Kiosk Phase 2 (Postgres). GENERATED from backend/kiosk/schema.js. Run by hand, on a test branch, after a snapshot.\n` +
  `BEGIN;\n${tables('SERIAL PRIMARY KEY')}${POSTGRES_TRIGGERS}COMMIT;\n`;

module.exports = { tables, SQLITE_TRIGGERS, postgresSql };

if (require.main === module) process.stdout.write(postgresSql());
