'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { validateEnvelope, createMockBrowserBridge } = require('../lib/browser-agent-bridge');

const scope = { server_id: 'server-a', workspace_id: 'workspace-a', subscription_id: 'subscription-a' };
test('browser bridge validates typed scoped envelopes and immutable worker assignment metadata', () => {
  const bridge = createMockBrowserBridge({ scope, workerId: 'worker-a' });
  const assignment = bridge.publishAssignment({ assignmentId: 'assignment-a', taskId: '11111111-1111-4111-8111-111111111111', payload: { instruction_ref: 'task/1' } });
  assert.equal(assignment.kind, 'task_assignment');
  assert.equal(bridge.pollInbox().length, 1);
  assert.equal(bridge.acknowledge({ assignmentId: 'assignment-a' }).state, 'acknowledged');
  const result = bridge.reportResult({ assignmentId: 'assignment-a', outcome: 'completed', summary: 'done' });
  assert.equal(result.task_id, '11111111-1111-4111-8111-111111111111');
  assert.equal(bridge.assignment('assignment-a').immutable.role, 'worker');
});

test('browser bridge rejects cross-scope, malformed, and role-escalating envelopes', () => {
  assert.throws(() => validateEnvelope({ protocol_version: 1, kind: 'task_assignment', event_id: 'e', revision: 1, scope, role_intent: 'supervisor', assignment_id: 'a', payload: {} }), /assignment/);
  const bridge = createMockBrowserBridge({ scope });
  assert.throws(() => bridge.acceptEnvelope({ protocol_version: 1, kind: 'task_event', event_id: 'e', revision: 1, scope: { ...scope, server_id: 'other' }, role_intent: 'worker', payload: {} }), /scope/);
  assert.throws(() => bridge.publishAssignment({ taskId: 't', roleIntent: 'supervisor', payload: {} }), /role/);
});
