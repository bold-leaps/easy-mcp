'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { reconcileRememberedAgents } = require('../lib/workspace-restoration');

const base = { workspace_id: 'workspace-a', agent_id: 'agent-a', session_id: 'session-a', pane_identity: 'pane-a', process_pid: 42, process_start_time_ticks: 100, workspace_generation: 'generation-a' };
test('workspace restoration is read-only, exact-identity and policy gated', () => {
  const restored = reconcileRememberedAgents({ policy: 'on', workspaceId: 'workspace-a', grants: [base], inventory: Object.assign([{ ...base, observed_at: 'now' }], { complete: true, generation: 'generation-a' }) });
  assert.deepEqual(restored.enabledAgents, ['agent-a']);
  const disabled = reconcileRememberedAgents({ policy: 'off', workspaceId: 'workspace-a', grants: [base], inventory: [base] });
  assert.deepEqual(disabled.enabledAgents, []);
  assert.equal(disabled.results.length, 0);
  assert.equal(disabled.desired[0].state, 'policy_disabled');
});

test('restoration distinguishes incomplete inventory, replacement, revocation and scope mismatch', () => {
  const grants = [base, { ...base, agent_id: 'agent-b', session_id: 'session-b', pane_identity: 'pane-b', process_pid: 43 }, { ...base, agent_id: 'agent-c' }];
  const inventory = Object.assign([{ ...base, session_id: 'new-session', pane_identity: 'pane-new', process_pid: 44 }, { ...base, agent_id: 'agent-b', session_id: 'session-b', pane_identity: 'pane-b', process_pid: 43 }], { complete: true });
  inventory.complete = true; inventory.generation = 'generation-a';
  const result = reconcileRememberedAgents({ policy: 'on', workspaceId: 'workspace-a', grants: [...grants, { ...base, agent_id: 'agent-d', workspace_id: 'workspace-b' }], inventory, revocations: [grants[1]] });
  assert.equal(result.results.find(item => item.agent_id === 'agent-a').state, 'changed_identity');
  assert.equal(result.results.find(item => item.agent_id === 'agent-b').state, 'revoked');
  assert.equal(result.results.find(item => item.agent_id === 'agent-c').state, 'missing');
  assert.equal(result.results.find(item => item.agent_id === 'agent-d').state, 'workspace_mismatch');
  const incomplete = reconcileRememberedAgents({ policy: 'on', workspaceId: 'workspace-a', grants: [base], inventory: Object.assign([{ ...base }], { complete: false, generation: 'generation-a' }) });
  assert.equal(incomplete.results[0].state, 'observation_pending');
});

test('restoration identity key rejects PID reuse and workspace-generation reuse', () => {
  const pidReuse = { ...base, process_start_time_ticks: 101 };
  const generationReuse = { ...base, workspace_generation: 'generation-b' };
  const inventory = Object.assign([{ ...base }], { complete: true, generation: 'generation-a' });
  assert.equal(reconcileRememberedAgents({ policy: 'on', workspaceId: 'workspace-a', grants: [pidReuse], inventory }).results[0].state, 'changed_identity');
  assert.equal(reconcileRememberedAgents({ policy: 'on', workspaceId: 'workspace-a', grants: [generationReuse], inventory }).results[0].state, 'changed_identity');
});
