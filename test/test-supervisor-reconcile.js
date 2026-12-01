'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { classifyTask, proposeAssignment } = require('../lib/supervisor-reconcile');
const now = Date.parse('2026-12-01T12:00:00Z');
const root = '/project';
const agent = {
  agent_id: 'tab:1/pane:2', observed_at: new Date(now).toISOString(),
  project_root: root, target_signature: 'tab:1/pane:2',
  target_identity: 'verified-process-lifetime-1', workspace_generation: 7,
  status: 'waiting_for_input', execution_state: 'waiting_for_input',
  input_readiness: 'ready', input_safety: 'safe_to_prompt',
  composer_state: 'empty', draft_present: false, interactive_menu_state: 'none',
  background_working: false, submission_modes: ['auto']
};
const task = {
  task_id: 'task-1', agent_id: agent.agent_id, project_root: root,
  target_signature: agent.agent_id, target_identity: agent.target_identity,
  workspace_generation: agent.workspace_generation, work_item_id: 'prior',
  acceptance_scope: 'prior-work-item:revision-1', state: 'submitted', result_available: false,
  delivery: { delivery_state: 'submitted', transport_state: 'submitted' }
};
const completed = {
  ...task, state: 'completed', result_available: true,
  result: { task_id: task.task_id, state: 'completed' }
};
const verified = {
  ...completed, supervisor_verification: {
    outcome: 'verified', project_root: root,
    target_signature: task.target_signature, evidence: 'Reviewed source and tests',
    scope: task.acceptance_scope
  }
};
const item = { id: 'next', project_root: root, state: 'pending', depends_on: [] };
const base = {
  item, agent, tasks: [], intents: [], dependencies: [],
  scope: { single_supervisor_confirmed: true, assignment_allowed: true,
    project_root: root, agent_ids: [agent.agent_id], agent_bindings: [agent],
    workspace_generation: agent.workspace_generation, inventory_complete: true }, now
};
const classify = (t, a = agent) => classifyTask(t, a, { now });
const proposal = (overrides = {}) => proposeAssignment({ ...base, ...overrides });

