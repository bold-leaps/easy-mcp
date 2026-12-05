'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const storageParent = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-agent-coordination-'));
const storage = path.join(storageParent, 'storage');
process.env.EASY_MCP_AGENT_STORAGE_DIR = storage;
const coordination = require('../lib/agent-coordination');
const events = require('../lib/agent-events');
const adapters = require('../lib/agent-adapters');
const { createTools, toolList, callTool } = require('../lib/tools');
const { handleRpc } = require('../lib/mcp');
const { createTask, getTask, recordAgentReport, initializeTaskAuthority } = require('../lib/agent-tasks');

test.after(() => fs.rmSync(storageParent, { recursive: true, force: true }));

test('pairing, registration, scoped reports, replay, observer filtering, and revocation', async () => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-agent-project-'));
  const agentId = 'tab:21/pane:22';
  const pairing = coordination.createPairing({ role: 'agent', agentId, projectRoot: project, target: { agent_id: agentId, session_id: 'fixture-session', pane_identity: 'fixture-pane' }, clientFamily: 'fixture' });
  const registration = coordination.registerWithPairing({ pairingCode: pairing.pairing_code, agentId, projectRoot: project, clientFamily: 'fixture', clientVersion: '0.0-test', capabilities: { progress: true }, protocolVersion: '1' });
  for (const guidance of [pairing.reporting_guidance, registration.reporting_guidance]) {
    assert.match(guidance, /submit_issue_report only if your authenticated connection discovers and permits it/);
    assert.match(guidance, /do not recursively report/);
    assert.ok(!guidance.includes(registration.token));
    assert.ok(!guidance.includes(pairing.pairing_code));
  }
  const principal = coordination.authenticate(registration.token, 'different-master');
  assert.equal(principal.role, 'agent');
  assert.equal(principal.agent_instance_id, registration.agent_instance_id);
  assert.equal(coordination.continuityMatches(principal, { agent_id: agentId, session_id: 'fixture-session', pane_identity: 'fixture-pane' }), true);
  assert.equal(coordination.continuityMatches(principal, { agent_id: agentId, session_id: 'stale', pane_identity: 'fixture-pane' }), false);
  assert.throws(() => coordination.registerWithPairing({ pairingCode: pairing.pairing_code, agentId, projectRoot: project }), /invalid|expired|revoked|used/);
  const session = coordination.registerSession(principal, { agent_instance_id: registration.agent_instance_id, session_id: registration.session_id, capabilities: { completion: true } });
  assert.equal(session.session_generation, 1);
  assert.equal(session.reporting_guidance, registration.reporting_guidance);
  const heartbeat = coordination.heartbeat(principal, 1, 'working');
  assert.equal(heartbeat.accepted, true);
  assert.throws(() => coordination.heartbeat(principal, 0), /positive/);

  const state = { projectRoot: project, enabledAgents: [agentId], disabledTools: [], skipJail: false, readOnly: false, disableShell: true, agentTaskReportingEnabled: true, nativeAgentInterfacesSupported: true };
  const tools = createTools(state, () => {}, null);
  const agentNames = toolList(tools, false, state, 'agent').map(tool => tool.name);
  const observerNames = toolList(tools, false, state, 'observer').map(tool => tool.name);
  const supervisorNames = toolList(tools, false, state, 'supervisor').map(tool => tool.name);
  assert.ok(agentNames.includes('agent_report_progress'));
  assert.ok(agentNames.includes('agent_report_completion'));
  assert.ok(!agentNames.includes('read_file'));
  assert.ok(!observerNames.includes('agent_report_completion'));
  assert.ok(observerNames.includes('observer_event_feed'));
  assert.ok(supervisorNames.includes('read_file'));
  assert.ok(supervisorNames.includes('agent_adapter_manifest'));
  const agentList = await handleRpc({ id: 1, method: 'tools/list', params: {} }, { tools, state, role: 'agent', principal });
  assert.ok(agentList.result.tools.some(tool => tool.name === 'agent_report_progress'));
  assert.equal(agentList.result.tools.some(tool => tool.name === 'read_file'), false);
  const denied = await handleRpc({ id: 2, method: 'tools/call', params: { name: 'read_file', arguments: { path: 'secret' } } }, { tools, state, role: 'agent', principal });
  assert.equal(denied.result.isError, true);

  const progressTool = tools.find(tool => tool.name === 'agent_report_progress');
  const firstProgress = JSON.parse(await progressTool.run({ run_id: 'run-1', progress: 0.5, summary: 'half done', idempotency_key: 'progress-1' }, principal));
  const duplicateProgress = JSON.parse(await progressTool.run({ run_id: 'run-1', progress: 0.5, summary: 'half done', idempotency_key: 'progress-1' }, principal));
  assert.equal(duplicateProgress.event_id, firstProgress.event_id);
  assert.equal(duplicateProgress.duplicate, true);
  const completionTool = tools.find(tool => tool.name === 'agent_report_completion');
  const completion = JSON.parse(await completionTool.run({ run_id: 'run-1', outcome: 'completed', summary: 'shown to human', display_evidence: 'fixture display', idempotency_key: 'completion-1' }, principal));
  assert.ok(completion.cursor > firstProgress.cursor);
  assert.equal(events.list({ role: 'supervisor' }, { project_root: project, include_summary: true }).events.find(event => event.event_id === completion.event_id).type, 'run_finished');
  assert.throws(() => events.append(principal, 'run_finished', { run_id: 'run-1', outcome: 'failed', idempotency_key: 'completion-conflict', summary: 'different' }), /conflicting terminal/);
  const taskCompletion = events.append(principal, 'completion', { task_id: 'task-1', run_id: 'run-1', outcome: 'completed', idempotency_key: 'task-completion-1', summary: 'task terminal' });
  assert.equal(taskCompletion.type, 'completion');

  const observerPairing = coordination.createPairing({ role: 'observer', projectRoot: project, scopes: { agent_instance_id: registration.agent_instance_id } });
  const observerRegistration = coordination.registerWithPairing({ pairingCode: observerPairing.pairing_code, projectRoot: project });
  assert.match(observerPairing.reporting_guidance, /not authorized to submit issue reports/);
  assert.match(observerRegistration.reporting_guidance, /Notify the supervisor/);
  assert.doesNotMatch(observerRegistration.reporting_guidance, /submit_issue_report/);
  assert.ok(!observerRegistration.reporting_guidance.includes(observerRegistration.token));
  const observer = coordination.authenticate(observerRegistration.token, 'different-master');
  const feed = events.list(observer, { cursor: 0, include_summary: false });
  assert.ok(feed.events.some(event => event.event_id === completion.event_id));
  assert.equal(Object.prototype.hasOwnProperty.call(feed.events.find(event => event.event_id === completion.event_id).payload, 'summary'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(feed.events.find(event => event.event_id === completion.event_id), 'display_evidence'), false);

  const journalPath = path.join(__dirname, '..', 'lib', 'agent-events.js');
  const child = spawnSync(process.execPath, ['-e', 'const c=require(' + JSON.stringify(path.join(__dirname, '..', 'lib', 'agent-coordination.js')) + '); const e=require(' + JSON.stringify(journalPath) + '); const p=c.authenticate(process.env.TEST_TOKEN, \"different-master\"); process.stdout.write(JSON.stringify(e.list(p, {cursor:0})));'], { env: { ...process.env, TEST_TOKEN: observerRegistration.token }, encoding: 'utf8' });
  assert.equal(child.status, 0, child.stderr);
  assert.ok(JSON.parse(child.stdout).events.length >= 1);

  assert.equal(coordination.revoke({ agentInstanceId: registration.agent_instance_id }).revoked, 1);
  assert.equal(coordination.authenticate(registration.token, 'different-master'), null);
  fs.rmSync(project, { recursive: true, force: true });
});

