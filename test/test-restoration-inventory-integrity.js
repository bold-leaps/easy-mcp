'use strict';

// Plan 07 cross-layer acceptance, deterministic layer: inventory integrity and
// evidence honesty in the restoration policy.
//
// A duplicate, malformed, foreign or stale inventory row must never authorize
// anything and must never erase a remembered selection. The "currently present"
// layer reports only what a usable observation actually saw, and every reported
// timestamp names the evidence behind that exact row rather than the moment the
// report happened to be built.

const test = require('node:test');
const assert = require('node:assert/strict');
const { reconcileRememberedAgents } = require('../lib/workspace-restoration');

const WORKSPACE = 'workspace-a';
const NOW = Date.parse('2026-12-01T18:40:00.000Z');
const EVIDENCE = '2026-12-01T18:39:59.000Z';

const GRANT = {
  workspace_id: WORKSPACE, workspace_generation: 'generation-a', session_id: 'session-a',
  agent_id: 'agent-a', pane_identity: 'pane-a', process_pid: 42, process_start_time_ticks: 100
};
const OTHER = { ...GRANT, agent_id: 'agent-b', pane_identity: 'pane-b', process_pid: 43 };

function inventory(items, overrides = {}) {
  return {
    complete: true, generation: 'generation-a', observed_at: EVIDENCE,
    scope: { workspace_id: WORKSPACE }, items,
    attempts: [], ...overrides
  };
}

function observed(item) {
  return { ...item, observed_at: EVIDENCE };
}

function reconcile(options) {
  return reconcileRememberedAgents({ policy: 'on', workspaceId: WORKSPACE, now: NOW, ...options });
}

test('duplicate inventory evidence authorizes nothing and keeps the remembered grant', () => {
  const result = reconcile({
    grants: [GRANT],
    inventory: inventory([observed(GRANT), observed(GRANT)])
  });
  assert.deepEqual(result.enabledAgents, [], 'two rows claiming one agent cannot prove one identity');
  assert.equal(result.results[0].state, 'changed_identity');
  assert.equal(result.results[0].reason, 'ambiguous_current_identity');
  assert.equal(result.results[0].requires_rebind, true);
  assert.deepEqual(result.present.agent_ids, ['agent-a'], 'the agent is present even though it cannot be authorized');
});

test('a pane without restorable identity evidence is present but never authorized', () => {
  const shell = { ...GRANT, agent_id: 'agent-shell', pane_identity: 'pane-c', process_pid: null, process_start_time_ticks: null };
  const rememberedShellGrant = { ...GRANT, agent_id: 'agent-shell', pane_identity: 'pane-c', process_pid: 77, process_start_time_ticks: 900 };
  const result = reconcile({
    grants: [GRANT, rememberedShellGrant],
    preferences: [],
    inventory: inventory([observed(shell), observed(GRANT)])
  });
  assert.deepEqual(result.enabledAgents, ['agent-a'], 'one unprovable pane must not block an exact match');
  const shellRow = result.results.find(item => item.agent_id === 'agent-shell');
  assert.equal(shellRow.state, 'unsupported_identity');
  assert.equal(shellRow.reason, 'current_identity_invalid');
  assert.equal(shellRow.observed_at, EVIDENCE, 'the observation is the evidence for this row');
  assert.deepEqual(result.present.agent_ids, ['agent-shell', 'agent-a']);
  assert.deepEqual(result.present.unsupported_agent_ids, ['agent-shell']);
});

test('a stored grant with unusable identity evidence is invalid, not ambiguous', () => {
  const broken = { ...GRANT, agent_id: 'agent-c', process_pid: 0, process_start_time_ticks: null };
  const result = reconcile({ grants: [broken, OTHER], inventory: inventory([observed(OTHER)]) });
  assert.deepEqual(result.enabledAgents, ['agent-b']);
  assert.equal(result.results[0].state, 'unsupported_identity');
  assert.equal(result.results[0].reason, 'invalid_grant_identity');
  assert.equal(result.preferences.length, 0, 'an invalid grant is reported as a grant row, not a preference');
});

test('foreign inventory rows are never reported as present in this workspace', () => {
  const foreign = { ...OTHER, workspace_id: 'workspace-b' };
  const aliased = { ...OTHER, workspace_generation: 'generation-other' };
  const result = reconcile({
    grants: [GRANT],
    inventory: inventory([observed(GRANT), observed(foreign), observed(aliased)])
  });
  assert.deepEqual(result.enabledAgents, ['agent-a']);
  assert.deepEqual(result.present.agent_ids, ['agent-a'], 'only in-scope rows count as present');
});

