// Official user roles. These must match the values stored in users.role.
// Do not add a role here without the matching authorization decision.
const ROLES = Object.freeze({
  CUSTOMER: 'CUSTOMER',
  MANAGER: 'MANAGER',
  TICKET_STAFF: 'TICKET_STAFF',
  SUPERADMIN: 'SUPERADMIN',
});

const ALL_ROLES = Object.freeze(Object.values(ROLES));

module.exports = { ROLES, ALL_ROLES };
