'use strict';

// One disposable production-equivalent workflow. This intentionally composes
// the real MCP catalog, createTools, supervisor adapter, durable stores and
// task registry; the only injected boundary is a child process standing in for
// a supported terminal worker.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const storage = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-supervisor-runtime-'));
process.env.EASY_MCP_AGENT_STORAGE_DIR = storage;
const { createTools } = require('../lib/tools');
const { handleRpc } = require('../lib/mcp');
const { createSupervisorPilot } = require('../lib/supervisor-pilot');
const { storageFor } = require('../lib/supervisor-server-adapter');
const { listTaskStatuses } = require('../lib/agent-tasks');

test.after(() => fs.rmSync(storage, { recursive: true, force: true }));

async function mcp(tools, state, name, args = {}) {
  const response = await handleRpc({ jsonrpc: '2.0', id: `${name}-${Date.now()}`, method: 'tools/call', params: { name, arguments: args } }, { tools, state, role: 'supervisor' });
  assert.equal(response.result?.isError, false, `${name} failed: ${JSON.stringify(response)}`);
  return JSON.parse(response.result.content[0].text);
}

function workerProcess(resultPath, taskId, outcome = 'completed') {
  const code = `const fs=require('fs'); const [file,id,state]=process.argv.slice(1); const value={result_contract_version:2,task_id:id,state,summary:'disposable worker result',artifacts:[]}; fs.writeFileSync(file+'.tmp-'+process.pid,JSON.stringify(value),{mode:0o600}); fs.renameSync(file+'.tmp-'+process.pid,file);`;
  return spawn(process.execPath, ['-e', code, resultPath, taskId, outcome], { stdio: 'ignore' });
}

test('real MCP supervisor runtime assigns two workers, reviews, continues, and replaces without replay', async () => {
  const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-supervisor-runtime-project-'));
  const agents = ['tab:101/pane:102', 'tab:103/pane:104'];
  const targets = Object.fromEntries(agents.map((agent, index) => [agent, { agent_id: agent, session_id: `session-${index + 1}`, continuity: { process_lifetime: { pid: 1010 + index, start_time_ticks: 1020 + index } } }]));
  const workers = [];
  let sends = 0;
  const zellij = {
    available: true,
    listPanes: () => agents.map((agent, index) => ({ agentId: agent, tabId: index ? 103 : 101, id: index ? 104 : 102 })),
    statusSnapshot: async (_enabled, only) => ({ available: true, agents: agents.filter(agent => !only || agent === only).map(agent => ({ agent_id: agent, status: 'waiting_for_input', execution_state: 'waiting_for_input', input_readiness: 'ready', input_safety: 'safe_to_prompt', background_working: false, draft_present: false, interactive_menu_state: 'none', target_identity: agent })) }),
    authorizationTarget: agent => targets[agent],
    sendMessage: async (agent, _enabled, contract) => {
      sends += 1;
      const taskId = /Task ID: ([0-9a-f-]{36})/.exec(contract)?.[1];
      const resultPath = /atomically writing JSON to ([^\n]+\.json)/.exec(contract)?.[1];
      assert.ok(taskId && resultPath);
      workers.push(workerProcess(resultPath, taskId));
      return { request_id: `runtime-request-${sends}`, target_signature: agent, target: targets[agent], task_id: taskId, delivery_state: 'submitted', transport_state: 'submitted' };
    }
  };
  const state = { projectRoot, enabledAgents: agents, readOnly: false, disableShell: true, disabledTools: [], agentTaskReportingEnabled: true, supervisorPilotEnabled: true, supervisorInstallationId: 'runtime-install', supervisorScope: 'runtime-supervisor', startedAt: Date.now() };
  try {
    const scope = { installation_id: state.supervisorInstallationId, workspace_id: fs.realpathSync(projectRoot), supervisor_scope: state.supervisorScope };
    const initializer = createSupervisorPilot({ scope, files: { root: storageFor(scope) }, inventoryAdapter: async () => ({ complete: true, generation: 1, project_root: projectRoot, items: [], attempts: [], policy_revision: 0, scope }), backlogProjector: () => ({ state: 'blocked', items: [], eligible: [] }), deliver: () => ({}) });
    initializer.planStore.create({ objectives: [{ id: 'objective-runtime', text: 'runtime', state: 'in_progress' }], work_items: [
      { id: 'work-a', objective_id: 'objective-runtime', text: 'worker A', state: 'pending', depends_on: [], acceptance_scope: 'runtime-v1', criteria_revision: 1, priority: 10 },
      { id: 'work-b', objective_id: 'objective-runtime', text: 'worker B', state: 'pending', depends_on: [], acceptance_scope: 'runtime-v1', criteria_revision: 1, priority: 9 },
      { id: 'work-c', objective_id: 'objective-runtime', text: 'continuation', state: 'pending', depends_on: [], acceptance_scope: 'runtime-v1', criteria_revision: 1, priority: 1 }
    ] });
    const tools = createTools(state, () => {}, zellij);
    const catalog = await handleRpc({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }, { tools, state, role: 'supervisor' });
    assert.ok(catalog.result.tools.some(tool => tool.name === 'supervisor_cycle'));
    assert.ok(catalog.result.tools.some(tool => tool.name === 'agent_task_verify'));
    const first = await mcp(tools, state, 'supervisor_cycle');
    assert.equal(first.reconciliation_cycle.decisions.filter(decision => decision.state === 'submitted').length, 2);
    const secondDispatch = await mcp(tools, state, 'supervisor_cycle');
    assert.equal(secondDispatch.reconciliation_cycle.decisions.filter(decision => decision.state === 'submitted').length, 0, JSON.stringify(secondDispatch));
    assert.equal(sends, 2);
    await Promise.all(workers.map(worker => new Promise((resolve, reject) => { worker.once('error', reject); worker.once('exit', code => code === 0 ? resolve() : reject(new Error(`worker exited ${code}`))); })));
    const tasks = listTaskStatuses(projectRoot).filter(task => task.correlation_key);
    assert.equal(tasks.length, 2);
    for (const task of tasks) {
      const verified = await mcp(tools, state, 'agent_task_verify', { task_id: task.task_id, outcome: 'verified', evidence: 'independent disposable review', scope: 'runtime-v1', criteria_revision: 1 });
      assert.equal(verified.verification.criteria_revision, 1);
    }
    const replacementTools = createTools(state, () => {}, zellij);
    const second = await mcp(replacementTools, state, 'supervisor_cycle');
    assert.equal(sends, 3, 'replacement must reconcile reviewed work and dispatch only the independent continuation');
    assert.equal(second.reconciliation_cycle.decisions.filter(decision => decision.state === 'submitted').length, 1);
    assert.equal(listTaskStatuses(projectRoot).length, 3);
  } finally {
    for (const worker of workers) worker.kill('SIGTERM');
    fs.rmSync(projectRoot, { recursive: true, force: true });
  }
});
