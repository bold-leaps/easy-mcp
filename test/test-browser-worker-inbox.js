'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

function load() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-worker-inbox-'));
  const old = process.env.EASY_MCP_AGENT_STORAGE_DIR; process.env.EASY_MCP_AGENT_STORAGE_DIR = dir;
  delete require.cache[require.resolve('../lib/persistent-store')]; delete require.cache[require.resolve('../lib/browser-worker-inbox')];
  const inbox = require('../lib/browser-worker-inbox');
  return { dir, inbox, cleanup() { if (old === undefined) delete process.env.EASY_MCP_AGENT_STORAGE_DIR; else process.env.EASY_MCP_AGENT_STORAGE_DIR = old; fs.rmSync(dir, { recursive: true, force: true }); } };
}
const state = { browserWorkerBridgeEnabled: true, browserServerId: 'server-a' };
test('worker inbox is separately authenticated, scoped, revisioned and durable', () => {
  const h = load();
  try {
    const connection = h.inbox.provision({ state, projectRoot: '/tmp/project', workspaceId: 'workspace-a', workerId: 'worker-a' });
    const principal = h.inbox.authenticate(connection.worker_token, state);
    const assignment = h.inbox.publish({ state, projectRoot: '/tmp/project', workspaceId: 'workspace-a', workerId: 'worker-a', taskId: 'task-a', target: { binding_id: 'binding-a', conversation_key: 'normal:https://chatgpt.com:conversation:abc' }, payload: { instruction_ref: 'task/a' } });
    assert.equal(h.inbox.inbox({ principal })[0].assignment_id, assignment.assignment_id);
    const ack = h.inbox.update({ principal, assignmentId: assignment.assignment_id, revision: 1, kind: 'ack' });
    assert.equal(ack.state, 'acknowledged');
    assert.throws(() => h.inbox.update({ principal, assignmentId: assignment.assignment_id, revision: 1, kind: 'result', outcome: 'completed' }), /revision/);
    assert.equal(h.inbox.update({ principal, assignmentId: assignment.assignment_id, revision: ack.revision, kind: 'result', outcome: 'completed', summary: 'done' }).state, 'completed');
  } finally { h.cleanup(); }
});
test('worker inbox is default-off and rejects cross-scope or malformed writes', () => {
  const h = load();
  try {
    assert.throws(() => h.inbox.provision({ state: { ...state, browserWorkerBridgeEnabled: false }, projectRoot: '/tmp/project', workspaceId: 'workspace-a', workerId: 'w' }), /unavailable/);
    const connection = h.inbox.provision({ state, projectRoot: '/tmp/project', workspaceId: 'workspace-a', workerId: 'worker-a' });
    const principal = h.inbox.authenticate(connection.worker_token, state);
    assert.throws(() => h.inbox.publish({ state, projectRoot: '/tmp/project', workspaceId: 'workspace-a', workerId: 'worker-a', taskId: 't', target: { binding_id: 'b', conversation_key: 'c' }, payload: { huge: 'x'.repeat(17000) } }), /payload/);
    assert.deepEqual(h.inbox.inbox({ principal: { ...principal, scope: { ...principal.scope, workspace_id: 'workspace-b' } } }), []);
  } finally { h.cleanup(); }
});
