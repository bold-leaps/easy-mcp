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

test('worker review digest is canonical and legacy review records cannot authorize continuation', () => {
  const h = load();
  try {
    const connection = h.inbox.provision({ state, projectRoot: '/tmp/project', workspaceId: 'workspace-a', workerId: 'worker-a' }); const principal = h.inbox.authenticate(connection.worker_token, state, { projectRoot: '/tmp/project', workspaceId: 'workspace-a' }); const target = { binding_id: 'binding-review', conversation_key: 'normal:https://chatgpt.com:conversation:review' };
    const assignment = h.inbox.publish({ state, projectRoot: '/tmp/project', workspaceId: 'workspace-a', workerId: 'worker-a', taskId: 'task-review', attemptId: 'attempt-review', assignmentId: 'assignment-review', target, payload: { instruction_ref: 'review' } }); const ack = h.inbox.update({ principal, state, projectRoot: '/tmp/project', workspaceId: 'workspace-a', token: connection.worker_token, assignmentId: assignment.assignment_id, attemptId: assignment.attempt_id, target, revision: 1, kind: 'ack' }); h.inbox.update({ principal, state, projectRoot: '/tmp/project', workspaceId: 'workspace-a', token: connection.worker_token, assignmentId: assignment.assignment_id, attemptId: assignment.attempt_id, target, revision: ack.revision, kind: 'result', outcome: 'completed', result: { checkpoint: 'review' } });
    const reviewed = h.inbox.review({ state, projectRoot: '/tmp/project', workspaceId: 'workspace-a', assignmentId: assignment.assignment_id, attemptId: assignment.attempt_id, target, outcome: 'verified', evidence: 'independent fixture review' }); assert.equal(reviewed.review.outcome, 'verified');
    const file = path.join(h.inbox.ROOT, 'inbox.json'); const stored = JSON.parse(fs.readFileSync(file, 'utf8')); stored.items[0].review.result_digest = 'legacy-object-string-digest'; fs.writeFileSync(file, JSON.stringify(stored));
    assert.throws(() => h.inbox.continueAssignment({ state, projectRoot: '/tmp/project', workspaceId: 'workspace-a', parentAssignmentId: assignment.assignment_id, parentAttemptId: assignment.attempt_id, parentTarget: target, taskId: 'task-review-next', attemptId: 'attempt-review-next', payload: { instruction_ref: 'next' } }), /not_authorized|legacy_or_invalid/);
  } finally { h.cleanup(); }
});

test('continuation is single-use and concurrent retries cannot create duplicate child attempts', async () => {
  const h = load();
  try {
    const connection = h.inbox.provision({ state, projectRoot: '/tmp/project', workspaceId: 'workspace-a', workerId: 'worker-a' }); const principal = h.inbox.authenticate(connection.worker_token, state, { projectRoot: '/tmp/project', workspaceId: 'workspace-a' }); const target = { binding_id: 'binding-child', conversation_key: 'normal:https://chatgpt.com:conversation:child' };
    const assignment = h.inbox.publish({ state, projectRoot: '/tmp/project', workspaceId: 'workspace-a', workerId: 'worker-a', taskId: 'task-child', attemptId: 'attempt-child', assignmentId: 'assignment-child', target, payload: { instruction_ref: 'child' } }); const ack = h.inbox.update({ principal, state, projectRoot: '/tmp/project', workspaceId: 'workspace-a', token: connection.worker_token, assignmentId: assignment.assignment_id, attemptId: assignment.attempt_id, target, revision: 1, kind: 'ack' }); h.inbox.update({ principal, state, projectRoot: '/tmp/project', workspaceId: 'workspace-a', token: connection.worker_token, assignmentId: assignment.assignment_id, attemptId: assignment.attempt_id, target, revision: ack.revision, kind: 'result', outcome: 'completed', result: { checkpoint: 'child' } }); h.inbox.review({ state, projectRoot: '/tmp/project', workspaceId: 'workspace-a', assignmentId: assignment.assignment_id, attemptId: assignment.attempt_id, target, outcome: 'verified', evidence: 'independent fixture review' });
    const attempts = await Promise.allSettled(['1', '2'].map(suffix => Promise.resolve().then(() => h.inbox.continueAssignment({ state, projectRoot: '/tmp/project', workspaceId: 'workspace-a', parentAssignmentId: assignment.assignment_id, parentAttemptId: assignment.attempt_id, parentTarget: target, taskId: `task-child-next-${suffix}`, attemptId: `attempt-child-next-${suffix}`, assignmentId: `assignment-child-next-${suffix}`, payload: { instruction_ref: `next-${suffix}` } }))));
    assert.equal(attempts.filter(item => item.status === 'fulfilled').length, 1); assert.equal(attempts.filter(item => item.status === 'rejected').length, 1); assert.match(attempts.find(item => item.status === 'rejected').reason.message, /continuation_exists|attempt_exists/);
  } finally { h.cleanup(); }
});
