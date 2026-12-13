// Print state machine (pure). No event leaves REVIEW_REQUIRED or PRINTED.
const MAX_NOT_STARTED = 2;
const PRINT_DEADLINE_MS = 120_000;

const TABLE = {
  ISSUED: { START: 'PRINTING', FLAG: 'REVIEW_REQUIRED' },
  PRINTING: { COMPLETED: 'PRINTED', NOT_STARTED: 'ISSUED', UNKNOWN: 'UNCERTAIN', TIMEOUT: 'UNCERTAIN', FAILED: 'FAILED_NEEDS_STAFF' },
  UNCERTAIN: { MARK_PRINTED: 'PRINTED', RETRY: 'ISSUED', FLAG: 'REVIEW_REQUIRED' },
  FAILED_NEEDS_STAFF: { MARK_PRINTED: 'PRINTED', RETRY: 'ISSUED', FLAG: 'REVIEW_REQUIRED' },
  PRINTED: {},
  REVIEW_REQUIRED: {},
};

// Next state, or null when the transition is not allowed. `attempts` = earlier failed starts.
function next(state, event, attempts = 0) {
  if (state === 'PRINTING' && event === 'NOT_STARTED' && attempts + 1 >= MAX_NOT_STARTED) return 'FAILED_NEEDS_STAFF';
  return TABLE[state]?.[event] ?? null;
}

module.exports = { next, TABLE, MAX_NOT_STARTED, PRINT_DEADLINE_MS };
