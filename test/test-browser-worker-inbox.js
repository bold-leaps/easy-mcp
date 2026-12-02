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
    const auth = { state, projectRoot: '/tmp/project', workspaceId: 'workspace-a', token: connection.worker_token };
    const ack = h.inbox.update({ ...auth, principal, assignmentId: assignment.assignment_id, attemptId: 'attempt-a', target, revision: 1, kind: 'ack' });
    assert.equal(ack.state, 'acknowledged');
    assert.throws(() => h.inbox.update({ ...auth, principal, assignmentId: assignment.assignment_id, attemptId: 'attempt-a', target, revision: 1, kind: 'result', outcome: 'completed' }), /revision/);
    assert.equal(h.inbox.update({ ...auth, principal, assignmentId: assignment.assignment_id, attemptId: 'attempt-a', target, revision: ack.revision, kind: 'result', outcome: 'completed', summary: 'done' }).state, 'completed');
    assert.throws(() => h.inbox.update({ principal, assignmentId: assignment.assignment_id, attemptId: 'attempt-a', target, revision: 2, kind: 'result', outcome: 'completed' }), /fresh_auth/);
  } finally { h.cleanup(); }
});

test('worker mutation binds ownership to the freshly authenticated credential', () => {
  const h = load();
  try {
    const workerA = h.inbox.provision({ state, projectRoot: '/tmp/project', workspaceId: 'workspace-a', workerId: 'worker-a' });
    const workerB = h.inbox.provision({ state, projectRoot: '/tmp/project', workspaceId: 'workspace-a', workerId: 'worker-b' });
    const principalA = h.inbox.authenticate(workerA.worker_token, state, { projectRoot: '/tmp/project', workspaceId: 'workspace-a' });
    const target = { binding_id: 'fresh-binding', conversation_key: 'normal:https://chatgpt.com:conversation:fresh' };
    const assignment = h.inbox.publish({ state, projectRoot: '/tmp/project', workspaceId: 'workspace-a', workerId: 'worker-a', taskId: 'fresh-task', attemptId: 'fresh-attempt', assignmentId: 'fresh-assignment', target, payload: { instruction_ref: 'fresh' } });
    assert.throws(() => h.inbox.update({ principal: principalA, state, projectRoot: '/tmp/project', workspaceId: 'workspace-a', token: workerB.worker_token, assignmentId: assignment.assignment_id, revision: 1, kind: 'ack', attemptId: assignment.attempt_id, target }), /assignment_not_found/);
    h.inbox.revoke({ state, projectRoot: '/tmp/project', workspaceId: 'workspace-a', workerId: 'worker-a' });
    assert.throws(() => h.inbox.update({ principal: principalA, state, projectRoot: '/tmp/project', workspaceId: 'workspace-a', token: workerA.worker_token, assignmentId: assignment.assignment_id, revision: 1, kind: 'ack', attemptId: assignment.attempt_id, target }), /unauthorized/);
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
      const target = { binding_id: `binding-${index}`, conversation_key: `normal:https://chatgpt.com:conversation:${index}` }; const base = { state, projectRoot: '/tmp/project', workspaceId: 'workspace-a', workerId: 'worker-a', taskId: `task-${index}`, attemptId: `attempt-${index}`, assignmentId: `assignment-${index}`, target, payload: { instruction_ref: `task/${index}` } }; const assignment = h.inbox.publish(base); const auth = { state, projectRoot: '/tmp/project', workspaceId: 'workspace-a', token: connection.worker_token }; const ack = h.inbox.update({ ...auth, principal, assignmentId: assignment.assignment_id, attemptId: base.attemptId, target, revision: 1, kind: 'ack' }); h.inbox.update({ ...auth, principal, assignmentId: assignment.assignment_id, attemptId: base.attemptId, target, revision: ack.revision, kind: 'result', outcome: 'completed', result: { checkpoint: `c-${index}` } });
    }
    const feed = h.inbox.wakeups({ state, projectRoot: '/tmp/project', workspaceId: 'workspace-a', afterCursor: 0 }); assert.equal(feed.replay_gap, true); assert.equal(feed.events[0].payload.result_ref.task_id, 'task-2'); assert.equal(Object.prototype.hasOwnProperty.call(feed.events[0].payload, 'result'), false);
  } finally { h.cleanup(); }
});

