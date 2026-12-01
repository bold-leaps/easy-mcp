'use strict';

// Plan 12 reference primitive. This module is deliberately pure: callers own
// persistence, locking/CAS, authorization, transport and clock policy.

const SCHEMA_VERSION = 1;
const MAX_INTENTS = 128;
const MAX_STRING = 240;
const MAX_SCOPE_BYTES = 2048;
const MAX_PAYLOAD_BYTES = 16 * 1024;
const MAX_RESULT_BYTES = 16 * 1024;
const MAX_REVIEW_BYTES = 8 * 1024;
const MAX_STATE_BYTES = 256 * 1024;

const TRANSPORT_STATES = new Set(['queued', 'prepared', 'submitted', 'uncertain', 'refused']);
const TRANSPORT_TRANSITIONS = new Map([
  ['queued', new Set(['queued', 'prepared', 'refused'])],
  ['prepared', new Set(['prepared', 'submitted', 'uncertain', 'refused'])],
  ['submitted', new Set(['submitted'])],
  ['uncertain', new Set(['uncertain', 'submitted', 'refused'])],
  ['refused', new Set(['refused'])]
]);

class LedgerError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'LedgerError';
    this.code = code;
  }
}

function fail(code, message) {
  throw new LedgerError(code, message);
}

function clone(value) {
  return value == null ? value : JSON.parse(JSON.stringify(value));
}

function encodedBytes(value) {
  return Buffer.byteLength(JSON.stringify(value));
}

function boundedString(value, name) {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_STRING || value.includes('\u0000')) {
    fail('INVALID_FIELD', `${name} must be a non-empty string of at most ${MAX_STRING} characters`);
  }
  return value;
}

function validateScope(scope) {
  if (!scope || typeof scope !== 'object' || Array.isArray(scope)) fail('INVALID_SCOPE', 'scope is required');
  const normalized = {
    installation_id: boundedString(scope.installation_id, 'scope.installation_id'),
    workspace_id: boundedString(scope.workspace_id, 'scope.workspace_id'),
    supervisor_scope: boundedString(scope.supervisor_scope, 'scope.supervisor_scope')
  };
  if (encodedBytes(normalized) > MAX_SCOPE_BYTES) fail('SIZE_LIMIT', 'scope exceeds the size limit');
  return normalized;
}

function validatePayload(payload, name = 'payload', limit = MAX_PAYLOAD_BYTES) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) fail('INVALID_PAYLOAD', `${name} must be an object`);
  let encoded;
  try { encoded = JSON.stringify(payload); } catch { fail('INVALID_PAYLOAD', `${name} must be JSON serializable`); }
  if (Buffer.byteLength(encoded) > limit) fail('SIZE_LIMIT', `${name} exceeds the size limit`);
  return clone(payload);
}

function validateReceipt(receipt) {
  const value = validatePayload(receipt, 'receipt', MAX_RESULT_BYTES);
  const receiptId = value.receipt_id || value.event_id;
  if (typeof receiptId !== 'string' || receiptId.length === 0 || receiptId.length > MAX_STRING || receiptId.includes('\u0000')) {
    fail('INVALID_RECEIPT', 'receipt requires a bounded receipt_id or event_id');
  }
  return value;
}

function validateResult(result) {
  const value = validatePayload(result, 'result', MAX_RESULT_BYTES);
  if (!['completed', 'failed', 'cancelled'].includes(value.state)) fail('INVALID_RESULT', 'result.state must be terminal');
  if (value.summary != null) boundedString(value.summary, 'result.summary');
  return value;
}

function validateReview(review) {
  const value = validatePayload(review, 'review', MAX_REVIEW_BYTES);
  if (!['accepted', 'rejected', 'needs_followup'].includes(value.outcome)) fail('INVALID_REVIEW', 'review.outcome is invalid');
  if (value.evidence != null) boundedString(value.evidence, 'review.evidence');
  return value;
}

function validateBinding(binding) {
  if (!binding || typeof binding !== 'object' || Array.isArray(binding)) fail('INVALID_BINDING', 'target binding is required');
  const value = {
    principal_id: boundedString(binding.principal_id, 'binding.principal_id'),
    agent_instance_id: boundedString(binding.agent_instance_id, 'binding.agent_instance_id'),
    session_id: boundedString(binding.session_id, 'binding.session_id'),
    session_generation: binding.session_generation
  };
  if (!Number.isSafeInteger(value.session_generation) || value.session_generation < 1) fail('INVALID_BINDING', 'binding.session_generation is invalid');
  if (binding.agent_id != null) value.agent_id = boundedString(binding.agent_id, 'binding.agent_id');
  if (encodedBytes(value) > MAX_SCOPE_BYTES) fail('SIZE_LIMIT', 'target binding exceeds the size limit');
  return value;
}

