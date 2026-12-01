'use strict';

const crypto = require('crypto');

const GOAL_STATES = ['active', 'paused', 'achieved', 'budget_limited', 'blocked', 'failed', 'cleared', 'unknown'];
const GOAL_ACTIONS = ['pause', 'resume', 'clear'];
const GOAL_OPERATIONS = ['set', 'status', ...GOAL_ACTIONS];
const MAX_GOAL_CHARS = 1000;
const MAX_GOAL_BYTES = 4096;
const MAX_GOALS = 256;
const CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u001b]/;

function digest(value) { return crypto.createHash('sha256').update(String(value)).digest('hex'); }
function bounded(value, max) { return typeof value === 'string' ? value.slice(0, max) : ''; }

function validateGoalText(goalText) {
  if (typeof goalText !== 'string' || !goalText.trim()) throw new Error('goal_text_required');
  if (goalText.length > MAX_GOAL_CHARS) throw new Error('goal_text_exceeds_character_limit');
  if (Buffer.byteLength(goalText, 'utf8') > MAX_GOAL_BYTES) throw new Error('goal_text_exceeds_byte_limit');
  if (CONTROL_RE.test(goalText) || /[\r\n]/.test(goalText)) throw new Error('goal_text_contains_unsupported_control');
  return goalText;
}

function capability({ enabled = false, clientFamily = null, clientVersion = null, operations = [], reason = null } = {}) {
  const allowed = enabled === true && Array.isArray(operations) ? operations.filter(action => GOAL_OPERATIONS.includes(action)) : [];
  return {
    supported: Boolean(enabled && allowed.length), client_family: bounded(clientFamily, 40) || null,
    client_version: bounded(clientVersion, 80) || null, operations: allowed,
    max_chars: MAX_GOAL_CHARS, max_bytes: MAX_GOAL_BYTES,
    reason: allowed.length ? null : (reason || 'native_goal_interface_unavailable')
  };
}

function probeGoalCapability({ clientFamily, clientVersion, advertised = null, verified = false, sessionBinding = null } = {}) {
  if (verified !== true || !advertised || advertised.supported !== true) return capability({ clientFamily, clientVersion, reason: verified === true ? 'native_goal_capability_not_advertised' : 'native_goal_capability_unverified' });
  if (!sessionBinding || typeof sessionBinding.session_id !== 'string' || typeof sessionBinding.agent_id !== 'string' || typeof sessionBinding.pane_identity !== 'string') return capability({ clientFamily, clientVersion, reason: 'native_goal_session_binding_unverified' });
  const operations = Array.isArray(advertised.operations) ? advertised.operations.filter(action => GOAL_OPERATIONS.includes(action)) : [];
  if (!operations.length) return capability({ clientFamily, clientVersion, reason: 'native_goal_operations_unavailable' });
  return { ...capability({ enabled: true, clientFamily, clientVersion, operations }), session_binding: { session_id: sessionBinding.session_id, agent_id: sessionBinding.agent_id, pane_identity: sessionBinding.pane_identity }, transport: 'verified_native' };
}

function createVerifiedGoalAdapter({ capability: verifiedCapability, transport } = {}) {
  if (!verifiedCapability || verifiedCapability.supported !== true || verifiedCapability.transport !== 'verified_native' || !transport || typeof transport.set !== 'function' || typeof transport.status !== 'function') throw new Error('verified_native_goal_adapter_required');
  const call = (operation, args) => {
    if (!verifiedCapability.operations.includes(operation)) throw new Error('native_goal_operation_unavailable');
    if (typeof transport[operation] !== 'function') throw new Error('native_goal_transport_unavailable');
    const result = transport[operation](args);
    if (!result || typeof result.receipt !== 'string' || !result.receipt) throw new Error('native_goal_receipt_required');
    return { ...result, transport: 'verified_native', session_binding: verifiedCapability.session_binding };
  };
  return {
    capabilities() { return { ...verifiedCapability }; },
    set(args) { validateGoalText(args?.goalText); return call('set', args); },
    status(args) { if (typeof transport.status !== 'function') throw new Error('native_goal_transport_unavailable'); return transport.status(args); },
    control(args) { return call(args?.action, args); }
  };
}

