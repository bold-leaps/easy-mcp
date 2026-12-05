'use strict';

// Versioned, scoped, typed native command & receipt protocol.
// Backed by persistent-store atomic CAS, full scope/generation/task/attempt/epoch
// binding, authenticated current authority, and explicit transition graph.

const crypto = require('node:crypto');
const path = require('node:path');
const { storageRoot, readJson, updateJson } = require('./persistent-store');

const PROTOCOL_VERSION = '1.0';
const MAX_PAYLOAD_BYTES = 16384;
const COMMAND_TYPES = Object.freeze([
  'deliver_message',
  'compact_session',
  'switch_session',
  'cancel_run',
  'probe_capabilities'
]);
const COMMAND_STATES = Object.freeze([
  'pending',
  'accepted',
  'rejected',
  'uncertain',
  'verified',
  'failed'
]);
const TERMINAL_STATES = Object.freeze(['rejected', 'verified', 'failed']);
const ALLOWED_TRANSITIONS = Object.freeze({
  pending: Object.freeze(['accepted', 'rejected', 'uncertain', 'failed']),
  accepted: Object.freeze(['verified', 'uncertain', 'failed']),
  uncertain: Object.freeze(['verified', 'failed', 'uncertain']),
  rejected: Object.freeze([]),
  verified: Object.freeze([]),
  failed: Object.freeze([])
});

class NativeCommandError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'NativeCommandError';
    this.code = code;
  }
}

