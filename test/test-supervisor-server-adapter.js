'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const storage = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-supervisor-adapter-'));
process.env.EASY_MCP_AGENT_STORAGE_DIR = storage;
const { createSupervisorServerAdapter, storageFor } = require('../lib/supervisor-server-adapter');
const { createSupervisorPilot } = require('../lib/supervisor-pilot');
const { SupervisorLedgerStore } = require('../lib/supervisor-ledger-store');
const { ROOT: taskRoot, verifyTask } = require('../lib/agent-tasks');
const { isStrictIdleStart } = require('../lib/supervisor-idle');

test.after(() => fs.rmSync(storage, { recursive: true, force: true }));

function fixture() {
  const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-supervisor-project-'));
  const state = { projectRoot, enabledAgents: [], readOnly: false, agentTaskReportingEnabled: false, supervisorPilotEnabled: false, supervisorInstallationId: 'fixture-install', supervisorScope: 'fixture-supervisor' };
  return { projectRoot, state };
}

function initialize(scope, items) {
  const pilot = createSupervisorPilot({ scope, files: { root: storageFor(scope) }, inventoryAdapter: async () => ({ complete: true, generation: 1, project_root: scope.workspace_id, items: [], attempts: [], policy_revision: 0, scope }), backlogProjector: () => ({ state: 'blocked', items: [], eligible: [] }), deliver: () => ({}) });
  pilot.planStore.create({ objectives: items.map(item => ({ id: `objective-${item.id}`, text: item.text, state: 'in_progress' })), work_items: items.map(item => ({ ...item, objective_id: `objective-${item.id}`, state: 'pending', depends_on: item.depends_on || [] })) });
}

test('default-off adapter reports uninitialized state and refuses unbound scope', async () => {
  const f = fixture();
  try {
    const adapter = createSupervisorServerAdapter({ state: f.state, zellij: { available: false } });
    assert.equal((await adapter.status()).reason, 'supervisor_plan_uninitialized');
    delete f.state.supervisorScope;
    assert.equal((await adapter.status()).reason, 'supervisor_scope_unbound');
  } finally { fs.rmSync(f.projectRoot, { recursive: true, force: true }); }
});

test('production adapter persists poll cursor and reconstructs replacement state without dispatch', async () => {
  const f = fixture();
  try {
    const adapter = createSupervisorServerAdapter({ state: f.state, zellij: { available: false } });
    const scope = adapter.scope();
    const pilot = createSupervisorPilot({ scope, files: { root: storageFor(scope) }, inventoryAdapter: async () => ({ complete: true, generation: 1, project_root: f.projectRoot, items: [], attempts: [], policy_revision: 0, scope }), backlogProjector: () => ({ state: 'blocked', items: [], eligible: [] }), deliver: () => ({}) });
    pilot.planStore.create({ objectives: [{ id: 'objective', text: 'fixture', state: 'in_progress' }], work_items: [] });
    const first = await adapter.poll({ cursor: 'event-1', event: { type: 'agent.changed' } });
    assert.equal(first.state, 'polled'); assert.equal(first.duplicate, false); assert.equal(first.cursor, 'event-1');
    const duplicate = await adapter.poll({ cursor: 'event-1' });
    assert.equal(duplicate.duplicate, true); assert.equal(duplicate.cursor, 'event-1');
    const rebuilt = adapter.reconstruct();
    assert.equal(rebuilt.cycle.cursor, 'event-1'); assert.equal(rebuilt.cycle.retry_budget, 2); assert.equal(rebuilt.plan.scope.supervisor_scope, f.state.supervisorScope);
  } finally { fs.rmSync(f.projectRoot, { recursive: true, force: true }); }
});

test('production MCP poll and fresh tool reconstruction preserve cursor without dispatch', async () => {
  const f = fixture();
  try {
    const { createTools, callTool } = require('../lib/tools');
    const scope = { installation_id: f.state.supervisorInstallationId, workspace_id: f.projectRoot, supervisor_scope: f.state.supervisorScope };
    initialize(scope, []);
    const tools = createTools(f.state, () => {}, { available: false });
    const first = JSON.parse(await callTool(tools, 'supervisor_poll', { cursor: 'event-1', event: { type: 'agent.changed' } }, f.state, 'supervisor'));
    assert.equal(first.state, 'polled');
    assert.equal(first.duplicate, false);
    assert.equal(first.cursor, 'event-1');
    const replacement = createTools(f.state, () => {}, { available: false });
    const duplicate = JSON.parse(await callTool(replacement, 'supervisor_poll', { cursor: 'event-1' }, f.state, 'supervisor'));
    assert.equal(duplicate.duplicate, true);
    assert.equal(duplicate.cursor, 'event-1');
    const rebuilt = JSON.parse(await callTool(replacement, 'supervisor_reconstruct', {}, f.state, 'supervisor'));
    assert.equal(rebuilt.cycle.cursor, 'event-1');
    assert.equal(rebuilt.cycle.retry_budget, 2);
    assert.equal(rebuilt.plan.scope.supervisor_scope, f.state.supervisorScope);
    assert.equal(f.state.supervisorPilotEnabled, false);
    assert.deepEqual(f.state.enabledAgents, []);
  } finally { fs.rmSync(f.projectRoot, { recursive: true, force: true }); }
});

