'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  LedgerError, createLedger, appendIntent, updateTransport, reserveDispatch, recordResult, recordReview, assertLedgerState
} = require('../lib/supervisor-ledger');

const scope = { installation_id: 'install-1', workspace_id: 'workspace-1', supervisor_scope: 'supervisor-1' };
const base = { scope, work_item_id: 'work-1', attempt_id: 'attempt-1', idempotency_key: 'assign-1', payload: { objective: 'inspect fixture', acceptance: ['test'] }, expected_revision: 0 };

function errorCode(fn, code) { assert.throws(fn, error => error instanceof LedgerError && error.code === code); }

test('creates bounded scoped intent with immutable work item and attempt IDs', () => {
  const result = appendIntent(createLedger(), base);
  assert.equal(result.state.revision, 1);
  assert.equal(result.intent.transport_state, 'queued');
  assert.equal(result.intent.result, null);
  assert.equal(result.intent.review, null);
  assert.notEqual(result.intent, result.state.intents[JSON.stringify(['install-1', 'workspace-1', 'supervisor-1', 'work-1', 'attempt-1'])]);
});
test('replays identical creation idempotently and rejects payload conflicts', () => {
  const first = appendIntent(createLedger(), base);
  const replay = appendIntent(first.state, { ...base, expected_revision: 1 });
  assert.equal(replay.idempotent, true);
  assert.equal(replay.state.revision, 1);
  errorCode(() => appendIntent(first.state, { ...base, expected_revision: 1, payload: { objective: 'different' } }), 'IDEMPOTENCY_CONFLICT');
  errorCode(() => appendIntent(first.state, { ...base, expected_revision: 1, idempotency_key: 'other' }), 'IDEMPOTENCY_CONFLICT');
});

test('requires exact revision preconditions and keeps uncertain transport explicit', () => {
  const first = appendIntent(createLedger(), base);
  errorCode(() => updateTransport(first.state, { ...base, transport_state: 'prepared', expected_revision: 0 }), 'REVISION_CONFLICT');
  const prepared = updateTransport(first.state, { ...base, transport_state: 'prepared', expected_revision: 1 });
  const uncertain = updateTransport(prepared.state, { ...base, transport_state: 'uncertain', reason: 'receipt lost', expected_revision: 2 });
  assert.equal(uncertain.intent.transport_state, 'uncertain');
  errorCode(() => updateTransport(uncertain.state, { ...base, transport_state: 'submitted', expected_revision: 3 }), 'RECEIPT_REQUIRED');
  const submitted = updateTransport(uncertain.state, { ...base, transport_state: 'submitted', receipt: { event_id: 'receipt-1' }, expected_revision: 3 });
  assert.equal(submitted.intent.transport_state, 'submitted');
});

test('result and review are separate immutable records', () => {
  const first = appendIntent(createLedger(), base);
  const prepared = updateTransport(first.state, { ...base, transport_state: 'prepared', expected_revision: 1 });
  const submitted = updateTransport(prepared.state, { ...base, transport_state: 'submitted', receipt: { event_id: 'receipt-1' }, expected_revision: 2 });
  const result = recordResult(submitted.state, { ...base, result: { state: 'completed', summary: 'done' }, expected_revision: 3 });
  assert.deepEqual(result.intent.review, null);
  const review = recordReview(result.state, { ...base, review: { outcome: 'accepted', evidence: 'fixture-test' }, expected_revision: 4 });
  assert.deepEqual(review.intent.result, { state: 'completed', summary: 'done' });
  errorCode(() => recordResult(review.state, { ...base, result: { state: 'failed' }, expected_revision: 5 }), 'RESULT_CONFLICT');
  errorCode(() => recordReview(review.state, { ...base, review: { outcome: 'rejected' }, expected_revision: 5 }), 'REVIEW_CONFLICT');
});

test('rejects invalid scope, oversized payload, illegal transitions, and missing receipts', () => {
  errorCode(() => appendIntent(createLedger(), { ...base, scope: { installation_id: 'x' } }), 'INVALID_FIELD');
  errorCode(() => appendIntent(createLedger(), { ...base, payload: { value: 'x'.repeat(17000) } }), 'SIZE_LIMIT');
  const first = appendIntent(createLedger(), base);
  const prepared = updateTransport(first.state, { ...base, transport_state: 'prepared', expected_revision: 1 });
  errorCode(() => updateTransport(prepared.state, { ...base, transport_state: 'submitted', expected_revision: 2 }), 'RECEIPT_REQUIRED');
  errorCode(() => updateTransport(prepared.state, { ...base, transport_state: 'queued', expected_revision: 2 }), 'INVALID_TRANSITION');
});

