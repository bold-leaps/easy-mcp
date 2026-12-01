'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { AuthorityError, createAuthority, reconcile } = require('../lib/task-terminal-authority');

const target = { principal_id: 'principal-1', agent_instance_id: 'instance-1', session_id: 'session-1', session_generation: 2, agent_id: 'tab:1/pane:1' };
const taskScope = { installation_id: 'install-1', workspace_id: 'workspace-1', supervisor_scope: 'supervisor-1' };
const errorCode = (fn, code) => assert.throws(fn, error => error instanceof AuthorityError && error.code === code);

test('offline authority requires exact principal, instance, session, and generation', () => {
  const first = createAuthority({ task_id: 'task-1', scope: taskScope, binding: target });
  const report = { task_id: 'task-1', scope: taskScope, expected_revision: 0, state: 'running' };
  errorCode(() => reconcile(first, { ...report, binding: { ...target, session_generation: 1 } }), 'STALE_BINDING');
  errorCode(() => reconcile(first, { ...report, binding: { ...target, session_id: 'new-session' } }), 'STALE_BINDING');
  const running = reconcile(first, { ...report, binding: target }).state;
  assert.equal(running.state, 'running');
});

test('terminal authority accepts one durable result and makes replay immutable', () => {
  const first = createAuthority({ task_id: 'task-2', scope: taskScope, binding: target });
  const report = { task_id: 'task-2', scope: taskScope, expected_revision: 0, binding: target, state: 'completed', result: { state: 'completed', summary: 'fixture complete' }, observed_at: 'fixture-time' };
  const completed = reconcile(first, report).state;
  const replay = reconcile(completed, { ...report, expected_revision: 1 });
  assert.equal(replay.idempotent, true);
  errorCode(() => reconcile(completed, { ...report, expected_revision: 1, state: 'failed', result: { state: 'failed' } }), 'RESULT_CONFLICT');
});

test('stale revision and malformed terminal evidence are refused', () => {
  const first = createAuthority({ task_id: 'task-3', scope: taskScope, binding: target });
  errorCode(() => reconcile(first, { task_id: 'task-3', scope: taskScope, expected_revision: 1, binding: target, state: 'running' }), 'REVISION_CONFLICT');
  errorCode(() => reconcile(first, { task_id: 'task-3', scope: taskScope, expected_revision: 0, binding: target, state: 'completed', result: { state: 'running' } }), 'INVALID_RESULT');
});

test('authority rejects scope mismatch, backward lifecycle, and corrupt loaded state', () => {
  const first = createAuthority({ task_id: 'task-4', scope: taskScope, binding: target });
  const running = reconcile(first, { task_id: 'task-4', scope: taskScope, expected_revision: 0, binding: target, state: 'running' }).state;
  errorCode(() => reconcile(running, { task_id: 'task-4', scope: taskScope, expected_revision: 1, binding: target, state: 'submitted' }), 'NON_MONOTONIC');
  errorCode(() => reconcile(running, { task_id: 'task-4', scope: { ...taskScope, workspace_id: 'other' }, expected_revision: 1, binding: target, state: 'completed', result: { state: 'completed' } }), 'TASK_SCOPE_MISMATCH');
  const corrupt = { ...running, revision: -1 };
  errorCode(() => reconcile(corrupt, { task_id: 'task-4', scope: taskScope, expected_revision: 1, binding: target, state: 'running' }), 'INVALID_STATE');
  const mismatched = { ...running, state: 'completed', result: { state: 'failed' } };
  errorCode(() => reconcile(mismatched, { task_id: 'task-4', scope: taskScope, expected_revision: 1, binding: target, state: 'completed', result: { state: 'completed' } }), 'INVALID_STATE');
});
