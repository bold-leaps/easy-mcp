'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const core = require('../integrations/browser/src/core');

function response(body, status = 200) {
  return { ok: status >= 200 && status < 300, status, async json() { return body; } };
}

test('browser worker client validates scoped assignments and keeps worker transport separate', async () => {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    if (url.endsWith('/inbox')) return response({ protocol_version: 1, assignments: [{ protocol_version: 1, kind: 'task_assignment', assignment_id: 'assignment-1', task_id: 'task-1', attempt_id: 'attempt-1', worker_id: 'worker-1', scope: { server_id: 'server-1', workspace_id: 'workspace-1', project_root: '/workspace' }, target: { binding_id: 'binding-1', conversation_key: 'normal:https://chatgpt.com:conversation:abc' }, role_intent: 'worker', revision: 1, state: 'queued', payload: { instruction_ref: 'task-1' } }] });
    return response({ assignment_id: 'assignment-1', revision: 2, state: url.endsWith('/ack') ? 'acknowledged' : 'completed', result: url.endsWith('/ack') ? null : { outcome: 'completed', summary: 'done' } });
  };
  const assignments = await core.fetchWorkerInbox({ origin: 'https://mcp.example', token: 'worker-secret', serverId: 'server-1', workspaceId: 'workspace-1', workerId: 'worker-1', fetchImpl });
  assert.equal(assignments[0].role_intent, 'worker');
  assert.equal(assignments[0].scope.workspace_id, 'workspace-1');
  const target = { binding_id: 'binding-1', conversation_key: 'normal:https://chatgpt.com:conversation:abc' };
  await core.updateWorkerAssignment({ origin: 'https://mcp.example', token: 'worker-secret', serverId: 'server-1', workspaceId: 'workspace-1', workerId: 'worker-1', assignmentId: 'assignment-1', attemptId: 'attempt-1', target, revision: 1, kind: 'ack', fetchImpl });
  await core.updateWorkerAssignment({ origin: 'https://mcp.example', token: 'worker-secret', serverId: 'server-1', workspaceId: 'workspace-1', workerId: 'worker-1', assignmentId: 'assignment-1', attemptId: 'attempt-1', target, revision: 2, kind: 'result', outcome: 'completed', summary: 'done', fetchImpl });
  assert.equal(calls[1].options.headers.Authorization, 'Bearer worker-secret');
  assert.equal(JSON.parse(calls[2].options.body).outcome, 'completed');
  await assert.rejects(() => core.fetchWorkerInbox({ origin: 'https://mcp.example', token: 'worker-secret', serverId: 'server-2', workspaceId: 'workspace-1', workerId: 'worker-1', fetchImpl }), /schema rejected/);
});

test('browser worker client rejects role escalation and unsafe origins', () => {
  assert.equal(core.validateWorkerAssignment({ protocol_version: 1, kind: 'task_assignment', assignment_id: 'a', task_id: 't', worker_id: 'w', scope: { server_id: 's', workspace_id: 'x', project_root: '/p' }, role_intent: 'supervisor', revision: 1, state: 'queued', payload: {} }), null);
  assert.equal(core.allowedWorkerOrigin('https://mcp.example/path'), null);
});