test('inventory is complete only with all panes observed and assigns each ready target once', async () => {
  const f = fixture();
  const agents = ['tab:1/pane:1', 'tab:1/pane:2'];
  f.state.enabledAgents = agents;
  const zellij = {
    available: true,
    statusSnapshot: async () => ({ available: true, agents: agents.map(agent_id => ({ agent_id, status: 'waiting_for_input', input_readiness: 'ready', input_safety: 'safe_to_prompt', background_working: false, draft_present: false, interactive_menu_state: 'none', pane_signature: agent_id })) }),
    authorizationTarget(agentId) { return { agent_id: agentId, session_id: 'session', continuity: { process_lifetime: { pid: agents.indexOf(agentId) + 10, start_time_ticks: 100 } } }; }
  };
  try {
    const scope = { installation_id: f.state.supervisorInstallationId, workspace_id: f.projectRoot, supervisor_scope: f.state.supervisorScope };
    initialize(scope, [{ id: 'item-1', text: 'one', acceptance_scope: 'a', criteria_revision: 1, priority: 2 }, { id: 'item-2', text: 'two', acceptance_scope: 'b', criteria_revision: 1, priority: 1 }]);
    const result = await createSupervisorServerAdapter({ state: f.state, zellij }).status();
    assert.equal(result.state, 'status_only');
    assert.equal(new Set(result.snapshot.items.map(item => item.target_binding.agent_id)).size, 2);
    const again = await createSupervisorServerAdapter({ state: f.state, zellij }).status();
    assert.equal(again.inventory_generation, result.inventory_generation);
  } finally { fs.rmSync(f.projectRoot, { recursive: true, force: true }); }
});

test('allocation claims available targets in priority order while preserving plan order in output', async () => {
  const f = fixture(); const agents = ['tab:1/pane:1', 'tab:1/pane:2']; f.state.enabledAgents = agents;
  const zellij = {
    available: true,
    statusSnapshot: async () => ({ available: true, agents: agents.map(agent_id => ({ agent_id, status: 'waiting_for_input', input_readiness: 'ready', input_safety: 'safe_to_prompt', background_working: false, draft_present: false, interactive_menu_state: 'none' })) }),
    authorizationTarget(agentId) { return { agent_id: agentId, session_id: 'session', continuity: { process_lifetime: { pid: agents.indexOf(agentId) + 10, start_time_ticks: 100 } } }; }
  };
  try {
    const scope = { installation_id: f.state.supervisorInstallationId, workspace_id: f.projectRoot, supervisor_scope: f.state.supervisorScope };
    initialize(scope, [{ id: 'low', text: 'low', acceptance_scope: 'a', criteria_revision: 1, priority: 1 }, { id: 'high', text: 'high', acceptance_scope: 'b', criteria_revision: 1, priority: 9 }]);
    const result = await createSupervisorServerAdapter({ state: f.state, zellij }).status();
    assert.deepEqual(result.snapshot.items.map(item => item.id), ['low', 'high']);
    assert.equal(result.snapshot.items.find(item => item.id === 'high').target_binding.agent_id, agents[0]);
    assert.equal(result.snapshot.items.find(item => item.id === 'low').target_binding.agent_id, agents[1]);
  } finally { fs.rmSync(f.projectRoot, { recursive: true, force: true }); }
});

test('inventory generation ignores observation order and unrelated execution status', async () => {
  const f = fixture(); const agents = ['tab:1/pane:1', 'tab:1/pane:2']; f.state.enabledAgents = agents; let poll = 0;
  const zellij = {
    available: true,
    statusSnapshot: async () => {
      poll += 1;
      const rows = agents.map(agent_id => ({ agent_id, status: 'waiting_for_input', input_readiness: 'ready', input_safety: 'safe_to_prompt', background_working: false, draft_present: false, interactive_menu_state: 'none' }));
      if (poll > 1) { rows[1].status = 'working'; rows[1].execution_state = 'working'; return { available: true, agents: rows.reverse() }; }
      return { available: true, agents: rows };
    },
    authorizationTarget(agentId) { return { agent_id: agentId, session_id: 'session', continuity: { process_lifetime: { pid: agents.indexOf(agentId) + 10, start_time_ticks: 100 } } }; }
  };
  try {
    const scope = { installation_id: f.state.supervisorInstallationId, workspace_id: f.projectRoot, supervisor_scope: f.state.supervisorScope };
    initialize(scope, [{ id: 'item-1', text: 'one', acceptance_scope: 'a', criteria_revision: 1, priority: 1 }]);
    const adapter = createSupervisorServerAdapter({ state: f.state, zellij });
    const first = await adapter.status(); const second = await adapter.status();
    assert.equal(first.inventory_generation, second.inventory_generation);
  } finally { fs.rmSync(f.projectRoot, { recursive: true, force: true }); }
});

