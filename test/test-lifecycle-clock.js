'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const storage = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-lifecycle-clock-'));
process.env.EASY_MCP_AGENT_STORAGE_DIR = storage;
const { createTask, getTask, correctTaskResult } = require('../lib/agent-tasks');
const { createTools } = require('../lib/tools');

test.after(() => fs.rmSync(storage, { recursive: true, force: true }));

test('lifecycle observations use server time and preserve invalid agent clock claims', async () => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-clock-project-'));
  const agentId = 'tab:7/pane:8';
  let sends = 0;
  const zellij = {
    available: true,
    sendMessage: async () => {
      sends += 1;
      return { request_id: 'clock-request', target_signature: 'tab:7/pane:8', target: { tab_id: 7, pane_id: 8 }, delivery_state: 'submitted', transport_state: 'submitted' };
    },
    listPanes: () => [{ agentId, tabId: 7, id: 8 }],
    getDeliveryStatus: () => ({ request_id: 'clock-request', agent_id: agentId, delivery_state: 'submitted', transport_state: 'submitted' })
  };
  const task = await createTask({ zellij, agentId, enabledAgents: [agentId], text: 'clock contract test', projectRoot: project });
  const invalidClaim = new Date(Date.now() - 60 * 1000).toISOString();
  fs.writeFileSync(task.result_path, JSON.stringify({ result_contract_version: 2, task_id: task.task_id, state: 'completed', summary: 'observed terminal result', timestamps: { completed: invalidClaim }, artifacts: [] }));
  const status = getTask(task.task_id, project, [agentId], zellij);
  assert.equal(status.state, 'completed');
  assert.equal(status.result_available, true);
  assert.equal(status.evidence, 'invalid_timestamp_claim');
  assert.equal(status.result.timestamp_observation.event_time_status, 'claimed_unverified');
  assert.ok(status.result.server_observed_at);
  assert.ok(status.timestamp_diagnostics.some(item => item.diagnostics.some(diagnostic => diagnostic.code === 'timestamp_before_submission')));
  assert.equal(status.lifecycle_observations.at(-1).event_time_status, 'claimed_unverified');

  const corrected = new Date().toISOString();
  fs.writeFileSync(task.result_path, JSON.stringify({ result_contract_version: 2, task_id: task.task_id, state: 'completed', summary: 'corrected claim', timestamps: { completed: corrected }, artifacts: [] }));
  const correctedStatus = correctTaskResult(task.task_id, project, [agentId], zellij);
  assert.equal(correctedStatus.state, 'completed');
  assert.equal(correctedStatus.result.summary, 'corrected claim');
  assert.equal(correctedStatus.timestamp_corrections.length, 1);
  assert.equal(correctedStatus.lifecycle_observations.at(-1).source, 'agent_result_correction');
  assert.equal(sends, 1);
  fs.writeFileSync(task.result_path, JSON.stringify({ result_contract_version: 2, task_id: task.task_id, state: 'completed', summary: 'seconds precision claim', timestamps: { completed: Math.floor(Date.now() / 1000) }, artifacts: [] }));
  const secondsStatus = correctTaskResult(task.task_id, project, [agentId], zellij);
  assert.equal(secondsStatus.result.timestamp_observation.precision, 'seconds');
  assert.equal(secondsStatus.timestamp_corrections.length, 2);
  fs.rmSync(project, { recursive: true, force: true });
});

test('omitted event times remain unknown across a fresh process-compatible status path', async () => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-clock-unknown-'));
  const agentId = 'tab:9/pane:10';
  const zellij = {
    sendMessage: async () => ({ request_id: 'unknown-clock-request', target_signature: 'tab:9/pane:10', target: { tab_id: 9, pane_id: 10 }, delivery_state: 'submitted', transport_state: 'submitted' }),
    listPanes: () => [{ agentId, tabId: 9, id: 10 }]
  };
  const task = await createTask({ zellij, agentId, enabledAgents: [agentId], text: 'unknown event time', projectRoot: project });
  fs.writeFileSync(task.result_path, JSON.stringify({ result_contract_version: 2, task_id: task.task_id, state: 'completed', summary: 'no event clock claim', artifacts: [] }));
  const status = getTask(task.task_id, project, [], null, { allowUnavailable: true });
  assert.equal(status.state, 'completed');
  assert.equal(status.result.timestamp_observation.event_time_status, 'unknown');
  assert.equal(status.result.timestamp_observation.event_time, null);
  assert.ok(status.server_submitted_at);
  fs.rmSync(project, { recursive: true, force: true });
});

test('disabled target does not erase completed lifecycle state', async () => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-clock-disabled-'));
  const agentId = 'tab:11/pane:12';
  const zellij = {
    available: true,
    sendMessage: async () => ({ request_id: 'disabled-clock-request', target_signature: 'tab:11/pane:12', target: { tab_id: 11, pane_id: 12 }, delivery_state: 'submitted', transport_state: 'submitted' }),
    listPanes: () => [{ agentId, tabId: 11, id: 12 }],
    snapshot: () => ({ available: true, panes: [{ agentId, label: 'disabled target', enabled: false }] })
  };
  const task = await createTask({ zellij, agentId, enabledAgents: [agentId], text: 'disabled target', projectRoot: project });
  fs.writeFileSync(task.result_path, JSON.stringify({ task_id: task.task_id, state: 'completed', summary: 'done', artifacts: [] }));
  const state = { projectRoot: project, enabledAgents: [], disabledTools: [], skipJail: false, readOnly: false, disableShell: true };
  const tools = createTools(state, () => {}, zellij);
  const status = JSON.parse(await tools.find(tool => tool.name === 'agent_task_status').run({ task_id: task.task_id }));
  assert.equal(status.state, 'completed');
  assert.equal(status.agent_state, 'completed');
  fs.rmSync(project, { recursive: true, force: true });
});
