// Security events: one JSON line on stdout (Render's log viewer) and, when record is true, a row in the append-only
// audit_log that already exists. Recording never breaks the request: if audit_log is missing or the insert fails, the stdout line remains.
// Never put a password, token or the raw text typed in the sign-in box in here (people paste passwords into the username field):
// use fingerprint() for that text.
const crypto = require('crypto');
const { getDb } = require('../db');
const { auditUser, auditSystem } = require('./audit');

const fingerprint = (text) => crypto.createHash('sha256').update(String(text).trim().toLowerCase()).digest('hex').slice(0, 12);

// userId: who did it (or whose sign-in it was). entityId: the account the audit row is filed under (the target of an action), default userId.
function securityEvent(type, { userId = null, entityId = userId, ip = null, severity = 'INFO', detail = {}, record = false } = {}) {
  console.log(JSON.stringify({ security: type, at: new Date().toISOString(), severity, userId, ip, ...detail }));
  if (!record) return Promise.resolve();
  return Promise.resolve()
    .then(() => (userId ? auditUser(getDb(), userId, type, 'user', entityId, detail, severity, ip) : auditSystem(getDb(), type, 'auth', null, { ...detail, ip }, severity)))
    .catch(() => {});
}

module.exports = { securityEvent, fingerprint };
