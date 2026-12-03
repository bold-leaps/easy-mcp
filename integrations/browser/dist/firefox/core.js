'use strict';

// Browser completion contract v1. This file is dependency-free so the same
// code can be required by mock tests and loaded by Chrome/Firefox backgrounds.
const CONTRACT_VERSION = 1;
const WORKER_PROTOCOL_VERSION = 1;
const MAX_QUEUE_ITEMS = 500;
const MAX_MESSAGE_BYTES = 16 * 1024;
const MAX_BATCH_ITEMS = 20;
const MAX_BATCH_BYTES = 8 * 1024;
const OUTCOMES = new Set(['completed', 'failed', 'cancelled']);
const DELIVERY_STATES = new Set(['queued', 'paused', 'waiting_for_idle', 'waiting_for_empty_draft', 'waiting_for_target', 'preparing', 'prepared', 'cancelled', 'failed', 'expired', 'uncertain', 'submitted']);
const RECLAIMABLE_STATES = new Set(['handled', 'archived', 'cancelled', 'failed', 'expired']);

function utf8Bytes(value) {
  const text = String(value);
  if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(text).length;
  return unescape(encodeURIComponent(text)).length;
}
function boundedText(value, max = MAX_MESSAGE_BYTES) {
  return typeof value === 'string' && utf8Bytes(value) <= max ? value : null;
}
function safeId(value) { return typeof value === 'string' && /^[A-Za-z0-9._:-]{1,160}$/.test(value) ? value : null; }
function safeUuid(value) { return typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value) ? value : null; }
function safeCursor(value) { return Number.isSafeInteger(value) && value >= 0 ? value : null; }
function safeAgentId(value) { return typeof value === 'string' && /^tab:\d+\/pane:\d+$/.test(value) ? value : null; }
function safeConversationId(value) { return typeof value === 'string' && /^[A-Za-z0-9_-]{1,200}$/.test(value) ? value : null; }
function safeProjectSlug(value) { return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,200}$/.test(value) ? value : null; }
function safeOrigin(value) {
  try { const u = new URL(value); return ['https:', 'http:'].includes(u.protocol) && !u.username && !u.password ? u.origin : null; } catch { return null; }
}
function conversationKey({ profile = 'normal', origin, id }) {
  const o = safeOrigin(origin); const c = safeConversationId(id);
  return o && c ? `${profile}:${o}:conversation:${c}` : null;
}
function parseChatConversationUrl(value) {
  try {
    const url = new URL(value);
    if (!['https://chatgpt.com', 'https://chat.openai.com'].includes(url.origin) || url.username || url.password || url.search || url.hash) return null;
    const parts = url.pathname.split('/');
    let conversationId = null; let projectSlug = null;
    if (parts.length === 3 && parts[1] === 'c') conversationId = safeConversationId(parts[2]);
    else if (parts.length === 5 && parts[1] === 'g' && parts[3] === 'c') { projectSlug = safeProjectSlug(parts[2]); conversationId = safeConversationId(parts[4]); }
    if (!conversationId || (parts.length === 5 && !projectSlug)) return null;
    return { origin: url.origin, conversationId, projectSlug };
  } catch { return null; }
}
function serverKey({ serverId, origin }) {
  const id = safeId(serverId); const o = safeOrigin(origin);
  return id && o ? `${id}@${o}` : null;
}
function allowedObserverOrigin(value) {
  try {
    const url = new URL(value); if (url.username || url.password || url.pathname !== '/' || url.search || url.hash) return null;
    if (url.protocol === 'https:') return url.origin;
    if (url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname)) return url.origin;
    return null;
  } catch { return null; }
}
// Bound the decoded response as it arrives, not after buffering an arbitrary
// body. Native Fetch responses always expose a readable stream for nonempty
// bodies; text-only fixture transports retain compatibility.
const MAX_FEED_BYTES = 1024 * 1024;
async function readBoundedFeed(response) {
  const announced = response.headers?.get?.('content-length');
  if (announced != null && /^\d+$/.test(announced) && Number(announced) > MAX_FEED_BYTES) {
    await response.body?.cancel?.().catch(() => {});
    throw new Error('Observer response exceeds 1 MiB');
  }
  if (!response.body?.getReader) {
    const raw = await response.text();
    if (utf8Bytes(raw) > MAX_FEED_BYTES) throw new Error('Observer response exceeds 1 MiB');
    return raw;
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const chunks = [];
  let size = 0;
  let completed = false;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!(value instanceof Uint8Array)) throw new Error('Observer response stream is invalid');
      size += value.byteLength;
      if (size > MAX_FEED_BYTES) throw new Error('Observer response exceeds 1 MiB');
      chunks.push(decoder.decode(value, { stream: true }));
    }
    chunks.push(decoder.decode());
    completed = true;
    return chunks.join('');
  } finally {
    if (!completed) await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
async function fetchCompletionPage({ origin, token, afterCursor = 0, limit = 50, fetchImpl = globalThis.fetch, timeoutMs = 10000 }) {
  const safeOrigin = allowedObserverOrigin(origin);
  if (!safeOrigin || typeof token !== 'string' || !token || !Number.isSafeInteger(afterCursor) || afterCursor < 0) throw new Error('Invalid observer transport configuration');
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  try {
    const response = await fetchImpl(`${safeOrigin}/browser/completions?after_cursor=${afterCursor}&limit=${Math.min(50, Math.max(1, Number(limit) || 50))}`, { method: 'GET', headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' }, redirect: 'error', signal: controller?.signal });
    if (!response.ok) { const error = new Error(`Observer transport HTTP ${response.status}`); error.code = [401, 403].includes(response.status) ? 'AUTHORIZATION_REJECTED' : 'SERVER_UNAVAILABLE'; throw error; }
    const raw = await readBoundedFeed(response);
    let body; try { body = JSON.parse(raw); } catch { throw new Error('Observer transport returned invalid JSON'); }
    const valid = validateFeed(body); if (!valid) throw new Error('Observer transport schema rejected'); return valid;
  } finally { if (timer) clearTimeout(timer); }
}
function allowedWorkerOrigin(value) { return allowedObserverOrigin(value); }
function safeWorkerId(value) { return typeof value === 'string' && /^[A-Za-z0-9._:-]{1,200}$/.test(value) ? value : null; }
function workerScopeKey({ origin, serverId, workspaceId, workerId }) {
  const safeOrigin = allowedWorkerOrigin(origin); const server = safeId(serverId); const workspace = safeId(workspaceId); const worker = safeWorkerId(workerId);
  return safeOrigin && server && workspace && worker ? `${safeOrigin}|${server}|${workspace}|${worker}` : null;
}
function workerAssignmentKey(value, context = {}) {
  const scopeKey = value?.scope_key || workerScopeKey({ origin: context.origin, serverId: value?.scope?.server_id || context.serverId, workspaceId: value?.scope?.workspace_id || context.workspaceId, workerId: value?.worker_id || context.workerId });
  const assignment = safeId(value?.assignment_id); const binding = safeId(value?.target?.binding_id); const conversation = typeof value?.target?.conversation_key === 'string' && value.target.conversation_key.length <= 400 ? value.target.conversation_key : null;
  return scopeKey && assignment && binding && conversation ? `${scopeKey}|${binding}|${conversation}|${assignment}` : null;
}
function validateWorkerTarget(value) { return value && typeof value === 'object' && !Array.isArray(value) && safeId(value.binding_id) && typeof value.conversation_key === 'string' && value.conversation_key.length > 0 && value.conversation_key.length <= 400 ? { binding_id: value.binding_id, conversation_key: value.conversation_key } : null; }
function validateWorkerAssignment(value, expected = {}) {
  if (!value || value.protocol_version !== WORKER_PROTOCOL_VERSION || value.kind !== 'task_assignment') return null;
  const assignmentId = safeId(value.assignment_id); const taskId = safeId(value.task_id); const workerId = safeWorkerId(value.worker_id);
  const attemptId = value.attempt_id == null ? null : safeId(value.attempt_id);
  const scope = value.scope;
  if (!assignmentId || !taskId || !workerId || (value.attempt_id != null && !attemptId) || value.role_intent !== 'worker' || !scope || !safeId(scope.server_id) || !safeId(scope.workspace_id) || typeof scope.project_root !== 'string' || scope.project_root.length > 0x400) return null;
  const target = validateWorkerTarget(value.target);
  if (!target || (expected.binding_id && target.binding_id !== expected.binding_id) || (expected.conversation_key && target.conversation_key !== expected.conversation_key)) return null;
  if ((expected.server_id && scope.server_id !== expected.server_id) || (expected.workspace_id && scope.workspace_id !== expected.workspace_id) || (expected.worker_id && workerId !== expected.worker_id)) return null;
  const scopeKey = workerScopeKey({ origin: expected.origin, serverId: scope.server_id, workspaceId: scope.workspace_id, workerId });
  if (!scopeKey) return null;
  if (!Number.isSafeInteger(value.revision) || value.revision < 1 || !['queued', 'acknowledged', 'completed', 'failed', 'cancelled'].includes(value.state)) return null;
  if (!value.payload || typeof value.payload !== 'object' || Array.isArray(value.payload) || utf8Bytes(JSON.stringify(value.payload)) > MAX_MESSAGE_BYTES) return null;
  const normalized = { protocol_version: WORKER_PROTOCOL_VERSION, kind: 'task_assignment', assignment_id: assignmentId, task_id: taskId, attempt_id: attemptId, worker_id: workerId, scope: { server_id: scope.server_id, workspace_id: scope.workspace_id, project_root: scope.project_root }, target, role_intent: 'worker', revision: value.revision, state: value.state, payload: value.payload, scope_key: scopeKey };
  normalized.assignment_key = workerAssignmentKey(normalized);
  return normalized.assignment_key ? normalized : null;
}
async function workerRequest({ origin, token, path, method = 'GET', body = null, fetchImpl = globalThis.fetch, timeoutMs = 10000 }) {
  const safeOrigin = allowedWorkerOrigin(origin);
  if (!safeOrigin || typeof token !== 'string' || !token) throw new Error('Invalid worker transport configuration');
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  try {
    const response = await fetchImpl(`${safeOrigin}${path}`, { method, headers: { Authorization: `Bearer ${token}`, Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined, redirect: 'error', signal: controller?.signal });
    if (!response.ok) { const error = new Error(`Worker transport HTTP ${response.status}`); error.code = [401, 403].includes(response.status) ? 'AUTHORIZATION_REJECTED' : 'SERVER_UNAVAILABLE'; throw error; }
    const parsed = await response.json();
    if (!parsed || typeof parsed !== 'object') throw new Error('Worker transport returned invalid JSON');
    return parsed;
  } finally { if (timer) clearTimeout(timer); }
}
async function fetchWorkerInbox({ origin, token, serverId, workspaceId, workerId, fetchImpl = globalThis.fetch, timeoutMs = 10000 }) {
  const body = await workerRequest({ origin, token, path: '/browser/worker/inbox', fetchImpl, timeoutMs });
  if (body.protocol_version !== WORKER_PROTOCOL_VERSION || !Array.isArray(body.assignments) || body.assignments.length > 256) throw new Error('Worker inbox schema rejected');
  const assignments = body.assignments.map(value => validateWorkerAssignment(value, { origin, server_id: serverId, workspace_id: workspaceId, worker_id: workerId }));
  if (assignments.some(value => !value)) throw new Error('Worker assignment schema rejected');
  return assignments;
}
async function updateWorkerAssignment({ origin, token, serverId, workspaceId, workerId, assignmentId, revision, attemptId, target, kind, outcome = null, summary = null, result = null, fetchImpl = globalThis.fetch, timeoutMs = 10000 }) {
  if (!safeId(assignmentId) || !Number.isSafeInteger(revision) || revision < 1 || !['ack', 'result'].includes(kind)) throw new Error('Invalid worker assignment update');
  if (!safeId(attemptId) || !validateWorkerTarget(target)) throw new Error('Invalid worker assignment binding');
  if (!safeId(serverId) || !safeId(workspaceId) || !safeWorkerId(workerId)) throw new Error('Explicit worker scope is required');
  if (kind === 'result' && !['completed', 'failed', 'cancelled'].includes(outcome)) throw new Error('Invalid worker assignment outcome');
  if (summary != null && (typeof summary !== 'string' || utf8Bytes(summary) > 2000)) throw new Error('Invalid worker assignment summary');
  if (result != null && (!result || typeof result !== 'object' || Array.isArray(result) || utf8Bytes(JSON.stringify(result)) > MAX_MESSAGE_BYTES)) throw new Error('Invalid worker result payload');
  return workerRequest({ origin, token, path: `/browser/worker/${kind}`, method: 'POST', body: { assignment_id: assignmentId, revision, attempt_id: attemptId, target, scope: { server_id: serverId, workspace_id: workspaceId, worker_id: workerId }, outcome, summary, result }, fetchImpl, timeoutMs });
}
function validateEvent(event) {
  if (!event || event.protocol_version !== CONTRACT_VERSION) return null;
  const eventId = safeId(event.event_id); const taskId = safeUuid(event.task_id);
  const cursor = safeCursor(event.cursor); const revision = safeId(event.revision);
  const eventKind = ['completion', 'correction', 'verification_update'].includes(event.event_kind) ? event.event_kind : null;
  const outcome = OUTCOMES.has(event.outcome) ? event.outcome : null;
  const observed = typeof event.server_observed_at === 'string' && !Number.isNaN(Date.parse(event.server_observed_at)) ? event.server_observed_at : null;
  const verification = ['unverified', 'verified'].includes(event.verification_status) ? event.verification_status : null;
  if (!eventId || !taskId || cursor === null || !revision || !eventKind || !outcome || !observed || !verification || !safeAgentId(event.agent_id)) return null;
  return {
    protocol_version: CONTRACT_VERSION,
    event_id: eventId,
    cursor,
    task_id: taskId,
    agent_label: boundedText(event.agent_label || 'agent', 120) || 'agent',
    agent_id: safeAgentId(event.agent_id),
    outcome,
    event_kind: eventKind,
    revision,
    server_observed_at: observed,
    verification_status: verification
  };
}
function validateFeed(feed, expected = {}) {
  if (!feed || feed.protocol_version !== CONTRACT_VERSION || safeCursor(feed.next_cursor) === null || !safeId(feed.server_id) || !safeId(feed.workspace_id) || !safeId(feed.subscription_id) || !safeId(feed.catalog_revision) || typeof feed.replay_gap !== 'boolean') return null;
  if ((expected.server_id && feed.server_id !== expected.server_id) || (expected.workspace_id && feed.workspace_id !== expected.workspace_id) || (expected.subscription_id && feed.subscription_id !== expected.subscription_id)) return null;
  if (!Array.isArray(feed.events) || feed.events.length > 50) return null;
  const events = feed.events.map(validateEvent);
  if (events.some(event => !event)) return null;
  const ids = new Set(); let previous = -1;
  for (const event of events) { if (event.cursor > feed.next_cursor || event.cursor < previous || ids.has(event.event_id)) return null; ids.add(event.event_id); previous = event.cursor; }
  return {
    protocol_version: CONTRACT_VERSION,
    server_id: feed.server_id,
    workspace_id: feed.workspace_id,
    subscription_id: feed.subscription_id,
    server_time: typeof feed.server_time === 'string' ? feed.server_time : null,
    next_cursor: feed.next_cursor,
    replay_gap: feed.replay_gap === true,
    first_cursor: safeCursor(feed.first_cursor),
    catalog_revision: safeId(feed.catalog_revision),
    events
  };
}
function fixedNotification(event) {
  return `Easy MCP notification: agent ${event.agent_id} reported task ${event.task_id} ${event.outcome}. Please inspect agent_task_status and independently verify the result.`;
}
function makeQueueItem(event, binding) {
  return {
    queue_id: `q:${event.event_id}:${binding.binding_id}`,
    binding_id: binding.binding_id,
    conversation_key: binding.conversation_key,
    source_server_key: binding.server_key,
    workspace_key: binding.workspace_key,
    event_ids: [event.event_id],
    task_id: event.task_id,
    agent_id: event.agent_id,
    origin: 'completion_event',
    message_text: fixedNotification(event),
    revision: 1,
    order_key: Date.now(),
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    paused: false,
    delivery_state: 'queued',
    delivery_mode: binding.delivery_mode || 'prepare_draft',
    user_edited: false,
    source_revision: event.revision,
    outcome_evidence: { event_id: event.event_id, outcome: event.outcome, verification_status: event.verification_status }
  };
}

class MemoryStore {
  constructor(seed = {}) { this.state = { version: 1, cursorByBinding: {}, events: {}, tombstones: {}, healthByBinding: {}, gapByBinding: {}, queue: [], bindings: [], settings: {}, ...seed }; }
  async read() { return JSON.parse(JSON.stringify(this.state)); }
  async write(next) { this.state = JSON.parse(JSON.stringify(next)); return this.read(); }
}

function reclaimTerminalState(state, needed = 1) {
  let reclaimed = 0;
  for (let index = 0; index < state.queue.length && reclaimed < needed;) {
    const item = state.queue[index];
    if (!RECLAIMABLE_STATES.has(item.delivery_state)) { index++; continue; }
    for (const eventId of item.event_ids || []) state.tombstones[tombstoneKey(item.binding_id, eventId)] = { reclaimed_at: new Date().toISOString(), queue_id: item.queue_id };
    state.queue.splice(index, 1); reclaimed++;
  }
  boundTombstones(state);
  return reclaimed;
}
function boundTombstones(state) { const tombstones = Object.keys(state.tombstones); for (const key of tombstones.slice(0, Math.max(0, tombstones.length - MAX_QUEUE_ITEMS))) delete state.tombstones[key]; }
function tombstoneKey(bindingId, eventId) { return `${bindingId}\0${eventId}`; }
function leaseForItem(state, item) { return Object.values(state.leases || {}).find(lease => lease.queue_ids?.includes(item.queue_id)); }
function invalidateLeases(state, predicate, reason = 'paused') {
  for (const [conversation, lease] of Object.entries(state.leases || {})) {
    if (!['active', 'prepared'].includes(lease.status) || !lease.queue_ids.some(queueId => { const item = state.queue.find(entry => entry.queue_id === queueId); return item && predicate(item); })) continue;
    const now = new Date().toISOString();
    for (const queueId of lease.queue_ids) {
      const item = state.queue.find(entry => entry.queue_id === queueId);
      if (item && item.attempt_id === lease.attempt_id) { item.delivery_state = 'uncertain'; item.paused = true; item.revision++; item.updated_at = now; }
    }
    lease.status = 'uncertain'; lease.reason = reason; lease.finished_at = now;
    state.history.push({ lease_id: lease.lease_id, conversation_key: conversation, outcome: 'uncertain', reason, queue_ids: lease.queue_ids, at: now });
    delete state.leases[conversation];
  }
}

class CompletionCoordinator {
  constructor(store = new MemoryStore()) { this.store = store; this.lock = Promise.resolve(); }
  async _update(mutator) {
    const operation = this.lock.then(async () => { const state = normalizeState(await this.store.read()); const result = await mutator(state); await this.store.write(state); return result; });
    this.lock = operation.catch(() => {}); return operation;
  }
  async addBinding(binding) {
    return this._update(state => {
      if (!binding?.binding_id || !binding.conversation_key || !binding.server_key || !binding.workspace_key || !binding.server_id || !binding.workspace_id || !binding.subscription_id) throw new Error('Explicit binding fields are required');
      const existing = state.bindings.findIndex(item => item.binding_id === binding.binding_id);
      const prior = existing >= 0 ? state.bindings[existing] : null;
      if (prior && (prior.server_key !== binding.server_key || prior.workspace_key !== binding.workspace_key || prior.conversation_key !== binding.conversation_key || (prior.target && binding.target && JSON.stringify(prior.target) !== JSON.stringify(binding.target)))) throw new Error('Binding destination is immutable');
      const value = { ...binding, paused: Boolean(binding.paused), delivery_mode: binding.delivery_mode === 'badge_only' ? 'badge_only' : 'prepare_draft', revision: Number(binding.revision) || 1 };
      if (existing >= 0) state.bindings[existing] = value; else state.bindings.push(value); return value;
    });
  }
  async setHealth(bindingId, health) { return this._update(state => { state.healthByBinding[bindingId] = { state: ['online', 'replay_gap', 'disconnected', 'authorization_rejected'].includes(health.state) ? health.state : 'disconnected', last_success: health.last_success || state.healthByBinding[bindingId]?.last_success || null, last_error: health.last_error || null }; return state.healthByBinding[bindingId]; }); }
  async acknowledgeGap(bindingId) { return this._update(state => { const gap = state.gapByBinding[bindingId]; if (!gap || !gap.active) return gap || null; gap.active = false; gap.acknowledged_at = new Date().toISOString(); return gap; }); }
  _assertMutationScope(state, item, bindingId, bindingRevision, expectedRevision = null) { if (!item) throw new Error('Queue item not found'); const binding = state.bindings.find(entry => entry.binding_id === item.binding_id); if (!binding || (bindingId != null && item.binding_id !== bindingId) || (bindingRevision != null && binding.revision !== bindingRevision) || (expectedRevision != null && item.revision !== expectedRevision)) throw new Error('Queue or binding revision conflict'); return binding; }
  async revokeBinding(bindingId, expectedBindingRevision = null) { return this._update(state => { const binding = state.bindings.find(item => item.binding_id === bindingId); if (!binding) throw new Error('Binding not found'); if (expectedBindingRevision != null && binding.revision !== expectedBindingRevision) throw new Error('Binding revision conflict'); binding.paused = true; binding.status = 'revoked'; binding.revision++; invalidateLeases(state, item => item.binding_id === bindingId, 'binding revoked'); for (const item of state.queue.filter(entry => entry.binding_id === bindingId && ['queued', 'paused', 'waiting_for_idle', 'waiting_for_empty_draft', 'waiting_for_target'].includes(entry.delivery_state))) { item.paused = true; item.delivery_state = 'waiting_for_target'; item.revision++; } return binding; }); }
  async ingest(bindingId, feed) {
    return this._update(state => {
      const binding = state.bindings.find(item => item.binding_id === bindingId);
      const valid = validateFeed(feed, binding || {});
      if (!binding || binding.status === 'revoked' || !valid) throw new Error('Unavailable or invalid completion feed');
      const previousCursor = state.cursorByBinding[bindingId];
      if (previousCursor !== undefined && valid.next_cursor < previousCursor) throw new Error('Completion cursor moved backwards');
      if (previousCursor !== undefined && valid.events.some(event => event.cursor <= previousCursor)) throw new Error('Completion page contains an old event cursor');
      const newItems = [];
      for (const event of valid.events) {
        const eventKey = `${bindingId}:${event.event_id}`;
        if (state.events[eventKey]) continue;
        if (state.tombstones[tombstoneKey(bindingId, event.event_id)]) continue;
        state.events[eventKey] = { ...event, binding_id: bindingId, received_at: new Date().toISOString() };
        const existingItem = state.queue.find(item => item.binding_id === bindingId && item.task_id === event.task_id && item.origin === 'completion_event' && item.delivery_state !== 'archived');
        if (event.event_kind === 'verification_update') { if (existingItem) { existingItem.outcome_evidence = { ...existingItem.outcome_evidence, verification_status: event.verification_status, verification_event_id: event.event_id }; existingItem.revision++; existingItem.updated_at = new Date().toISOString(); } continue; }
        if (existingItem && event.event_kind === 'correction' && !['handled', 'cancelled', 'uncertain'].includes(existingItem.delivery_state)) { existingItem.outcome_evidence = { event_id: event.event_id, outcome: event.outcome, verification_status: event.verification_status, correction: true }; existingItem.correction_pending = true; existingItem.source_revision = event.revision; existingItem.revision++; existingItem.updated_at = new Date().toISOString(); if (!existingItem.user_edited && !['preparing', 'prepared'].includes(existingItem.delivery_state)) existingItem.message_text = fixedNotification(event); continue; }
        if (state.queue.length >= MAX_QUEUE_ITEMS) reclaimTerminalState(state, 1);
        if (state.queue.length >= MAX_QUEUE_ITEMS) throw new Error('Queue capacity reached; archive or handle pending items before retrying');
        const item = makeQueueItem(event, binding); if (binding.paused || state.settings.pausedBindings?.[bindingId]) { item.paused = true; item.delivery_state = 'paused'; }
        state.queue.push(item); newItems.push(item);
      }
      state.cursorByBinding[bindingId] = valid.next_cursor;
      state.gapByBinding = state.gapByBinding || {}; const priorGap = state.gapByBinding[bindingId]; state.gapByBinding[bindingId] = valid.replay_gap ? { active: true, detected_at: priorGap?.detected_at || new Date().toISOString(), acknowledged_at: null } : (priorGap?.active ? priorGap : { active: false, acknowledged_at: priorGap?.acknowledged_at || null });
      const keys = Object.keys(state.events); if (keys.length > MAX_QUEUE_ITEMS * 2) for (const key of keys.slice(0, keys.length - MAX_QUEUE_ITEMS * 2)) delete state.events[key]; boundTombstones(state);
      return { events_added: newItems.length, replay_gap: valid.replay_gap, next_cursor: valid.next_cursor };
    });
  }
  async snapshot(conversation = null) {
    const state = normalizeState(await this.store.read());
    const queue = conversation ? state.queue.filter(item => item.conversation_key === conversation) : state.queue;
    const bindings = conversation ? state.bindings.filter(item => item.conversation_key === conversation) : state.bindings;
    const bindingIds = new Set(bindings.map(item => item.binding_id));
    const events = Object.fromEntries(Object.entries(state.events).filter(([, event]) => !conversation || bindingIds.has(event.binding_id)));
    const health = state.healthByBinding || {}; const gaps = state.gapByBinding || {};
    const attempts = Object.fromEntries(Object.entries(state.attempts || {}).filter(([, attempt]) => !conversation || bindingIds.has(attempt.binding_id) || attempt.conversation_key === conversation));
    const leases = Object.fromEntries(Object.entries(state.leases || {}).filter(([key, lease]) => !conversation || key === conversation));
    const history = (state.history || []).filter(entry => !conversation || entry.conversation_key === conversation || entry.queue_ids?.some(id => queue.some(item => item.queue_id === id))).slice(-100);
    const tombstones = Object.fromEntries(Object.entries(state.tombstones).filter(([key]) => !conversation || [...bindingIds].some(bindingId => key.startsWith(`${bindingId}\0`))));
    return { version: state.version, bindings, queue, events, attempts, leases, history, tombstones, globalPaused: Boolean(state.settings.globalPaused), cursorByBinding: conversation ? Object.fromEntries(Object.entries(state.cursorByBinding).filter(([id]) => bindingIds.has(id))) : state.cursorByBinding, healthByBinding: conversation ? Object.fromEntries(Object.entries(health).filter(([id]) => bindingIds.has(id))) : health, gapByBinding: conversation ? Object.fromEntries(Object.entries(gaps).filter(([id]) => bindingIds.has(id))) : gaps };
  }
  async addManual(bindingId, messageText, expectedBindingRevision = null) {
    const text = boundedText(messageText); if (!text || !text.trim()) throw new Error('Manual text must be non-empty and bounded');
    return this._update(state => {
      const binding = state.bindings.find(item => item.binding_id === bindingId); if (!binding || (expectedBindingRevision != null && binding.revision !== expectedBindingRevision)) throw new Error('Binding revision conflict');
      if (binding.status === 'revoked') throw new Error('Binding is revoked');
      if (state.queue.length >= MAX_QUEUE_ITEMS) reclaimTerminalState(state, 1);
      if (state.queue.length >= MAX_QUEUE_ITEMS) throw new Error('Queue capacity reached; archive or handle pending items before retrying');
      const paused = Boolean(binding.paused || state.settings.pausedBindings?.[bindingId] || state.settings.globalPaused); const now = new Date().toISOString(); const item = { queue_id: `q:user:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`, binding_id: bindingId, conversation_key: binding.conversation_key, source_server_key: binding.server_key, workspace_key: binding.workspace_key, event_ids: [], origin: 'user', message_text: text, revision: 1, order_key: Date.now(), created_at: now, updated_at: now, paused, delivery_state: paused ? 'paused' : 'queued', delivery_mode: binding.delivery_mode || 'prepare_draft' };
      state.queue.push(item); return item;
    });
  }
  async edit(queueId, messageText, expectedRevision, bindingId = null, bindingRevision = null) {
    const text = boundedText(messageText); if (!text || !text.trim()) throw new Error('Queue text must be non-empty and bounded');
    return this._update(state => { const item = state.queue.find(entry => entry.queue_id === queueId); this._assertMutationScope(state, item, bindingId, bindingRevision, expectedRevision); if (!['queued', 'paused'].includes(item.delivery_state)) throw new Error('Only unclaimed queue items can be edited'); item.message_text = text; item.user_edited = true; item.revision++; item.updated_at = new Date().toISOString(); return item; });
  }
  async beginAttempt(queueId, expectedRevision, attemptId, target = null) {
    return this._update(state => { const item = state.queue.find(entry => entry.queue_id === queueId); const binding = item && state.bindings.find(entry => entry.binding_id === item.binding_id); if (!item || item.revision !== expectedRevision || item.paused || item.delivery_state !== 'queued' || binding?.status === 'revoked' || state.settings.globalPaused) throw new Error('Queue item is not eligible for delivery'); if (!safeId(attemptId)) throw new Error('Attempt identity is invalid'); if (target && binding?.target && JSON.stringify(target) !== JSON.stringify(binding.target)) throw new Error('Exact target identity changed'); const existing = state.leases[item.conversation_key]; if (existing?.status === 'active' || existing?.status === 'prepared') throw new Error('Conversation delivery lease is held'); const now = new Date().toISOString(); item.attempt_id = attemptId; item.delivery_state = 'preparing'; item.revision++; item.updated_at = now; state.leases[item.conversation_key] = { lease_id: attemptId, attempt_id: attemptId, conversation_key: item.conversation_key, binding_id: item.binding_id, target: target ? JSON.parse(JSON.stringify(target)) : binding?.target || null, queue_ids: [item.queue_id], revisions: [expectedRevision], texts: [item.message_text], status: 'active', created_at: now }; state.attempts[attemptId] = { attempt_id: attemptId, binding_id: item.binding_id, conversation_key: item.conversation_key, queue_ids: [item.queue_id], state: 'preparing', started_at: now }; return item; });
  }
  async beginBatch(queueIds, expectedRevisions, attemptId, target = null) {
    return this._update(state => { if (!Array.isArray(queueIds) || !queueIds.length || queueIds.length > MAX_BATCH_ITEMS || !Array.isArray(expectedRevisions) || expectedRevisions.length !== queueIds.length || !safeId(attemptId)) throw new Error('Invalid batch lease'); const items = queueIds.map(id => state.queue.find(entry => entry.queue_id === id)); const first = items[0]; const binding = first && state.bindings.find(entry => entry.binding_id === first.binding_id); if (!first || !binding || binding.status === 'revoked' || state.settings.globalPaused || items.some((item, index) => !item || item.conversation_key !== first.conversation_key || item.binding_id !== first.binding_id || item.revision !== expectedRevisions[index] || item.paused || item.delivery_state !== 'queued')) throw new Error('Batch queue revision or destination conflict'); if (target && binding.target && JSON.stringify(target) !== JSON.stringify(binding.target)) throw new Error('Exact target identity changed'); const existing = state.leases[first.conversation_key]; if (existing?.status === 'active' || existing?.status === 'prepared') throw new Error('Conversation delivery lease is held'); const total = items.reduce((sum, item) => sum + utf8Bytes(item.message_text), 0); if (total > MAX_BATCH_BYTES) throw new Error('Batch byte limit reached'); const now = new Date().toISOString(); for (const item of items) { item.attempt_id = attemptId; item.delivery_state = 'preparing'; item.revision++; item.updated_at = now; } state.leases[first.conversation_key] = { lease_id: attemptId, attempt_id: attemptId, conversation_key: first.conversation_key, binding_id: first.binding_id, target: target ? JSON.parse(JSON.stringify(target)) : binding.target || null, queue_ids: queueIds.slice(), revisions: expectedRevisions.slice(), texts: items.map(item => item.message_text), mode: 'batch', status: 'active', created_at: now }; state.attempts[attemptId] = { attempt_id: attemptId, binding_id: first.binding_id, conversation_key: first.conversation_key, queue_ids: queueIds.slice(), state: 'preparing', started_at: now }; return state.leases[first.conversation_key]; });
  }
  async finishAttempt(queueId, attemptId, stateName) {
    return this._update(state => { const item = state.queue.find(entry => entry.queue_id === queueId); const lease = item && state.leases[item.conversation_key]; if (!item || item.attempt_id !== attemptId || !lease || lease.lease_id !== attemptId || !['active', 'prepared'].includes(lease.status)) throw new Error('Attempt ownership changed'); if (!['prepared', 'uncertain', 'failed'].includes(stateName) || ['handled', 'cancelled', 'archived'].includes(item.delivery_state)) throw new Error('Invalid attempt result'); const now = new Date().toISOString(); for (const queueIdInLease of lease.queue_ids) { const leasedItem = state.queue.find(entry => entry.queue_id === queueIdInLease); if (leasedItem && leasedItem.attempt_id === attemptId && (stateName !== 'prepared' || leasedItem.delivery_state !== 'handled')) { leasedItem.delivery_state = stateName; leasedItem.updated_at = now; leasedItem.revision++; } } const attempt = state.attempts[attemptId] || {}; state.attempts[attemptId] = { ...attempt, state: stateName, finished_at: now }; lease.status = stateName; lease.finished_at = now; if (stateName !== 'prepared') { state.history.push({ lease_id: attemptId, conversation_key: item.conversation_key, binding_id: item.binding_id, outcome: stateName, queue_ids: lease.queue_ids, at: now }); delete state.leases[item.conversation_key]; } return item; });
  }
  async recoverAfterRestart() { return this._update(state => { const recovered = []; for (const [conversation, lease] of Object.entries(state.leases || {})) { if (!['active', 'prepared'].includes(lease.status)) { delete state.leases[conversation]; continue; } const now = new Date().toISOString(); for (const queueId of lease.queue_ids) { const item = state.queue.find(entry => entry.queue_id === queueId); if (item && item.attempt_id === lease.attempt_id) { item.delivery_state = 'uncertain'; item.paused = true; item.revision++; item.updated_at = now; } } state.attempts[lease.attempt_id] = { ...(state.attempts[lease.attempt_id] || {}), state: 'uncertain', recovered_at: now }; state.history.push({ lease_id: lease.lease_id, conversation_key: conversation, binding_id: lease.binding_id, outcome: 'uncertain', reason: 'restart recovery', queue_ids: lease.queue_ids, at: now }); recovered.push(lease.lease_id); delete state.leases[conversation]; } return recovered; }); }
  async setState(queueId, action, expectedRevision = null, bindingId = null, bindingRevision = null) {
    return this._update(state => { const item = state.queue.find(entry => entry.queue_id === queueId); const binding = this._assertMutationScope(state, item, bindingId, bindingRevision, expectedRevision); if (binding?.status === 'revoked' && action !== 'cancel') throw new Error('Binding is revoked');
      if (action === 'pause') { if (['cancelled', 'handled', 'archived', 'failed', 'expired', 'uncertain', 'prepared'].includes(item.delivery_state)) throw new Error('Only non-terminal queue items can pause'); item.paused = true; item.delivery_state = 'paused'; } else if (action === 'resume') { if (item.delivery_state !== 'paused') throw new Error('Only paused queue items can resume'); item.paused = false; item.delivery_state = 'queued'; } else if (action === 'cancel') { if (['cancelled', 'handled', 'archived'].includes(item.delivery_state)) throw new Error('Queue item is already terminal'); invalidateLeases(state, entry => entry.queue_id === queueId, 'queue item cancelled'); item.paused = true; item.delivery_state = 'cancelled'; } else throw new Error('Unsupported queue action');
      if (action === 'cancel') { for (const eventId of item.event_ids || []) state.tombstones[tombstoneKey(item.binding_id, eventId)] = { cancelled_at: new Date().toISOString(), queue_id: item.queue_id }; boundTombstones(state); }
      item.revision++; item.updated_at = new Date().toISOString(); return item; });
  }
  async pause(scope, value, paused = true) { return this._update(state => { state.settings.pausedBindings = state.settings.pausedBindings || {}; if (scope === 'global') { state.settings.globalPaused = paused; if (paused) invalidateLeases(state, () => true, 'global pause'); } else if (scope === 'binding') { state.settings.pausedBindings[value] = paused; const binding = state.bindings.find(item => item.binding_id === value); if (binding) binding.paused = paused; if (paused) invalidateLeases(state, item => item.binding_id === value, 'binding paused'); } else if (scope === 'conversation' && paused) invalidateLeases(state, item => item.conversation_key === value, 'conversation paused'); for (const item of state.queue) { const matches = scope === 'item' ? item.queue_id === value : scope === 'conversation' ? item.conversation_key === value : scope === 'binding' ? item.binding_id === value : false; if (matches && !['handled', 'archived', 'cancelled', 'failed', 'expired', 'uncertain', 'prepared'].includes(item.delivery_state)) { item.paused = paused; item.delivery_state = paused ? 'paused' : 'queued'; item.revision++; } } return { scope, value, paused }; }); }
  async markHandled(queueId, expectedRevision, bindingId = null, bindingRevision = null) { return this._update(state => { const item = state.queue.find(entry => entry.queue_id === queueId); this._assertMutationScope(state, item, bindingId, bindingRevision, expectedRevision); if (['cancelled', 'archived', 'handled', 'preparing'].includes(item.delivery_state)) throw new Error('Queue item is already active or terminal'); const lease = leaseForItem(state, item); if (lease && lease.status === 'active') throw new Error('Active delivery lease requires an explicit result'); item.paused = true; item.delivery_state = 'handled'; item.handled_at = new Date().toISOString(); item.revision++; item.updated_at = item.handled_at; if (lease) { lease.status = 'handled'; state.history.push({ lease_id: lease.lease_id, conversation_key: item.conversation_key, binding_id: item.binding_id, outcome: 'handled', queue_ids: lease.queue_ids, at: item.handled_at }); delete state.leases[item.conversation_key]; } return item; }); }
  async archive(queueId, expectedRevision, bindingId = null, bindingRevision = null) { return this._update(state => { const index = state.queue.findIndex(entry => entry.queue_id === queueId); const item = state.queue[index]; this._assertMutationScope(state, item, bindingId, bindingRevision, expectedRevision); if (!['handled', 'cancelled', 'failed', 'expired', 'uncertain', 'prepared'].includes(item.delivery_state)) throw new Error('Only reviewed or terminal items can be archived'); const lease = leaseForItem(state, item); if (lease?.status === 'active') throw new Error('Active delivery lease requires an explicit result'); item.delivery_state = 'archived'; item.archived_at = new Date().toISOString(); for (const eventId of item.event_ids || []) state.tombstones[tombstoneKey(item.binding_id, eventId)] = { archived_at: item.archived_at, queue_id: item.queue_id }; state.queue.splice(index, 1); if (lease) delete state.leases[item.conversation_key]; boundTombstones(state); return { ...item }; }); }
  async reorder(queueId, direction, expectedRevision = null, bindingId = null, bindingRevision = null) {
    return this._update(state => { const index = state.queue.findIndex(item => item.queue_id === queueId); if (index < 0) throw new Error('Queue item not found'); const current = state.queue[index]; this._assertMutationScope(state, current, bindingId, bindingRevision, expectedRevision); const lease = leaseForItem(state, current); if (lease?.status === 'active' || lease?.status === 'prepared') throw new Error('Active delivery lease cannot reorder'); const conversation = current.conversation_key; const sameConversation = state.queue.map((item, i) => item.conversation_key === conversation ? i : -1).filter(i => i >= 0); const position = sameConversation.indexOf(index); const other = sameConversation[position + (direction === 'up' ? -1 : 1)]; if (other === undefined) return current;
      [state.queue[index], state.queue[other]] = [state.queue[other], state.queue[index]]; state.queue.forEach((item, i) => { item.order_key = i; item.updated_at = new Date().toISOString(); }); state.queue[index].revision++; state.queue[other].revision++; return state.queue[other]; });
  }
  async batch(conversation, limit = MAX_BATCH_ITEMS) {
    const state = normalizeState(await this.store.read()); const items = state.queue.filter(item => item.conversation_key === conversation && !item.paused && item.delivery_state === 'queued').slice(0, Math.min(limit, MAX_BATCH_ITEMS));
    const selected = []; let bytes = 0;
    for (const item of items) { const next = utf8Bytes(item.message_text) + (selected.length ? 2 : 0); if (bytes + next > MAX_BATCH_BYTES) break; selected.push(item); bytes += next; }
    return { queue_ids: selected.map(item => item.queue_id), text: selected.map(item => item.message_text).join('\n\n'), bytes };
  }
}

function normalizeState(value) {
  const state = value && typeof value === 'object' ? value : {};
  const rawTombstones = state.tombstones && typeof state.tombstones === 'object' ? state.tombstones : {};
  const migratedTombstones = {};
  for (const [key, tombstone] of Object.entries(rawTombstones)) {
    if (key.includes('\0')) { migratedTombstones[key] = tombstone; continue; }
    const bindingIds = new Set((Array.isArray(state.queue) ? state.queue : []).filter(item => (item.event_ids || []).includes(key)).map(item => item.binding_id));
    for (const event of Object.values(state.events && typeof state.events === 'object' ? state.events : {})) if (event?.event_id === key && event.binding_id) bindingIds.add(event.binding_id);
    for (const bindingId of bindingIds) migratedTombstones[tombstoneKey(bindingId, key)] = tombstone;
  }
  return { version: 1, cursorByBinding: {}, events: {}, tombstones: migratedTombstones, healthByBinding: {}, gapByBinding: {}, queue: [], bindings: [], settings: {}, attempts: {}, leases: {}, history: [], ...state,
    cursorByBinding: state.cursorByBinding && typeof state.cursorByBinding === 'object' ? state.cursorByBinding : {},
    events: state.events && typeof state.events === 'object' ? state.events : {},
    tombstones: migratedTombstones, healthByBinding: state.healthByBinding && typeof state.healthByBinding === 'object' ? state.healthByBinding : {}, gapByBinding: state.gapByBinding && typeof state.gapByBinding === 'object' ? state.gapByBinding : {},
    attempts: state.attempts && typeof state.attempts === 'object' ? state.attempts : {}, leases: state.leases && typeof state.leases === 'object' ? state.leases : {}, history: Array.isArray(state.history) ? state.history.slice(-MAX_QUEUE_ITEMS) : [],
    queue: Array.isArray(state.queue) ? state.queue : [], bindings: Array.isArray(state.bindings) ? state.bindings : [] };
}

const api = { CONTRACT_VERSION, WORKER_PROTOCOL_VERSION, MAX_QUEUE_ITEMS, MAX_MESSAGE_BYTES, MAX_BATCH_ITEMS, MAX_BATCH_BYTES, MemoryStore, CompletionCoordinator, validateEvent, validateFeed, conversationKey, parseChatConversationUrl, serverKey, allowedObserverOrigin, allowedWorkerOrigin, safeId, safeWorkerId, workerScopeKey, workerAssignmentKey, fetchCompletionPage, validateWorkerAssignment, fetchWorkerInbox, updateWorkerAssignment, fixedNotification, boundedText, normalizeState };
if (typeof module !== 'undefined') module.exports = api;
if (typeof globalThis !== 'undefined') globalThis.EasyMcpBrowserCore = api;
