'use strict';

/**
 * Classify Plan 14 fixture attempts without retaining terminal contents.
 */

const FAILURE_CLASSES = Object.freeze([
  'precheck_refused',
  'paste_ipc_error',
  'paste_not_received',
  'composer_not_rendered',
  'composer_parser_mismatch',
  'authorization_identity_invalidated',
  'enter_never_attempted',
  'enter_attempted_unconfirmed',
  'enter_arrived_receiver_not_submitted',
  'submitted_without_application_receipt',
  'unknown'
]);

function observedCount(receiver, primary, alias) {
  const value = receiver?.[primary] ?? receiver?.[alias];
  return Number.isInteger(value) && value >= 0 ? value : null;
}

function enterAttemptState(delivery = {}) {
  if (delivery.enter_attempted_proof === true ||
      delivery.enter_reservation_id ||
      delivery.evidence?.some(event =>
        ['enter_attempted', 'enter_accepted'].includes(event.state))) {
    return true;
  }
  if (delivery.failed_phase === 'paste_accepted' &&
      delivery.evidence?.some(event => event.state === 'paste_accepted')) {
    return false;
  }
  return null;
}

function classifyFailure(_error, delivery = {}, context = {}) {
  const receiver = context.receiver || null;
  const pasted = observedCount(receiver, 'pasted', 'paste_count');
  const entered = observedCount(receiver, 'entered', 'enter_count');
  const read = observedCount(receiver, 'read', 'read_count');
  const enterAttempted = typeof context.enter_attempted === 'boolean'
    ? context.enter_attempted
    : enterAttemptState(delivery);

  if (context.eligible !== true) return 'precheck_refused';
  if (context.paste_exit_code != null && context.paste_exit_code !== 0) {
    return 'paste_ipc_error';
  }
  if (context.authorization_identity_invalidated === true) {
    return 'authorization_identity_invalidated';
  }
  if (context.composer_rendered === false) return 'composer_not_rendered';
  if (context.composer_parser_mismatch === true) {
    return 'composer_parser_mismatch';
  }
  if (context.application_receipt === false && entered > 0) {
    return 'submitted_without_application_receipt';
  }
  if (pasted === 0) return 'paste_not_received';
  if (pasted == null || entered == null || read == null) return 'unknown';
  if (entered === 0 && enterAttempted === true) {
    return 'enter_attempted_unconfirmed';
  }
  if (entered === 0 && enterAttempted === false) {
    return 'enter_never_attempted';
  }
  if (entered === 0) return 'unknown';
  if (read === 0) return 'enter_arrived_receiver_not_submitted';
  return 'unknown';
}

function summarizeAttempts(attempts) {
  const summary = {
    total: attempts.length,
    eligible: 0,
    confirmed: 0,
    refused: 0,
    eligible_failures: 0,
    denominator_invariants: { valid: true, violations: [] },
    failure_classes: Object.fromEntries(
      FAILURE_CLASSES.map(name => [name, 0])
    )
  };

  for (const attempt of attempts) {
    if (typeof attempt.eligible !== 'boolean') {
      summary.denominator_invariants.violations.push('eligible_not_boolean');
    }
    if (![true, false, null].includes(attempt.enter_attempted)) {
      summary.denominator_invariants.violations.push(
        'enter_attempted_not_tristate'
      );
    }
    if (attempt.outcome === 'confirmed' && attempt.eligible !== true) {
      summary.denominator_invariants.violations.push('ineligible_confirmed');
    }
    if (attempt.outcome === 'confirmed' && attempt.enter_attempted !== true) {
      summary.denominator_invariants.violations.push(
        'confirmed_without_enter_attempt'
      );
    }
    if (attempt.outcome === 'confirmed' && attempt.failure_class) {
      summary.denominator_invariants.violations.push('confirmed_has_failure');
    }
    if (attempt.outcome === 'refused' &&
        !FAILURE_CLASSES.includes(attempt.failure_class)) {
      summary.denominator_invariants.violations.push('refused_without_class');
    }
    if (attempt.eligible === true) summary.eligible += 1;
    if (attempt.outcome === 'confirmed') summary.confirmed += 1;
    if (attempt.outcome === 'refused') summary.refused += 1;
    if (attempt.eligible === true && attempt.outcome !== 'confirmed') {
      summary.eligible_failures += 1;
    }
    if (FAILURE_CLASSES.includes(attempt.failure_class)) {
      summary.failure_classes[attempt.failure_class] += 1;
    }
  }
  summary.denominator_invariants.valid =
    summary.denominator_invariants.violations.length === 0;
  return summary;
}

module.exports = {
  FAILURE_CLASSES,
  classifyFailure,
  enterAttemptState,
  summarizeAttempts
};
