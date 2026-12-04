'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const storage = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-supervisor-pilot-storage-'));
process.env.EASY_MCP_AGENT_STORAGE_DIR = storage;
const { createTask, verifyTask } = require('../lib/agent-tasks');
const { createSupervisorPilot } = require('../lib/supervisor-pilot');
const { runStatus } = require('../lib/supervisor-cli');

test.after(() => fs.rmSync(storage, { recursive: true, force: true }));

test('composed pilot dispatches asynchronously and resumes the next assignment after restart', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-supervisor-pilot-project-')); const durable = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-supervisor-pilot-durable-'));
  const scope = { installation_id: 'install-1', workspace_id: root, supervisor_scope: 'supervisor-1' }; const agentId = 'tab:1/pane:1'; const processLifetime = { pid: 123, start_time_ticks: 456 }; const agentInstanceId = crypto.createHash('sha256').update(`${processLifetime.pid}\0${processLifetime.start_time_ticks}`).digest('hex').slice(0, 40); const binding = { principal_id: 'agent-principal', agent_instance_id: agentInstanceId, session_id: 'session-1', session_generation: 1, agent_id: agentId }; let phase = 0; const created = [];
  const zellij = { listPanes: () => [{ agentId, tabId: 1, id: 1 }], sendMessage: async () => ({ request_id: `request-${created.length + 1}`, target_signature: agentId, target: { session_id: 'session-1', continuity: { process_lifetime: processLifetime } }, delivery_state: 'submitted', transport_state: 'submitted' }) };
  const items = [{ id: 'item-1', objective: 'first objective', acceptance_scope: 'first-v1', criteria_revision: 1, priority: 2, depends_on: [], target_binding: binding, input_readiness: 'ready', target_grant: true }, { id: 'item-2', objective: 'second objective', acceptance_scope: 'second-v1', criteria_revision: 1, priority: 1, depends_on: [], target_binding: { ...binding, agent_instance_id: 'instance-2', session_id: 'session-2' }, input_readiness: 'ready', target_grant: true }];
  const projector = input => ({ state: 'actionable', items: input.items, eligible: [input.items[phase]] });
  const inventoryAdapter = async () => ({ complete: true, generation: phase + 1, project_root: root, items, attempts: [], policy_revision: 0, scope });
  const deliver = async ({ intent }) => { const task = await createTask({ zellij, agentId, enabledAgents: [agentId], text: intent.payload.objective, projectRoot: root, correlationKey: intent.attempt_id }); created.push(task); return { task_id: task.task_id }; };
  const contextProvider = async ({ intent, owner_id, fence_generation }) => ({ scope, plan_revision: intent.payload.plan_revision, policy_revision: intent.payload.policy_revision, inventory_generation: intent.payload.inventory_generation, target_binding: intent.target_binding, input_readiness: intent.payload.input_readiness, target_grant: intent.payload.target_grant, owner_id, fence_generation });
  const options = { scope, files: { root: durable }, inventoryAdapter, backlogProjector: projector, deliver, delivery_mode: 'async', contextProvider, projectRoot: root, enabledAgents: [agentId], zellij, enabled: true, dispatch_enabled: true, targetBindingResolver: item => item.target_binding };
  try {
    const plan = createSupervisorPilot({ ...options, enabled: false, dispatch_enabled: false }).planStore;
    plan.create({ objectives: [{ id: 'objective', text: 'supervision', state: 'in_progress' }], work_items: items.map(item => ({ id: item.id, objective_id: 'objective', text: item.objective, state: 'pending', acceptance_scope: item.acceptance_scope, criteria_revision: item.criteria_revision, priority: item.priority, depends_on: item.depends_on })) });
    const firstPilot = createSupervisorPilot(options); const first = await firstPilot.service.cycle();
    assert.equal(first.reconciliation_cycle.decisions[0].state, 'submitted'); assert.equal(created.length, 1);
    const firstTask = created[0]; fs.writeFileSync(firstTask.result_path, JSON.stringify({ result_contract_version: 2, task_id: firstTask.task_id, state: 'completed', summary: 'first done', artifacts: [] })); verifyTask(firstTask.task_id, root, [agentId], zellij, { outcome: 'verified', evidence: 'independent first review', scope: 'first-v1' });
    phase = 1;
    const restartedPilot = createSupervisorPilot(options); const second = await restartedPilot.service.cycle();
    assert.equal(second.projected.length, 2); assert.equal(second.reconciliation_cycle.decisions[0].state, 'submitted'); assert.equal(created.length, 2);
    const ledger = restartedPilot.assignmentLedger.all(); assert.equal(ledger.length, 2); assert.equal(ledger[0].result.state, 'completed'); assert.equal(ledger[0].review.outcome, 'accepted'); assert.equal(ledger[1].transport_state, 'submitted');
    const output = { value: '', write(value) { this.value += value; } }; const status = await runStatus(restartedPilot.service, output); assert.equal(status.state, 'status_only'); assert.match(output.value, /status_only/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(durable, { recursive: true, force: true }); }
});
