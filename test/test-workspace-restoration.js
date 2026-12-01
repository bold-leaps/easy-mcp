'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { identityKey, reconcileRememberedAgents } = require('../lib/workspace-restoration');

const base = { workspace_id: 'workspace-a', agent_id: 'agent-a', session_id: 'session-a', pane_identity: 'pane-a', process_pid: 42, process_start_time_ticks: 100, workspace_generation: 'generation-a' };
const now = Date.parse('2026-12-01T18:40:00.000Z');
test('workspace restoration is read-only, exact-identity and policy gated', () => {
  const restored = reconcileRememberedAgents({ policy: 'on', workspaceId: 'workspace-a', grants: [base], inventory: Object.assign([{ ...base, observed_at: '2026-12-01T18:39:59.000Z' }], { complete: true, generation: 'generation-a', observed_at: '2026-12-01T18:39:59.000Z' }), now });
  assert.deepEqual(restored.enabledAgents, ['agent-a']);
  const disabled = reconcileRememberedAgents({ policy: 'off', workspaceId: 'workspace-a', grants: [base], inventory: [base] });
  assert.deepEqual(disabled.enabledAgents, []);
  assert.equal(disabled.results.length, 0);
  assert.equal(disabled.desired[0].state, 'policy_disabled');
});

test('restoration distinguishes incomplete inventory, replacement, revocation and scope mismatch', () => {
  const grants = [base, { ...base, agent_id: 'agent-b', session_id: 'session-b', pane_identity: 'pane-b', process_pid: 43 }, { ...base, agent_id: 'agent-c' }];
  const inventory = Object.assign([{ ...base, session_id: 'new-session', pane_identity: 'pane-new', process_pid: 44 }, { ...base, agent_id: 'agent-b', session_id: 'session-b', pane_identity: 'pane-b', process_pid: 43 }], { complete: true, observed_at: '2026-12-01T18:39:59.000Z' });
  inventory.complete = true; inventory.generation = 'generation-a';
  const result = reconcileRememberedAgents({ policy: 'on', workspaceId: 'workspace-a', grants: [...grants, { ...base, agent_id: 'agent-d', workspace_id: 'workspace-b' }], inventory, revocations: [grants[1]], now });
  assert.equal(result.results.find(item => item.agent_id === 'agent-a').state, 'changed_identity');
  assert.equal(result.results.find(item => item.agent_id === 'agent-b').state, 'revoked');
  assert.equal(result.results.find(item => item.agent_id === 'agent-c').state, 'missing');
  assert.equal(result.results.find(item => item.agent_id === 'agent-d').state, 'workspace_mismatch');
  const incomplete = reconcileRememberedAgents({ policy: 'on', workspaceId: 'workspace-a', grants: [base], inventory: Object.assign([{ ...base }], { complete: false, generation: 'generation-a' }), now });
  assert.equal(incomplete.results[0].state, 'observation_pending');
});

test('restoration identity key rejects PID reuse and workspace-generation reuse', () => {
  const pidReuse = { ...base, process_start_time_ticks: 101 };
  const generationReuse = { ...base, workspace_generation: 'generation-b' };
  const inventory = Object.assign([{ ...base }], { complete: true, generation: 'generation-a', observed_at: '2026-12-01T18:39:59.000Z' });
  assert.equal(reconcileRememberedAgents({ policy: 'on', workspaceId: 'workspace-a', grants: [pidReuse], inventory, now }).results[0].state, 'changed_identity');
  assert.equal(reconcileRememberedAgents({ policy: 'on', workspaceId: 'workspace-a', grants: [generationReuse], inventory, now }).results[0].state, 'changed_identity');
});

test('restoration identity keys are typed and collision resistant', () => {
  assert.equal(identityKey(base), identityKey({ ...base }));
  assert.notEqual(identityKey(base), identityKey({ ...base, workspace_generation: 'generation-b' }));
  assert.throws(() => identityKey({ ...base, process_pid: '42' }), /restoration_identity_invalid:process_pid/);
  assert.throws(() => identityKey({ ...base, pane_identity: 'pane\0a' }), /restoration_identity_invalid:pane_identity/);
});

test('restoration rejects duplicate grants and conflicting current identities before revocation ordering can matter', () => {
  const inventory = Object.assign([{ ...base }, { ...base }], { complete: true, generation: 'generation-a', observed_at: '2026-12-01T18:39:59.000Z' });
  assert.throws(() => reconcileRememberedAgents({ policy: 'on', workspaceId: 'workspace-a', grants: [base, { ...base }], inventory, now }), /restoration_grant_conflict/);
  assert.throws(() => reconcileRememberedAgents({ policy: 'on', workspaceId: 'workspace-a', grants: [base, { ...base, agent_id: 'agent-b' }], inventory, revocations: [base], now }), /restoration_inventory_conflict/);
});

test('restoration requires a fresh complete inventory', () => {
  const stale = Object.assign([{ ...base }], { complete: true, generation: 'generation-a', observed_at: '2026-12-01T18:30:00.000Z' });
  const result = reconcileRememberedAgents({ policy: 'on', workspaceId: 'workspace-a', grants: [base], inventory: stale, now, maxInventoryAgeMs: 1000 });
  assert.equal(result.results[0].state, 'observation_pending');
});
