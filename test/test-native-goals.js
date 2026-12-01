'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createGoalController, createMockGoalAdapter, validateGoalText } = require('../lib/native-goals');

test('native goals stay capability-gated when disabled', () => {
  const controller = createGoalController();
  assert.equal(controller.capabilities().supported, false);
  assert.throws(() => controller.set({ agentId: 'a', goalText: 'do bounded work' }), /disabled/);
});

test('mock native goal lifecycle is direct, revisioned and observable', () => {
  const controller = createGoalController({ enabled: true, adapter: createMockGoalAdapter() });
  const created = controller.set({ agentId: 'agent-a', goalText: 'do bounded work', correlationKey: 'request-1' });
  assert.equal(created.acknowledged, true);
  assert.equal(controller.status({ agentId: 'agent-a', goalId: created.goal_id }).state, 'active');
  const paused = controller.control({ agentId: 'agent-a', goalId: created.goal_id, action: 'pause', expectedRevision: created.revision });
  assert.equal(paused.state, 'paused');
  assert.throws(() => controller.control({ agentId: 'agent-a', goalId: created.goal_id, action: 'resume', expectedRevision: created.revision }), /revision/);
  assert.equal(controller.control({ agentId: 'agent-a', goalId: created.goal_id, action: 'resume', expectedRevision: paused.revision }).state, 'active');
});

test('goal input rejects multiline, control, and boundedness violations', () => {
  assert.throws(() => validateGoalText('line one\nline two'), /control/);
  assert.throws(() => validateGoalText('x'.repeat(1001)), /character/);
  assert.throws(() => validateGoalText('\u001b[31munsafe'), /control/);
});

test('goal replacement requires explicit identity and does not fall back to terminal commands', () => {
  const controller = createGoalController({ enabled: true, adapter: createMockGoalAdapter() });
  const first = controller.set({ agentId: 'agent-a', goalText: 'first' });
  assert.throws(() => controller.set({ agentId: 'agent-a', goalText: 'second' }), /goal_already_active/);
  assert.throws(() => controller.set({ agentId: 'agent-a', goalText: 'second', replace: true, expectedGoalId: 'wrong' }), /identity/);
  const second = controller.set({ agentId: 'agent-a', goalText: 'second', replace: true, expectedGoalId: first.goal_id });
  assert.equal(second.transport, 'mock');
});