function validateReservation(reservation) {
  if (!reservation || typeof reservation !== 'object' || Array.isArray(reservation)) fail('INVALID_RESERVATION', 'dispatch reservation is required');
  const value = {
    reservation_id: boundedString(reservation.reservation_id, 'reservation.reservation_id'),
    owner_id: boundedString(reservation.owner_id, 'reservation.owner_id'),
    attempt_id: boundedString(reservation.attempt_id, 'reservation.attempt_id'),
    fence_generation: reservation.fence_generation
  };
  if (!Number.isSafeInteger(value.fence_generation) || value.fence_generation < 1) fail('INVALID_RESERVATION', 'reservation.fence_generation is invalid');
  return value;
}

function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function assertState(state) {
  if (!state || state.schema_version !== SCHEMA_VERSION || !Number.isSafeInteger(state.revision) || state.revision < 0 || !state.intents || typeof state.intents !== 'object') {
    fail('INVALID_STATE', 'ledger state is invalid');
  }
  if (Object.keys(state.intents).length > MAX_INTENTS) fail('CAPACITY', 'ledger intent capacity reached');
  if (encodedBytes(state) > MAX_STATE_BYTES) fail('SIZE_LIMIT', 'ledger state exceeds the size limit');
  const idempotency = new Set();
  for (const [key, intent] of Object.entries(state.intents)) {
    if (!intent || intent.schema_version !== SCHEMA_VERSION) fail('INVALID_STATE', 'stored intent schema is invalid');
    const scope = validateScope(intent.scope);
    const workItemId = boundedString(intent.work_item_id, 'work_item_id');
    const attemptId = boundedString(intent.attempt_id, 'attempt_id');
    const idempotencyKey = boundedString(intent.idempotency_key, 'idempotency_key');
    if (key !== intentKey(scope, workItemId, attemptId)) fail('INVALID_STATE', 'stored intent key does not match identity');
    if (idempotency.has(idempotencyKey)) fail('INVALID_STATE', 'stored idempotency key is duplicated');
    idempotency.add(idempotencyKey);
    const payload = validatePayload(intent.payload);
    if (!TRANSPORT_STATES.has(intent.transport_state)) fail('INVALID_STATE', 'stored transport state is invalid');
    if (intent.target_binding != null) validateBinding(intent.target_binding);
    if (intent.dispatch_reservation != null) {
      const reservation = validateReservation(intent.dispatch_reservation);
      if (reservation.attempt_id !== attemptId) fail('INVALID_STATE', 'dispatch reservation attempt does not match intent');
      if (!['prepared', 'submitted', 'uncertain'].includes(intent.transport_state)) fail('INVALID_STATE', 'dispatch reservation is attached to an ineligible intent');
    }
    if (intent.fingerprint !== fingerprintFor(scope, workItemId, attemptId, idempotencyKey, payload, intent.target_binding || null)) fail('INVALID_STATE', 'stored intent fingerprint is invalid');
    if (intent.transport_state === 'submitted') {
      if (intent.receipt == null) fail('INVALID_STATE', 'submitted intent is missing receipt');
      validateReceipt(intent.receipt);
    } else if (intent.receipt != null) fail('INVALID_STATE', 'non-submitted intent contains receipt');
    if (intent.result != null) {
      if (!['submitted', 'uncertain'].includes(intent.transport_state)) fail('INVALID_STATE', 'result is attached to an undelivered intent');
      validateResult(intent.result);
    }
    if (intent.review != null) {
      if (intent.result == null) fail('INVALID_STATE', 'review is attached without result');
      validateReview(intent.review);
    }
  }
}

function next(state, intents, changed) {
  if (changed && state.revision >= Number.MAX_SAFE_INTEGER) fail('REVISION_OVERFLOW', 'ledger revision cannot advance beyond the safe integer range');
  const candidate = { schema_version: SCHEMA_VERSION, revision: state.revision + (changed ? 1 : 0), intents };
  assertState(candidate);
  return candidate;
}

function createLedger() {
  return { schema_version: SCHEMA_VERSION, revision: 0, intents: {} };
}

function requireRevision(state, expectedRevision) {
  if (!Number.isSafeInteger(expectedRevision) || expectedRevision !== state.revision) {
    fail('REVISION_CONFLICT', 'ledger revision precondition failed');
  }
}

function intentKey(scope, workItemId, attemptId) {
  return JSON.stringify([scope.installation_id, scope.workspace_id, scope.supervisor_scope, workItemId, attemptId]);
}

