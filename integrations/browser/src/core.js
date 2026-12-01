'use strict';

// Browser completion contract v1. This file is dependency-free so the same
// code can be required by mock tests and loaded by Chrome/Firefox backgrounds.
const CONTRACT_VERSION = 1;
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
function safeOrigin(value) {
  try { const u = new URL(value); return ['https:', 'http:'].includes(u.protocol) && !u.username && !u.password ? u.origin : null; } catch { return null; }
}
function conversationKey({ profile = 'normal', origin, id }) {
  const o = safeOrigin(origin); const c = safeConversationId(id);
  return o && c ? `${profile}:${o}:conversation:${c}` : null;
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
async function fetchCompletionPage({ origin, token, afterCursor = 0, limit = 50, fetchImpl = globalThis.fetch, timeoutMs = 10000 }) {
  const safeOrigin = allowedObserverOrigin(origin);
  if (!safeOrigin || typeof token !== 'string' || !token || !Number.isSafeInteger(afterCursor) || afterCursor < 0) throw new Error('Invalid observer transport configuration');
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  try {
    const response = await fetchImpl(`${safeOrigin}/browser/completions?after_cursor=${afterCursor}&limit=${Math.min(50, Math.max(1, Number(limit) || 50))}`, { method: 'GET', headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' }, redirect: 'error', signal: controller?.signal });
    if (!response.ok) { const error = new Error(`Observer transport HTTP ${response.status}`); error.code = [401, 403].includes(response.status) ? 'AUTHORIZATION_REJECTED' : 'SERVER_UNAVAILABLE'; throw error; }
    const raw = await response.text(); if (utf8Bytes(raw) > 1024 * 1024) throw new Error('Observer response exceeds 1 MiB');
    let body; try { body = JSON.parse(raw); } catch { throw new Error('Observer transport returned invalid JSON'); }
    const valid = validateFeed(body); if (!valid) throw new Error('Observer transport schema rejected'); return valid;
  } finally { if (timer) clearTimeout(timer); }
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
function tombstoneKey(bindingId, eventId) { return `${bindingId}\0${eventId}`; }
function boundTombstones(state) { const tombstones = Object.keys(state.tombstones); for (const key of tombstones.slice(0, Math.max(0, tombstones.length - MAX_QUEUE_ITEMS))) delete state.tombstones[key]; }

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
      const value = { ...binding, paused: Boolean(binding.paused), delivery_mode: binding.delivery_mode === 'badge_only' ? 'badge_only' : 'prepare_draft', revision: Number(binding.revision) || 1 };
      if (existing >= 0) state.bindings[existing] = value; else state.bindings.push(value); return value;
    });
  }
  async setHealth(bindingId, health) { return this._update(state => { state.healthByBinding[bindingId] = { state: ['online', 'replay_gap', 'disconnected', 'authorization_rejected'].includes(health.state) ? health.state : 'disconnected', last_success: health.last_success || state.healthByBinding[bindingId]?.last_success || null, last_error: health.last_error || null }; return state.healthByBinding[bindingId]; }); }
  async acknowledgeGap(bindingId) { return this._update(state => { const gap = state.gapByBinding[bindingId]; if (!gap || !gap.active) return gap || null; gap.active = false; gap.acknowledged_at = new Date().toISOString(); return gap; }); }
  async revokeBinding(bindingId) { return this._update(state => { const binding = state.bindings.find(item => item.binding_id === bindingId); if (!binding) throw new Error('Binding not found'); binding.paused = true; binding.status = 'revoked'; binding.revision++; for (const item of state.queue.filter(entry => entry.binding_id === bindingId && ['queued', 'paused', 'waiting_for_idle', 'waiting_for_empty_draft', 'waiting_for_target'].includes(entry.delivery_state))) { item.paused = true; item.delivery_state = 'waiting_for_target'; item.revision++; } return binding; }); }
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
        if (existingItem && event.event_kind === 'correction' && !['handled', 'cancelled', 'uncertain'].includes(existingItem.delivery_state)) { existingItem.outcome_evidence = { event_id: event.event_id, outcome: event.outcome, verification_status: event.verification_status, correction: true }; existingItem.correction_pending = true; existingItem.source_revision = event.revision; existingItem.revision++; existingItem.updated_at = new Date().toISOString(); if (!existingItem.user_edited) existingItem.message_text = fixedNotification(event); continue; }
        if (state.queue.length >= MAX_QUEUE_ITEMS) reclaimTerminalState(state, 1);
        if (state.queue.length >= MAX_QUEUE_ITEMS) throw new Error('Queue capacity reached; archive or handle pending items before retrying');
        const item = makeQueueItem(event, binding); if (binding.paused) { item.paused = true; item.delivery_state = 'paused'; }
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
    return { version: state.version, bindings, queue, events, cursorByBinding: conversation ? Object.fromEntries(Object.entries(state.cursorByBinding).filter(([id]) => bindingIds.has(id))) : state.cursorByBinding, healthByBinding: conversation ? Object.fromEntries(Object.entries(health).filter(([id]) => bindingIds.has(id))) : health, gapByBinding: conversation ? Object.fromEntries(Object.entries(gaps).filter(([id]) => bindingIds.has(id))) : gaps };
  }
  async addManual(bindingId, messageText) {
    const text = boundedText(messageText); if (!text || !text.trim()) throw new Error('Manual text must be non-empty and bounded');
    return this._update(state => {
      const binding = state.bindings.find(item => item.binding_id === bindingId); if (!binding) throw new Error('Binding not found');
      if (binding.status === 'revoked') throw new Error('Binding is revoked');
      if (state.queue.length >= MAX_QUEUE_ITEMS) reclaimTerminalState(state, 1);
      if (state.queue.length >= MAX_QUEUE_ITEMS) throw new Error('Queue capacity reached; archive or handle pending items before retrying');
      const now = new Date().toISOString(); const item = { queue_id: `q:user:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`, binding_id: bindingId, conversation_key: binding.conversation_key, source_server_key: binding.server_key, workspace_key: binding.workspace_key, event_ids: [], origin: 'user', message_text: text, revision: 1, order_key: Date.now(), created_at: now, updated_at: now, paused: false, delivery_state: 'queued', delivery_mode: binding.delivery_mode || 'prepare_draft' };
      state.queue.push(item); return item;
    });
  }
  async edit(queueId, messageText, expectedRevision) {
    const text = boundedText(messageText); if (!text || !text.trim()) throw new Error('Queue text must be non-empty and bounded');
    return this._update(state => { const item = state.queue.find(entry => entry.queue_id === queueId); if (!item || item.revision !== expectedRevision) throw new Error('Queue revision conflict'); item.message_text = text; item.user_edited = true; item.revision++; item.updated_at = new Date().toISOString(); return item; });
  }
  async beginAttempt(queueId, expectedRevision, attemptId) {
    return this._update(state => { const item = state.queue.find(entry => entry.queue_id === queueId); if (!item || item.revision !== expectedRevision || item.paused || item.delivery_state !== 'queued') throw new Error('Queue item is not eligible for delivery'); if (!safeId(attemptId)) throw new Error('Attempt identity is invalid'); item.attempt_id = attemptId; item.delivery_state = 'preparing'; item.revision++; item.updated_at = new Date().toISOString(); return item; });
  }
  async finishAttempt(queueId, attemptId, stateName) {
    return this._update(state => { const item = state.queue.find(entry => entry.queue_id === queueId); if (!item || item.attempt_id !== attemptId) throw new Error('Attempt ownership changed'); if (!['prepared', 'uncertain', 'failed'].includes(stateName)) throw new Error('Invalid attempt result'); item.delivery_state = stateName; item.updated_at = new Date().toISOString(); return item; });
  }
  async setState(queueId, action) {
    return this._update(state => { const item = state.queue.find(entry => entry.queue_id === queueId); if (!item) throw new Error('Queue item not found'); const binding = state.bindings.find(entry => entry.binding_id === item.binding_id); if (binding?.status === 'revoked' && action !== 'cancel') throw new Error('Binding is revoked');
      if (action === 'pause') { if (['cancelled', 'handled', 'archived', 'failed', 'expired', 'uncertain', 'prepared'].includes(item.delivery_state)) throw new Error('Only non-terminal queue items can pause'); item.paused = true; item.delivery_state = 'paused'; } else if (action === 'resume') { if (item.delivery_state !== 'paused') throw new Error('Only paused queue items can resume'); item.paused = false; item.delivery_state = 'queued'; } else if (action === 'cancel') { if (['cancelled', 'handled', 'archived'].includes(item.delivery_state)) throw new Error('Queue item is already terminal'); item.paused = true; item.delivery_state = 'cancelled'; } else throw new Error('Unsupported queue action');
      if (action === 'cancel') { for (const eventId of item.event_ids || []) state.tombstones[tombstoneKey(item.binding_id, eventId)] = { cancelled_at: new Date().toISOString(), queue_id: item.queue_id }; boundTombstones(state); }
      item.revision++; item.updated_at = new Date().toISOString(); return item; });
  }
  async markHandled(queueId, expectedRevision) { return this._update(state => { const item = state.queue.find(entry => entry.queue_id === queueId); if (!item || item.revision !== expectedRevision) throw new Error('Queue revision conflict'); if (['cancelled', 'archived', 'handled'].includes(item.delivery_state)) throw new Error('Queue item is already terminal'); item.paused = true; item.delivery_state = 'handled'; item.handled_at = new Date().toISOString(); item.revision++; item.updated_at = item.handled_at; return item; }); }
  async archive(queueId, expectedRevision) { return this._update(state => { const index = state.queue.findIndex(entry => entry.queue_id === queueId); const item = state.queue[index]; if (!item || item.revision !== expectedRevision) throw new Error('Queue revision conflict'); if (!['handled', 'cancelled', 'failed', 'expired', 'uncertain', 'prepared'].includes(item.delivery_state)) throw new Error('Only reviewed or terminal items can be archived'); item.delivery_state = 'archived'; item.archived_at = new Date().toISOString(); for (const eventId of item.event_ids || []) state.tombstones[tombstoneKey(item.binding_id, eventId)] = { archived_at: item.archived_at, queue_id: item.queue_id }; state.queue.splice(index, 1); boundTombstones(state); return { ...item }; }); }
  async reorder(queueId, direction) {
    return this._update(state => { const index = state.queue.findIndex(item => item.queue_id === queueId); if (index < 0) return null; const conversation = state.queue[index].conversation_key; const sameConversation = state.queue.map((item, i) => item.conversation_key === conversation ? i : -1).filter(i => i >= 0); const position = sameConversation.indexOf(index); const other = sameConversation[position + (direction === 'up' ? -1 : 1)]; if (other === undefined) return state.queue[index];
      [state.queue[index], state.queue[other]] = [state.queue[other], state.queue[index]]; state.queue.forEach((item, i) => { item.order_key = i; item.updated_at = new Date().toISOString(); }); return state.queue[other]; });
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
  return { version: 1, cursorByBinding: {}, events: {}, tombstones: migratedTombstones, healthByBinding: {}, gapByBinding: {}, queue: [], bindings: [], settings: {}, ...state,
    cursorByBinding: state.cursorByBinding && typeof state.cursorByBinding === 'object' ? state.cursorByBinding : {},
    events: state.events && typeof state.events === 'object' ? state.events : {},
    tombstones: migratedTombstones, healthByBinding: state.healthByBinding && typeof state.healthByBinding === 'object' ? state.healthByBinding : {}, gapByBinding: state.gapByBinding && typeof state.gapByBinding === 'object' ? state.gapByBinding : {},
    queue: Array.isArray(state.queue) ? state.queue : [], bindings: Array.isArray(state.bindings) ? state.bindings : [] };
}

const api = { CONTRACT_VERSION, MAX_QUEUE_ITEMS, MAX_MESSAGE_BYTES, MAX_BATCH_ITEMS, MAX_BATCH_BYTES, MemoryStore, CompletionCoordinator, validateEvent, validateFeed, conversationKey, serverKey, allowedObserverOrigin, fetchCompletionPage, fixedNotification, boundedText, normalizeState };
if (typeof module !== 'undefined') module.exports = api;
if (typeof globalThis !== 'undefined') globalThis.EasyMcpBrowserCore = api;
