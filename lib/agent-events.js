'use strict';

const crypto = require('crypto');
const path = require('path');
const { storageRoot, readJson, updateJson } = require('./persistent-store');

const FILE = path.join(storageRoot(), 'agent-events.json');
const MAX_EVENTS = 1000;
const MAX_BYTES = 1024 * 1024;
const MAX_SUMMARY = 20 * 1024;
const MAX_ARTIFACTS = 50;

function now() { return new Date().toISOString(); }
function hash(value) { return crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex'); }
function boundedString(value, max) { return typeof value === 'string' ? value.slice(0, max) : null; }

function cleanPayload(type, input = {}) {
  const allowed = {
    heartbeat: ['status', 'readiness', 'capabilities'],
    status: ['status', 'readiness', 'evidence', 'task_id', 'run_id'],
    progress: ['summary', 'progress', 'artifacts', 'task_id', 'run_id'],
    completion: ['outcome', 'summary', 'display_evidence', 'agent_event_time', 'artifacts', 'run_id', 'task_id'],
    run_finished: ['outcome', 'summary', 'display_evidence', 'agent_event_time', 'artifacts', 'run_id']
  }[type];
  if (!allowed) throw new Error('Unsupported agent event type: ' + type);
  const payload = {};
  for (const key of allowed) if (Object.prototype.hasOwnProperty.call(input, key)) {
    if (['summary', 'evidence', 'display_evidence'].includes(key)) payload[key] = boundedString(input[key], MAX_SUMMARY);
    else if (key === 'artifacts') payload[key] = Array.isArray(input[key]) ? input[key].filter(item => typeof item === 'string' && !path.isAbsolute(item) && !item.split(/[\\/]+/).includes('..')).slice(0, MAX_ARTIFACTS).map(item => item.slice(0, 1000)) : [];
    else if (key === 'capabilities') payload[key] = input[key] && typeof input[key] === 'object' && !Array.isArray(input[key]) ? JSON.parse(JSON.stringify(input[key])) : {};
    else payload[key] = input[key];
  }
  if (['completion', 'run_finished'].includes(type) && !['completed', 'failed', 'cancelled'].includes(payload.outcome)) throw new Error('completion outcome must be completed, failed, or cancelled');
  if (['completion', 'run_finished'].includes(type) && (!payload.summary || !payload.summary.trim())) throw new Error('completion summary is required');
  if (type === 'progress' && (typeof payload.progress !== 'number' || payload.progress < 0 || payload.progress > 1)) throw new Error('progress must be a number from 0 to 1');
  return payload;
}

function scopeMatches(event, principal, filters = {}) {
  if (principal.role === 'supervisor') {
    if (filters.project_root && event.project_scope !== filters.project_root) return false;
    return true;
  }
  if (principal.role === 'observer') {
    const scopes = principal.scopes || {};
    if (scopes.project_root && event.project_scope !== scopes.project_root) return false;
    if (scopes.agent_instance_id && event.agent_instance_id !== scopes.agent_instance_id) return false;
    if (scopes.task_id && event.task_id !== scopes.task_id) return false;
    if (filters.project_root && event.project_scope !== filters.project_root) return false;
    if (filters.agent_instance_id && event.agent_instance_id !== filters.agent_instance_id) return false;
    if (filters.task_id && event.task_id !== filters.task_id) return false;
    return true;
  }
  return event.agent_instance_id === principal.agent_instance_id && (!filters.task_id || event.task_id === filters.task_id);
}

function append(principal, type, input = {}) {
  if (!principal || !['agent', 'supervisor'].includes(principal.role)) throw new Error('Agent event reporting requires an authenticated agent or supervisor');
  if (principal.role !== 'agent') throw new Error('Supervisor event injection is not supported by this interface');
  const payload = cleanPayload(type, input);
  const idempotencyKey = typeof input.idempotency_key === 'string' && input.idempotency_key.trim() ? input.idempotency_key.trim().slice(0, 200) : null;
  const sequence = input.sequence == null ? null : Number(input.sequence);
  if (sequence != null && (!Number.isInteger(sequence) || sequence < 1)) throw new Error('sequence must be a positive integer');
  let outcome;
  updateJson(FILE, MAX_BYTES, [], current => {
    const events = Array.isArray(current) ? current : [];
    const sameKey = idempotencyKey && events.find(event => event.agent_instance_id === principal.agent_instance_id && event.session_id === principal.session_id && event.idempotency_key === idempotencyKey);
    const digest = hash({ type, payload, sequence });
    if (sameKey) {
      if (sameKey.payload_hash !== digest) throw new Error('idempotency_key conflicts with an existing event');
      outcome = { ...sameKey, duplicate: true };
      return events;
    }
    if (['completion', 'run_finished'].includes(type)) {
      const terminal = events.find(event => event.agent_instance_id === principal.agent_instance_id && event.session_id === principal.session_id && (
        (type === 'completion' && event.type === 'completion' && payload.task_id && event.task_id === payload.task_id) ||
        (type === 'run_finished' && event.type === 'run_finished' && payload.run_id && event.run_id === payload.run_id)
      ));
      if (terminal) {
        if (terminal.payload?.outcome !== payload.outcome) throw new Error('conflicting terminal event requires explicit resolution');
        outcome = { ...terminal, duplicate: true };
        return events;
      }
    }
    if (sequence != null) {
      const previous = events.filter(event => event.agent_instance_id === principal.agent_instance_id && event.session_id === principal.session_id && event.type === type).sort((a, b) => a.sequence - b.sequence).at(-1);
      if (previous && sequence <= previous.sequence) throw new Error('event sequence must increase monotonically');
    }
    const event = {
      event_id: crypto.randomUUID(),
      cursor: (events.at(-1)?.cursor || 0) + 1,
      version: 1,
      type,
      agent_instance_id: principal.agent_instance_id,
      agent_id: principal.agent_id,
      session_id: principal.session_id,
      project_scope: principal.project_root,
      task_id: typeof payload.task_id === 'string' ? payload.task_id : null,
      run_id: typeof payload.run_id === 'string' ? payload.run_id : null,
      origin: 'agent',
      received_at: now(),
      agent_event_time: typeof payload.agent_event_time === 'string' ? payload.agent_event_time.slice(0, 80) : null,
      display_evidence: payload.display_evidence || null,
      payload,
      idempotency_key: idempotencyKey,
      payload_hash: digest,
      sequence
    };
    const kept = [...events, event].slice(-MAX_EVENTS);
    while (kept.length > 1 && Buffer.byteLength(JSON.stringify(kept)) > MAX_BYTES) kept.shift();
    if (Buffer.byteLength(JSON.stringify(kept)) > MAX_BYTES) throw new Error('event payload exceeds durable journal capacity');
    outcome = event;
    return kept;
  });
  return outcome;
}

function list(principal, { cursor = 0, limit = 100, project_root: projectRoot, agent_instance_id: instanceId, task_id: taskId, include_summary: includeSummary = false } = {}) {
  if (!principal || !['supervisor', 'observer'].includes(principal.role)) throw new Error('Only supervisor or observer credentials may read the event feed');
  const safeLimit = Math.max(1, Math.min(200, Number(limit) || 100));
  const events = readJson(FILE, MAX_BYTES, []);
  if (!Array.isArray(events)) throw new Error('Event journal is invalid');
  const visible = events.filter(event => scopeMatches(event, principal, { project_root: projectRoot, agent_instance_id: instanceId, task_id: taskId }));
  const firstCursor = visible[0]?.cursor || null;
  const retainedFirstCursor = events[0]?.cursor || null;
  const replayGap = cursor > 0 && retainedFirstCursor != null && cursor < retainedFirstCursor - 1;
  const selected = visible.filter(event => event.cursor > Number(cursor) || (Number(cursor) === 0 && event.cursor >= 0)).slice(0, safeLimit).map(event => {
    const copy = { ...event, payload: { ...event.payload } };
    if (principal.role === 'observer' && (!includeSummary || principal.scopes?.allow_summary !== true)) {
      delete copy.payload.summary;
      delete copy.payload.evidence;
      delete copy.payload.display_evidence;
      delete copy.display_evidence;
    }
    return copy;
  });
  return { version: 1, cursor: selected.at(-1)?.cursor || Number(cursor) || 0, first_cursor: firstCursor, replay_gap: replayGap, events: selected };
}

module.exports = { FILE, MAX_EVENTS, append, list, cleanPayload };
