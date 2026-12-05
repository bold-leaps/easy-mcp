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

function makeAuthority(role = 'supervisor', scope = validScope) {
  return {
    principal_id: `${role}-1`,
    role,
    authorization_epoch: scope.authorization_epoch,
    scope
  };
}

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

test('capability negotiation requires trusted verifier and fails closed otherwise', () => {
  const trustAll = () => true;
  assert.equal(negotiateCapabilities(null, 'deliver_message', trustAll).supported, false);
  assert.equal(negotiateCapabilities({ protocol_version: '0.9', capabilities: ['deliver_message'] }, 'deliver_message', trustAll).reason, 'PROTOCOL_VERSION_MISMATCH');
  assert.equal(negotiateCapabilities({ protocol_version: PROTOCOL_VERSION, capabilities: ['deliver_message'] }, 'deliver_message', () => false).reason, 'CAPABILITIES_UNVERIFIED');
  assert.equal(negotiateCapabilities({ protocol_version: PROTOCOL_VERSION, capabilities: ['probe_capabilities'] }, 'deliver_message', trustAll).reason, 'CAPABILITY_UNSUPPORTED');
  const ok = negotiateCapabilities({ protocol_version: PROTOCOL_VERSION, capabilities: ['deliver_message'] }, 'deliver_message', trustAll);
  assert.equal(ok.supported, true);
});

test('authority requires exact scope and separates supervisor vs agent operations', () => {
  let currentAuth = makeAuthority('agent');
  const store = createNativeCommandStore({
    storePath: tempStorePath(),
    getAuthority: () => currentAuth,
    verifyReceipt: () => true
  });
  const req = {
    protocol_version: PROTOCOL_VERSION,
    command_id: 'cmd-1',
    command_type: 'deliver_message',
    scope: validScope,
    payload: { text: 'hello' }
  };

  // Agent cannot create or dispatch its own commands.
  assert.throws(() => store.createIntent(req), err => err.code === 'ROLE_UNAUTHORIZED');

  // Authority without exact scope is refused.
  currentAuth = { principal_id: 'supervisor-1', role: 'supervisor', authorization_epoch: 'epoch-1' };
  assert.throws(() => store.createIntent(req), err => err.code === 'AUTHORIZATION_SCOPE_MISMATCH');

  currentAuth = makeAuthority('supervisor');
  const prepared = store.createIntent(req, 1000);
  assert.deepEqual(prepared.payload, { text: 'hello' });

  // Agent cannot markDispatched or reconcileCommand, but can recordReceipt.
  currentAuth = makeAuthority('agent');
  assert.throws(() => store.markDispatched({ scope: validScope, command_id: 'cmd-1', expected_revision: 1 }), err => err.code === 'ROLE_UNAUTHORIZED');

  assert.throws(() => store.recordReceipt({ scope: validScope, command_id: 'cmd-1', state: 'dispatched', expected_revision: 1 }), { code: 'INVALID_RECEIPT_STATE' });
  assert.throws(() => store.reconcileCommand({ scope: validScope, command_id: 'cmd-1', observed_state: 'verified', expected_revision: 1 }), { code: 'ROLE_UNAUTHORIZED' });

  currentAuth = makeAuthority('supervisor');
  const dispatched = store.markDispatched({ scope: validScope, command_id: 'cmd-1', expected_revision: 1 }, 1005);

  currentAuth = makeAuthority('agent');
  const accepted = store.recordReceipt({
    scope: validScope,
    command_id: 'cmd-1',
    state: 'accepted',
    expected_revision: 2,
    receipt: boundReceipt(dispatched)
  }, 1010);
  assert.equal(accepted.state, 'accepted');
  assert.throws(() => store.recordReceipt({ scope: validScope, command_id: 'cmd-1', state: 'verified', expected_revision: 3, receipt: boundReceipt(accepted) }), { code: 'INVALID_RECEIPT_STATE' });
  assert.equal(store.getCommand(validScope, 'cmd-1').state, 'accepted');
  assert.throws(() => store.reconcileCommand({ scope: validScope, command_id: 'cmd-1', observed_state: 'verified', expected_revision: 3, receipt: boundReceipt(accepted) }), err => err.code === 'ROLE_UNAUTHORIZED');
});

test('immutable effect identity blocks reuse after terminal verified/failed across epochs', () => {
  let currentAuth = makeAuthority('supervisor');
  const store = createNativeCommandStore({
    storePath: tempStorePath(),
    getAuthority: () => currentAuth,
    verifyReceipt: () => true
  });
  const req = {
    protocol_version: PROTOCOL_VERSION,
    command_id: 'cmd-2',
    command_type: 'compact_session',
    scope: validScope,
    payload: {}
  };
  const prepared = store.createIntent(req, 1000);
  const dispatched = store.markDispatched({ scope: validScope, command_id: 'cmd-2', expected_revision: 1 }, 1005);
  const accepted = store.recordReceipt({
    scope: validScope,
    command_id: 'cmd-2',
    state: 'accepted',
    expected_revision: 2,
    receipt: boundReceipt(dispatched)
  }, 1008);
  const verified = store.reconcileCommand({
    scope: validScope,
    command_id: 'cmd-2',
    observed_state: 'verified',
    expected_revision: 3,
    receipt: boundReceipt(accepted)
  }, 1010);
  assert.equal(verified.state, 'verified');

  const nextEpochScope = { ...validScope, authorization_epoch: 'epoch-2', session_generation: 3 };
  currentAuth = makeAuthority('supervisor', nextEpochScope);
  assert.throws(
    () => store.createIntent({ ...req, command_id: 'cmd-2-retry', scope: nextEpochScope }),
    err => err.code === 'IMMUTABLE_EFFECT_IDENTITY'
  );
});

test('trusted receipt verifier gates fallback and corrupt persisted records fail closed', () => {
  const storePath = tempStorePath();
  let verifyResult = false;
  const store = createNativeCommandStore({
    storePath,
    getAuthority: () => makeAuthority('supervisor'),
    verifyReceipt: () => verifyResult
  });
  const req = {
    protocol_version: PROTOCOL_VERSION,
    command_id: 'cmd-3',
    command_type: 'deliver_message',
    scope: validScope,
    payload: { text: 'hi' }
  };
  const prepared = store.createIntent(req, 1000);
  assert.throws(
    () => store.recordReceipt({
      scope: validScope,
      command_id: 'cmd-3',
      state: 'rejected',
      expected_revision: 1,
      receipt: boundReceipt(prepared)
    }),
    err => err.code === 'RECEIPT_UNVERIFIED'
  );

  verifyResult = true;
  const rejected = store.recordReceipt({
    scope: validScope,
    command_id: 'cmd-3',
    state: 'rejected',
    expected_revision: 1,
    receipt: boundReceipt(prepared)
  }, 1010);
  assert.equal(allowsTerminalFallback(rejected), true);

  // Corrupt persisted record fails closed.
  const raw = JSON.parse(fs.readFileSync(storePath, 'utf8'));
  const firstKey = Object.keys(raw.records)[0];
  raw.records[firstKey].revision = 'bad';
  fs.writeFileSync(storePath, JSON.stringify(raw));
  assert.throws(
    () => store.getCommand(validScope, 'cmd-3'),
    err => err.code === 'CORRUPT_STORE'
  );
});
