'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { SupervisorPlanStore } = require('../lib/supervisor-plan-store');
const { SupervisorService, formatSupervisorStatus } = require('../lib/supervisor-service');
const { LedgerError } = require('../lib/supervisor-ledger');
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
    const driver = { status: () => ({ unresolved: [] }), cycle: () => { throw new Error('must not dispatch'); }, ledger: { unresolved: () => [{ transport_state: 'prepared', work_item_id: 'item-1' }] } };
    const service = new SupervisorService({ planStore: store, reconciliationDriver: driver, enabled: true, backlogProjector: input => ({ state: 'actionable', items: input.items.map(item => ({ id: item.id, state: 'blocked' })), eligible: [] }), inventoryAdapter: async () => ({ complete: true, generation: 1, project_root: '/project', items: [{ ...itemFor('item-1'), scope }], attempts: [], policy_revision: 0, scope }) });
    const result = await service.cycle();
    assert.equal(result.reconciliation_cycle.reason, 'prepared_intent_no_longer_eligible');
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
