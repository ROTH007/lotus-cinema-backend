// Shared fixture for the POS tests: an in-memory SQLite database with the real POS schema and a few users, items and branches.
// Users: 1,2 tills at cinema 1; 3 till at cinema 2; 4 branch manager of cinema 1; 5 head manager; 6 superadmin; 7 customer;
// 8 till with no cinema; 9 ticket staff; 10 branch manager of cinema 2.
const Database = require('better-sqlite3');
const { tables, SQLITE_TRIGGERS } = require('../pos/schema');
const voids = require('../pos/voidSchema');
const kioskTriggers = require('../kiosk/schema').SQLITE_TRIGGERS;

// Same BEGIN / COMMIT wrapper as db/index.js asyncWrap, over a raw better-sqlite3 handle.
function wrap(raw, hook) {
  return {
    prepare(sql) {
      const st = raw.prepare(sql);
      const run = (m) => async (...p) => {
        if (hook) await hook(sql);
        return st[m](...p);
      };
      return { get: run('get'), all: run('all'), run: run('run') };
    },
    transaction(fn) {
      return async (...a) => {
        raw.exec('BEGIN');
        try {
          const out = await fn(...a);
          raw.exec('COMMIT');
          return out;
        } catch (e) {
          try { raw.exec('ROLLBACK'); } catch {}
          throw e;
        }
      };
    },
    raw,
  };
}

function freshDb(hook) {
  const raw = new Database(':memory:');
  raw.pragma('foreign_keys = ON');
  raw.exec(`
    CREATE TABLE cinemas (cinema_id INTEGER PRIMARY KEY, name TEXT);
    INSERT INTO cinemas VALUES (1,'Aeon'),(2,'Chip Mong');
    CREATE TABLE users (user_id INTEGER PRIMARY KEY, username TEXT, role TEXT, cinema_id INTEGER REFERENCES cinemas(cinema_id), full_name TEXT, status TEXT NOT NULL DEFAULT 'ACTIVE', token_version INTEGER NOT NULL DEFAULT 0, must_change_password INTEGER NOT NULL DEFAULT 0, password_expires_at TEXT, password_changed_at TEXT, status_reason TEXT, status_changed_at TEXT, status_changed_by INTEGER);
    INSERT INTO users (user_id, username, role, cinema_id) VALUES (1,'cashA','POS_STAFF',1),(2,'cashB','POS_STAFF',1),(3,'cashC','POS_STAFF',2),
      (4,'mgr1','MANAGER',1),(5,'head','MANAGER',NULL),(6,'boss','SUPERADMIN',NULL),(7,'cust','CUSTOMER',NULL),
      (8,'nocin','POS_STAFF',NULL),(9,'ticket','TICKET_STAFF',NULL),(10,'mgr2','MANAGER',2);
    UPDATE users SET full_name = 'Sok Dara' WHERE user_id = 1;
    CREATE TABLE concessions (item_id INTEGER PRIMARY KEY, name TEXT, name_km TEXT, category TEXT, item_size TEXT, price REAL,
      image_url TEXT, description TEXT, available INTEGER DEFAULT 1);
    INSERT INTO concessions VALUES (1,'Popcorn','ពោត','POPCORN','L',4.5,NULL,NULL,1),(2,'Cola',NULL,'DRINK',NULL,2.25,NULL,NULL,1),
      (3,'Combo',NULL,'COMBO',NULL,7.99,NULL,NULL,1),(4,'Hidden',NULL,'SNACK',NULL,3,NULL,NULL,0);
    CREATE TABLE branches (branch_id INTEGER PRIMARY KEY, name TEXT, name_km TEXT, address TEXT, address_km TEXT, map_url TEXT,
      cinema_id INTEGER, is_active INTEGER DEFAULT 1, status TEXT DEFAULT 'ACTIVE', sort_order INTEGER DEFAULT 0);
    INSERT INTO branches (branch_id,name,cinema_id) VALUES (1,'Aeon Mall',1),(2,'Chip Mong',2);
    CREATE TABLE audit_log (audit_id INTEGER PRIMARY KEY AUTOINCREMENT, actor_type TEXT, actor_id INTEGER, action TEXT NOT NULL, entity TEXT,
      entity_id INTEGER, severity TEXT DEFAULT 'INFO', detail_json TEXT, ip TEXT, created_at TEXT);
  `);
  raw.exec(tables('INTEGER PRIMARY KEY AUTOINCREMENT') + SQLITE_TRIGGERS + kioskTriggers);
  raw.exec(voids.tables('INTEGER PRIMARY KEY AUTOINCREMENT', true) + voids.SQLITE_TRIGGERS);
  return wrap(raw, hook);
}

module.exports = { freshDb };