function fail(code, message) {
  throw new NativeCommandError(code, message);
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function digestPayload(value) {
  return crypto.createHash('sha256').update(JSON.stringify(value), 'utf8').digest('hex');
}

function validateScope(scope) {
  if (!isPlainObject(scope)) {
    fail('INVALID_SCOPE', 'Command scope must be an object');
  }
  const required = ['installation_id', 'workspace', 'agent_id', 'agent_instance_id', 'session_id'];
  for (const field of required) {
    if (!isNonEmptyString(scope[field])) {
      fail('INVALID_SCOPE', `Scope field ${field} is required`);
    }
  }
  if (!Number.isSafeInteger(scope.session_generation) || scope.session_generation < 0) {
    fail('INVALID_SCOPE', 'Scope session_generation must be a non-negative safe integer');
  }
  if (scope.task_id !== null && !isNonEmptyString(scope.task_id)) {
    fail('INVALID_SCOPE', 'Scope task_id must be a non-empty string or null');
  }
  if (scope.attempt_id !== null && !isNonEmptyString(scope.attempt_id)) {
    fail('INVALID_SCOPE', 'Scope attempt_id must be a non-empty string or null');
  }
  if (!isNonEmptyString(scope.authorization_epoch)) {
    fail('INVALID_SCOPE', 'Scope authorization_epoch is required');
  }
  return Object.freeze({
    installation_id: scope.installation_id,
    workspace: scope.workspace,
    agent_id: scope.agent_id,
    agent_instance_id: scope.agent_instance_id,
    session_id: scope.session_id,
    session_generation: scope.session_generation,
    task_id: scope.task_id,
    attempt_id: scope.attempt_id,
    authorization_epoch: scope.authorization_epoch
  });
}

function scopeKey(scope) {
  return [
    scope.installation_id,
    scope.workspace,
    scope.agent_id,
    scope.agent_instance_id,
    scope.session_id,
    String(scope.session_generation),
    scope.task_id === null ? '' : scope.task_id,
    scope.attempt_id === null ? '' : scope.attempt_id,
    scope.authorization_epoch
  ].join('\0');
}

function validateAuthority(authority, scope) {
  const current = typeof authority === 'function' ? authority() : authority;
  if (!isPlainObject(current) || !isNonEmptyString(current.principal_id) ||
      !['supervisor', 'agent'].includes(current.role) ||
      !isNonEmptyString(current.authorization_epoch)) {
    fail('AUTHORIZATION_REVOKED', 'Authenticated current authority is required');
  }
  if (current.authorization_epoch !== scope.authorization_epoch) {
    fail('AUTHORIZATION_EPOCH_MISMATCH', 'Authority epoch does not match command scope');
  }
  return Object.freeze({
    principal_id: current.principal_id,
    role: current.role,
    authorization_epoch: current.authorization_epoch
  });
}

function validateReceipt(receipt, nextState) {
  if (receipt === null || receipt === undefined) {
    if (nextState === 'rejected') {
      fail('INVALID_RECEIPT', 'Rejected state requires a typed receipt with no_effect_verified');
    }
    return null;
  }
  if (!isPlainObject(receipt) || !isNonEmptyString(receipt.receipt_id) ||
      !Number.isSafeInteger(receipt.observed_at_ms) || receipt.observed_at_ms < 0) {
    fail('INVALID_RECEIPT', 'Receipt must include receipt_id and non-negative observed_at_ms');
  }
  if (nextState === 'rejected' && typeof receipt.no_effect_verified !== 'boolean') {
    fail('INVALID_RECEIPT', 'Rejected receipt must explicitly set boolean no_effect_verified');
  }
  return Object.freeze({
    receipt_id: receipt.receipt_id,
    observed_at_ms: receipt.observed_at_ms,
    no_effect_verified: receipt.no_effect_verified === true
  });
}

function negotiateCapabilities(advertised, requiredCapability) {
  if (!isPlainObject(advertised)) {
    return Object.freeze({ supported: false, reason: 'CAPABILITIES_UNAVAILABLE', protocol_version: null });
  }
  if (advertised.protocol_version !== PROTOCOL_VERSION) {
    return Object.freeze({ supported: false, reason: 'PROTOCOL_VERSION_MISMATCH', protocol_version: advertised.protocol_version || null });
  }
  if (advertised.verified !== true) {
    return Object.freeze({ supported: false, reason: 'CAPABILITIES_UNVERIFIED', protocol_version: PROTOCOL_VERSION });
  }
  const caps = Array.isArray(advertised.capabilities) ? advertised.capabilities : [];
  if (requiredCapability && !caps.includes(requiredCapability)) {
    return Object.freeze({ supported: false, reason: 'CAPABILITY_UNSUPPORTED', protocol_version: PROTOCOL_VERSION });
  }
  return Object.freeze({
    supported: true,
    reason: null,
    protocol_version: PROTOCOL_VERSION,
    capabilities: Object.freeze([...caps])
  });
}

function validateCommandRequest(request) {
  if (!isPlainObject(request)) {
    fail('INVALID_COMMAND', 'Command request must be an object');
  }
  if (request.protocol_version !== PROTOCOL_VERSION) {
    fail('PROTOCOL_VERSION_MISMATCH', `Unsupported protocol_version: ${request.protocol_version}`);
  }
  if (!isNonEmptyString(request.command_id)) {
    fail('INVALID_COMMAND', 'command_id is required');
  }
  if (!COMMAND_TYPES.includes(request.command_type)) {
    fail('INVALID_COMMAND_TYPE', `Unsupported command_type: ${request.command_type}`);
  }
  const scope = validateScope(request.scope);
  const payload = request.payload === undefined ? {} : request.payload;
  if (!isPlainObject(payload)) {
    fail('INVALID_COMMAND', 'Command payload must be an object');
  }
  const serialized = JSON.stringify(payload);
  if (Buffer.byteLength(serialized, 'utf8') > MAX_PAYLOAD_BYTES) {
    fail('PAYLOAD_TOO_LARGE', `Command payload exceeds ${MAX_PAYLOAD_BYTES} bytes`);
  }
  return Object.freeze({
    protocol_version: PROTOCOL_VERSION,
    command_id: request.command_id,
    command_type: request.command_type,
    scope,
    payload_digest: digestPayload({ command_type: request.command_type, payload }),
    payload
  });
}

function allowsTerminalFallback(record) {
  if (!isPlainObject(record)) return false;
  // Terminal fallback is permitted ONLY on an independently verified pre-effect refusal.
  return record.state === 'rejected' && record.receipt?.no_effect_verified === true;
}

function createNativeCommandStore({
  storePath = path.join(storageRoot(), 'native-command-protocol.json'),
  maxRecords = 500
} = {}) {
  function keyFor(scope, commandId) {
    return `${scopeKey(scope)}\0${commandId}`;
  }

  function loadState() {
    const data = readJson(storePath, 1024 * 1024, { version: 1, records: {} });
    if (!isPlainObject(data) || !isPlainObject(data.records)) {
      return { version: 1, records: {} };
    }
    return data;
  }

  function createIntent(request, authority, nowMs = Date.now()) {
    const validated = validateCommandRequest(request);
    const auth = validateAuthority(authority, validated.scope);
    const key = keyFor(validated.scope, validated.command_id);
    let resultRecord = null;

    updateJson(storePath, 1024 * 1024, { version: 1, records: {} }, current => {
      const state = isPlainObject(current) && isPlainObject(current.records)
        ? { version: 1, records: { ...current.records } }
        : { version: 1, records: {} };

      const existing = state.records[key];
      if (existing) {
        if (existing.payload_digest !== validated.payload_digest) {
          fail('COMMAND_PAYLOAD_CONFLICT', 'command_id reused with different payload');
        }
        resultRecord = Object.freeze(existing);
        return state;
      }

      if (Object.keys(state.records).length >= maxRecords) {
        fail('COMMAND_STORE_FULL', 'Native command store capacity reached');
      }

      const record = Object.freeze({
        protocol_version: PROTOCOL_VERSION,
        command_id: validated.command_id,
        command_type: validated.command_type,
        scope: validated.scope,
        payload_digest: validated.payload_digest,
        principal_id: auth.principal_id,
        state: 'pending',
        revision: 1,
        receipt: null,
        reason: null,
        created_at_ms: nowMs,
        updated_at_ms: nowMs
      });
      state.records[key] = record;
      resultRecord = record;
      return state;
    });

    return resultRecord;
  }

  function transitionCommand({ scope, command_id, next_state, authority, receipt = null, reason = null, expected_revision = null }, nowMs = Date.now()) {
    const validScope = validateScope(scope);
    validateAuthority(authority, validScope);
    const validReceipt = validateReceipt(receipt, next_state);
    const key = keyFor(validScope, command_id);
    let resultRecord = null;

    updateJson(storePath, 1024 * 1024, { version: 1, records: {} }, current => {
      const state = isPlainObject(current) && isPlainObject(current.records)
        ? { version: 1, records: { ...current.records } }
        : { version: 1, records: {} };

      const existing = state.records[key];
      if (!existing) {
        fail('COMMAND_NOT_FOUND', 'Cannot transition unknown command');
      }
      if (expected_revision !== null && existing.revision !== expected_revision) {
        fail('CAS_REVISION_MISMATCH', `Expected revision ${expected_revision}, got ${existing.revision}`);
      }
      if (TERMINAL_STATES.includes(existing.state)) {
        if (existing.state === next_state && (!validReceipt || existing.receipt?.receipt_id === validReceipt.receipt_id)) {
          resultRecord = Object.freeze(existing);
          return state;
        }
        fail('TERMINAL_STATE_IMMUTABLE', `Cannot transition terminal state ${existing.state} to ${next_state}`);
      }
      const allowed = ALLOWED_TRANSITIONS[existing.state] || [];
      if (!allowed.includes(next_state)) {
        fail('INVALID_TRANSITION', `Transition ${existing.state} -> ${next_state} is not permitted`);
      }
      const next = Object.freeze({
        ...existing,
        state: next_state,
        revision: existing.revision + 1,
        receipt: validReceipt || existing.receipt,
        reason: reason || existing.reason,
        updated_at_ms: nowMs
      });
      state.records[key] = next;
      resultRecord = next;
      return state;
    });

    return resultRecord;
  }

  function recordReceipt({ scope, command_id, state, authority, receipt = null, reason = null, expected_revision = null }, nowMs = Date.now()) {
    return transitionCommand({
      scope,
      command_id,
      next_state: state,
      authority,
      receipt,
      reason,
      expected_revision
    }, nowMs);
  }

  function reconcileCommand({ scope, command_id, observed_state, authority, receipt = null, reason = null, expected_revision = null }, nowMs = Date.now()) {
    const validScope = validateScope(scope);
    validateAuthority(authority, validScope);
    const current = getCommand(validScope, command_id);
    if (!current) {
      fail('COMMAND_NOT_FOUND', 'Cannot reconcile unknown command');
    }
    if (current.state !== 'uncertain' && current.state !== 'accepted') {
      return current;
    }
    if (!['verified', 'failed', 'uncertain'].includes(observed_state)) {
      fail('INVALID_COMMAND_STATE', `Invalid reconciliation state: ${observed_state}`);
    }
    return transitionCommand({
      scope: validScope,
      command_id,
      next_state: observed_state,
      authority,
      receipt,
      reason,
      expected_revision
    }, nowMs);
  }

  function getCommand(scope, commandId) {
    const validScope = validateScope(scope);
    const data = loadState();
    const record = data.records[keyFor(validScope, commandId)];
    return record ? Object.freeze(record) : null;
  }

  return Object.freeze({
    createIntent,
    recordReceipt,
    reconcileCommand,
    getCommand
  });
}

module.exports = {
  PROTOCOL_VERSION,
  MAX_PAYLOAD_BYTES,
  COMMAND_TYPES,
  COMMAND_STATES,
  TERMINAL_STATES,
  ALLOWED_TRANSITIONS,
  NativeCommandError,
  validateScope,
  validateAuthority,
  negotiateCapabilities,
  validateCommandRequest,
  allowsTerminalFallback,
  createNativeCommandStore
};