test('active or background workers are not dispatch candidates despite prompt readiness', async () => {
  const f = fixture(); const agent = 'tab:1/pane:1'; f.state.enabledAgents = [agent];
  const zellij = { available: true, statusSnapshot: async () => ({ available: true, agents: [{ agent_id: agent, status: 'working', execution_state: 'working', input_readiness: 'ready', input_safety: 'safe_to_prompt', background_working: true, draft_present: false, interactive_menu_state: 'none' }] }), authorizationTarget() { return { agent_id: agent, session_id: 'session', continuity: { process_lifetime: { pid: 10, start_time_ticks: 100 } } }; } };
  try {
    const scope = { installation_id: f.state.supervisorInstallationId, workspace_id: f.projectRoot, supervisor_scope: f.state.supervisorScope };
    initialize(scope, [{ id: 'item-1', text: 'one', acceptance_scope: 'a', criteria_revision: 1, priority: 1 }]);
    const result = await createSupervisorServerAdapter({ state: f.state, zellij }).status();
    assert.equal(result.snapshot.items[0].target_binding, null); assert.equal(result.snapshot.items[0].target_grant, false);
  } finally { fs.rmSync(f.projectRoot, { recursive: true, force: true }); }
});

test('unavailable or incomplete observation fails closed instead of claiming complete inventory', async () => {
  const f = fixture();
  f.state.enabledAgents = ['tab:1/pane:1'];
  const zellij = { available: true, statusSnapshot: async () => ({ available: true, agents: [] }) };
  try {
    const scope = { installation_id: f.state.supervisorInstallationId, workspace_id: f.projectRoot, supervisor_scope: f.state.supervisorScope };
    initialize(scope, [{ id: 'item-1', text: 'one', acceptance_scope: 'a', criteria_revision: 1, priority: 1 }]);
    const result = await createSupervisorServerAdapter({ state: f.state, zellij }).status();
    assert.equal(result.state, 'observe');
    assert.equal(result.reason, 'incomplete_or_malformed_inventory');
  } finally { fs.rmSync(f.projectRoot, { recursive: true, force: true }); }
});

test('inventory rejects an observation containing an unconfigured agent', async () => {
  const f = fixture();
  f.state.enabledAgents = ['tab:1/pane:1'];
  const zellij = {
    available: true,
    statusSnapshot: async () => ({ available: true, agents: [
      { agent_id: 'tab:1/pane:1', status: 'waiting_for_input', input_readiness: 'ready', input_safety: 'safe_to_prompt', background_working: false, draft_present: false, interactive_menu_state: 'none' },
      { agent_id: 'tab:1/pane:2', status: 'waiting_for_input', input_readiness: 'ready', input_safety: 'safe_to_prompt', background_working: false, draft_present: false, interactive_menu_state: 'none' }
    ] })
  };
  try {
    const scope = { installation_id: f.state.supervisorInstallationId, workspace_id: f.projectRoot, supervisor_scope: f.state.supervisorScope };
    initialize(scope, [{ id: 'item-1', text: 'one', acceptance_scope: 'a', criteria_revision: 1, priority: 1 }]);
    const result = await createSupervisorServerAdapter({ state: f.state, zellij }).status();
    assert.equal(result.state, 'observe');
    assert.equal(result.reason, 'incomplete_or_malformed_inventory');
  } finally { fs.rmSync(f.projectRoot, { recursive: true, force: true }); }
});

test('inventory does not allocate a verified target to dependency-blocked work', async () => {
  const f = fixture();
  const agents = ['tab:1/pane:1', 'tab:1/pane:2'];
  f.state.enabledAgents = agents;
  const zellij = {
    available: true,
    statusSnapshot: async () => ({ available: true, agents: agents.map((agent_id, index) => ({ agent_id, status: 'waiting_for_input', input_readiness: 'ready', input_safety: 'safe_to_prompt', background_working: false, draft_present: false, interactive_menu_state: 'none', pane_signature: `${agent_id}-${index}` })) }),
    authorizationTarget(agentId) { return { agent_id: agentId, session_id: 'session', continuity: { process_lifetime: { pid: agents.indexOf(agentId) + 10, start_time_ticks: 100 } } }; }
  };
  try {
    const scope = { installation_id: f.state.supervisorInstallationId, workspace_id: f.projectRoot, supervisor_scope: f.state.supervisorScope };
    initialize(scope, [{ id: 'item-1', text: 'one', acceptance_scope: 'a', criteria_revision: 1, priority: 2 }, { id: 'item-2', text: 'two', acceptance_scope: 'b', criteria_revision: 1, priority: 1, depends_on: ['item-1'] }]);
    const result = await createSupervisorServerAdapter({ state: f.state, zellij }).status();
    const first = result.snapshot.items.find(item => item.id === 'item-1');
    const blocked = result.snapshot.items.find(item => item.id === 'item-2');
    assert.ok(first.target_binding);
    assert.equal(blocked.target_binding, null);
    assert.equal(blocked.target_grant, false);
  } finally { fs.rmSync(f.projectRoot, { recursive: true, force: true }); }
});

