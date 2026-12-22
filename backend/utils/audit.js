// One row in the append-only audit_log (kiosk_phase2 migration). Pass the transaction's db so the row commits with the work.
async function auditUser(db, userId, action, entity, entityId, detail, severity = 'INFO', ip = null) {
  await db
    .prepare('INSERT INTO audit_log (actor_type,actor_id,action,entity,entity_id,severity,detail_json,ip,created_at) VALUES (?,?,?,?,?,?,?,?,?)')
    .run('USER', userId, action, entity, entityId, severity, JSON.stringify(detail || {}), ip, new Date().toISOString());
}

module.exports = { auditUser };

// Same table, written by the system itself (an approval that ran out of time): no signed-in user to name.
async function auditSystem(db, action, entity, entityId, detail, severity = 'INFO') {
  await db
    .prepare('INSERT INTO audit_log (actor_type,actor_id,action,entity,entity_id,severity,detail_json,ip,created_at) VALUES (?,?,?,?,?,?,?,?,?)')
    .run('SYSTEM', null, action, entity, entityId, severity, JSON.stringify(detail || {}), null, new Date().toISOString());
}

module.exports.auditSystem = auditSystem;