test('agent report conflicts with an already accepted result file', async () => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-agent-result-conflict-'));
  const agentId = 'tab:31/pane:32';
  const zellij = {
    listPanes: () => [{ agentId, tabId: 31, id: 32 }],
    sendMessage: async () => ({ request_id: 'request-conflict', target_signature: agentId, delivery_state: 'submitted', transport_state: 'submitted' })
  };
  const task = await createTask({ zellij, agentId, enabledAgents: [agentId], text: 'fixture task', projectRoot: project });
  fs.writeFileSync(task.result_path, JSON.stringify({ result_contract_version: 2, task_id: task.task_id, state: 'completed', summary: 'accepted file result', artifacts: [] }));
  const status = getTask(task.task_id, project, [agentId], zellij);
  assert.equal(status.state, 'completed');
  const principal = { role: 'agent', agent_id: agentId, project_root: fs.realpathSync(project), agent_instance_id: 'fixture-instance', session_id: 'fixture-session' };
  assert.throws(() => recordAgentReport(task.task_id, project, principal, { outcome: 'failed', summary: 'conflicting event' }), /accepted result-file terminal state/);
  fs.rmSync(project, { recursive: true, force: true });
});

test('feature-gated agent task reports reconcile through one durable terminal authority', async () => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-agent-authority-path-'));
  const agentId = 'tab:41/pane:42';
  const zellij = { listPanes: () => [{ agentId, tabId: 41, id: 42 }], sendMessage: async () => ({ request_id: 'request-authority', target_signature: agentId, delivery_state: 'submitted', transport_state: 'submitted' }) };
  try {
    const task = await createTask({ zellij, agentId, enabledAgents: [agentId], text: 'authority task', projectRoot: project });
    const scope = { installation_id: 'install-1', workspace_id: fs.realpathSync(project), supervisor_scope: 'supervisor-1' };
    const binding = { principal_id: 'principal-1', agent_instance_id: 'instance-1', session_id: 'session-1', session_generation: 1, agent_id: agentId };
    assert.equal(initializeTaskAuthority(task.task_id, project, scope, binding).enabled, true);
    const principal = { role: 'agent', terminal_authority: true, principal_id: binding.principal_id, agent_id: agentId, project_root: fs.realpathSync(project), agent_instance_id: binding.agent_instance_id, session_id: binding.session_id, session_generation: 1 };
    const running = recordAgentReport(task.task_id, project, principal, { outcome: 'running', summary: 'started' });
    assert.equal(running.outcome, 'running');
    const completed = recordAgentReport(task.task_id, project, principal, { outcome: 'completed', summary: 'done' });
    assert.equal(completed.outcome, 'completed');
    assert.equal(JSON.parse(fs.readFileSync(task.result_path, 'utf8')).state, 'completed');
    assert.equal(getTask(task.task_id, project, [agentId], zellij).state, 'completed');
    const duplicate = recordAgentReport(task.task_id, project, principal, { outcome: 'completed', summary: 'done' });
    assert.equal(duplicate.duplicate, true);
    assert.equal(duplicate.report_id, completed.report_id);
    assert.throws(() => recordAgentReport(task.task_id, project, { ...principal, session_generation: 2 }, { outcome: 'completed', summary: 'done' }), /STALE_BINDING|session|generation/);
  } finally { fs.rmSync(project, { recursive: true, force: true }); }
});