test('inventory excludes agents occupied by unresolved prepared attempts from new work', async () => {
  const f = fixture();
  const agents = ['tab:1/pane:1', 'tab:1/pane:2'];
  f.state.enabledAgents = agents;
  const zellij = {
    available: true,
    statusSnapshot: async () => ({ available: true, agents: agents.map(agent_id => ({ agent_id, status: 'waiting_for_input', input_readiness: 'ready', input_safety: 'safe_to_prompt', background_working: false, draft_present: false, interactive_menu_state: 'none' })) }),
    authorizationTarget(agentId) { return { agent_id: agentId, session_id: 'session', continuity: { process_lifetime: { pid: agents.indexOf(agentId) + 10, start_time_ticks: 100 } } }; }
  };
  try {
    const scope = { installation_id: f.state.supervisorInstallationId, workspace_id: f.projectRoot, supervisor_scope: f.state.supervisorScope };
    initialize(scope, [{ id: 'item-1', text: 'one', acceptance_scope: 'a', criteria_revision: 1, priority: 2 }, { id: 'item-2', text: 'two', acceptance_scope: 'b', criteria_revision: 1, priority: 1 }]);
    const ledger = new SupervisorLedgerStore({ scope, file: path.join(storageFor(scope), 'ledger.json') });
    const binding = { principal_id: 'terminal:tab:1/pane:1', agent_instance_id: 'c2c7d6a8f3d9d3e2e3b2a1c0d4e5f60718273645', session_id: 'session', session_generation: 1, agent_id: agents[0] };
    const base = { scope, work_item_id: 'item-1', attempt_id: 'attempt-1', idempotency_key: 'assignment-1', payload: { objective: 'one', acceptance_scope: 'a', criteria_revision: 1 }, target_binding: binding, expected_revision: 0 };
    ledger.append(base); ledger.transition({ ...base, transport_state: 'prepared', expected_revision: 1 });
    const result = await createSupervisorServerAdapter({ state: f.state, zellij }).status();
    const second = result.snapshot.items.find(item => item.id === 'item-2');
    assert.equal(second.target_binding.agent_id, agents[1]);
  } finally { fs.rmSync(f.projectRoot, { recursive: true, force: true }); }
});

test('inventory refuses a ledger receipt whose task registry provenance is missing', async () => {
  const f = fixture();
  const agent = 'tab:1/pane:1'; f.state.enabledAgents = [agent];
  const zellij = {
    available: true,
    statusSnapshot: async () => ({ available: true, agents: [{ agent_id: agent, status: 'waiting_for_input', input_readiness: 'ready', input_safety: 'safe_to_prompt', background_working: false, draft_present: false, interactive_menu_state: 'none' }] }),
    authorizationTarget() { return { agent_id: agent, session_id: 'session', continuity: { process_lifetime: { pid: 10, start_time_ticks: 100 } } }; }
  };
  try {
    const scope = { installation_id: f.state.supervisorInstallationId, workspace_id: f.projectRoot, supervisor_scope: f.state.supervisorScope };
    initialize(scope, [{ id: 'item-1', text: 'one', acceptance_scope: 'a', criteria_revision: 1, priority: 1 }]);
    const ledger = new SupervisorLedgerStore({ scope, file: path.join(storageFor(scope), 'ledger.json') });
    const base = { scope, work_item_id: 'item-1', attempt_id: 'attempt-1', idempotency_key: 'assignment-1', payload: { objective: 'one', acceptance_scope: 'a', criteria_revision: 1 }, target_binding: { principal_id: `terminal:${agent}`, agent_instance_id: 'c2c7d6a8f3d9d3e2e3b2a1c0d4e5f60718273645', session_id: 'session', session_generation: 1, agent_id: agent }, expected_revision: 0 };
    ledger.append(base); ledger.transition({ ...base, transport_state: 'prepared', expected_revision: 1 }); ledger.transition({ ...base, transport_state: 'submitted', receipt: { receipt_id: 'receipt-1', task_id: 'missing-task' }, expected_revision: 2 });
    const result = await createSupervisorServerAdapter({ state: f.state, zellij }).status();
    assert.equal(result.state, 'observe'); assert.equal(result.reason, 'incomplete_or_malformed_inventory');
  } finally { fs.rmSync(f.projectRoot, { recursive: true, force: true }); }
});

test('prior binding cannot bypass another unresolved owner on the same agent', async () => {
  const f = fixture(); const agents = ['tab:1/pane:1', 'tab:1/pane:2']; f.state.enabledAgents = agents;
  const zellij = {
    available: true,
    statusSnapshot: async () => ({ available: true, agents: agents.map(agent_id => ({ agent_id, status: 'waiting_for_input', input_readiness: 'ready', input_safety: 'safe_to_prompt', background_working: false, draft_present: false, interactive_menu_state: 'none' })) }),
    authorizationTarget(agentId) { return { agent_id: agentId, session_id: 'session', continuity: { process_lifetime: { pid: agents.indexOf(agentId) + 10, start_time_ticks: 100 } } }; }
  };
  try {
    const scope = { installation_id: f.state.supervisorInstallationId, workspace_id: f.projectRoot, supervisor_scope: f.state.supervisorScope };
    initialize(scope, [{ id: 'item-1', text: 'one', acceptance_scope: 'a', criteria_revision: 1, priority: 2 }, { id: 'item-2', text: 'two', acceptance_scope: 'b', criteria_revision: 1, priority: 1 }]);
    const ledger = new SupervisorLedgerStore({ scope, file: path.join(storageFor(scope), 'ledger.json') });
    const binding = { principal_id: `terminal:${agents[0]}`, agent_instance_id: 'c2c7d6a8f3d9d3e2e3b2a1c0d4e5f60718273645', session_id: 'session', session_generation: 1, agent_id: agents[0] };
    const first = { scope, work_item_id: 'item-1', attempt_id: 'attempt-1', idempotency_key: 'assignment-1', payload: { objective: 'one', acceptance_scope: 'a', criteria_revision: 1 }, target_binding: binding, expected_revision: 0 };
    const second = { scope, work_item_id: 'item-2', attempt_id: 'attempt-2', idempotency_key: 'assignment-2', payload: { objective: 'two', acceptance_scope: 'b', criteria_revision: 1 }, target_binding: binding, expected_revision: 0 };
    ledger.append(first); ledger.transition({ ...first, transport_state: 'prepared', expected_revision: 1 }); ledger.append({ ...second, expected_revision: 2 });
    const result = await createSupervisorServerAdapter({ state: f.state, zellij }).status();
    assert.equal(result.snapshot.items.find(item => item.id === 'item-2').target_binding, null);
  } finally { fs.rmSync(f.projectRoot, { recursive: true, force: true }); }
});

