'use strict';

// Offline Plan 02 authority fixture. Runtime agent reporting stays gated until
// this contract is integrated with the server's task registry and persistence.

const crypto = require('crypto');

const SCHEMA_VERSION = 1;
const TERMINAL = new Set(['completed', 'failed', 'cancelled']);
const ACTIVE = new Set(['submitted', 'acknowledged', 'running']);
const ORDER = { submitted: 0, acknowledged: 1, running: 2, completed: 3, failed: 3, cancelled: 3 };
const MAX_BYTES = 64 * 1024;

class AuthorityError extends Error {
  constructor(code, message) { super(message); this.name = 'AuthorityError'; this.code = code; }
}

function fail(code, message) { throw new AuthorityError(code, message); }
function clone(value) { return JSON.parse(JSON.stringify(value)); }
function bounded(value, name, max = 240) {
  if (typeof value !== 'string' || value.length === 0 || value.length > max || value.includes('\0')) fail('INVALID_FIELD', `${name} is invalid`);
  return value;
}
function binding(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('INVALID_BINDING', 'exact principal binding is required');
  const result = {
    principal_id: bounded(value.principal_id, 'principal_id'),
    agent_instance_id: bounded(value.agent_instance_id, 'agent_instance_id'),
    session_id: bounded(value.session_id, 'session_id'),
    session_generation: value.session_generation
  };
  if (!Number.isSafeInteger(result.session_generation) || result.session_generation < 1) fail('INVALID_BINDING', 'session_generation is invalid');
  if (value.agent_id != null) result.agent_id = bounded(value.agent_id, 'agent_id');
  return result;
}
function equal(a, b) { return JSON.stringify(a) === JSON.stringify(b); }
function scope(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('INVALID_SCOPE', 'task scope is required');
  return {
    installation_id: bounded(value.installation_id, 'scope.installation_id'),
    workspace_id: bounded(value.workspace_id, 'scope.workspace_id'),
    supervisor_scope: bounded(value.supervisor_scope, 'scope.supervisor_scope')
  };
}
function evidence(value) {
  if (!Array.isArray(value) || value.length > 64) fail('INVALID_EVIDENCE', 'evidence must be a bounded array');
  return value.map(item => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) fail('INVALID_EVIDENCE', 'evidence entries must be objects');
    const output = { event_id: bounded(item.event_id, 'evidence.event_id'), kind: bounded(item.kind, 'evidence.kind') };
    if (item.observed_at != null) output.observed_at = bounded(item.observed_at, 'evidence.observed_at', 80);
    if (item.note != null) output.note = bounded(item.note, 'evidence.note', 1000);
    return output;
  });
}
function result(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || !TERMINAL.has(value.state)) fail('INVALID_RESULT', 'terminal result is required');
  const copy = clone(value);
  if (copy.summary != null) bounded(copy.summary, 'summary', 4096);
  if (copy.error != null) bounded(copy.error, 'error', 4096);
  if (copy.artifacts != null) {
    if (!Array.isArray(copy.artifacts) || copy.artifacts.length > 50 || copy.artifacts.some(item => typeof item !== 'string' || item.length > 1000 || item.includes('\0'))) fail('INVALID_RESULT', 'artifacts are invalid');
  }
  if (copy.authority_binding != null) {
    const checkedBinding = binding(copy.authority_binding);
    if (!equal(checkedBinding, copy.authority_binding)) fail('INVALID_RESULT', 'authority binding is not canonical');
  }
  if (Buffer.byteLength(JSON.stringify(copy)) > 16 * 1024) fail('SIZE_LIMIT', 'terminal result is too large');
  return copy;
}
function assertState(state) {
  if (!state || state.schema_version !== SCHEMA_VERSION || typeof state.task_id !== 'string' || !ACTIVE.has(state.state) && !TERMINAL.has(state.state)) fail('INVALID_STATE', 'terminal authority state is invalid');
  if (!Number.isSafeInteger(state.revision) || state.revision < 0) fail('INVALID_STATE', 'authority revision is invalid');
  const checkedScope = scope(state.scope);
  if (!equal(checkedScope, state.scope)) fail('INVALID_STATE', 'scope is not canonical');
  const checked = binding(state.binding);
  if (!equal(checked, state.binding)) fail('INVALID_STATE', 'binding is not canonical');
  const checkedEvidence = evidence(state.evidence);
  if (!equal(checkedEvidence, state.evidence)) fail('INVALID_STATE', 'evidence is not canonical');
  if (state.result != null) {
    const checkedResult = result(state.result);
    if (TERMINAL.has(state.state) && checkedResult.state !== state.state) fail('INVALID_STATE', 'terminal result state does not match authority state');
  }
  if (state.state && TERMINAL.has(state.state) && state.result == null) fail('INVALID_STATE', 'terminal state requires a result');
  if (state.state && !TERMINAL.has(state.state) && state.result != null) fail('INVALID_STATE', 'active state cannot contain a terminal result');
  if (Buffer.byteLength(JSON.stringify(state)) > MAX_BYTES) fail('SIZE_LIMIT', 'authority state is too large');
  return clone(state);
}
function createAuthority({ task_id, scope: taskScope, binding: targetBinding, now = new Date().toISOString() } = {}) {
  const id = bounded(task_id, 'task_id');
  const checkedScope = scope(taskScope);
  const checked = binding(targetBinding);
  const state = { schema_version: SCHEMA_VERSION, revision: 0, task_id: id, scope: checkedScope, state: 'submitted', binding: checked, result: null, evidence: [], created_at: now };
  return assertState(state);
}
function reconcile(state, input = {}) {
  const current = assertState(state);
  if (!Number.isSafeInteger(input.expected_revision) || input.expected_revision !== current.revision) fail('REVISION_CONFLICT', 'authority revision precondition failed');
  const presented = binding(input.binding);
  if (!equal(presented, current.binding)) fail('STALE_BINDING', 'principal, instance, session, or generation does not match');
  if (input.task_id !== current.task_id) fail('TASK_SCOPE_MISMATCH', 'reported task does not match authority');
  const presentedScope = scope(input.scope);
  if (!equal(presentedScope, current.scope)) fail('TASK_SCOPE_MISMATCH', 'reported task scope does not match authority');
  if (typeof input.state !== 'string' || (!ACTIVE.has(input.state) && !TERMINAL.has(input.state))) fail('INVALID_STATE', 'reported task state is invalid');
  if (TERMINAL.has(current.state)) {
    if (input.state !== current.state || !equal(result(input.result), current.result)) fail('RESULT_CONFLICT', 'terminal authority is immutable');
    return { state: current, idempotent: true };
  }
  if (ORDER[input.state] < ORDER[current.state]) fail('NON_MONOTONIC', 'task lifecycle cannot move backwards');
  if (TERMINAL.has(input.state)) {
    const terminal = result(input.result);
    if (terminal.state !== input.state) fail('RESULT_CONFLICT', 'result state does not match task state');
    const next = { ...current, revision: current.revision + 1, state: input.state, result: terminal, evidence: [...current.evidence, { event_id: crypto.randomUUID(), kind: 'terminal_result', observed_at: input.observed_at || new Date().toISOString() }] };
    return { state: assertState(next), idempotent: false };
  }
  const next = { ...current, revision: current.revision + (input.state === current.state ? 0 : 1), state: input.state };
  return { state: assertState(next), idempotent: input.state === current.state };
}

module.exports = { SCHEMA_VERSION, AuthorityError, TERMINAL, createAuthority, assertAuthorityState: assertState, reconcile };
