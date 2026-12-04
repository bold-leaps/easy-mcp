'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { SupervisorReceiverFence } = require('../lib/supervisor-receiver-fence');
const { SupervisorLedgerStore } = require('../lib/supervisor-ledger-store');
const { SupervisorPilotTransport } = require('../lib/supervisor-pilot-transport');

const scope = { installation_id: 'install-1', workspace_id: 'workspace-1', supervisor_scope: 'supervisor-1' };
function fixture(root) {
  const ledger = new SupervisorLedgerStore({ scope, file: path.join(root, 'ledger.json') });
  const receiver = new SupervisorReceiverFence({ scope, file: path.join(root, 'receiver.json') });
  const base = { scope, work_item_id: 'work-1', attempt_id: 'attempt-1', idempotency_key: 'assign-1', payload: { objective: 'fixture', plan_revision: 0, policy_revision: 0, inventory_generation: 1, input_readiness: 'ready', target_grant: true }, target_binding: { principal_id: 'agent', agent_instance_id: 'instance', session_id: 'session', session_generation: 1 }, expected_revision: 0 };
  ledger.append(base); ledger.transition({ ...base, transport_state: 'prepared', expected_revision: 1 });
  const reserved = ledger.reserve({ ...base, reservation_id: 'reservation-1', owner_id: 'supervisor-1', fence_generation: 1, expected_revision: 2 });
  return { ledger, receiver, intent: reserved.intent };
}

test('receiver fence accepts one reservation and returns the same receipt after loss', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-receiver-fence-'));
  try {
    const f = fixture(root); const first = f.receiver.accept({ intent: f.intent }); const retry = f.receiver.accept({ intent: f.intent });
    assert.equal(first.receipt_id, retry.receipt_id); assert.equal(retry.duplicate, true);
    const submitted = f.ledger.transition({ scope, work_item_id: 'work-1', attempt_id: 'attempt-1', idempotency_key: 'assign-1', transport_state: 'submitted', receipt: first, expected_revision: 3 });
    assert.equal(submitted.intent.transport_state, 'submitted');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('receiver fence refuses a different reservation for an accepted attempt', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-receiver-replay-'));
  try { const f = fixture(root); f.receiver.accept({ intent: f.intent }); assert.throws(() => f.receiver.accept({ intent: { ...f.intent, dispatch_reservation: { ...f.intent.dispatch_reservation, reservation_id: 'reservation-2' } } }), error => error.code === 'RECEIVER_REPLAY'); }
  finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('receiver fence binds the immutable intent to the durable receipt', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-receiver-intent-'));
  try {
    const f = fixture(root); f.receiver.accept({ intent: f.intent });
    const altered = { ...f.intent, payload: { ...f.intent.payload, objective: 'changed' } };
    assert.throws(() => f.receiver.accept({ intent: altered }), error => error.code === 'RECEIPT_CONFLICT' || error.code === 'RECEIVER_REPLAY');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('receiver rejects mismatched reservation bindings and malformed persisted maps', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-receiver-validation-')); const file = path.join(root, 'receiver.json');
  try {
    const f = fixture(root);
    assert.throws(() => f.receiver.accept({ intent: { ...f.intent, dispatch_reservation: { ...f.intent.dispatch_reservation, attempt_id: 'other-attempt' } } }), error => error.code === 'RECEIVER_BINDING');
    fs.writeFileSync(file, JSON.stringify({ schema_version: 1, revision: 0, scope, max_fence_generation: 0, accepted: [], attempts: {} }));
    assert.throws(() => f.receiver.read(), error => error.code === 'INVALID_RECEIVER_STATE');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('pilot transport does not replay an accepted intent after an ambiguous delivery', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-pilot-transport-'));
  try {
    const f = fixture(root); let deliveries = 0;
    const contextProvider = () => ({ scope, plan_revision: 0, policy_revision: 0, inventory_generation: 1, target_binding: f.intent.target_binding, input_readiness: 'ready', target_grant: true });
    const transport = new SupervisorPilotTransport({ receiverFence: f.receiver, contextProvider, deliver: () => { deliveries += 1; throw new Error('receipt lost'); } });
    assert.throws(() => transport.send({ intent: f.intent }), /receipt lost/);
    assert.throws(() => transport.send({ intent: f.intent }), /already_accepted/);
    assert.equal(deliveries, 1);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

function asyncContext(intent) {
  return { scope: intent.scope, plan_revision: intent.payload.plan_revision, policy_revision: intent.payload.policy_revision, inventory_generation: intent.payload.inventory_generation, target_binding: intent.target_binding, input_readiness: intent.payload.input_readiness, target_grant: intent.payload.target_grant, owner_id: intent.dispatch_reservation.owner_id, fence_generation: intent.dispatch_reservation.fence_generation };
}

test('async pilot rechecks lease and runtime authority after observation, before durable acceptance', async () => {
  for (const boundary of ['lease', 'runtime']) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-async-fence-'));
    try {
      const f = fixture(root); let current = true; let delivered = 0;
      const check = () => { if (!current) throw new Error('authority revoked during observation'); };
      const transport = new SupervisorPilotTransport({ receiverFence: f.receiver,
        lease: { assertCurrent: boundary === 'lease' ? check : () => {} }, asyncDelivery: true,
        contextProvider: async () => { await Promise.resolve(); current = false; return asyncContext(f.intent); },
        deliver: async () => { delivered += 1; return {}; } });
      await assert.rejects(transport.send({ intent: f.intent, owner_id: 'supervisor-1', fence_generation: 1, runtime_fence: boundary === 'runtime' ? check : null }), /authority revoked/);
      assert.equal(delivered, 0);
      assert.equal(f.receiver.read().revision, 0);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  }
});

test('async pilot rejects incomplete fresh context before durable acceptance', async () => {
  for (const missing of ['scope', 'plan_revision', 'policy_revision', 'inventory_generation', 'target_binding', 'input_readiness', 'target_grant', 'owner_id', 'fence_generation']) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-async-context-'));
    try {
      const f = fixture(root); let delivered = 0;
      const transport = new SupervisorPilotTransport({ receiverFence: f.receiver, asyncDelivery: true,
        contextProvider: async () => { const context = asyncContext(f.intent); delete context[missing]; return context; },
        deliver: async () => { delivered += 1; return {}; } });
      await assert.rejects(transport.send({ intent: f.intent, owner_id: 'supervisor-1', fence_generation: 1 }), /fresh_context_incomplete/);
      assert.equal(delivered, 0);
      assert.equal(f.receiver.read().revision, 0);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  }
});