test('receipt target identity mismatch makes inventory incomplete', async () => {
  const f = fixture(); const agent = 'tab:1/pane:1'; f.state.enabledAgents = [agent];
  const zellij = {
    available: true,
    statusSnapshot: async () => ({ available: true, agents: [{ agent_id: agent, status: 'waiting_for_input', input_readiness: 'ready', input_safety: 'safe_to_prompt', background_working: false, draft_present: false, interactive_menu_state: 'none' }] }),
    authorizationTarget() { return { agent_id: agent, session_id: 'session', continuity: { process_lifetime: { pid: 10, start_time_ticks: 100 } } }; }
  };
  try {
    const scope = { installation_id: f.state.supervisorInstallationId, workspace_id: f.projectRoot, supervisor_scope: f.state.supervisorScope };
    initialize(scope, [{ id: 'item-1', text: 'one', acceptance_scope: 'a', criteria_revision: 1, priority: 1 }]);
    fs.mkdirSync(taskRoot, { recursive: true });
    const taskId = '11111111-1111-4111-8111-111111111111';
    fs.writeFileSync(path.join(taskRoot, 'registry.json'), JSON.stringify([{ task_id: taskId, request_id: 'request-1', agent_id: agent, correlation_key: 'attempt-1', project_root: f.projectRoot, target: { session_id: 'different-session', continuity: { process_lifetime: { pid: 99, start_time_ticks: 999 } } }, result_path: path.join(taskRoot, `${taskId}.json`), created_ms: Date.now(), state: 'submitted', accepted: null, snapshots: [], verification: null }]));
    const ledger = new SupervisorLedgerStore({ scope, file: path.join(storageFor(scope), 'ledger.json') });
    const base = { scope, work_item_id: 'item-1', attempt_id: 'attempt-1', idempotency_key: 'assignment-1', payload: { objective: 'one', acceptance_scope: 'a', criteria_revision: 1 }, target_binding: { principal_id: `terminal:${agent}`, agent_instance_id: 'c2c7d6a8f3d9d3e2e3b2a1c0d4e5f60718273645', session_id: 'session', session_generation: 1, agent_id: agent }, expected_revision: 0 };
    ledger.append(base); ledger.transition({ ...base, transport_state: 'prepared', expected_revision: 1 }); ledger.transition({ ...base, transport_state: 'submitted', receipt: { receipt_id: 'receipt-1', task_id: taskId }, expected_revision: 2 });
    const result = await createSupervisorServerAdapter({ state: f.state, zellij }).status();
    assert.equal(result.state, 'observe'); assert.equal(result.reason, 'incomplete_or_malformed_inventory');
  } finally { fs.rmSync(f.projectRoot, { recursive: true, force: true }); }
});