function validateIdentity(input) {
  const workItemId = boundedString(input.work_item_id, 'work_item_id');
  const attemptId = boundedString(input.attempt_id, 'attempt_id');
  const idempotencyKey = boundedString(input.idempotency_key, 'idempotency_key');
  return { workItemId, attemptId, idempotencyKey };
}

function fingerprintFor(scope, workItemId, attemptId, idempotencyKey, payload, targetBinding = null) {
  return canonical({ scope, work_item_id: workItemId, attempt_id: attemptId, idempotency_key: idempotencyKey, payload, target_binding: targetBinding });
}

function appendIntent(state, input) {
  assertState(state);
  if (!input || typeof input !== 'object') fail('INVALID_INTENT', 'intent is required');
  const scope = validateScope(input.scope);
  const { workItemId, attemptId, idempotencyKey } = validateIdentity(input);
  const payload = validatePayload(input.payload);
  const targetBinding = input.target_binding == null ? null : validateBinding(input.target_binding);
  requireRevision(state, input.expected_revision);
  const key = intentKey(scope, workItemId, attemptId);
  const fingerprint = fingerprintFor(scope, workItemId, attemptId, idempotencyKey, payload, targetBinding);
  const existing = state.intents[key];
  if (existing) {
    if (existing.fingerprint !== fingerprint) fail('IDEMPOTENCY_CONFLICT', 'logical work item/attempt conflicts with existing payload');
    return { state: clone(state), intent: clone(existing), idempotent: true };
  }
  const sameKey = Object.values(state.intents).find(item => item.idempotency_key === idempotencyKey);
  if (sameKey) {
    if (sameKey.fingerprint !== fingerprint) fail('IDEMPOTENCY_CONFLICT', 'idempotency key conflicts with existing payload');
    return { state: clone(state), intent: clone(sameKey), idempotent: true };
  }
  if (Object.keys(state.intents).length >= MAX_INTENTS) fail('CAPACITY', 'ledger intent capacity reached');
  const intent = {
    schema_version: SCHEMA_VERSION,
    work_item_id: workItemId,
    attempt_id: attemptId,
    scope,
    idempotency_key: idempotencyKey,
    payload,
    target_binding: targetBinding,
    transport_state: 'queued',
    result: null,
    review: null,
    fingerprint
  };
  const intents = { ...clone(state.intents), [key]: intent };
  return { state: next(state, intents, true), intent: clone(intent), idempotent: false };
}

function updateTransport(state, input) {
  assertState(state);
  if (!input || typeof input !== 'object') fail('INVALID_TRANSITION', 'transition is required');
  requireRevision(state, input.expected_revision);
  const scope = validateScope(input.scope);
  const { workItemId, attemptId } = validateIdentity({ ...input, idempotency_key: input.idempotency_key || 'transition' });
  const key = intentKey(scope, workItemId, attemptId);
  const existing = state.intents[key];
  if (!existing) fail('NOT_FOUND', 'intent does not exist');
  if (canonical(existing.scope) !== canonical(scope)) fail('CROSS_SCOPE', 'intent scope does not match update scope');
  const target = input.transport_state;
  if (!TRANSPORT_STATES.has(target) || !TRANSPORT_TRANSITIONS.get(existing.transport_state).has(target)) fail('INVALID_TRANSITION', `cannot move transport from ${existing.transport_state} to ${target}`);
  if (target === 'submitted' && input.receipt == null) fail('RECEIPT_REQUIRED', 'submitted requires an explicit receipt');
  if (existing.result != null && target === 'refused') fail('INVALID_TRANSITION', 'a terminal result cannot be invalidated by refusing transport');
  if (target === existing.transport_state) {
    if (target === 'submitted') {
      const receipt = validateReceipt(input.receipt);
      if (canonical(existing.receipt) !== canonical(receipt)) fail('RECEIPT_CONFLICT', 'submitted receipt is immutable');
    }
    return { state: clone(state), intent: clone(existing), idempotent: true };
  }
  if (target === 'submitted' && existing.dispatch_reservation != null) {
    const receipt = validateReceipt(input.receipt);
    const reservation = validateReservation(existing.dispatch_reservation);
    if (receipt.attempt_id !== reservation.attempt_id || receipt.fence_generation !== reservation.fence_generation || receipt.reservation_id !== reservation.reservation_id || receipt.owner_id !== reservation.owner_id) fail('RECEIPT_FENCE_MISMATCH', 'receipt does not prove the reserved attempt, reservation, owner, and fence');
  }
  if (target === 'uncertain' && input.reason != null) boundedString(input.reason, 'reason');
  const updated = { ...clone(existing), transport_state: target };
  if (target === 'submitted') updated.receipt = validateReceipt(input.receipt);
  if (target === 'refused') delete updated.dispatch_reservation;
  if (input.reason != null) updated.transport_reason = String(input.reason).slice(0, MAX_STRING);
  const intents = { ...clone(state.intents), [key]: updated };
  return { state: next(state, intents, true), intent: clone(updated) };
}