test('requires authoritative result and review lifecycle invariants', () => {
  const first = appendIntent(createLedger(), base);
  errorCode(() => recordReview(first.state, { ...base, review: { outcome: 'accepted' }, expected_revision: 1 }), 'INVALID_REVIEW');
  errorCode(() => recordResult(first.state, { ...base, result: { summary: 'not terminal' }, expected_revision: 1 }), 'INVALID_RESULT');
  const prepared = updateTransport(first.state, { ...base, transport_state: 'prepared', expected_revision: 1 });
  const submitted = updateTransport(prepared.state, { ...base, transport_state: 'submitted', receipt: { receipt_id: 'r-1' }, expected_revision: 2 });
  errorCode(() => recordResult(submitted.state, { ...base, result: { state: 'running' }, expected_revision: 3 }), 'INVALID_RESULT');
  errorCode(() => updateTransport(submitted.state, { ...base, transport_state: 'uncertain', expected_revision: 3 }), 'INVALID_TRANSITION');
  const completed = recordResult(submitted.state, { ...base, result: { state: 'completed' }, expected_revision: 3 });
  assert.equal(completed.intent.result.state, 'completed');
});

test('rejects corrupt cross-field state before replay or mutation', () => {
  const first = appendIntent(createLedger(), base);
  const key = Object.keys(first.state.intents)[0];
  for (const mutate of [
    state => { state.intents[key].transport_state = 'submitted'; },
    state => { state.intents[key].result = { state: 'completed' }; },
    state => { state.intents[key].review = { outcome: 'accepted' }; }
  ]) {
    const corrupt = structuredClone(first.state);
    mutate(corrupt);
    errorCode(() => appendIntent(corrupt, { ...base, expected_revision: 1 }), 'INVALID_STATE');
  }
});

test('rejects NUL tuple components, stale append revisions, and idempotency reuse across attempts', () => {
  errorCode(() => appendIntent(createLedger(), { ...base, work_item_id: 'work\u0000one' }), 'INVALID_FIELD');
  const first = appendIntent(createLedger(), base);
  errorCode(() => appendIntent(first.state, { ...base, work_item_id: 'work-2', attempt_id: 'attempt-2', expected_revision: 0 }), 'REVISION_CONFLICT');
  errorCode(() => appendIntent(first.state, { ...base, work_item_id: 'work-2', attempt_id: 'attempt-2', expected_revision: 1 }), 'IDEMPOTENCY_CONFLICT');
  const second = appendIntent(first.state, { ...base, work_item_id: 'work-2', attempt_id: 'attempt-2', idempotency_key: 'assign-2', expected_revision: 1 });
  assert.equal(second.state.revision, 2);
});

test('rejects malformed stored records before any transition', () => {
  const first = appendIntent(createLedger(), base);
  const key = Object.keys(first.state.intents)[0];
  for (const mutate of [
    state => { state.intents[key].transport_state = 'unknown'; },
    state => { state.intents[key].fingerprint = 'forged'; },
    state => { state.intents['bad-key'] = { ...state.intents[key] }; }
  ]) {
    const malformed = structuredClone(first.state);
    mutate(malformed);
    errorCode(() => appendIntent(malformed, { ...base, expected_revision: 1 }), 'INVALID_STATE');
  }
});

test('rejects cross-scope updates without changing the scoped intent', () => {
  const first = appendIntent(createLedger(), base);
  const otherScope = { installation_id: 'install-1', workspace_id: 'workspace-2', supervisor_scope: 'supervisor-1' };
  errorCode(() => updateTransport(first.state, { ...base, scope: otherScope, transport_state: 'prepared', expected_revision: 1 }), 'NOT_FOUND');
  assert.equal(first.state.intents[Object.keys(first.state.intents)[0]].transport_state, 'queued');
});

