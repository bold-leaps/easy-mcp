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
    const principal = h.inbox.authenticate(connection.worker_token, state, { projectRoot: '/tmp/project', workspaceId: 'workspace-a' });
    const target = { binding_id: 'binding-a', conversation_key: 'normal:https://chatgpt.com:conversation:abc' };
    const assignment = h.inbox.publish({ state, projectRoot: '/tmp/project', workspaceId: 'workspace-a', workerId: 'worker-a', taskId: 'task-a', attemptId: 'attempt-a', target, payload: { instruction_ref: 'task/a' } });
    assert.equal(h.inbox.inbox({ principal })[0].assignment_id, assignment.assignment_id);
    const ack = h.inbox.update({ principal, assignmentId: assignment.assignment_id, attemptId: 'attempt-a', target, revision: 1, kind: 'ack' });
    assert.equal(ack.state, 'acknowledged');
    assert.throws(() => h.inbox.update({ principal, assignmentId: assignment.assignment_id, attemptId: 'attempt-a', target, revision: 1, kind: 'result', outcome: 'completed' }), /revision/);
    assert.equal(h.inbox.update({ principal, assignmentId: assignment.assignment_id, attemptId: 'attempt-a', target, revision: ack.revision, kind: 'result', outcome: 'completed', summary: 'done' }).state, 'completed');
  } finally { h.cleanup(); }
});
test('worker inbox is default-off and rejects cross-scope or malformed writes', () => {
  const h = load();
  try {
    assert.throws(() => h.inbox.provision({ state: { ...state, browserWorkerBridgeEnabled: false }, projectRoot: '/tmp/project', workspaceId: 'workspace-a', workerId: 'w' }), /unavailable/);
    const connection = h.inbox.provision({ state, projectRoot: '/tmp/project', workspaceId: 'workspace-a', workerId: 'worker-a' });
    const principal = h.inbox.authenticate(connection.worker_token, state, { projectRoot: '/tmp/project', workspaceId: 'workspace-a' });
    assert.throws(() => h.inbox.publish({ state, projectRoot: '/tmp/project', workspaceId: 'workspace-a', workerId: 'worker-a', taskId: 't', target: { binding_id: 'b', conversation_key: 'c' }, payload: { huge: 'x'.repeat(17000) } }), /payload/);
    assert.deepEqual(h.inbox.inbox({ principal: { ...principal, scope: { ...principal.scope, workspace_id: 'workspace-b' } } }), []);
  } finally { h.cleanup(); }
});

test('worker wakeups retain typed references and report replay gaps after bounded eviction', () => {
  const h = load();
  try {
    const connection = h.inbox.provision({ state, projectRoot: '/tmp/project', workspaceId: 'workspace-a', workerId: 'worker-a' }); const principal = h.inbox.authenticate(connection.worker_token, state, { projectRoot: '/tmp/project', workspaceId: 'workspace-a' });
    for (let index = 0; index < h.inbox.MAX_WAKEUPS + 2; index += 1) {
      const target = { binding_id: `binding-${index}`, conversation_key: `normal:https://chatgpt.com:conversation:${index}` }; const base = { state, projectRoot: '/tmp/project', workspaceId: 'workspace-a', workerId: 'worker-a', taskId: `task-${index}`, attemptId: `attempt-${index}`, assignmentId: `assignment-${index}`, target, payload: { instruction_ref: `task/${index}` } }; const assignment = h.inbox.publish(base); const ack = h.inbox.update({ principal, assignmentId: assignment.assignment_id, attemptId: base.attemptId, target, revision: 1, kind: 'ack' }); h.inbox.update({ principal, assignmentId: assignment.assignment_id, attemptId: base.attemptId, target, revision: ack.revision, kind: 'result', outcome: 'completed', result: { checkpoint: `c-${index}` } });
    }
    const feed = h.inbox.wakeups({ state, projectRoot: '/tmp/project', workspaceId: 'workspace-a', afterCursor: 0 }); assert.equal(feed.replay_gap, true); assert.equal(feed.events[0].payload.result_ref.task_id, 'task-2'); assert.equal(Object.prototype.hasOwnProperty.call(feed.events[0].payload, 'result'), false);
  } finally { h.cleanup(); }
});
