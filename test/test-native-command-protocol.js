'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  PROTOCOL_VERSION,
  negotiateCapabilities,
  allowsTerminalFallback,
  createNativeCommandStore
} = require('../lib/native-command-protocol');

const validScope = {
  installation_id: 'inst-1',
  workspace: '/repo/ws',
  agent_id: 'codex',
  agent_instance_id: 'inst-codex-1',
  session_id: 'sess-1',
  session_generation: 2
};

test('capability negotiation fails closed on unverified, mismatched, or missing capabilities', () => {
  assert.equal(negotiateCapabilities(null, 'deliver_message').supported, false);
  assert.equal(negotiateCapabilities({ protocol_version: '0.9', verified: true, capabilities: ['deliver_message'] }, 'deliver_message').reason, 'PROTOCOL_VERSION_MISMATCH');
  assert.equal(negotiateCapabilities({ protocol_version: PROTOCOL_VERSION, verified: false, capabilities: ['deliver_message'] }, 'deliver_message').reason, 'CAPABILITIES_UNVERIFIED');
  assert.equal(negotiateCapabilities({ protocol_version: PROTOCOL_VERSION, verified: true, capabilities: ['probe_capabilities'] }, 'deliver_message').reason, 'CAPABILITY_UNSUPPORTED');
  const ok = negotiateCapabilities({ protocol_version: PROTOCOL_VERSION, verified: true, capabilities: ['deliver_message'] }, 'deliver_message');
  assert.equal(ok.supported, true);
  assert.equal(ok.protocol_version, PROTOCOL_VERSION);
});

test('durable intent is idempotent and rejects payload conflicts or stale session_generation', () => {
  const store = createNativeCommandStore();
  const req = {
    protocol_version: PROTOCOL_VERSION,
    command_id: 'cmd-1',
    command_type: 'deliver_message',
    scope: validScope,
    payload: { text: 'hello' }
  };
  const first = store.createIntent(req, 1000);
  assert.equal(first.state, 'pending');
  const replay = store.createIntent(req, 1005);
  assert.equal(replay.created_at_ms, 1000);

  assert.throws(
    () => store.createIntent({ ...req, payload: { text: 'different' } }),
    err => err.code === 'COMMAND_PAYLOAD_CONFLICT'
  );
  assert.throws(
    () => store.createIntent({ ...req, scope: { ...validScope, session_generation: 1 } }),
    err => err.code === 'STALE_SESSION_GENERATION'
  );
});

test('uncertain effects prohibit terminal fallback and reconcile to verified without replay', () => {
  const store = createNativeCommandStore();
  const req = {
    protocol_version: PROTOCOL_VERSION,
    command_id: 'cmd-2',
    command_type: 'compact_session',
    scope: validScope,
    payload: {}
  };
  const pending = store.createIntent(req, 1000);
  assert.equal(allowsTerminalFallback(pending), false);

  const uncertain = store.recordReceipt({
    scope: validScope,
    command_id: 'cmd-2',
    state: 'uncertain',
    reason: 'TRANSPORT_TIMEOUT'
  }, 1010);
  assert.equal(uncertain.state, 'uncertain');
  assert.equal(allowsTerminalFallback(uncertain), false);

  const verified = store.reconcileCommand({
    scope: validScope,
    command_id: 'cmd-2',
    observed_state: 'verified',
    receipt: { remote_id: 'r-1' }
  }, 1020);
  assert.equal(verified.state, 'verified');
  assert.equal(allowsTerminalFallback(verified), false);

  assert.throws(
    () => store.recordReceipt({ scope: validScope, command_id: 'cmd-2', state: 'failed' }),
    err => err.code === 'TERMINAL_STATE_IMMUTABLE'
  );

  const rejected = store.createIntent({ ...req, command_id: 'cmd-3' }, 1030);
  const finalRejected = store.recordReceipt({ scope: validScope, command_id: 'cmd-3', state: 'rejected', reason: 'UNSUPPORTED' }, 1040);
  assert.equal(allowsTerminalFallback(rejected), false);
  assert.equal(allowsTerminalFallback(finalRejected), true);
});