test('worker wakeup high water is durable per scope across interleaving, empty retention, restart, and ahead cursors', () => {
  const h = load();
  try {
    const projectRoot = '/tmp/project';
    const a = h.inbox.provision({ state, projectRoot, workspaceId: 'workspace-a', workerId: 'worker-a' });
    const b = h.inbox.provision({ state, projectRoot, workspaceId: 'workspace-b', workerId: 'worker-b' });
    const finish = (connection, workspaceId, suffix) => {
      const principal = h.inbox.authenticate(connection.worker_token, state, { projectRoot, workspaceId });
      const target = { binding_id: `binding-${workspaceId}-${suffix}`, conversation_key: `normal:https://chatgpt.com:conversation:${workspaceId}-${suffix}` };
      const assignment = h.inbox.publish({ state, projectRoot, workspaceId, workerId: connection.worker_id, taskId: `task-${workspaceId}-${suffix}`, attemptId: `attempt-${workspaceId}-${suffix}`, assignmentId: `assignment-${workspaceId}-${suffix}`, target, payload: { instruction_ref: suffix } });
      const auth = { state, projectRoot, workspaceId, token: connection.worker_token, principal };
      const ack = h.inbox.update({ ...auth, assignmentId: assignment.assignment_id, attemptId: assignment.attempt_id, target, revision: 1, kind: 'ack' });
      return h.inbox.update({ ...auth, assignmentId: assignment.assignment_id, attemptId: assignment.attempt_id, target, revision: ack.revision, kind: 'result', outcome: 'completed', result: { suffix } });
    };
    finish(a, 'workspace-a', '1'); finish(b, 'workspace-b', '1'); finish(a, 'workspace-a', '2'); finish(b, 'workspace-b', '2'); finish(a, 'workspace-a', '3');
    assert.equal(h.inbox.wakeups({ state, projectRoot, workspaceId: 'workspace-a', afterCursor: 0 }).latest_cursor, 3);
    assert.equal(h.inbox.wakeups({ state, projectRoot, workspaceId: 'workspace-b', afterCursor: 0 }).latest_cursor, 2);
    const file = path.join(h.inbox.ROOT, 'inbox.json'); const stored = JSON.parse(fs.readFileSync(file, 'utf8')); const aKey = Object.keys(stored.wakeup_high_water).find(key => stored.wakeup_high_water[key] === 3); stored.wakeup_high_water[aKey] = 1; fs.writeFileSync(file, JSON.stringify(stored));
    assert.equal(h.inbox.wakeups({ state, projectRoot, workspaceId: 'workspace-a', afterCursor: 0 }).counter_invalid, true);
    assert.throws(() => h.inbox.provision({ state, projectRoot, workspaceId: 'workspace-a', workerId: 'worker-a-retry' }), /counter_invalid/);
    stored.wakeup_high_water[aKey] = 3;
    const originalWakeups = stored.wakeups; const aEvents = originalWakeups.filter(event => event.scope.workspace_id === 'workspace-a').reverse(); stored.wakeups = [...originalWakeups.filter(event => event.scope.workspace_id !== 'workspace-a'), ...aEvents]; fs.writeFileSync(file, JSON.stringify(stored));
    assert.equal(h.inbox.wakeups({ state, projectRoot, workspaceId: 'workspace-a', afterCursor: 0 }).counter_invalid, true);
    stored.wakeups = []; fs.writeFileSync(file, JSON.stringify(stored));
    const empty = h.inbox.wakeups({ state, projectRoot, workspaceId: 'workspace-a', afterCursor: 0 }); assert.equal(empty.events.length, 0); assert.equal(empty.latest_cursor, 3); assert.equal(empty.next_cursor, 3); assert.equal(empty.replay_gap, true);
    const ahead = h.inbox.wakeups({ state, projectRoot, workspaceId: 'workspace-a', afterCursor: 99 }); assert.equal(ahead.cursor_ahead, true); assert.equal(ahead.next_cursor, 3);
    delete require.cache[require.resolve('../lib/persistent-store')]; delete require.cache[require.resolve('../lib/browser-worker-inbox')]; const restarted = require('../lib/browser-worker-inbox');
    const afterRestart = restarted.wakeups({ state, projectRoot, workspaceId: 'workspace-a', afterCursor: 0 }); assert.equal(afterRestart.latest_cursor, 3); assert.equal(afterRestart.next_cursor, 3);
  } finally { h.cleanup(); }
});