test('valid linked receipt with exact target provenance remains usable', async () => {
  const f = fixture(); const agent = 'tab:1/pane:1'; f.state.enabledAgents = [agent];
  const target = { session_id: 'session', pane_identity: 'pane-1', continuity: { process_lifetime: { pid: 10, start_time_ticks: 100 } } };
  const identity = '3d2e08179e121f79f397eaca24530095a063bfb3';
  const zellij = {
    available: true,
    statusSnapshot: async () => ({ available: true, agents: [{ agent_id: agent, status: 'waiting_for_input', input_readiness: 'ready', input_safety: 'safe_to_prompt' }] }),
    authorizationTarget() { return { agent_id: agent, ...target }; }
  };
  try {
    const scope = { installation_id: f.state.supervisorInstallationId, workspace_id: f.projectRoot, supervisor_scope: f.state.supervisorScope };
    initialize(scope, [{ id: 'item-1', text: 'one', acceptance_scope: 'a', criteria_revision: 1, priority: 1 }]);
    fs.mkdirSync(taskRoot, { recursive: true });
    const taskId = '22222222-2222-4222-8222-222222222222';
    fs.writeFileSync(path.join(taskRoot, 'registry.json'), JSON.stringify([{ task_id: taskId, request_id: 'request-valid', agent_id: agent, correlation_key: 'attempt-valid', project_root: f.projectRoot, target, result_path: path.join(taskRoot, `${taskId}.json`), created_ms: Date.now(), state: 'submitted', accepted: null, snapshots: [], verification: null }]));
    const ledger = new SupervisorLedgerStore({ scope, file: path.join(storageFor(scope), 'ledger.json') });
    const binding = { principal_id: `terminal:${agent}`, agent_instance_id: identity, session_id: target.session_id, session_generation: 1, agent_id: agent };
    const base = { scope, work_item_id: 'item-1', attempt_id: 'attempt-valid', idempotency_key: 'assignment-valid', payload: { objective: 'one', acceptance_scope: 'a', criteria_revision: 1 }, target_binding: binding, expected_revision: 0 };
    ledger.append(base); ledger.transition({ ...base, transport_state: 'prepared', expected_revision: 1 }); ledger.transition({ ...base, transport_state: 'submitted', receipt: { receipt_id: 'receipt-valid', task_id: taskId }, expected_revision: 2 });
    const result = await createSupervisorServerAdapter({ state: f.state, zellij }).status();
    assert.notEqual(result.reason, 'incomplete_or_malformed_inventory'); assert.equal(result.state, 'blocked');
  } finally { fs.rmSync(f.projectRoot, { recursive: true, force: true }); }
});

test('inventory and reservation generations stay stable while the selected attempt is appended', async () => {
  const f = fixture(); const agent = 'tab:1/pane:1'; f.state.enabledAgents = [agent];
  const zellij = {
    available: true,
    statusSnapshot: async () => ({ available: true, agents: [{ agent_id: agent, status: 'waiting_for_input', input_readiness: 'ready', input_safety: 'safe_to_prompt', background_working: false, draft_present: false, interactive_menu_state: 'none', target_identity: 'process-1' }] }),
    authorizationTarget() { return { agent_id: agent, session_id: 'session', continuity: { process_lifetime: { pid: 10, start_time_ticks: 100 } } }; }
  };
  try {
    const scope = { installation_id: f.state.supervisorInstallationId, workspace_id: f.projectRoot, supervisor_scope: f.state.supervisorScope };
    initialize(scope, [{ id: 'item-1', text: 'one', acceptance_scope: 'a', criteria_revision: 1, priority: 1 }]);
    const adapter = createSupervisorServerAdapter({ state: f.state, zellij });
    const before = await adapter.status(); const beforeItem = before.snapshot.items[0];
    const ledger = new SupervisorLedgerStore({ scope, file: path.join(storageFor(scope), 'ledger.json') });
    const base = { scope, work_item_id: 'item-1', attempt_id: 'attempt-stable', idempotency_key: 'assignment-stable', payload: { objective: 'one', acceptance_scope: 'a', criteria_revision: 1 }, target_binding: beforeItem.target_binding, expected_revision: 0 };
    ledger.append(base);
    const after = await adapter.status(); const afterItem = after.snapshot.items[0];
    assert.equal(after.inventory_generation, before.inventory_generation);
    assert.equal(afterItem.reservation_generation, beforeItem.reservation_generation);
  } finally { fs.rmSync(f.projectRoot, { recursive: true, force: true }); }
});

test('enabled cycle performs one reviewed dispatch using the stable reservation', async () => {
  const f = fixture(); const agent = 'tab:1/pane:1'; f.state.enabledAgents = [agent]; f.state.agentTaskReportingEnabled = true; f.state.supervisorPilotEnabled = true;
  let sends = 0;
  const target = { agent_id: agent, session_id: 'session', continuity: { process_lifetime: { pid: 10, start_time_ticks: 100 } } };
  const zellij = {
    available: true,
    listPanes: () => [{ agentId: agent, tabId: 1, id: 1 }],
    statusSnapshot: async () => ({ available: true, agents: [{ agent_id: agent, status: 'waiting_for_input', input_readiness: 'ready', input_safety: 'safe_to_prompt', background_working: false, draft_present: false, interactive_menu_state: 'none', target_identity: 'process-1' }] }),
    authorizationTarget() { return target; },
    sendMessage: async () => { sends += 1; return { request_id: `request-${sends}`, target_signature: agent, target, delivery_state: 'submitted', transport_state: 'submitted' }; }
  };
  try {
    const scope = { installation_id: f.state.supervisorInstallationId, workspace_id: f.projectRoot, supervisor_scope: f.state.supervisorScope };
    initialize(scope, [{ id: 'item-1', text: 'one', acceptance_scope: 'a', criteria_revision: 1, priority: 1 }]);
    const adapter = createSupervisorServerAdapter({ state: f.state, zellij });
    const result = await adapter.cycle();
    assert.equal(sends, 1);
    assert.equal(result.reconciliation_cycle.decisions[0].state, 'submitted');
    assert.equal(result.reconciliation_cycle.decisions[0].work_item_id, 'item-1');
  } finally { fs.rmSync(f.projectRoot, { recursive: true, force: true }); }
});

