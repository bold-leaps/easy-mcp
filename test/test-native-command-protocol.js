'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  PROTOCOL_VERSION,
  negotiateCapabilities,
  allowsTerminalFallback,
  createNativeCommandStore
} = require('../lib/native-command-protocol');

function tempStorePath() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'native-cmd-proto-'));
  return path.join(dir, 'commands.json');
}

const validScope = {
  installation_id: 'inst-1',
  workspace: '/repo/ws',
  agent_id: 'codex',
  agent_instance_id: 'inst-codex-1',
  session_id: 'sess-1',
  session_generation: 2,
  task_id: 'task-1',
  attempt_id: 'attempt-1',
  authorization_epoch: 'epoch-1'
};

const validAuthority = {
  principal_id: 'supervisor-1',
  role: 'supervisor',
  authorization_epoch: 'epoch-1',
  scope: validScope
};

function boundReceipt(record, overrides = {}) {
  return {
    receipt_id: 'r-1',
    command_id: record.command_id,
    command_type: record.command_type,
    payload_digest: record.payload_digest,
    scope: record.scope,
    observed_at_ms: 1020,
    ...overrides
  };
}

test('capability negotiation fails closed on unverified, mismatched, or missing capabilities', () => {
  assert.equal(negotiateCapabilities(null, 'deliver_message').supported, false);
  assert.equal(negotiateCapabilities({ protocol_version: '0.9', verified: true, capabilities: ['deliver_message'] }, 'deliver_message').reason, 'PROTOCOL_VERSION_MISMATCH');
  assert.equal(negotiateCapabilities({ protocol_version: PROTOCOL_VERSION, verified: false, capabilities: ['deliver_message'] }, 'deliver_message').reason, 'CAPABILITIES_UNVERIFIED');
  assert.equal(negotiateCapabilities({ protocol_version: PROTOCOL_VERSION, verified: true, capabilities: ['probe_capabilities'] }, 'deliver_message').reason, 'CAPABILITY_UNSUPPORTED');
  const ok = negotiateCapabilities({ protocol_version: PROTOCOL_VERSION, verified: true, capabilities: ['deliver_message'] }, 'deliver_message');
  assert.equal(ok.supported, true);
  assert.equal(ok.protocol_version, PROTOCOL_VERSION);
});

test('corrupt store shape is rejected without resetting, and operation schemas/IDs are enforced', () => {
  const storePath = tempStorePath();
  fs.writeFileSync(storePath, JSON.stringify({ version: 99, records: {} }));
  const corruptStore = createNativeCommandStore({ storePath });
  assert.throws(
    () => corruptStore.getCommand(validScope, 'cmd-1', validAuthority),
    err => err.code === 'CORRUPT_STORE'
  );

  const store = createNativeCommandStore({ storePath: tempStorePath() });
  assert.throws(
    () => store.createIntent({
      protocol_version: PROTOCOL_VERSION,
      command_id: 'cmd\x00bad',
      command_type: 'deliver_message',
      scope: validScope,
      payload: { text: 'hi' }
    }, validAuthority),
    err => err.code === 'INVALID_IDENTIFIER'
  );
  assert.throws(
    () => store.createIntent({
      protocol_version: PROTOCOL_VERSION,
      command_id: 'cmd-bad-schema',
      command_type: 'deliver_message',
      scope: validScope,
      payload: { text: 'hi', extra: true }
    }, validAuthority),
    err => err.code === 'INVALID_PAYLOAD_SCHEMA'
  );
});

test('prepared vs dispatched, CAS revision, receipt binding, and duplicate logical effect prevention', () => {
  const storePath = tempStorePath();
  const store = createNativeCommandStore({ storePath });
  const req = {
    protocol_version: PROTOCOL_VERSION,
    command_id: 'cmd-2',
    command_type: 'deliver_message',
    scope: validScope,
    payload: { text: 'hello' }
  };
  const prepared = store.createIntent(req, validAuthority, 1000);
  assert.equal(prepared.state, 'prepared');
  assert.equal(prepared.revision, 1);

  // Duplicate logical effect across changed epoch/session is refused until reconciled.
  const nextEpochScope = { ...validScope, authorization_epoch: 'epoch-2', session_generation: 3 };
  assert.throws(
    () => store.createIntent({ ...req, command_id: 'cmd-2-dup', scope: nextEpochScope }, { ...validAuthority, authorization_epoch: 'epoch-2', scope: nextEpochScope }),
    err => err.code === 'DUPLICATE_LOGICAL_EFFECT'
  );

  assert.throws(
    () => store.markDispatched({ scope: validScope, command_id: 'cmd-2', authority: validAuthority }),
    err => err.code === 'CAS_REVISION_REQUIRED'
  );

  const dispatched = store.markDispatched({
    scope: validScope,
    command_id: 'cmd-2',
    authority: validAuthority,
    expected_revision: 1
  }, 1005);
  assert.equal(dispatched.state, 'dispatched');
  assert.equal(dispatched.revision, 2);

  // Receipt binding mismatch is refused.
  assert.throws(
    () => store.recordReceipt({
      scope: validScope,
      command_id: 'cmd-2',
      state: 'accepted',
      authority: validAuthority,
      expected_revision: 2,
      receipt: boundReceipt(dispatched, { command_id: 'wrong-id' })
    }),
    err => err.code === 'RECEIPT_BINDING_MISMATCH'
  );

  const uncertain = store.recordReceipt({
    scope: validScope,
    command_id: 'cmd-2',
    state: 'uncertain',
    authority: validAuthority,
    expected_revision: 2,
    reason: 'TRANSPORT_TIMEOUT'
  }, 1010);
  assert.equal(uncertain.had_uncertain_or_accepted, true);
  assert.equal(allowsTerminalFallback(uncertain), false);

  const verified = store.reconcileCommand({
    scope: validScope,
    command_id: 'cmd-2',
    observed_state: 'verified',
    authority: validAuthority,
    receipt: boundReceipt(uncertain),
    expected_revision: 3
  }, 1020);
  assert.equal(verified.state, 'verified');
  assert.equal(allowsTerminalFallback(verified), false);
});

test('terminal fallback requires pre_effect_refusal evidence and never follows uncertain/accepted', () => {
  const store = createNativeCommandStore({ storePath: tempStorePath() });
  const req = {
    protocol_version: PROTOCOL_VERSION,
    command_id: 'cmd-3',
    command_type: 'compact_session',
    scope: validScope,
    payload: {}
  };
  const prepared = store.createIntent(req, validAuthority, 1000);
  assert.throws(
    () => store.recordReceipt({
      scope: validScope,
      command_id: 'cmd-3',
      state: 'rejected',
      authority: validAuthority,
      expected_revision: 1,
      receipt: boundReceipt(prepared, { no_effect_verified: true })
    }),
    err => err.code === 'INVALID_RECEIPT'
  );

  const rejected = store.recordReceipt({
    scope: validScope,
    command_id: 'cmd-3',
    state: 'rejected',
    authority: validAuthority,
    expected_revision: 1,
    receipt: boundReceipt(prepared, { no_effect_verified: true, evidence: { pre_effect_refusal: true } }),
    reason: 'UNSUPPORTED'
  }, 1010);
  assert.equal(allowsTerminalFallback(rejected), true);
});