test('result-file terminal evidence reconciles the same durable authority', async () => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-agent-authority-result-file-'));
  const agentId = 'tab:51/pane:52';
  const zellij = { listPanes: () => [{ agentId, tabId: 51, id: 52 }], sendMessage: async () => ({ request_id: 'request-result-file-authority', target_signature: agentId, delivery_state: 'submitted', transport_state: 'submitted' }) };
  try {
    const task = await createTask({ zellij, agentId, enabledAgents: [agentId], text: 'result authority task', projectRoot: project });
    const scope = { installation_id: 'install-2', workspace_id: fs.realpathSync(project), supervisor_scope: 'supervisor-2' };
    const binding = { principal_id: 'principal-2', agent_instance_id: 'instance-2', session_id: 'session-2', session_generation: 1, agent_id: agentId };
    initializeTaskAuthority(task.task_id, project, scope, binding);
    fs.writeFileSync(task.result_path, JSON.stringify({ result_contract_version: 2, task_id: task.task_id, state: 'completed', summary: 'file terminal', artifacts: [], authority_binding: binding }));
    const status = getTask(task.task_id, project, [agentId], zellij);
    assert.equal(status.state, 'completed');
    assert.equal(status.result.summary, 'file terminal');
  } finally { fs.rmSync(project, { recursive: true, force: true }); }
});