test('legacy empty wakeup retention refuses ambiguous migration instead of resetting a known scope', () => {
  const h = load();
  try {
    const connection = h.inbox.provision({ state, projectRoot: '/tmp/project', workspaceId: 'workspace-a', workerId: 'worker-a' });
    const target = { binding_id: 'migration-binding', conversation_key: 'normal:https://chatgpt.com:conversation:migration' };
    const assignment = h.inbox.publish({ state, projectRoot: '/tmp/project', workspaceId: 'workspace-a', workerId: 'worker-a', taskId: 'migration-task', attemptId: 'migration-attempt', assignmentId: 'migration-assignment', target, payload: { instruction_ref: 'migration' } });
    const file = path.join(h.inbox.ROOT, 'inbox.json'); const stored = JSON.parse(fs.readFileSync(file, 'utf8')); delete stored.wakeup_high_water; stored.wakeups = []; fs.writeFileSync(file, JSON.stringify(stored));
    const feed = h.inbox.wakeups({ state, projectRoot: '/tmp/project', workspaceId: 'workspace-a', afterCursor: 0 }); assert.equal(feed.migration_required, true); assert.equal(feed.replay_gap, true);
    assert.throws(() => h.inbox.update({ principal: h.inbox.authenticate(connection.worker_token, state, { projectRoot: '/tmp/project', workspaceId: 'workspace-a' }), state, projectRoot: '/tmp/project', workspaceId: 'workspace-a', token: connection.worker_token, assignmentId: assignment.assignment_id, revision: 1, kind: 'ack', attemptId: assignment.attempt_id, target }), /migration_required/);
  } finally { h.cleanup(); }
});

test('revoked legacy scopes and malformed or exhausted counters fail closed', () => {
  const h = load();
  try {
    const connection = h.inbox.provision({ state, projectRoot: '/tmp/project', workspaceId: 'workspace-a', workerId: 'worker-a' });
    h.inbox.revoke({ state, projectRoot: '/tmp/project', workspaceId: 'workspace-a', workerId: 'worker-a' });
    const file = path.join(h.inbox.ROOT, 'inbox.json'); const stored = JSON.parse(fs.readFileSync(file, 'utf8')); delete stored.wakeup_high_water; stored.wakeups = []; fs.writeFileSync(file, JSON.stringify(stored));
    assert.equal(h.inbox.wakeups({ state, projectRoot: '/tmp/project', workspaceId: 'workspace-a', afterCursor: 0 }).migration_required, true);
    const fresh = h.inbox.provision({ state, projectRoot: '/tmp/project', workspaceId: 'workspace-b', workerId: 'worker-b' });
    const storedMalformed = JSON.parse(fs.readFileSync(file, 'utf8')); const key = Object.keys(storedMalformed.wakeup_high_water)[0]; storedMalformed.wakeup_high_water[key] = -1; fs.writeFileSync(file, JSON.stringify(storedMalformed));
    assert.equal(h.inbox.wakeups({ state, projectRoot: '/tmp/project', workspaceId: 'workspace-b', afterCursor: 0 }).counter_invalid, true);
    assert.throws(() => h.inbox.wakeups({ state, projectRoot: '/tmp/project', workspaceId: 'workspace-b', afterCursor: '01' }), /cursor_invalid/);
    const storedFull = JSON.parse(fs.readFileSync(file, 'utf8')); storedFull.wakeup_high_water[key] = Number.MAX_SAFE_INTEGER; fs.writeFileSync(file, JSON.stringify(storedFull));
    const principal = h.inbox.authenticate(fresh.worker_token, state, { projectRoot: '/tmp/project', workspaceId: 'workspace-b' }); const target = { binding_id: 'overflow', conversation_key: 'normal:https://chatgpt.com:conversation:overflow' }; const assignment = h.inbox.publish({ state, projectRoot: '/tmp/project', workspaceId: 'workspace-b', workerId: 'worker-b', taskId: 'overflow-task', attemptId: 'overflow-attempt', assignmentId: 'overflow-assignment', target, payload: { instruction_ref: 'overflow' } });
    const ack = h.inbox.update({ principal, state, projectRoot: '/tmp/project', workspaceId: 'workspace-b', token: fresh.worker_token, assignmentId: assignment.assignment_id, revision: 1, kind: 'ack', attemptId: assignment.attempt_id, target });
    assert.throws(() => h.inbox.update({ principal, state, projectRoot: '/tmp/project', workspaceId: 'workspace-b', token: fresh.worker_token, assignmentId: assignment.assignment_id, revision: ack.revision, kind: 'result', outcome: 'completed', attemptId: assignment.attempt_id, target }), /counter_invalid|cursor_exhausted/);
    const capped = JSON.parse(fs.readFileSync(file, 'utf8')); capped.wakeup_high_water = Object.fromEntries(Array.from({ length: 256 }, (_, index) => [`scope-${index}`, 0])); fs.writeFileSync(file, JSON.stringify(capped));
    assert.throws(() => h.inbox.provision({ state, projectRoot: '/tmp/project', workspaceId: 'workspace-c', workerId: 'worker-c' }), /scope_capacity/);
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
