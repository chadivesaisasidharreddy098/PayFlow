/**
 * PayFlow — Dispute Workflow State Machine
 * Allowed transitions:
 *   completed -> disputed
 *   disputed -> under_review
 *   under_review -> refunded | rejected (compliance-only)
 */

const ALLOWED_TRANSITIONS = Object.freeze({
  completed: ['disputed'],
  disputed: ['under_review'],
  under_review: ['refunded', 'rejected'],
  refunded: [],
  rejected: []
});

const VALID_STATES = new Set(Object.keys(ALLOWED_TRANSITIONS));
const COMPLIANCE_ONLY_STATES = new Set(['refunded', 'rejected']);

function getAllowedNextStates(currentStatus) {
  return [...(ALLOWED_TRANSITIONS[currentStatus] || [])];
}

function validateDisputeTransition({ currentStatus, targetStatus, userRole }) {
  const normalizedCurrent = String(currentStatus || '').trim().toLowerCase();
  const normalizedTarget = String(targetStatus || '').trim().toLowerCase();
  const allowedNextStates = getAllowedNextStates(normalizedCurrent);

  if (!VALID_STATES.has(normalizedCurrent) || !VALID_STATES.has(normalizedTarget) || !allowedNextStates.includes(normalizedTarget)) {
    return {
      ok: false,
      statusCode: 409,
      errorCode: 'INVALID_DISPUTE_TRANSITION',
      message: `Cannot transition dispute from '${normalizedCurrent}' to '${normalizedTarget}'`,
      currentStatus: normalizedCurrent,
      targetStatus: normalizedTarget,
      allowedNextStates
    };
  }

  if (COMPLIANCE_ONLY_STATES.has(normalizedTarget) && userRole !== 'compliance') {
    return {
      ok: false,
      statusCode: 403,
      errorCode: 'ACCESS_DENIED',
      message: `Only compliance-role users may transition a dispute to '${normalizedTarget}'`,
      currentStatus: normalizedCurrent,
      targetStatus: normalizedTarget,
      allowedNextStates
    };
  }

  return {
    ok: true,
    currentStatus: normalizedCurrent,
    targetStatus: normalizedTarget,
    allowedNextStates: getAllowedNextStates(normalizedTarget)
  };
}

module.exports = {
  ALLOWED_TRANSITIONS,
  COMPLIANCE_ONLY_STATES,
  getAllowedNextStates,
  validateDisputeTransition
};