test('stale per-item evidence makes the whole observation unusable without forgetting anything', () => {
  const remembered = { ...OTHER, pending_reason: 'not_currently_observed', remembered_at: '2026-11-30T10:00:00.000Z' };
  const result = reconcile({
    grants: [GRANT],
    preferences: [remembered],
    inventory: inventory([{ ...GRANT, observed_at: '2026-12-01T18:30:00.000Z' }])
  });
  assert.deepEqual(result.enabledAgents, []);
  assert.equal(result.results[0].state, 'observation_pending');
  assert.equal(result.results[0].reason, 'inventory_item_evidence_stale');
  assert.equal(result.present.agent_ids, null, 'an unusable observation reports unknown, never absence');
  assert.equal(result.preferences[0].state, 'observation_pending');
  assert.equal(result.preferences[0].recorded_at, '2026-11-30T10:00:00.000Z');
  assert.equal(result.preferences[0].observed_at, undefined, 'no observation happened, so no observation time is claimed');
});

test('an incomplete inventory reports unknown presence and preserves every remembered row', () => {
  const result = reconcile({
    grants: [GRANT],
    preferences: [{ ...OTHER, pending_reason: 'identity_not_restorable', observed_at: '2026-11-29T08:00:00.000Z' }],
    inventory: { ...inventory([observed(GRANT)]), complete: false }
  });
  assert.deepEqual(result.enabledAgents, []);
  assert.equal(result.results[0].reason, 'inventory_incomplete');
  assert.deepEqual(result.present, { agent_ids: null, unsupported_agent_ids: null, observed_at: null, complete: false, reason: 'inventory_incomplete' });
  assert.equal(result.preferences[0].state, 'observation_pending');
  assert.equal(result.preferences[0].recorded_at, '2026-11-29T08:00:00.000Z');
});

test('an out-of-scope or future observation authorizes nothing and says why', () => {
  const outOfScope = reconcile({ grants: [GRANT], inventory: { ...inventory([observed(GRANT)]), scope: { workspace_id: 'workspace-b' } } });
  assert.deepEqual(outOfScope.enabledAgents, []);
  assert.equal(outOfScope.results[0].reason, 'inventory_scope_mismatch');
  const future = reconcile({ grants: [GRANT], inventory: { ...inventory([observed(GRANT)]), observed_at: '2026-12-01T18:45:00.000Z' } });
  assert.deepEqual(future.enabledAgents, []);
  assert.equal(future.results[0].reason, 'inventory_observed_in_future');
});

test('a durable revocation keeps its own historical time instead of the observation time', () => {
  const tombstone = { ...GRANT, revoked_at: '2026-11-28T01:02:03.000Z' };
  const result = reconcile({ grants: [GRANT], revocations: [tombstone], inventory: inventory([observed(GRANT)]) });
  assert.deepEqual(result.enabledAgents, []);
  assert.equal(result.results[0].state, 'revoked');
  assert.equal(result.results[0].source, 'durable_revocation');
  assert.equal(result.results[0].observed_at, '2026-11-28T01:02:03.000Z');
  assert.notEqual(result.results[0].observed_at, EVIDENCE, 'the revocation is the evidence, not this observation');
});

test('a human deselection preference reports the deselection time, not now', () => {
  const result = reconcile({
    grants: [],
    preferences: [{ ...GRANT, pending_reason: 'human_deselected', revoked_at: '2026-11-27T22:00:00.000Z' }],
    inventory: inventory([observed(GRANT)])
  });
  assert.equal(result.preferences[0].state, 'revoked');
  assert.equal(result.preferences[0].source, 'durable_revocation');
  assert.equal(result.preferences[0].observed_at, '2026-11-27T22:00:00.000Z');
  assert.equal(result.preferences[0].requires_rebind, true);
});

test('genuine absence cites the observation that did not see the agent', () => {
  const result = reconcile({
    grants: [],
    preferences: [{ ...OTHER, pending_reason: 'not_currently_observed' }],
    inventory: inventory([observed(GRANT)])
  });
  assert.equal(result.preferences[0].state, 'missing');
  assert.equal(result.preferences[0].observed_at, EVIDENCE);
});

test('a restored grant reports the item evidence time, not the report time', () => {
  const result = reconcile({ grants: [GRANT], inventory: inventory([{ ...GRANT, observed_at: '2026-12-01T18:39:57.000Z' }]) });
  assert.deepEqual(result.enabledAgents, ['agent-a']);
  assert.equal(result.results[0].observed_at, '2026-12-01T18:39:57.000Z');
  assert.equal(result.present.observed_at, EVIDENCE);
});