test('requires exact immutable principal and session binding for bound results', () => {
  const binding = { principal_id: 'principal-1', agent_instance_id: 'instance-1', session_id: 'session-1', session_generation: 1, agent_id: 'agent-1' };
  const first = appendIntent(createLedger(), { ...base, target_binding: binding });
  const prepared = updateTransport(first.state, { ...base, transport_state: 'prepared', expected_revision: 1 });
  const submitted = updateTransport(prepared.state, { ...base, transport_state: 'submitted', receipt: { receipt_id: 'r-bound' }, expected_revision: 2 });
  errorCode(() => recordResult(submitted.state, { ...base, result: { state: 'completed' }, principal_binding: { ...binding, session_generation: 2 }, expected_revision: 3 }), 'PRINCIPAL_BINDING');
  errorCode(() => recordResult(submitted.state, { ...base, result: { state: 'completed' }, expected_revision: 3 }), 'INVALID_BINDING');
  const result = recordResult(submitted.state, { ...base, result: { state: 'completed' }, principal_binding: binding, expected_revision: 3 });
  assert.equal(result.intent.target_binding.session_id, 'session-1');
});

test('prevents revision overflow and validates the bounded output state', () => {
  const nearLimit = { ...createLedger(), revision: Number.MAX_SAFE_INTEGER };
  errorCode(() => appendIntent(nearLimit, { ...base, expected_revision: Number.MAX_SAFE_INTEGER }), 'REVISION_OVERFLOW');
  const first = appendIntent(createLedger(), base);
  const replay = appendIntent(first.state, { ...base, expected_revision: 1 });
  assert.doesNotThrow(() => assertLedgerState(replay.state));
});

test('preserves receipt provenance and refuses lifecycle rollback after a terminal result', () => {
  const first = appendIntent(createLedger(), base);
  const prepared = updateTransport(first.state, { ...base, transport_state: 'prepared', expected_revision: 1 });
  const uncertain = updateTransport(prepared.state, { ...base, transport_state: 'uncertain', reason: 'response lost', expected_revision: 2 });
  const submitted = updateTransport(uncertain.state, { ...base, transport_state: 'submitted', receipt: { receipt_id: 'receipt-original' }, expected_revision: 3 });
  const result = recordResult(submitted.state, { ...base, result: { state: 'completed', summary: 'done' }, expected_revision: 4 });
  errorCode(() => updateTransport(result.state, { ...base, transport_state: 'refused', reason: 'late refusal', expected_revision: 5 }), 'INVALID_TRANSITION');
  const replay = updateTransport(result.state, { ...base, transport_state: 'submitted', receipt: { receipt_id: 'receipt-original' }, expected_revision: 5 });
  assert.equal(replay.idempotent, true);
  assert.equal(replay.intent.receipt.receipt_id, 'receipt-original');
  errorCode(() => updateTransport(result.state, { ...base, transport_state: 'submitted', receipt: { receipt_id: 'receipt-replaced' }, expected_revision: 5 }), 'RECEIPT_CONFLICT');
});

test('dispatch reservation is CAS-bound to the attempt and fence receipt', () => {
  const first = appendIntent(createLedger(), base);
  const prepared = updateTransport(first.state, { ...base, transport_state: 'prepared', expected_revision: 1 });
  const reserved = reserveDispatch(prepared.state, { ...base, reservation_id: 'reservation-1', owner_id: 'supervisor-1', fence_generation: 3, expected_revision: 2 });
  errorCode(() => updateTransport(reserved.state, { ...base, transport_state: 'submitted', receipt: { receipt_id: 'receipt-1', attempt_id: 'attempt-1', fence_generation: 2 }, expected_revision: 3 }), 'RECEIPT_FENCE_MISMATCH');
  const submitted = updateTransport(reserved.state, { ...base, transport_state: 'submitted', receipt: { receipt_id: 'receipt-1', attempt_id: 'attempt-1', reservation_id: 'reservation-1', owner_id: 'supervisor-1', fence_generation: 3 }, expected_revision: 3 });
  assert.equal(submitted.intent.dispatch_reservation.reservation_id, 'reservation-1');
  const refused = updateTransport(reserved.state, { ...base, transport_state: 'refused', reason: 'stale prepared intent', expected_revision: 3 });
  assert.equal(refused.intent.dispatch_reservation, undefined);
});
