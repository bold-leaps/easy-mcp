'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const storage = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-browser-enrollment-'));
process.env.EASY_MCP_AGENT_STORAGE_DIR = storage;
const feed = require('../lib/browser-completion-feed');
const cases = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'browser-enrollment-negative.json'), 'utf8'));

test.after(() => fs.rmSync(storage, { recursive: true, force: true }));

test('future enrollment negative fixture inventory stays fail-closed', () => {
  assert.ok(cases.length >= 8);
  for (const item of cases) {
    assert.equal(item.status, 'blocked', item.id);
    assert.match(item.id, /^[a-z0-9-]+$/);
    assert.ok(item.expected_error || item.reason, item.id);
  }
});

test('binding scopes cannot enroll future tasks, even with a target validator', () => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-enrollment-project-'));
  const root = fs.realpathSync(project);
  const state = { browserCompletionFeedEnabled: true, browserServerId: 'fixture-server' };
  const base = { server_id: state.browserServerId, workspace_id: feed.workspaceId(root), project_root: root };
  const binding = { agent_id: 'agent-1', session_id: 'session-1', pane_identity: 'mutable-fingerprint' };
  for (const taskIds of [[], ['11111111-1111-4111-8111-111111111111']]) {
    assert.throws(
      () => feed.provision({ state, projectRoot: root, scope: { ...base, task_ids: taskIds, agent_bindings: [binding] }, validateTarget: () => binding }),
      error => error.message === 'browser_observer_scope_mismatch'
    );
  }
  fs.rmSync(project, { recursive: true, force: true });
});