test('production replacement reconstructs unresolved work, quarantines bad results, and advances independent work once', async () => {
  const f = fixture(); const first = 'tab:81/pane:82'; const second = 'tab:83/pane:84';
  let sendCount = 0; const sent = [];
  let visibleAgents = [first];
  const targets = {
    [first]: { agent_id: first, session_id: 'session-81', continuity: { process_lifetime: { pid: 810, start_time_ticks: 811 } } },
    [second]: { agent_id: second, session_id: 'session-83', continuity: { process_lifetime: { pid: 830, start_time_ticks: 831 } } }
  };
  const zellij = {
    available: true,
    listPanes: () => visibleAgents.map((agentId, index) => ({ agentId, tabId: index ? 83 : 81, id: index ? 84 : 82 })),
    statusSnapshot: async (_enabled, only) => ({ available: true, agents: visibleAgents.filter(agentId => !only || agentId === only).map(agentId => ({ agent_id: agentId, status: 'waiting_for_input', execution_state: 'waiting_for_input', input_readiness: 'ready', input_safety: 'safe_to_prompt', background_working: false, draft_present: false, interactive_menu_state: 'none', target_identity: agentId })) }),
    authorizationTarget(agentId) { return targets[agentId]; },
    sendMessage: async (agentId, _enabled, contract) => { sendCount += 1; sent.push({ agentId, contract }); const taskId = /Task ID: ([0-9a-f-]{36})/.exec(contract)?.[1]; return { request_id: `replacement-request-${sendCount}`, target_signature: `tab:${agentId === first ? 81 : 83}/pane:${agentId === first ? 82 : 84}`, target: targets[agentId], task_id: taskId, delivery_state: 'submitted', transport_state: 'submitted' }; }
  };
  try {
    const scope = { installation_id: f.state.supervisorInstallationId, workspace_id: f.projectRoot, supervisor_scope: f.state.supervisorScope };
    initialize(scope, [
      { id: 'item-first', text: 'first', acceptance_scope: 'a', criteria_revision: 1, priority: 10 },
      { id: 'item-independent', text: 'independent', acceptance_scope: 'a', criteria_revision: 1, priority: 1 }
    ]);
    f.state.enabledAgents = [first]; f.state.agentTaskReportingEnabled = true; f.state.supervisorPilotEnabled = true;
    const adapter1 = createSupervisorServerAdapter({ state: f.state, zellij });
    const initial = await adapter1.cycle();
    assert.equal(sendCount, 1);
    assert.equal(initial.reconciliation_cycle.decisions[0].state, 'submitted');
    const firstTaskPath = /atomically writing JSON to (\/[^\n]+\.json)/.exec(sent[0].contract)?.[1];
    assert.ok(firstTaskPath);
    fs.writeFileSync(firstTaskPath, JSON.stringify({ result_contract_version: 2, task_id: 'wrong-task', state: 'completed', summary: 'forged', artifacts: [] }));

    const replacement = createSupervisorServerAdapter({ state: f.state, zellij });
    const reconstructed = replacement.reconstruct();
    assert.equal(reconstructed.ledger.length, 1);
    assert.equal(reconstructed.ledger[0].transport_state, 'submitted');
    const afterRestart = await replacement.cycle();
    assert.equal(sendCount, 1, 'submitted unresolved work must not be replayed');

    visibleAgents = [first, second]; f.state.enabledAgents = [first, second];
    const continued = createSupervisorServerAdapter({ state: f.state, zellij });
    const next = await continued.cycle();
    assert.equal(sendCount, 2, 'independent eligible work should advance once');
    assert.equal(sent[1].agentId, second);
    assert.equal(next.reconciliation_cycle.decisions.filter(item => item.state === 'submitted').length, 1);

    visibleAgents = [first, second];
    const workingZellij = { ...zellij, statusSnapshot: async (_enabled, only) => ({ available: true, agents: visibleAgents.filter(agentId => !only || agentId === only).map(agentId => ({ agent_id: agentId, status: agentId === second ? 'working' : 'waiting_for_input', execution_state: agentId === second ? 'working' : 'waiting_for_input', input_readiness: 'ready', input_safety: 'safe_to_prompt', background_working: agentId === second, draft_present: false, interactive_menu_state: 'none', target_identity: agentId })) }) };
    const blocked = createSupervisorServerAdapter({ state: f.state, zellij: workingZellij });
    const blockedResult = await blocked.cycle();
    assert.equal(sendCount, 2, 'working/background target must be excluded before terminal delivery');
    assert.ok(blockedResult.state === 'blocked' || blockedResult.reconciliation_cycle?.decisions?.every(item => item.state !== 'submitted'));
  } finally { fs.rmSync(f.projectRoot, { recursive: true, force: true }); }
});

