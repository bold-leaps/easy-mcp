'use strict';

// Versioned, scoped, typed native command & receipt protocol.
// Backed by persistent-store atomic CAS, mandatory trusted authority provider,
// separated supervisor/receiver roles, trusted receipt/capability verifiers,
// durable bounded payloads, and immutable effect identity across epochs.

const crypto = require('node:crypto');
const path = require('node:path');
const { storageRoot, readJson, updateJson } = require('./persistent-store');

const PROTOCOL_VERSION = '1.0';
const MAX_STORE_BYTES = 1024 * 1024;
const MAX_PAYLOAD_BYTES = 16384;
const MAX_ID_LENGTH = 256;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

const COMMAND_TYPES = Object.freeze([
  'deliver_message',
  'compact_session',
  'switch_session',
  'cancel_run',
  'probe_capabilities'
]);
const COMMAND_STATES = Object.freeze([
  'prepared',
  'dispatched',
  'accepted',
  'rejected',
  'uncertain',
  'verified',
  'failed'
]);
const TERMINAL_STATES = Object.freeze(['rejected', 'verified', 'failed']);
const ALLOWED_TRANSITIONS = Object.freeze({
  prepared: Object.freeze(['dispatched', 'rejected', 'failed']),
  dispatched: Object.freeze(['accepted', 'rejected', 'uncertain', 'failed']),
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

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function assertBoundedId(value, field) {
  if (typeof value !== 'string' || value.trim().length === 0 ||
      value.length > MAX_ID_LENGTH || CONTROL_CHAR_RE.test(value)) {
    fail('INVALID_IDENTIFIER', `Invalid identifier for ${field}`);
  }
  return value;
}

function digestPayload(value) {
  return crypto.createHash('sha256').update(JSON.stringify(value), 'utf8').digest('hex');
}

function validateScope(scope) {
  if (!isPlainObject(scope)) {
    fail('INVALID_SCOPE', 'Command scope must be an object');
  }
  const installation_id = assertBoundedId(scope.installation_id, 'installation_id');
  const workspace = assertBoundedId(scope.workspace, 'workspace');
  const agent_id = assertBoundedId(scope.agent_id, 'agent_id');
  const agent_instance_id = assertBoundedId(scope.agent_instance_id, 'agent_instance_id');
  const session_id = assertBoundedId(scope.session_id, 'session_id');
  if (!Number.isSafeInteger(scope.session_generation) || scope.session_generation < 0) {
    fail('INVALID_SCOPE', 'Scope session_generation must be a non-negative safe integer');
  }
  const task_id = scope.task_id === null ? null : assertBoundedId(scope.task_id, 'task_id');
  const attempt_id = scope.attempt_id === null ? null : assertBoundedId(scope.attempt_id, 'attempt_id');
  const authorization_epoch = assertBoundedId(scope.authorization_epoch, 'authorization_epoch');
  return Object.freeze({
    installation_id,
    workspace,
    agent_id,
    agent_instance_id,
    session_id,
    session_generation: scope.session_generation,
    task_id,
    attempt_id,
    authorization_epoch
  });
}

function scopeTuple(scope) {
  return [
    scope.installation_id,
    scope.workspace,
    scope.agent_id,
    scope.agent_instance_id,
    scope.session_id,
    scope.session_generation,
    scope.task_id,
    scope.attempt_id,
    scope.authorization_epoch
  ];
}

function scopeKey(scope) {
  return JSON.stringify(scopeTuple(scope));
}

function logicalEffectKey(scope, commandType) {
  if (scope.task_id === null) return null;
  return JSON.stringify([
    scope.installation_id,
    scope.workspace,
    scope.agent_id,
    scope.task_id,
    scope.attempt_id,
    commandType
  ]);
}

function validateAuthority(getAuthority, scope, allowedRoles) {
  if (typeof getAuthority !== 'function') {
    fail('AUTHORIZATION_REVOKED', 'Trusted authority provider is required');
  }
  const current = getAuthority();
  if (!isPlainObject(current) || !['supervisor', 'agent'].includes(current.role)) {
    fail('AUTHORIZATION_REVOKED', 'Authenticated current authority is required');
  }
  if (!allowedRoles.includes(current.role)) {
    fail('ROLE_UNAUTHORIZED', `Role ${current.role} is not permitted for this operation`);
  }
  const principal_id = assertBoundedId(current.principal_id, 'principal_id');
  const authorization_epoch = assertBoundedId(current.authorization_epoch, 'authorization_epoch');
  if (authorization_epoch !== scope.authorization_epoch) {
    fail('AUTHORIZATION_EPOCH_MISMATCH', 'Authority epoch does not match command scope');
  }
  // Exact scoped authority is mandatory.
  if (!isPlainObject(current.scope) || scopeKey(validateScope(current.scope)) !== scopeKey(scope)) {
    fail('AUTHORIZATION_SCOPE_MISMATCH', 'Authority scope is required and must match command scope');
  }
  return Object.freeze({ principal_id, role: current.role, authorization_epoch });
}

function validateOperationPayload(commandType, payload) {
  if (!isPlainObject(payload)) {
    fail('INVALID_COMMAND', 'Command payload must be an object');
  }
  const keys = Object.keys(payload);
  if (commandType === 'deliver_message') {
    if (keys.length !== 1 || keys[0] !== 'text' || typeof payload.text !== 'string' ||
        payload.text.trim().length === 0 || payload.text.length > 8192) {
      fail('INVALID_PAYLOAD_SCHEMA', 'deliver_message requires { text } <= 8192 chars');
    }
  } else if (commandType === 'compact_session') {
    if (keys.some(k => k !== 'reason') ||
        (payload.reason !== undefined && (typeof payload.reason !== 'string' || payload.reason.length > 256))) {
      fail('INVALID_PAYLOAD_SCHEMA', 'compact_session allows only optional { reason } <= 256 chars');
    }
  } else if (commandType === 'switch_session') {
    if (keys.length !== 1 || keys[0] !== 'target_session_id') {
      fail('INVALID_PAYLOAD_SCHEMA', 'switch_session requires { target_session_id }');
    }
    assertBoundedId(payload.target_session_id, 'target_session_id');
  } else if (commandType === 'cancel_run') {
    if (keys.length !== 1 || keys[0] !== 'run_id') {
      fail('INVALID_PAYLOAD_SCHEMA', 'cancel_run requires { run_id }');
    }
    assertBoundedId(payload.run_id, 'run_id');
  } else if (commandType === 'probe_capabilities') {
    if (keys.length !== 0) {
      fail('INVALID_PAYLOAD_SCHEMA', 'probe_capabilities requires an empty payload {}');
    }
  }
  const serialized = JSON.stringify(payload);
  if (Buffer.byteLength(serialized, 'utf8') > MAX_PAYLOAD_BYTES) {
    fail('PAYLOAD_TOO_LARGE', `Command payload exceeds ${MAX_PAYLOAD_BYTES} bytes`);
  }
  return Object.freeze({ ...payload });
}

function validateReceipt(receipt, nextState, existing, verifyReceipt) {
  const receiptRequired = ['accepted', 'verified', 'rejected'].includes(nextState);
  if (receipt === null || receipt === undefined) {
    if (receiptRequired) {
      fail('INVALID_RECEIPT', `State ${nextState} requires a bound typed receipt`);
    }
    return null;
  }
  if (!isPlainObject(receipt) || !Number.isSafeInteger(receipt.observed_at_ms) || receipt.observed_at_ms < 0) {
    fail('INVALID_RECEIPT', 'Receipt must include non-negative observed_at_ms');
  }
  const receipt_id = assertBoundedId(receipt.receipt_id, 'receipt_id');
  if (receipt.command_id !== existing.command_id ||
      receipt.command_type !== existing.command_type ||
      receipt.payload_digest !== existing.payload_digest ||
      !isPlainObject(receipt.scope) ||
      scopeKey(validateScope(receipt.scope)) !== scopeKey(existing.scope)) {
    fail('RECEIPT_BINDING_MISMATCH', 'Receipt does not bind exact command_id, command_type, payload_digest, and scope');
  }
  if (typeof verifyReceipt !== 'function' || verifyReceipt(receipt, existing, nextState) !== true) {
    fail('RECEIPT_UNVERIFIED', 'Trusted receipt verification failed');
  }
  return Object.freeze({
    receipt_id,
    command_id: receipt.command_id,
    command_type: receipt.command_type,
    payload_digest: receipt.payload_digest,
    scope: existing.scope,
    observed_at_ms: receipt.observed_at_ms,
    trusted_verified: true,
    pre_effect_refusal: nextState === 'rejected'
  });
}

function negotiateCapabilities(advertised, requiredCapability, verifyCapabilities) {
  if (!isPlainObject(advertised)) {
    return Object.freeze({ supported: false, reason: 'CAPABILITIES_UNAVAILABLE', protocol_version: null });
  }
  if (advertised.protocol_version !== PROTOCOL_VERSION) {
    return Object.freeze({ supported: false, reason: 'PROTOCOL_VERSION_MISMATCH', protocol_version: advertised.protocol_version || null });
  }
  if (typeof verifyCapabilities !== 'function' || verifyCapabilities(advertised, requiredCapability) !== true) {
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
  const command_id = assertBoundedId(request.command_id, 'command_id');
  if (!COMMAND_TYPES.includes(request.command_type)) {
    fail('INVALID_COMMAND_TYPE', `Unsupported command_type: ${request.command_type}`);
  }
  const scope = validateScope(request.scope);
  const payload = validateOperationPayload(request.command_type, request.payload === undefined ? {} : request.payload);
  return Object.freeze({
    protocol_version: PROTOCOL_VERSION,
    command_id,
    command_type: request.command_type,
    scope,
    payload_digest: digestPayload({ command_type: request.command_type, payload }),
    payload
  });
}

function allowsTerminalFallback(record) {
  if (!isPlainObject(record)) return false;
  if (record.had_uncertain_or_accepted === true) return false;
  return record.state === 'rejected' &&
    record.receipt?.trusted_verified === true &&
    record.receipt?.pre_effect_refusal === true;
}

function assertValidStoreShape(current) {
  if (!isPlainObject(current) || current.version !== 1 || !isPlainObject(current.records)) {
    fail('CORRUPT_STORE', 'Persisted native command store has invalid shape or version');
  }
  for (const [key, rec] of Object.entries(current.records)) {
    if (!isPlainObject(rec) || rec.protocol_version !== PROTOCOL_VERSION ||
        !COMMAND_TYPES.includes(rec.command_type) || !COMMAND_STATES.includes(rec.state) ||
        !Number.isSafeInteger(rec.revision) || rec.revision < 1 || !isPlainObject(rec.payload)) {
      fail('CORRUPT_STORE', `Persisted record ${key} is malformed`);
    }
    assertBoundedId(rec.command_id, 'command_id');
    validateScope(rec.scope);
  }
  return { version: 1, records: { ...current.records } };
}

function createNativeCommandStore({
  storePath = path.join(storageRoot(), 'native-command-protocol.json'),
  maxRecords = 500,
  getAuthority,
  verifyReceipt
} = {}) {
  function keyFor(scope, commandId) {
    return JSON.stringify([...scopeTuple(scope), commandId]);
  }

  function loadState() {
    const data = readJson(storePath, MAX_STORE_BYTES, { version: 1, records: {} });
    return assertValidStoreShape(data);
  }

  function createIntent(request, nowMs = Date.now()) {
    const validated = validateCommandRequest(request);
    validateAuthority(getAuthority, validated.scope, ['supervisor']);
    const key = keyFor(validated.scope, validated.command_id);
    const logicalKey = logicalEffectKey(validated.scope, validated.command_type);
    let resultRecord = null;

    updateJson(storePath, MAX_STORE_BYTES, { version: 1, records: {} }, current => {
      const state = assertValidStoreShape(current);
      const auth = validateAuthority(getAuthority, validated.scope, ['supervisor']);

      const existing = state.records[key];
      if (existing) {
        if (existing.payload_digest !== validated.payload_digest) {
          fail('COMMAND_PAYLOAD_CONFLICT', 'command_id reused with different payload');
        }
        resultRecord = Object.freeze(existing);
        return state;
      }

      if (logicalKey !== null) {
        for (const rec of Object.values(state.records)) {
          if (logicalEffectKey(rec.scope, rec.command_type) === logicalKey &&
              !(rec.state === 'rejected' && allowsTerminalFallback(rec))) {
            fail('IMMUTABLE_EFFECT_IDENTITY', 'Logical effect identity already exists across epochs/sessions');
          }
        }
      }

      if (Object.keys(state.records).length >= maxRecords) {
        fail('COMMAND_STORE_FULL', 'Native command store capacity reached');
      }

      const record = Object.freeze({
        protocol_version: PROTOCOL_VERSION,
        command_id: validated.command_id,
        command_type: validated.command_type,
        scope: validated.scope,
        payload: validated.payload,
        payload_digest: validated.payload_digest,
        principal_id: auth.principal_id,
        state: 'prepared',
        had_uncertain_or_accepted: false,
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

  function transitionCommand({ scope, command_id, next_state, allowedRoles, receipt = null, reason = null, expected_revision }, nowMs = Date.now()) {
    const validScope = validateScope(scope);
    const validCommandId = assertBoundedId(command_id, 'command_id');
    if (!Number.isSafeInteger(expected_revision) || expected_revision < 1) {
      fail('CAS_REVISION_REQUIRED', 'expected_revision is required for every transition');
    }
    validateAuthority(getAuthority, validScope, allowedRoles);
    const key = keyFor(validScope, validCommandId);
    let resultRecord = null;

    updateJson(storePath, MAX_STORE_BYTES, { version: 1, records: {} }, current => {
      const state = assertValidStoreShape(current);
      const existing = state.records[key];
      if (!existing) {
        fail('COMMAND_NOT_FOUND', 'Cannot transition unknown command');
      }
      validateAuthority(getAuthority, validScope, allowedRoles);
      if (existing.revision !== expected_revision) {
        fail('CAS_REVISION_MISMATCH', `Expected revision ${expected_revision}, got ${existing.revision}`);
      }
      const validReceipt = validateReceipt(receipt, next_state, existing, verifyReceipt);
      if (TERMINAL_STATES.includes(existing.state)) {
        fail('TERMINAL_STATE_IMMUTABLE', `Cannot transition terminal state ${existing.state} to ${next_state}`);
      }
      const allowed = ALLOWED_TRANSITIONS[existing.state] || [];
      if (!allowed.includes(next_state)) {
        fail('INVALID_TRANSITION', `Transition ${existing.state} -> ${next_state} is not permitted`);
      }
      const next = Object.freeze({
        ...existing,
        state: next_state,
        had_uncertain_or_accepted: existing.had_uncertain_or_accepted || next_state === 'accepted' || next_state === 'uncertain',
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

  function markDispatched({ scope, command_id, expected_revision }, nowMs = Date.now()) {
    return transitionCommand({
      scope,
      command_id,
      next_state: 'dispatched',
      allowedRoles: ['supervisor'],
      expected_revision
    }, nowMs);
  }

  function recordReceipt({ scope, command_id, state, receipt = null, reason = null, expected_revision }, nowMs = Date.now()) {
    // Only the supervisor's dispatch and reconciliation entry points may
    // record dispatch or independent verification. A receiver reports facts.
    if (!['accepted', 'rejected', 'uncertain', 'failed'].includes(state)) {
      fail('INVALID_RECEIPT_STATE', 'Receiver receipt cannot dispatch or independently verify a command');
    }
    return transitionCommand({
      scope,
      command_id,
      next_state: state,
      allowedRoles: ['supervisor', 'agent'],
      receipt,
      reason,
      expected_revision
    }, nowMs);
  }

  function reconcileCommand({ scope, command_id, observed_state, receipt = null, reason = null, expected_revision }, nowMs = Date.now()) {
    const validScope = validateScope(scope);
    const validCommandId = assertBoundedId(command_id, 'command_id');
    validateAuthority(getAuthority, validScope, ['supervisor']);
    const current = getCommand(validScope, validCommandId);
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
      command_id: validCommandId,
      next_state: observed_state,
      allowedRoles: ['supervisor'],
      receipt,
      reason,
      expected_revision
    }, nowMs);
  }

  function getCommand(scope, commandId) {
    const validScope = validateScope(scope);
    const validCommandId = assertBoundedId(commandId, 'command_id');
    validateAuthority(getAuthority, validScope, ['supervisor', 'agent']);
    const data = loadState();
    const record = data.records[keyFor(validScope, validCommandId)];
    return record ? Object.freeze(record) : null;
  }

  return Object.freeze({
    createIntent,
    markDispatched,
    recordReceipt,
    reconcileCommand,
    getCommand
  });
}

module.exports = {
  PROTOCOL_VERSION,
  MAX_STORE_BYTES,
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