test('ready terminal does not complete an unresolved task', () => {
  assert.equal(classify(task).reason, 'idle_with_unresolved_task');
  assert.equal(proposal({ tasks: [task] }).reason, 'agent_has_unresolved_task');
});
test('uncertain delivery never becomes a second assignment', () => {
  const unknown = { ...task, delivery: { delivery_state: 'unknown', transport_state: 'uncertain' } };
  assert.equal(classify(unknown).reason, 'uncertain_delivery_no_resend');
  assert.equal(proposal({ tasks: [unknown] }).action, 'reconcile');
});
test('explicit terminal result requires independent review and matching provenance', () => {
  assert.equal(classify(completed).action, 'review');
  assert.equal(classify({ ...completed, result: null }).action, 'reconcile');
  assert.equal(classify({ ...completed, result: { ...completed.result, task_id: 'other' } }).action, 'reconcile');
  assert.equal(classify(verified).action, 'accept');
  assert.equal(classify({ ...verified, supervisor_verification: { ...verified.supervisor_verification, project_root: '/other' } }).action, 'review');
  assert.equal(classify({ ...verified, supervisor_verification: { ...verified.supervisor_verification, outcome: 'rejected' } }).action, 'correct');
});
test('active worker is not interrupted; stale and future observations fail closed', () => {
  const busy = { ...agent, status: 'working', execution_state: 'working' };
  assert.equal(classify(task, busy).action, 'continue_independent_work');
  assert.equal(proposal({ agent: busy }).action, 'hold');
  for (const observed_at of [undefined, 'invalid', new Date(now - 16000).toISOString(), new Date(now + 1).toISOString()]) {
    assert.equal(proposal({ agent: { ...agent, observed_at } }).action, 'observe');
  }
});
test('draft, menu, background, or missing auto mode blocks assignment', () => {
  for (const patch of [{ draft_present: true }, { interactive_menu_state: 'approval' },
      { background_working: true }, { composer_state: 'unknown' },
      { submission_modes: ['steer'] }, { input_safety: 'unknown' }]) {
    assert.equal(proposal({ agent: { ...agent, ...patch } }).action, 'hold');
  }
});
test('only authorized, scoped, fully observed inventory permits a proposal', () => {
  assert.equal(proposal().action, 'propose_assignment');
  assert.equal(proposal({ scope: { ...base.scope, single_supervisor_confirmed: 'true' } }).action, 'hold');
  assert.equal(proposal({ scope: { ...base.scope, assignment_allowed: false } }).action, 'hold');
  assert.equal(proposal({ tasks: null }).action, 'reconcile');
  assert.equal(proposal({ tasks: [{ ...task, project_root: '/other' }] }).action, 'hold');
  assert.equal(proposal({ agent: { ...agent, agent_id: 'other' } }).action, 'hold');
});
test('unresolved durable intent and existing work item prevent duplicate proposals', () => {
  const intent = { intent_id: 'intent-1', item_id: item.id, agent_id: 'other',
    project_root: root, target_signature: 'other', target_identity: 'other-process',
    workspace_generation: 7, state: 'uncertain' };
  assert.equal(proposal({ intents: [intent] }).reason, 'unresolved_assignment_intent');
  assert.equal(proposal({ tasks: [{ ...verified, work_item_id: item.id }] }).reason, 'existing_work_item_attempt');
  assert.equal(proposal({ tasks: [verified] }).action, 'propose_assignment');
  assert.equal(proposal({ intents: [{ ...intent, state: 'resolved' }] }).action, 'reconcile');
  assert.equal(proposal({ intents: [{ ...intent, item_id: 'prior', state: 'resolved' }] }).action, 'propose_assignment');
});
test('unverified dependencies block dependent work but not unrelated work', () => {
  const dependent = { ...item, depends_on: ['first'] };
  const dep = { id: 'first', project_root: root, state: 'accepted', verification: 'verified' };
  assert.equal(proposal({ item: dependent }).reason, 'malformed_inventory');
  assert.equal(proposal({ item: dependent, dependencies: [dep] }).action, 'propose_assignment');
  assert.equal(proposal({ item: dependent, dependencies: [dep, dep] }).reason, 'malformed_inventory');
  assert.equal(proposal({ item: dependent, dependencies: [{ ...dep, verification: 'unverified' }] }).action, 'hold');
  assert.equal(proposal({ tasks: [{ ...task, agent_id: 'other', work_item_id: 'first' }] }).action, 'propose_assignment');
});
test('dependency inventory is complete, unique, scoped, and schema-valid', () => {
  const dependent = { ...item, depends_on: ['first'] };
  const dep = { id: 'first', project_root: root, state: 'accepted', verification: 'verified' };
  assert.equal(proposal({ item: dependent, dependencies: [dep, { ...dep, id: 'unrelated' }] }).action, 'propose_assignment');
  for (const dependencies of [
    [{ project_root: root, state: 'accepted', verification: 'verified' }],
    [{ ...dep, id: 'unrelated' }, { ...dep, id: 'unrelated' }],
    [{ ...dep, state: 'not-a-lifecycle' }],
    [{ ...dep, verification: 'not-a-verification' }],
  ]) {
    assert.equal(proposal({ item: dependent, dependencies }).reason, 'malformed_inventory');
  }
  assert.equal(proposal({ item: { ...item, depends_on: ['first', 'first'] }, dependencies: [dep] }).reason, 'malformed_inventory');
  assert.equal(proposal({ item: { ...item, depends_on: ['missing'] }, dependencies: [dep] }).reason, 'malformed_inventory');
  assert.equal(proposal({ item: dependent, dependencies: [{ ...dep, verification: 'unverified' }] }).reason, 'dependency_not_verified');
});
test('scope, workspace generation and verified process identity must agree', () => {
  for (const patch of [{ project_root: '/other' }, { target_signature: 'other' },
      { target_identity: 'replaced-process' }, { workspace_generation: 8 },
      { target_identity: undefined }]) {
    const changed = { ...agent, ...patch };
    assert.equal(proposal({ agent: changed }).reason, 'agent_target_continuity_unproven');
    assert.equal(classify(task, changed).reason, 'agent_target_continuity_unproven');
  }
  assert.equal(proposal({ scope: { ...base.scope, agent_bindings: [agent, agent] } }).action, 'hold');
  assert.equal(classify({ ...verified, supervisor_verification: { ...verified.supervisor_verification, scope: 'different' } }).action, 'review');
});
test('malformed unrelated or duplicate records invalidate inventory', () => {
  const unrelated = { ...task, agent_id: 'other', work_item_id: 'other-work' };
  assert.equal(proposal({ tasks: [{ ...unrelated, task_id: undefined }] }).reason, 'malformed_inventory');
  assert.equal(proposal({ tasks: [unrelated, unrelated] }).reason, 'malformed_inventory');
  assert.equal(proposal({ intents: [{ project_root: root, agent_id: 'other' }] }).reason, 'malformed_inventory');
  assert.equal(proposal({ scope: { ...base.scope, inventory_complete: false } }).reason, 'incomplete_inventory');
});
test('failed work is preserved for explicit disposition, never treated as accepted', () => {
  const failed = { ...completed, state: 'failed', result: { ...completed.result, state: 'failed' } };
  assert.equal(classify(failed).reason, 'terminal_failure_or_partial');
  assert.equal(proposal({ tasks: [failed] }).action, 'reconcile');
});
