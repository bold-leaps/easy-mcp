'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  PROTOCOL_VERSION,
  MAX_PAYLOAD_BYTES,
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
  authorization_epoch: 'epoch-1'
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

test('persistent store survives restart, enforces full scope binding, and rejects payload conflicts', () => {
  const storePath = tempStorePath();
  const store1 = createNativeCommandStore({ storePath });
  const req = {
    protocol_version: PROTOCOL_VERSION,
    command_id: 'cmd-1',
    command_type: 'deliver_message',
    scope: validScope,
    payload: { text: 'hello' }
  };
  const first = store1.createIntent(req, validAuthority, 1000);
  assert.equal(first.state, 'pending');
  assert.equal(first.revision, 1);

  // Simulate process restart with a fresh store instance.
  const store2 = createNativeCommandStore({ storePath });
  const replay = store2.createIntent(req, validAuthority, 1005);
  assert.equal(replay.created_at_ms, 1000);
  assert.equal(replay.revision, 1);

  // Higher or lower session_generation does NOT match the existing command.
  assert.equal(store2.getCommand({ ...validScope, session_generation: 3 }, 'cmd-1'), null);
  assert.equal(store2.getCommand({ ...validScope, session_generation: 1 }, 'cmd-1'), null);
  assert.equal(store2.getCommand({ ...validScope, authorization_epoch: 'epoch-2' }, 'cmd-1'), null);

  assert.throws(
    () => store2.createIntent({ ...req, payload: { text: 'different' } }, validAuthority),
    err => err.code === 'COMMAND_PAYLOAD_CONFLICT'
  );
  assert.throws(
    () => store2.createIntent({ ...req, command_id: 'cmd-big', payload: { text: 'x'.repeat(MAX_PAYLOAD_BYTES + 1) } }, validAuthority),
    err => err.code === 'PAYLOAD_TOO_LARGE'
  );
});

test('authenticated authority, CAS revision, and explicit transition graph are enforced', () => {
  const store = createNativeCommandStore({ storePath: tempStorePath() });
  const req = {
    protocol_version: PROTOCOL_VERSION,
    command_id: 'cmd-2',
    command_type: 'compact_session',
    scope: validScope,
    payload: {}
  };
  assert.throws(
    () => store.createIntent(req, { ...validAuthority, role: 'viewer' }),
    err => err.code === 'AUTHORIZATION_REVOKED'
  );
  assert.throws(
    () => store.createIntent(req, { ...validAuthority, authorization_epoch: 'epoch-stale' }),
    err => err.code === 'AUTHORIZATION_EPOCH_MISMATCH'
  );

  const created = store.createIntent(req, validAuthority, 1000);
  assert.throws(
    () => store.recordReceipt({
      scope: validScope,
      command_id: 'cmd-2',
      state: 'verified',
      authority: validAuthority,
      expected_revision: 1
    }),
    err => err.code === 'INVALID_TRANSITION'
  );

  const uncertain = store.recordReceipt({
    scope: validScope,
    command_id: 'cmd-2',
    state: 'uncertain',
    authority: validAuthority,
    expected_revision: created.revision,
    reason: 'TRANSPORT_TIMEOUT'
  }, 1010);
  assert.equal(uncertain.revision, 2);
  assert.equal(allowsTerminalFallback(uncertain), false);

  // Stale CAS revision is refused.
  assert.throws(
    () => store.reconcileCommand({
      scope: validScope,
      command_id: 'cmd-2',
      observed_state: 'verified',
      authority: validAuthority,
      expected_revision: 1
    }),
    err => err.code === 'CAS_REVISION_MISMATCH'
  );

  const verified = store.reconcileCommand({
    scope: validScope,
    command_id: 'cmd-2',
    observed_state: 'verified',
    authority: validAuthority,
    receipt: { receipt_id: 'r-1', observed_at_ms: 1020 },
    expected_revision: 2
  }, 1020);
  assert.equal(verified.state, 'verified');
  assert.equal(allowsTerminalFallback(verified), false);

  assert.throws(
    () => store.recordReceipt({ scope: validScope, command_id: 'cmd-2', state: 'failed', authority: validAuthority }),
    err => err.code === 'TERMINAL_STATE_IMMUTABLE'
  );
});

test('terminal fallback is permitted ONLY for rejected with verified no_effect_verified, never generic failed', () => {
  const store = createNativeCommandStore({ storePath: tempStorePath() });
  const req = {
    protocol_version: PROTOCOL_VERSION,
    command_id: 'cmd-3',
    command_type: 'deliver_message',
    scope: validScope,
    payload: { text: 'hi' }
  };
  store.createIntent(req, validAuthority, 1000);
  const failed = store.recordReceipt({
    scope: validScope,
    command_id: 'cmd-3',
    state: 'failed',
    authority: validAuthority,
    reason: 'GENERIC_ERROR'
  }, 1010);
  assert.equal(allowsTerminalFallback(failed), false);

  store.createIntent({ ...req, command_id: 'cmd-4' }, validAuthority, 1020);
  assert.throws(
    () => store.recordReceipt({ scope: validScope, command_id: 'cmd-4', state: 'rejected', authority: validAuthority }),
    err => err.code === 'INVALID_RECEIPT'
  );
  const rejected = store.recordReceipt({
    scope: validScope,
    command_id: 'cmd-4',
    state: 'rejected',
    authority: validAuthority,
    receipt: { receipt_id: 'r-rej', observed_at_ms: 1030, no_effect_verified: true },
    reason: 'UNSUPPORTED'
  }, 1030);
  assert.equal(allowsTerminalFallback(rejected), true);
});