function createMockGoalAdapter({ clientFamily = 'mock', clientVersion = 'fixture-1', enabled = true, clock = () => Date.now() } = {}) {
  const goals = new Map();
  const capabilities = capability({ enabled, clientFamily, clientVersion, operations: GOAL_ACTIONS });
  function get(goalId) { return goals.get(goalId) || null; }
  return {
    capabilities() { return { ...capabilities }; },
    set({ agentId, goalText, correlationKey = null }) {
      validateGoalText(goalText);
      if (!capabilities.supported) throw new Error('native_goal_interface_unavailable');
      const goalId = `goal-${digest(`${agentId}\0${correlationKey || goalText}`).slice(0, 24)}`;
      const existing = goals.get(goalId);
      if (existing && existing.goal_text !== goalText) throw new Error('goal_identity_conflict');
      if (!existing && goals.size >= MAX_GOALS) {
        const removable = [...goals.values()].filter(item => ['cleared', 'failed', 'achieved'].includes(item.state)).sort((a, b) => String(a.updated_at || a.created_at).localeCompare(String(b.updated_at || b.created_at)))[0];
        if (!removable) throw new Error('goal_capacity_reached');
        goals.delete(removable.goal_id);
      }
      const record = existing || { goal_id: goalId, agent_id: bounded(agentId, 200), goal_text: goalText, correlation_key: bounded(correlationKey, 200) || null, state: 'active', revision: 1, created_at: new Date(clock()).toISOString() };
      goals.set(goalId, record);
      return { ...record, acknowledged: true, transport: 'mock' };
    },
    status({ agentId, goalId = null } = {}) {
      const records = [...goals.values()].filter(goal => !agentId || goal.agent_id === agentId);
      if (goalId) {
        const goal = get(goalId);
        if (goal && agentId && goal.agent_id !== agentId) throw new Error('goal_not_found');
        return { ...(goal || { goal_id: goalId, state: 'unknown', revision: null }), observed_at: new Date(clock()).toISOString() };
      }
      return { goals: records.map(item => ({ ...item })), observed_at: new Date(clock()).toISOString() };
    },
    control({ agentId, goalId, action, expectedRevision = null }) {
      if (!capabilities.operations.includes(action)) throw new Error('native_goal_operation_unavailable');
      const goal = get(goalId);
      if (!goal || goal.agent_id !== agentId) throw new Error('goal_not_found');
      if (expectedRevision != null && expectedRevision !== goal.revision) throw new Error('goal_revision_conflict');
      if (action === 'pause' && goal.state !== 'active') throw new Error('goal_state_conflict');
      if (action === 'resume' && goal.state !== 'paused') throw new Error('goal_state_conflict');
      if (action === 'clear' && ['cleared', 'achieved', 'failed'].includes(goal.state)) throw new Error('goal_state_conflict');
      if (action === 'pause') goal.state = 'paused';
      if (action === 'resume') goal.state = 'active';
      if (action === 'clear') goal.state = 'cleared';
      goal.revision += 1;
      goal.updated_at = new Date(clock()).toISOString();
      return { ...goal, acknowledged: true, transport: 'mock' };
    }
  };
}

function createGoalController({ enabled = false, adapter = null } = {}) {
  const capabilities = () => enabled === true && adapter?.capabilities ? adapter.capabilities() : capability({ reason: 'native_goal_interfaces_disabled' });
  function assertEnabled() { if (enabled !== true || !adapter) throw new Error('native_goal_interfaces_disabled'); }
  return {
    capabilities,
    set({ agentId, goalText, correlationKey = null, replace = false, expectedGoalId = null } = {}) {
      assertEnabled(); validateGoalText(goalText);
      if (!agentId) throw new Error('agent_id_required');
      const current = adapter.status({ agentId }).goals?.[0] || null;
      if (current && current.correlation_key === (correlationKey || null) && current.goal_text === goalText) return { ...current, acknowledged: true, transport: 'mock', idempotent: true };
      if (current && !replace) throw new Error('goal_already_active');
      if (replace && !expectedGoalId) throw new Error('expected_goal_id_required');
      if (replace && current?.goal_id !== expectedGoalId) throw new Error('goal_identity_conflict');
      if (replace) adapter.control({ agentId, goalId: current.goal_id, action: 'clear', expectedRevision: current.revision });
      return adapter.set({ agentId, goalText, correlationKey });
    },
    status(args = {}) { assertEnabled(); return adapter.status(args); },
    control({ agentId, goalId, action, expectedRevision = null } = {}) {
      assertEnabled(); if (!GOAL_ACTIONS.includes(action)) throw new Error('goal_action_invalid');
      return adapter.control({ agentId, goalId, action, expectedRevision });
    }
  };
}

module.exports = { GOAL_STATES, GOAL_ACTIONS, GOAL_OPERATIONS, MAX_GOAL_CHARS, MAX_GOAL_BYTES, MAX_GOALS, validateGoalText, capability, probeGoalCapability, createVerifiedGoalAdapter, createMockGoalAdapter, createGoalController };
