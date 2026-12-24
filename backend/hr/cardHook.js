// What HR-1 routes need to know about HR-4a cards. Nothing here runs unless the cards table exists: before the HR-4a SQL is run on a database, cardsAvailable()
// answers false and the end-of-employment route behaves exactly as before.
const { isMissingTable } = require('../utils/dbErrors');

// Probed OUTSIDE any transaction (a failed statement inside a Postgres transaction would abort it).
async function cardsAvailable(db) {
  try { await db.prepare('SELECT 1 AS x FROM employee_cards LIMIT 1').get(); return true; }
  catch (e) { if (isMissingTable(e)) return false; throw e; }
}

// The person's issued card, if any. Ending the employment revokes it (the database trigger does the revoking; the route only writes the audit row).
const issuedCard = (db, employeeId) => db.prepare("SELECT card_id FROM employee_cards WHERE employee_id = ? AND status = 'ISSUED'").get(employeeId);

module.exports = { cardsAvailable, issuedCard };
