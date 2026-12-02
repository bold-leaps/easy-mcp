'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { SupervisorPlanStore } = require('../lib/supervisor-plan-store');
const { SupervisorService, formatSupervisorStatus } = require('../lib/supervisor-service');
const { LedgerError } = require('../lib/supervisor-ledger');
const { SupervisorLedgerStore } = require('../lib/supervisor-ledger-store');
const { SupervisorLeaseStore } = require('../lib/supervisor-lease-store');
const { SupervisorReconciliationDriver } = require('../lib/supervisor-reconciliation');
const { runStatus } = require('../lib/supervisor-cli');

const scope = { installation_id: 'install-1', workspace_id: '/project', supervisor_scope: 'supervisor-1' };
const agent = { agent_id: 'tab:1/pane:1', project_root: '/project', target_signature: 'tab:1/pane:1', target_identity: 'process-1', workspace_generation: 1, observed_at: '2026-12-01T00:00:00.000Z', status: 'waiting_for_input', execution_state: 'waiting_for_input', input_readiness: 'ready', input_safety: 'safe_to_prompt', composer_state: 'empty', draft_present: false, interactive_menu_state: 'none', background_working: false, submission_modes: ['auto'] };

test('service status consumes durable plan and inventory without dispatch by default', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-service-')); const store = new SupervisorPlanStore({ scope, file: path.join(root, 'plan.json') });
  try {
    store.create({ objectives: [{ id: 'objective-1', text: 'objective', state: 'in_progress' }], work_items: [{ id: 'item-1', objective_id: 'objective-1', text: 'objective', state: 'pending', depends_on: [], acceptance_scope: 'acceptance', criteria_revision: 1, priority: 1 }], dependencies: [] });
    let called = false;
    const service = new SupervisorService({ planStore: store, backlogProjector: input => ({ state: 'actionable', items: input.items.map(item => ({ id: item.id, state: 'pending' })), eligible: input.items }), inventoryAdapter: async () => { called = true; return { complete: true, generation: 1, project_root: '/project', items: [{ ...itemFor('item-1'), scope }], attempts: [], policy_revision: 0, scope }; } });
    const result = await service.cycle({ dispatch: () => { throw new Error('must not dispatch'); } });
    assert.equal(called, true); assert.equal(result.state, 'status_only'); assert.equal(result.enabled, false); assert.ok(Array.isArray(result.decisions)); assert.match(formatSupervisorStatus(result), /status_only/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('service blocks a prepared intent when the current projection no longer makes it eligible', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-service-stale-prepared-')); const store = new SupervisorPlanStore({ scope, file: path.join(root, 'plan.json') });
  try {
    store.create({ objectives: [{ id: 'objective-1', text: 'objective', state: 'in_progress' }], work_items: [{ id: 'item-1', objective_id: 'objective-1', text: 'objective', state: 'pending', depends_on: [], acceptance_scope: 'acceptance', criteria_revision: 1, priority: 1 }] });
    const ledger = { unresolved: () => [{ transport_state: 'prepared', work_item_id: 'item-1', scope, attempt_id: 'old', idempotency_key: 'old' }], read: () => ({ revision: 0 }), transition: () => ({ state: { revision: 1 } }) };
    const driver = { status: () => ({ unresolved: [] }), cycle: () => ({ state: 'completed', decisions: [] }), ledger };
    const service = new SupervisorService({ planStore: store, assignmentLedger: ledger, reconciliationDriver: driver, enabled: true, backlogProjector: input => ({ state: 'actionable', items: input.items.map(item => ({ id: item.id, state: 'blocked' })), eligible: [] }), inventoryAdapter: async () => ({ complete: true, generation: 1, project_root: '/project', items: [{ ...itemFor('item-1'), scope }], attempts: [], policy_revision: 0, scope }) });
    const result = await service.cycle();
    assert.equal(result.quarantined[0].state, 'quarantined');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('service rejects duplicate projection and selection identities before cycling', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-service-duplicate-identities-')); const store = new SupervisorPlanStore({ scope, file: path.join(root, 'plan.json') });
  try {
    store.create({ objectives: [{ id: 'objective-1', text: 'objective', state: 'in_progress' }], work_items: [{ id: 'item-1', objective_id: 'objective-1', text: 'objective', state: 'pending', depends_on: [], acceptance_scope: 'acceptance', criteria_revision: 1, priority: 1 }] });
    const inventoryAdapter = async () => ({ complete: true, generation: 1, project_root: '/project', items: [{ ...itemFor('item-1'), scope }], attempts: [], policy_revision: 0, scope });
    const duplicateProjection = new SupervisorService({ planStore: store, backlogProjector: input => ({ state: 'actionable', items: [input.items[0], input.items[0]], eligible: [input.items[0], input.items[0]] }), inventoryAdapter });
    assert.equal((await duplicateProjection.status()).reason, 'duplicate_projection_identity');
    const item = itemFor('item-1'); const duplicateSelection = new SupervisorService({ planStore: store, backlogProjector: input => ({ state: 'actionable', items: [item], eligible: [item] }), selection: input => [input.eligible[0], input.eligible[0]], inventoryAdapter });
    assert.equal((await duplicateSelection.status()).reason, 'duplicate_selection_identity');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('enabled cycle prepares selected assignments only for dispatchable verified targets', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-service-assignment-composition-')); const plan = new SupervisorPlanStore({ scope, file: path.join(root, 'plan.json') }); const ledger = new SupervisorLedgerStore({ scope, file: path.join(root, 'ledger.json') }); const lease = new SupervisorLeaseStore({ scope, file: path.join(root, 'lease.json') });
  try {
    plan.create({ objectives: [{ id: 'objective-1', text: 'objective', state: 'in_progress' }], work_items: [{ id: 'item-1', objective_id: 'objective-1', text: 'objective', state: 'pending', depends_on: [], acceptance_scope: 'acceptance', criteria_revision: 1, priority: 1 }] });
    const binding = { principal_id: 'agent', agent_instance_id: 'instance', session_id: 'session', session_generation: 1 };
    const item = { ...itemFor('item-1'), target_binding: binding, input_readiness: 'ready', target_grant: true };
    const driver = new SupervisorReconciliationDriver({ ledger, lease, owner_id: 'supervisor-1', dispatch_enabled: true });
    const service = new SupervisorService({ planStore: plan, assignmentLedger: ledger, reconciliationDriver: driver, enabled: true, backlogProjector: input => ({ state: 'actionable', items: [item], eligible: [item] }), inventoryAdapter: async () => ({ complete: true, generation: 1, project_root: '/project', items: [item], attempts: [], policy_revision: 0, scope }) });
    const result = await service.cycle({ dispatch: ({ intent }) => ({ receipt_id: `receipt-${intent.attempt_id}`, reservation_id: intent.dispatch_reservation.reservation_id, owner_id: intent.dispatch_reservation.owner_id, attempt_id: intent.attempt_id, fence_generation: intent.dispatch_reservation.fence_generation }) });
    assert.equal(result.prepared[0].state, 'prepared'); assert.equal(result.reconciliation_cycle.decisions[0].state, 'submitted'); assert.equal(ledger.all()[0].idempotency_key, 'assignment:0:item-1:attempt:0:item-1');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('cycle refuses selected items that share one verified agent instance across sessions', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-service-target-instance-')); const plan = new SupervisorPlanStore({ scope, file: path.join(root, 'plan.json') }); const ledger = new SupervisorLedgerStore({ scope, file: path.join(root, 'ledger.json') }); const lease = new SupervisorLeaseStore({ scope, file: path.join(root, 'lease.json') });
  try {
    plan.create({ objectives: [{ id: 'objective-1', text: 'objective', state: 'in_progress' }], work_items: [{ id: 'item-1', objective_id: 'objective-1', text: 'one', state: 'pending', depends_on: [], acceptance_scope: 'a', criteria_revision: 1, priority: 2 }, { id: 'item-2', objective_id: 'objective-1', text: 'two', state: 'pending', depends_on: [], acceptance_scope: 'b', criteria_revision: 1, priority: 1 }] });
    const binding = { principal_id: 'agent', agent_instance_id: 'instance', session_id: 'session', session_generation: 1 }; const items = [{ ...itemFor('item-1'), objective: 'one', acceptance_scope: 'a', priority: 2, target_binding: binding, input_readiness: 'ready', target_grant: true }, { ...itemFor('item-2'), objective: 'two', acceptance_scope: 'b', priority: 1, target_binding: { ...binding, session_id: 'session-reconnected', session_generation: 2 }, input_readiness: 'ready', target_grant: true }];
    const driver = new SupervisorReconciliationDriver({ ledger, lease, owner_id: 'supervisor-1', dispatch_enabled: true }); const service = new SupervisorService({ planStore: plan, assignmentLedger: ledger, reconciliationDriver: driver, enabled: true, backlogProjector: input => ({ state: 'actionable', items: input.items, eligible: input.items }), inventoryAdapter: async () => ({ complete: true, generation: 1, project_root: '/project', items, attempts: [], policy_revision: 0, scope }) });
    const result = await service.cycle({ dispatch: () => { throw new Error('must not dispatch'); } }); assert.equal(result.reconciliation_cycle.reason, 'duplicate_target_selected'); assert.equal(ledger.all().length, 0);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('evidence projection refuses a concurrent plan change before writing task evidence', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-service-evidence-race-')); const plan = new SupervisorPlanStore({ scope, file: path.join(root, 'plan.json') }); const ledger = new SupervisorLedgerStore({ scope, file: path.join(root, 'ledger.json') });
  try {
    plan.create({ objectives: [{ id: 'objective-1', text: 'objective', state: 'in_progress' }], work_items: [{ id: 'item-1', objective_id: 'objective-1', text: 'objective', state: 'pending', depends_on: [], acceptance_scope: 'a', criteria_revision: 1, priority: 1 }] }); const binding = { principal_id: 'agent', agent_instance_id: 'instance-race', session_id: 'session', session_generation: 1 }; const base = { scope, work_item_id: 'item-1', attempt_id: 'attempt-race', idempotency_key: 'assignment-race', payload: { objective: 'objective' }, target_binding: binding, expected_revision: 0 };
    ledger.append(base); ledger.transition({ ...base, transport_state: 'prepared', expected_revision: 1 }); ledger.transition({ ...base, transport_state: 'submitted', receipt: { receipt_id: 'receipt-race', task_id: 'task-race' }, expected_revision: 2 });
    const service = new SupervisorService({ planStore: plan, assignmentLedger: ledger, taskRegistryAdapter: { read() { plan.mutate(0, state => state); return { result: { state: 'completed', summary: 'late' } }; } }, enabled: true, backlogProjector: input => ({ state: 'actionable', items: input.items, eligible: [] }), inventoryAdapter: async () => ({ complete: true, generation: 1, project_root: '/project', items: [{ ...itemFor('item-1'), acceptance_scope: 'a' }], attempts: [], policy_revision: 0, scope }) });
    const result = await service.cycle(); assert.equal(result.reason, 'plan_changed_during_evidence'); assert.equal(ledger.all()[0].result, null);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('cycle validates inventory provenance before projecting task evidence', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-service-provenance-order-')); const plan = new SupervisorPlanStore({ scope, file: path.join(root, 'plan.json') });
  try {
    plan.create({ objectives: [{ id: 'objective-1', text: 'objective', state: 'in_progress' }], work_items: [] });
    let registryReads = 0; let projectorCalls = 0;
    const ledger = { all: () => [{ scope, work_item_id: 'item-1', attempt_id: 'attempt-1', idempotency_key: 'assignment-1', transport_state: 'submitted', receipt: { task_id: 'task-1' }, payload: {} }], result() { projectorCalls += 1; }, review() { projectorCalls += 1; } };
    const service = new SupervisorService({ planStore: plan, assignmentLedger: ledger, taskRegistryAdapter: { read() { registryReads += 1; return { result: { state: 'completed' } }; } }, enabled: true, backlogProjector: input => ({ state: 'actionable', items: input.items, eligible: [] }), inventoryAdapter: async () => ({ complete: false, generation: 0, project_root: '/project', items: [], attempts: [], policy_revision: 0, scope }) });
    const result = await service.cycle();
    assert.equal(result.reason, 'incomplete_or_malformed_inventory'); assert.equal(result.reconciliation_cycle.reason, 'receipt_provenance_unavailable'); assert.equal(registryReads, 0); assert.equal(projectorCalls, 0);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('evidence projection refuses a receipt that changes between validation and mutation', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-service-evidence-provenance-race-')); const plan = new SupervisorPlanStore({ scope, file: path.join(root, 'plan.json') }); const ledger = new SupervisorLedgerStore({ scope, file: path.join(root, 'ledger.json') });
  try {
    plan.create({ objectives: [{ id: 'objective-1', text: 'objective', state: 'in_progress' }], work_items: [] });
    const binding = { principal_id: 'agent', agent_instance_id: 'instance-race-2', session_id: 'session', session_generation: 1 }; const base = { scope, work_item_id: 'item-current', attempt_id: 'attempt-current', idempotency_key: 'assignment-current', payload: { objective: 'objective', criteria_revision: 1, acceptance_scope: 'a' }, target_binding: binding, expected_revision: 0 };
    ledger.append(base); ledger.transition({ ...base, transport_state: 'prepared', expected_revision: 1 }); ledger.transition({ ...base, transport_state: 'submitted', receipt: { receipt_id: 'receipt-current', task_id: 'task-current' }, expected_revision: 2 });
    let reads = 0; const service = new SupervisorService({ planStore: plan, assignmentLedger: ledger, taskRegistryAdapter: { read() { reads += 1; return { result: { task_id: 'task-current', attempt_id: 'attempt-current', state: 'completed', digest: reads === 1 ? 'a' : 'b' } }; } }, inventoryAdapter: async () => ({ complete: true, generation: 1, project_root: '/project', items: [], attempts: [], policy_revision: 0, scope }), backlogProjector: input => ({ state: 'actionable', items: input.items, eligible: [] }) });
    await assert.rejects(() => service.projectTaskEvidence(), error => error.code === 'TASK_PROVENANCE_CHANGED_DURING_EVIDENCE');
    assert.equal(ledger.all()[0].result, null);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('evidence projection ignores foreign-scope submitted intents', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-service-scope-isolation-')); const otherScope = { ...scope, workspace_id: '/other-project' }; const plan = new SupervisorPlanStore({ scope, file: path.join(root, 'plan.json') }); const ledger = new SupervisorLedgerStore({ scope, file: path.join(root, 'ledger.json') });
  try {
    plan.create({ objectives: [{ id: 'objective-1', text: 'objective', state: 'in_progress' }], work_items: [] });
    const binding = { principal_id: 'agent', agent_instance_id: 'instance-current', session_id: 'session', session_generation: 1 }; const base = { scope, work_item_id: 'item-current', attempt_id: 'attempt-current', idempotency_key: 'assignment-current', payload: { objective: 'objective' }, target_binding: binding, expected_revision: 0 };
    ledger.append(base); ledger.transition({ ...base, transport_state: 'prepared', expected_revision: 1 }); ledger.transition({ ...base, transport_state: 'submitted', receipt: { receipt_id: 'receipt-current', task_id: 'task-current' }, expected_revision: 2 });
    const foreign = { ...ledger.all()[0], scope: otherScope, work_item_id: 'item-foreign', receipt: { receipt_id: 'receipt-foreign', task_id: 'task-foreign' }, result: null, review: null };
    const facade = { all: () => [...ledger.all(), foreign], read: () => ledger.read(), result: input => ledger.result(input), review: input => ledger.review(input) };
    const seen = []; const service = new SupervisorService({ planStore: plan, assignmentLedger: facade, taskRegistryAdapter: { read(taskId) { seen.push(taskId); return { result: { state: 'completed', summary: 'done' } }; } }, inventoryAdapter: async () => ({ complete: true, generation: 1, project_root: '/project', items: [], attempts: [], policy_revision: 0, scope }), backlogProjector: input => ({ state: 'actionable', items: input.items, eligible: [] }) });
    const projected = await service.projectTaskEvidence(); assert.deepEqual(seen, ['task-current', 'task-current']); assert.deepEqual(projected.map(item => item.state), ['result_recorded']); assert.equal(ledger.all()[0].result.state, 'completed');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('blocked and observe projections never invoke reconciliation', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-service-dispatch-guard-')); const plan = new SupervisorPlanStore({ scope, file: path.join(root, 'plan.json') });
  try {
    plan.create({ objectives: [{ id: 'objective-1', text: 'objective', state: 'in_progress' }], work_items: [{ id: 'item-1', objective_id: 'objective-1', text: 'objective', state: 'pending', depends_on: [], acceptance_scope: 'acceptance', criteria_revision: 1, priority: 1 }] });
    let calls = 0; const driver = { status: () => ({}), cycle: () => { calls += 1; throw new Error('must not reconcile'); } };
    const service = new SupervisorService({ planStore: plan, reconciliationDriver: driver, enabled: true, backlogProjector: input => ({ state: 'blocked', items: input.items, eligible: [] }), inventoryAdapter: async () => ({ complete: true, generation: 1, project_root: '/project', items: [{ ...itemFor('item-1'), scope }], attempts: [], policy_revision: 0, scope }) });
    const result = await service.cycle(); assert.equal(result.reconciliation_cycle.reason, 'status_not_dispatchable'); assert.equal(calls, 0);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('plan store uses scoped CAS for acceptance records and refuses missing state', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-plan-store-')); const file = path.join(root, 'plan.json');
  try {
    const store = new SupervisorPlanStore({ scope, file });
    assert.throws(() => store.accept({ expected_revision: 0, id: 'a', outcome: 'blocked', evidence: 'missing plan' }), error => error instanceof LedgerError && error.code === 'NOT_FOUND');
    store.create({ objectives: [{ id: 'objective-1', text: 'objective', state: 'in_progress' }] });
    store.mutate(0, state => { state.work_items.push({ id: 'item-1', objective_id: 'objective-1', text: 'work', state: 'pending', depends_on: [], criteria_revision: 1 }); return state; });
    const accepted = store.accept({ expected_revision: 1, id: 'a', item_id: 'item-1', criteria_revision: 1, outcome: 'accepted', evidence: 'fixture', independent: true });
    assert.equal(accepted.state.revision, 2);
    assert.throws(() => store.accept({ expected_revision: 1, id: 'b', item_id: 'item-1', criteria_revision: 1, outcome: 'accepted', evidence: 'stale', independent: true }), error => error instanceof LedgerError && error.code === 'REVISION_CONFLICT');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('service selection is injectable and does not own backlog selection semantics', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-service-selection-')); const store = new SupervisorPlanStore({ scope, file: path.join(root, 'plan.json') });
  try {
    store.create({ objectives: [{ id: 'objective-1', text: 'objective', state: 'in_progress' }], work_items: [{ id: 'item-1', objective_id: 'objective-1', text: 'objective', state: 'pending', depends_on: [], acceptance_scope: 'acceptance', criteria_revision: 1, priority: 1 }] });
    const seen = [];
    const service = new SupervisorService({ planStore: store, backlogProjector: input => ({ state: 'actionable', items: input.items, eligible: input.items }), selection: input => { seen.push(input.eligible[0].id); return input.eligible; }, inventoryAdapter: async () => ({ complete: true, generation: 1, project_root: '/project', items: [{ ...itemFor('item-1'), scope }], attempts: [], policy_revision: 0, scope }) });
    const result = await service.status();
    assert.deepEqual(seen, ['item-1']); assert.equal(result.selected[0].id, 'item-1');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

function itemFor(id) { return { id, scope, objective: 'objective', acceptance_scope: 'acceptance', criteria_revision: 1, priority: 1, depends_on: [] }; }

test('status CLI is read-only and uses the service status surface', async () => {
  const output = { value: '', write(value) { this.value += value; } };
  const service = { async status() { return { state: 'status_only', enabled: false }; } };
  const result = await runStatus(service, output);
  assert.equal(result.enabled, false); assert.match(output.value, /status_only/);
});

test('manifest seeding binds objective-only backlog to runtime scope without acceptance evidence', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-plan-manifest-')); const file = path.join(root, 'plan.json');
  try {
    const store = new SupervisorPlanStore({ scope, file });
    const manifest = { schema_version: 1, criteria_revision: 4, purpose: 'Versioned acceptance objectives only; this manifest is not a grant, completion record or dispatch authorization.', items: [
      { id: 'a', objective: 'first', acceptance_scope: 'a-v1', criteria_revision: 1, priority: 10, depends_on: [] },
      { id: 'b', objective: 'second', acceptance_scope: 'b-v1', criteria_revision: 1, priority: 9, depends_on: ['a'] }
    ] };
    const seeded = store.seedManifest(manifest);
    assert.equal(seeded.state.policy_revision, 4); assert.equal(seeded.state.work_items[1].state, 'pending'); assert.deepEqual(seeded.state.acceptance, []);
    assert.equal(store.seedManifest(manifest).idempotent, true);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
