// Recognise common database errors across SQLite, Postgres (Neon) and Oracle.

const msg = (e) => String((e && e.message) || '');
const code = (e) => String((e && e.code) || '');

// A table doesn't exist yet (Neon/Oracle before its SQL file is run).
const isMissingTable = (e) => /no such table|does not exist|ORA-00942/i.test(msg(e)) && !isMissingColumn(e);

// A column doesn't exist yet (e.g. coupons.start_at before sql/coupons_dates.*.sql).
function isMissingColumn(e) {
  return /no such column|has no column named|column .* does not exist|ORA-00904/i.test(msg(e));
}

// UNIQUE / primary key violated.
const isUniqueViolation = (e) =>
  code(e) === 'SQLITE_CONSTRAINT_UNIQUE' || code(e) === '23505' || /ORA-00001|UNIQUE constraint failed/i.test(msg(e));

// A row is still referenced by another table.
const isForeignKeyViolation = (e) =>
  code(e) === 'SQLITE_CONSTRAINT_FOREIGNKEY' || code(e) === '23503' || /ORA-02292|FOREIGN KEY constraint failed/i.test(msg(e));

module.exports = { isMissingTable, isMissingColumn, isUniqueViolation, isForeignKeyViolation };
