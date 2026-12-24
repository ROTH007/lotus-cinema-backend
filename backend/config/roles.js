// Official user roles. These must match the values stored in users.role.
// Do not add a role here without the matching authorization decision.
const ROLES = Object.freeze({
  CUSTOMER: 'CUSTOMER',
  MANAGER: 'MANAGER',
  TICKET_STAFF: 'TICKET_STAFF',
  POS_STAFF: 'POS_STAFF', // food & beverage till; always tied to one cinema (users.cinema_id)
  HR: 'HR', // head-office HR officer (employee records, never tied to a cinema); no finance, POS, system or account-lifecycle rights
  SUPERADMIN: 'SUPERADMIN',
});

const ALL_ROLES = Object.freeze(Object.values(ROLES));

module.exports = { ROLES, ALL_ROLES };
