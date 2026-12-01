'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { TaskAuthorityStore } = require('../lib/task-authority-store');
const { AuthorityError } = require('../lib/task-terminal-authority');

const scope = { installation_id: 'install-1', workspace_id: 'workspace-1', supervisor_scope: 'supervisor-1' };
const binding = { principal_id: 'principal-1', agent_instance_id: 'instance-1', session_id: 'session-1', session_generation: 1, agent_id: 'tab:1/pane:1' };
const code = (fn, expected) => assert.throws(fn, error => error instanceof AuthorityError && error.code === expected);

test('durable authority persists exact scope and recovers after a fresh store instance', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-authority-store-')); const file = path.join(root, 'authority.json');
  try {
    const first = new TaskAuthorityStore({ scope, file });
    const created = first.create({ task_id: 'task-1', binding });
    const completed = first.reconcile('task-1', { task_id: 'task-1', scope, expected_revision: 0, binding, state: 'completed', result: { state: 'completed', summary: 'persisted' } });
    const restarted = new TaskAuthorityStore({ scope, file });
    assert.equal(restarted.read('task-1').result.summary, 'persisted');
    assert.equal(created.state.task_id, completed.state.task_id);
    code(() => restarted.reconcile('task-1', { task_id: 'task-1', scope, expected_revision: 0, binding, state: 'completed', result: { state: 'completed' } }), 'REVISION_CONFLICT');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('missing state is not silently recreated and cross-scope access is refused', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-authority-missing-')); const file = path.join(root, 'authority.json');
  try {
    const store = new TaskAuthorityStore({ scope, file });
    code(() => store.read('missing'), 'NOT_FOUND');
    code(() => store.reconcile('missing', {}), 'NOT_FOUND');
    store.create({ task_id: 'task-1', binding });
    const other = new TaskAuthorityStore({ scope: { ...scope, workspace_id: 'other' }, file });
    code(() => other.create({ task_id: 'task-1', binding }), 'TASK_SCOPE_MISMATCH');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