function reserveDispatch(state, input) {
  assertState(state);
  requireRevision(state, input?.expected_revision);
  const scope = validateScope(input?.scope);
  const { workItemId, attemptId } = validateIdentity({ ...input, idempotency_key: input?.idempotency_key || 'reservation' });
  const key = intentKey(scope, workItemId, attemptId);
  const existing = state.intents[key];
  if (!existing) fail('NOT_FOUND', 'intent does not exist');
  if (canonical(existing.scope) !== canonical(scope)) fail('CROSS_SCOPE', 'intent scope does not match reservation scope');
  if (existing.transport_state !== 'prepared' || existing.result != null || existing.review != null) fail('NOT_ELIGIBLE', 'only prepared intents without result or review may be reserved');
  if (existing.dispatch_reservation != null) {
    const reservation = validateReservation(existing.dispatch_reservation);
    if (reservation.reservation_id === input.reservation_id && reservation.owner_id === input.owner_id && reservation.fence_generation === input.fence_generation) return { state: clone(state), intent: clone(existing), idempotent: true };
    fail('RESERVATION_CONFLICT', 'intent already has a dispatch reservation');
  }
  const reservation = validateReservation({ reservation_id: input.reservation_id, owner_id: input.owner_id, attempt_id: attemptId, fence_generation: input.fence_generation });
  const updated = { ...clone(existing), dispatch_reservation: reservation };
  const intents = { ...clone(state.intents), [key]: updated };
  return { state: next(state, intents, true), intent: clone(updated), idempotent: false };
}

function recordResult(state, input) {
  assertState(state);
  requireRevision(state, input?.expected_revision);
  const scope = validateScope(input?.scope);
  const { workItemId, attemptId } = validateIdentity({ ...input, idempotency_key: input?.idempotency_key || 'result' });
  const key = intentKey(scope, workItemId, attemptId);
  const existing = state.intents[key];
  if (!existing) fail('NOT_FOUND', 'intent does not exist');
  if (canonical(existing.scope) !== canonical(scope)) fail('CROSS_SCOPE', 'intent scope does not match result scope');
  if (!['submitted', 'uncertain'].includes(existing.transport_state)) fail('INVALID_RESULT', 'result requires submitted or uncertain transport');
  if (existing.target_binding != null) {
    const principal = validateBinding(input.principal_binding);
    if (canonical(principal) !== canonical(existing.target_binding)) fail('PRINCIPAL_BINDING', 'result principal/session binding does not match assignment');
  }
  const result = validateResult(input.result);
  if (existing.result) {
    if (canonical(existing.result) !== canonical(result)) fail('RESULT_CONFLICT', 'result is immutable');
    return { state: clone(state), intent: clone(existing), idempotent: true };
  }
  const updated = { ...clone(existing), result };
  const intents = { ...clone(state.intents), [key]: updated };
  return { state: next(state, intents, true), intent: clone(updated), idempotent: false };
}

function recordReview(state, input) {
  assertState(state);
  requireRevision(state, input?.expected_revision);
  const scope = validateScope(input?.scope);
  const { workItemId, attemptId } = validateIdentity({ ...input, idempotency_key: input?.idempotency_key || 'review' });
  const key = intentKey(scope, workItemId, attemptId);
  const existing = state.intents[key];
  if (!existing) fail('NOT_FOUND', 'intent does not exist');
  if (canonical(existing.scope) !== canonical(scope)) fail('CROSS_SCOPE', 'intent scope does not match review scope');
  if (existing.result == null) fail('INVALID_REVIEW', 'review requires a recorded result');
  const review = validateReview(input.review);
  if (existing.review && canonical(existing.review) !== canonical(review)) fail('REVIEW_CONFLICT', 'review is immutable');
  if (existing.review) return { state: clone(state), intent: clone(existing), idempotent: true };
  const updated = { ...clone(existing), review };
  const intents = { ...clone(state.intents), [key]: updated };
  return { state: next(state, intents, true), intent: clone(updated), idempotent: false };
}

module.exports = { SCHEMA_VERSION, MAX_INTENTS, MAX_STRING, MAX_SCOPE_BYTES, MAX_PAYLOAD_BYTES, MAX_STATE_BYTES, LedgerError, validateScope, createLedger, assertLedgerState: state => { assertState(state); return clone(state); }, appendIntent, updateTransport, reserveDispatch, recordResult, recordReview };
