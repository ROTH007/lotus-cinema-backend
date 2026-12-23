# Backup and restore tool (PostgreSQL)

Code: [backend/ops/backup/](../backend/ops/backup/). Nothing here contains a key, a password, a connection string or a storage location; those stay with the owner.

## What a backup holds
One PostgreSQL custom-format dump taken inside a single repeatable-read snapshot: tables and data, column defaults, constraints, indexes, **sequences with their exact current values**, **functions and triggers** (the append-only and account-guard rules), owners and privileges. In the same snapshot a **fingerprint** is computed: row count and hash of every table, hashes of the schema objects, every sequence value, the business receipt counters, financial totals, account statuses. A manifest holds the SHA-256 of each file. The archive is encrypted to a GnuPG **public** key; the private key is never on the machine that makes backups.

Two kinds of counters are kept apart on purpose:
- **Sequences** (`sale_id`, `user_id`, `audit_id` ...) are technical id generators inside PostgreSQL. A restore must set them to the exact source value so an issued id is never issued again.
- **Receipt counters** (`pos_receipt_counters`, `pos_void_counters`) are ordinary rows the application increments per cinema and day. They restore with the data and are checked against the receipts (no gap, no duplicate).

**Consistency under load.** Table data and receipt counters are read in one snapshot, so a concurrent sale is either wholly in the backup or wholly out. Sequences are the exception: they are not transactional, so a sale committed a moment after the snapshot can already have moved them. The dump stores each sequence at the moment it reads it, which is never behind the ids the snapshot holds; the fingerprint therefore carries the value read back from the dump (and notes how many sequences moved), so a busy database does not give a false alarm and an id is never issued twice after a restore. `ops/backup/concurrency-check.js` proves this on a temporary database with 8 concurrent writers (rolled-back sales included).

Not in a backup: roles of the managed database service (they belong to the service and cannot be recreated; the application owner role is recreated by the drill), Render and Vercel settings, OAuth clients, kiosk device keys, `.env` files.

## Commands (PostgreSQL 18 client tools and `gpg` needed; see `LOTUS_PG_BIN`, `LOTUS_GPG`)
```
node ops/backup/backup.js --name <label> --expect-endpoint <ep-...> --env-file <.env> --url-var DATABASE_URL --out <folder> --recipient <gpg key>
node ops/backup/restore-drill.js --backup <file.tar.gpg> --work <folder> [--gnupghome <dir>] [--app-drill] [--failure-tests ...]
```
`backup.js` is read-only, refuses an endpoint you did not name, uses the direct (not pooled) host, never writes unencrypted output and never deletes anything.

`restore-drill.js` creates its own temporary PostgreSQL on 127.0.0.1 (random port, throw-away certificate), restores into it, compares the copy with the fingerprint, checks that the database rules still refuse (changing a sale, deleting an audit row, removing the last Superadmin ...), optionally starts the real backend against the copy and runs a sale, a void and the account lifecycle, and deletes everything it created. **It has no option to restore into any other database.** Restored content is never executed against a live database.

## Retention rule (`planRetention` in `lib.js`)
Daily 14, weekly 8, monthly 12, and one copy before every migration for 90 days. The tool only computes the plan; it does not delete backups. Financial records have a longer legal retention that is kept separately.
