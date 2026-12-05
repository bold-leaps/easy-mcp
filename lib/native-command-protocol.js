'use strict';

// Versioned, scoped, typed native command & receipt protocol.
// Separates capability negotiation, durable command intent, receipt
// acceptance, and reconciliation without terminal fallback on uncertain effects.

const crypto = require('node:crypto');

const PROTOCOL_VERSION = '1.0';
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

function digestPayload(value) {
  return crypto.createHash('sha256').update(JSON.stringify(value), 'utf8').digest('hex');
}

function validateScope(scope) {
  if (!scope || typeof scope !== 'object' || Array.isArray(scope)) {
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
  return Object.freeze({
    installation_id: scope.installation_id,
    workspace: scope.workspace,
    agent_id: scope.agent_id,
    agent_instance_id: scope.agent_instance_id,
    session_id: scope.session_id,
    session_generation: scope.session_generation
  });
}

function scopeKey(scope) {
  return `${scope.installation_id}\0${scope.workspace}\0${scope.agent_id}\0${scope.agent_instance_id}\0${scope.session_id}`;
}

function negotiateCapabilities(advertised, requiredCapability) {
  if (!advertised || typeof advertised !== 'object' || Array.isArray(advertised)) {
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
  if (!request || typeof request !== 'object' || Array.isArray(request)) {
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
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    fail('INVALID_COMMAND', 'Command payload must be an object');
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
  if (!record || typeof record !== 'object') return false;
  // Never fall back to terminal heuristics on uncertain, accepted, or verified native effects.
  return record.state === 'rejected' || record.state === 'failed';
}

function createNativeCommandStore({ maxRecords = 500 } = {}) {
  const records = new Map();

  function keyFor(scope, commandId) {
    return `${scopeKey(scope)}\0${commandId}`;
  }

  function createIntent(request, nowMs = Date.now()) {
    const validated = validateCommandRequest(request);
    const key = keyFor(validated.scope, validated.command_id);
    const existing = records.get(key);
    if (existing) {
      if (existing.payload_digest !== validated.payload_digest) {
        fail('COMMAND_PAYLOAD_CONFLICT', 'command_id reused with different payload');
      }
      if (validated.scope.session_generation < existing.scope.session_generation) {
        fail('STALE_SESSION_GENERATION', 'Stale session_generation for existing command');
      }
      return existing;
    }
    if (records.size >= maxRecords) {
      fail('COMMAND_STORE_FULL', 'Native command store capacity reached');
    }
    const record = Object.freeze({
      protocol_version: PROTOCOL_VERSION,
      command_id: validated.command_id,
      command_type: validated.command_type,
      scope: validated.scope,
      payload_digest: validated.payload_digest,
      state: 'pending',
      receipt: null,
      reason: null,
      created_at_ms: nowMs,
      updated_at_ms: nowMs
    });
    records.set(key, record);
    return record;
  }

  function recordReceipt({ scope, command_id, state, receipt = null, reason = null }, nowMs = Date.now()) {
    const validScope = validateScope(scope);
    const key = keyFor(validScope, command_id);
    const existing = records.get(key);
    if (!existing) {
      fail('COMMAND_NOT_FOUND', 'Cannot record receipt for unknown command');
    }
    if (validScope.session_generation < existing.scope.session_generation) {
      fail('STALE_SESSION_GENERATION', 'Receipt session_generation is stale');
    }
    if (!['accepted', 'rejected', 'uncertain', 'verified', 'failed'].includes(state)) {
      fail('INVALID_COMMAND_STATE', `Invalid receipt state: ${state}`);
    }
    if (TERMINAL_STATES.includes(existing.state) && existing.state !== state) {
      fail('TERMINAL_STATE_IMMUTABLE', `Cannot transition terminal state ${existing.state} to ${state}`);
    }
    const next = Object.freeze({
      ...existing,
      state,
      receipt: receipt ? Object.freeze({ ...receipt }) : existing.receipt,
      reason: reason || existing.reason,
      updated_at_ms: nowMs
    });
    records.set(key, next);
    return next;
  }

  function reconcileCommand({ scope, command_id, observed_state, receipt = null, reason = null }, nowMs = Date.now()) {
    const validScope = validateScope(scope);
    const key = keyFor(validScope, command_id);
    const existing = records.get(key);
    if (!existing) {
      fail('COMMAND_NOT_FOUND', 'Cannot reconcile unknown command');
    }
    if (existing.state !== 'uncertain' && existing.state !== 'accepted') {
      return existing;
    }
    if (!['verified', 'failed', 'uncertain'].includes(observed_state)) {
      fail('INVALID_COMMAND_STATE', `Invalid reconciliation state: ${observed_state}`);
    }
    const next = Object.freeze({
      ...existing,
      state: observed_state,
      receipt: receipt ? Object.freeze({ ...receipt }) : existing.receipt,
      reason: reason || existing.reason,
      updated_at_ms: nowMs
    });
    records.set(key, next);
    return next;
  }

  function getCommand(scope, commandId) {
    const validScope = validateScope(scope);
    return records.get(keyFor(validScope, commandId)) || null;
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
  COMMAND_TYPES,
  COMMAND_STATES,
  TERMINAL_STATES,
  NativeCommandError,
  validateScope,
  negotiateCapabilities,
  validateCommandRequest,
  allowsTerminalFallback,
  createNativeCommandStore
};