test('gated production assignment binds authenticated terminal completion and survives replay', async () => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-agent-production-authority-'));
  const agentId = 'tab:71/pane:72';
  const target = { agent_id: agentId, session_id: 'production-session', continuity: { process_lifetime: { pid: 771, start_time_ticks: 772 } } };
  const zellij = { listPanes: () => [{ agentId, tabId: 71, id: 72 }], sendMessage: async () => ({ request_id: 'production-request', target, target_signature: 'tab:71/pane:72', delivery_state: 'submitted', transport_state: 'submitted' }) };
  const scope = { installation_id: 'production-install', workspace_id: fs.realpathSync(project), supervisor_scope: 'production-supervisor' };
  const binding = { principal_id: 'terminal:tab:71/pane:72', agent_instance_id: 'verified-instance', session_id: 'production-session', session_generation: 1, agent_id: agentId };
  try {
    const task = await createTask({ zellij, agentId, enabledAgents: [agentId], text: 'production authority task', projectRoot: project, authorityScope: scope, authorityBinding: binding });
    const principal = { role: 'agent', terminal_authority: true, principal_id: 'authenticated-token', agent_id: agentId, project_root: fs.realpathSync(project), agent_instance_id: binding.agent_instance_id, session_id: binding.session_id, session_generation: 1 };
    const tools = createTools({ projectRoot: project, enabledAgents: [agentId], disabledTools: [], skipJail: false, readOnly: false, disableShell: true, agentTaskReportingEnabled: true, nativeAgentInterfacesSupported: true }, () => {}, null);
    const completion = tools.find(item => item.name === 'agent_report_completion');
    const first = JSON.parse(await completion.run({ task_id: task.task_id, outcome: 'completed', summary: 'production done', idempotency_key: 'production-completion' }, principal));
    const duplicate = JSON.parse(await completion.run({ task_id: task.task_id, outcome: 'completed', summary: 'production done', idempotency_key: 'production-completion' }, principal));
    assert.ok(first.report_id);
    assert.equal(duplicate.report_id, first.report_id);
    assert.equal(duplicate.report_duplicate, true);
    assert.equal(getTask(task.task_id, project, [agentId], zellij).state, 'completed');
  } finally { fs.rmSync(project, { recursive: true, force: true }); }
});

test('adapter manifests stay explicitly unverified and provide manual fallback', () => {
  const manifest = adapters.getManifest('codex');
  assert.equal(manifest.verified, false);
  assert.equal(manifest.registration_hook, 'agent_register');
  const fallback = adapters.manualFallback('unknown-family');
  assert.equal(fallback.verified, false);
  assert.ok(fallback.instructions.some(line => line.includes('does not install') || line.includes('client family')));
  assert.ok(fallback.instructions.some(line => /submit_issue_report only if your authenticated connection discovers and permits it/.test(line)));
});

test('native goal routes are present only behind the existing native capability gate', () => {
  const state = { projectRoot: '/tmp/project', enabledAgents: [], disabledTools: [], skipJail: false, readOnly: false, disableShell: true, agentTaskReportingEnabled: false, nativeAgentInterfacesSupported: false, nativeGoalController: { set() {}, status() {}, control() {} } };
  const tools = createTools(state, () => {}, null);
  const supervisor = toolList(tools, false, state, 'supervisor').map(tool => tool.name);
  assert.equal(supervisor.includes('agent_goal_set'), false);
  assert.equal(supervisor.includes('agent_goal_status'), false);
  assert.equal(supervisor.includes('agent_goal_control'), false);
  assert.equal(tools.some(tool => tool.name === 'agent_goal_set'), true);
});

test('task terminal reporting is unavailable until lifecycle authority is enabled', async () => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-agent-gate-'));
  const state = { projectRoot: project, enabledAgents: ['tab:1/pane:1'], disabledTools: [], skipJail: false, readOnly: false, disableShell: true, agentTaskReportingEnabled: false, nativeAgentInterfacesSupported: true };
  const tools = createTools(state, () => {}, null);
  assert.equal(toolList(tools, false, state, 'agent').some(tool => tool.name === 'agent_report_completion'), false);
  await assert.rejects(() => callTool(tools, 'agent_report_completion', { outcome: 'completed', run_id: 'r' }, state, 'agent', { role: 'agent' }), /lifecycle authority/);
  fs.rmSync(project, { recursive: true, force: true });
});
