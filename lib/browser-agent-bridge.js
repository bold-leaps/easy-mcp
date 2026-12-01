'use strict';

const crypto = require('crypto');

const ENVELOPE_KINDS = ['task_assignment', 'task_event', 'supervisor_wakeup', 'human_message', 'control_notice'];
const ROLES = ['supervisor', 'worker'];
const MAX_PAYLOAD_BYTES = 16 * 1024;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
function id(prefix) { return `${prefix}-${crypto.randomBytes(10).toString('hex')}`; }
function bounded(value, max) { return typeof value === 'string' ? value.slice(0, max) : ''; }

function validateEnvelope(input = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('envelope_invalid');
  if (input.protocol_version !== 1 || !ENVELOPE_KINDS.includes(input.kind)) throw new Error('envelope_schema_invalid');
  if (typeof input.event_id !== 'string' || input.event_id.length > 200 || !input.event_id) throw new Error('envelope_event_id_invalid');
  if (!Number.isInteger(input.revision) || input.revision < 1) throw new Error('envelope_revision_invalid');
  if (!input.scope || typeof input.scope !== 'object' || !input.scope.server_id || !input.scope.workspace_id || !input.scope.subscription_id) throw new Error('envelope_scope_invalid');
  if (!ROLES.includes(input.role_intent)) throw new Error('envelope_role_invalid');
  if (input.kind === 'task_assignment' && input.role_intent !== 'worker') throw new Error('assignment_role_invalid');
  if (input.kind === 'task_assignment' && (typeof input.assignment_id !== 'string' || !input.assignment_id)) throw new Error('envelope_assignment_invalid');
  if (input.payload == null || typeof input.payload !== 'object' || Array.isArray(input.payload) || Buffer.byteLength(JSON.stringify(input.payload), 'utf8') > MAX_PAYLOAD_BYTES) throw new Error('envelope_payload_invalid');
  return Object.freeze({ protocol_version: 1, kind: input.kind, event_id: bounded(input.event_id, 200), revision: input.revision, scope: Object.freeze({ server_id: bounded(input.scope.server_id, 128), workspace_id: bounded(input.scope.workspace_id, 128), subscription_id: bounded(input.scope.subscription_id, 128) }), role_intent: input.role_intent, assignment_id: input.assignment_id ? bounded(input.assignment_id, 200) : null, payload: Object.freeze({ ...input.payload }), server_observed_at: input.server_observed_at || null });
}

function createMockBrowserBridge({ scope, workerId = 'worker-1' } = {}) {
  const inbox = [];
  const assignments = new Map();
  const expectedScope = JSON.stringify(scope || {});
  function checkScope(envelope) { if (JSON.stringify(envelope.scope) !== expectedScope) throw new Error('bridge_scope_mismatch'); }
  return {
    acceptEnvelope(input) { const envelope = validateEnvelope(input); checkScope(envelope); inbox.push(envelope); return envelope; },
    publishAssignment({ assignmentId = id('assignment'), taskId, payload, roleIntent = 'worker' } = {}) {
      if (roleIntent !== 'worker' || !taskId) throw new Error('assignment_role_invalid');
      const envelope = validateEnvelope({ protocol_version: 1, kind: 'task_assignment', event_id: id('event'), revision: 1, scope, role_intent: roleIntent, assignment_id: assignmentId, payload: { task_id: taskId, ...payload } });
      assignments.set(assignmentId, { assignment_id: assignmentId, task_id: taskId, role: roleIntent, state: 'queued', immutable: { task_id: taskId, role: roleIntent, worker_id: workerId }, envelope });
      inbox.push(envelope); return envelope;
    },
    pollInbox({ role = 'worker' } = {}) { return inbox.filter(item => item.role_intent === role).map(item => ({ ...item, payload: { ...item.payload } })); },
    acknowledge({ assignmentId, revision = 1 } = {}) {
      const item = assignments.get(assignmentId); if (!item) throw new Error('assignment_not_found');
      if (revision !== item.envelope.revision) throw new Error('assignment_revision_conflict');
      item.state = 'acknowledged'; item.acknowledgement_id = id('ack'); return { assignment_id: assignmentId, state: item.state, acknowledgement_id: item.acknowledgement_id };
    },
    reportResult({ assignmentId, outcome, summary = '', revision = 1 } = {}) {
      const item = assignments.get(assignmentId); if (!item) throw new Error('assignment_not_found');
      if (revision !== item.envelope.revision || !['completed', 'failed', 'cancelled'].includes(outcome)) throw new Error('result_invalid');
      item.state = outcome; item.result = { outcome, summary: bounded(summary, 2000), assignment_id: assignmentId, task_id: item.immutable.task_id, role: item.immutable.role };
      return { ...item.result };
    },
    assignment(assignmentId) { const item = assignments.get(assignmentId); return item ? { ...item, envelope: { ...item.envelope }, immutable: { ...item.immutable } } : null; }
  };
}

module.exports = { ENVELOPE_KINDS, ROLES, MAX_PAYLOAD_BYTES, validateEnvelope, createMockBrowserBridge };
