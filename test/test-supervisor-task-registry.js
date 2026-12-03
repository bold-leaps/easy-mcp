'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const storage = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-supervisor-task-registry-'));
process.env.EASY_MCP_AGENT_STORAGE_DIR = storage;
const { createTask, verifyTask } = require('../lib/agent-tasks');
const { SupervisorTaskRegistryAdapter } = require('../lib/supervisor-task-registry');

test.after(() => fs.rmSync(storage, { recursive: true, force: true }));

test('task registry adapter projects only provenance-bound terminal result and independent review', async () => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-registry-project-')); const agentId = 'tab:1/pane:1';
  const scope = { installation_id: 'install-1', workspace_id: project, supervisor_scope: 'supervisor-1' };
  const zellij = { listPanes: () => [{ agentId, tabId: 1, id: 1 }], sendMessage: async () => ({ request_id: 'request-1', target_signature: agentId, delivery_state: 'submitted', transport_state: 'submitted' }) };
  try {
    const task = await createTask({ zellij, agentId, enabledAgents: [agentId], text: 'fixture', projectRoot: project, correlationKey: 'attempt-fixture' });
    fs.writeFileSync(task.result_path, JSON.stringify({ result_contract_version: 2, task_id: task.task_id, state: 'completed', summary: 'done', artifacts: [] }));
    verifyTask(task.task_id, project, [agentId], zellij, { outcome: 'verified', evidence: 'independent fixture review', scope: 'acceptance-v1', criteria_revision: 1 });
    const adapter = new SupervisorTaskRegistryAdapter({ projectRoot: project, enabledAgents: [agentId], zellij });
    const observed = adapter.read(task.task_id, { scope, work_item_id: 'work-1', attempt_id: task.correlation_key, criteria_revision: 1, acceptance_scope: 'acceptance-v1' });
    assert.equal(observed.result.state, 'completed'); assert.equal(observed.result.task_id, task.task_id); assert.equal(observed.result.attempt_id, task.correlation_key); assert.match(observed.result.digest, /^[0-9a-f]{64}$/); assert.equal(observed.review.outcome, 'accepted'); assert.equal(observed.review.result_digest, observed.result.digest); assert.equal(observed.review.scope.installation_id, scope.installation_id);
    assert.equal(adapter.read(task.task_id, { scope, work_item_id: 'work-1', attempt_id: 'wrong-attempt', criteria_revision: 1, acceptance_scope: 'acceptance-v1' }).result, null);
    assert.equal(adapter.read(task.task_id, { scope, work_item_id: 'work-1', attempt_id: task.correlation_key, criteria_revision: 1, acceptance_scope: 'wrong-scope' }).review, null);
    assert.equal(adapter.read(task.task_id, { scope, work_item_id: 'work-1', attempt_id: task.correlation_key, criteria_revision: 1, acceptance_scope: 'acceptance-v1', target_binding: { agent_id: 'tab:9/pane:9', session_id: 'session', agent_instance_id: 'wrong-instance' } }).result, null);
    const strict = adapter.read(task.task_id, { scope, work_item_id: 'work-1', attempt_id: task.correlation_key, criteria_revision: 1, acceptance_scope: 'acceptance-v1', objective: 'fixture', strict_review_binding: true });
    assert.equal(strict.result.state, 'completed'); assert.equal(strict.review.criteria_revision, 1);
    assert.equal(adapter.read(task.task_id, { scope, work_item_id: 'work-1', attempt_id: task.correlation_key, criteria_revision: 2, acceptance_scope: 'acceptance-v1', objective: 'fixture', strict_review_binding: true }).review, null);
    assert.equal(adapter.read(task.task_id, { scope, work_item_id: 'work-1', attempt_id: task.correlation_key, criteria_revision: 1, acceptance_scope: 'acceptance-v1', objective: 'different objective', strict_review_binding: true }).result, null);
  } finally { fs.rmSync(project, { recursive: true, force: true }); }
});