test('production replacement imports exact objective and criteria-bound review without replay', async () => {
  const f = fixture(); const agent = 'tab:91/pane:92'; let sends = 0; let contract = '';
  const target = { agent_id: agent, session_id: 'session-91', continuity: { process_lifetime: { pid: 910, start_time_ticks: 911 } } };
  const zellij = {
    available: true,
    listPanes: () => [{ agentId: agent, tabId: 91, id: 92 }],
    statusSnapshot: async () => ({ available: true, agents: [{ agent_id: agent, status: 'waiting_for_input', execution_state: 'waiting_for_input', input_readiness: 'ready', input_safety: 'safe_to_prompt', background_working: false, draft_present: false, interactive_menu_state: 'none', target_identity: agent }] }),
    authorizationTarget: () => target,
    sendMessage: async (_agentId, _enabled, text) => { sends += 1; contract = text; const taskId = /Task ID: ([0-9a-f-]{36})/.exec(text)?.[1]; return { request_id: `strict-request-${sends}`, target_signature: 'tab:91/pane:92', target, task_id: taskId, delivery_state: 'submitted', transport_state: 'submitted' }; }
  };
  try {
    const scope = { installation_id: f.state.supervisorInstallationId, workspace_id: f.projectRoot, supervisor_scope: f.state.supervisorScope };
    initialize(scope, [{ id: 'strict-item', text: 'exact objective', acceptance_scope: 'strict-v1', criteria_revision: 7, priority: 1 }]);
    f.state.enabledAgents = [agent]; f.state.agentTaskReportingEnabled = true; f.state.supervisorPilotEnabled = true;
    const first = createSupervisorServerAdapter({ state: f.state, zellij });
    const submitted = await first.cycle();
    assert.equal(submitted.reconciliation_cycle.decisions[0].state, 'submitted'); assert.equal(sends, 1);
    const taskId = /Task ID: ([0-9a-f-]{36})/.exec(contract)?.[1]; const resultPath = /atomically writing JSON to ([^\n]+\.json)/.exec(contract)?.[1];
    assert.ok(taskId && resultPath);
    fs.writeFileSync(resultPath, JSON.stringify({ result_contract_version: 2, task_id: taskId, state: 'completed', summary: 'done', artifacts: [] }));
    verifyTask(taskId, f.projectRoot, [agent], zellij, { outcome: 'verified', evidence: 'independent exact review', scope: 'strict-v1', criteria_revision: 7 });
    const replacement = createSupervisorServerAdapter({ state: f.state, zellij });
    const resumed = await replacement.cycle();
    assert.equal(sends, 1, 'terminal evidence must not replay the submitted task');
    assert.equal(resumed.projected.length, 2);
    const reconstructed = replacement.reconstruct();
    assert.equal(reconstructed.ledger[0].result.state, 'completed');
    assert.equal(reconstructed.ledger[0].review.criteria_revision, 7);
  } finally { fs.rmSync(f.projectRoot, { recursive: true, force: true }); }
});

test('strict idle predicate rejects every unsafe dimension and exact identity mismatch', () => {
  const base = { agent_id: 'tab:1/pane:1', status: 'waiting_for_input', execution_state: 'waiting_for_input', input_readiness: 'ready', input_safety: 'safe_to_prompt', background_working: false, draft_present: false, interactive_menu_state: 'none' };
  assert.equal(isStrictIdleStart(base, base.agent_id), true);
  for (const [field, value] of [['status', 'working'], ['execution_state', 'working'], ['input_readiness', 'unknown'], ['input_safety', 'unknown'], ['background_working', true], ['draft_present', true], ['interactive_menu_state', 'permission'], ['revoked', true], ['authorization_revoked', true], ['target_revoked', true]]) {
    assert.equal(isStrictIdleStart({ ...base, [field]: value }, base.agent_id), false, field);
  }
  assert.equal(isStrictIdleStart(base, 'tab:1/pane:2'), false);
  assert.equal(isStrictIdleStart({ ...base, draft_present: undefined }, base.agent_id), false);
});

test('prepared binding is refused when the target becomes working before delivery', async () => {
  const f = fixture(); const agent = 'tab:1/pane:1'; f.state.enabledAgents = [agent]; f.state.agentTaskReportingEnabled = true; f.state.supervisorPilotEnabled = true;
  let polls = 0; let sends = 0;
  const target = { agent_id: agent, session_id: 'session', continuity: { process_lifetime: { pid: 10, start_time_ticks: 100 } } };
  const zellij = {
    available: true,
    listPanes: () => [{ agentId: agent, tabId: 1, id: 1 }],
    statusSnapshot: async () => {
      polls += 1;
      const active = polls > 1;
      return { available: true, agents: [{ agent_id: agent, status: active ? 'working' : 'waiting_for_input', execution_state: active ? 'working' : 'waiting_for_input', input_readiness: 'ready', input_safety: 'safe_to_prompt', background_working: active, draft_present: false, interactive_menu_state: 'none' }] };
    },
    authorizationTarget() { return target; },
    sendMessage: async () => { sends += 1; return { request_id: `request-${sends}`, target_signature: agent, target, delivery_state: 'submitted', transport_state: 'submitted' }; }
  };
  try {
    const scope = { installation_id: f.state.supervisorInstallationId, workspace_id: f.projectRoot, supervisor_scope: f.state.supervisorScope };
    initialize(scope, [{ id: 'item-1', text: 'one', acceptance_scope: 'a', criteria_revision: 1, priority: 1 }]);
    const result = await createSupervisorServerAdapter({ state: f.state, zellij }).cycle();
    assert.equal(sends, 0);
    assert.notEqual(result.reconciliation_cycle.decisions?.[0]?.state, 'submitted');
  } finally { fs.rmSync(f.projectRoot, { recursive: true, force: true }); }
});
