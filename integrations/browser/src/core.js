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

function utf8Bytes(value) {
  const text = String(value);
  if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(text).length;
  return unescape(encodeURIComponent(text)).length;
}
function boundedText(value, max = MAX_MESSAGE_BYTES) {
  return typeof value === 'string' && utf8Bytes(value) <= max ? value : null;
}
function safeId(value) { return typeof value === 'string' && /^[A-Za-z0-9._:-]{1,160}$/.test(value) ? value : null; }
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
function validateEvent(event) {
  if (!event || event.protocol_version !== CONTRACT_VERSION) return null;
  const eventId = safeId(event.event_id); const taskId = safeId(event.task_id);
  const outcome = OUTCOMES.has(event.outcome) ? event.outcome : null;
  const observed = typeof event.server_observed_at === 'string' && !Number.isNaN(Date.parse(event.server_observed_at)) ? event.server_observed_at : null;
  if (!eventId || !taskId || !outcome || !observed) return null;
  return {
    protocol_version: CONTRACT_VERSION,
    event_id: eventId,
    task_id: taskId,
    agent_label: boundedText(event.agent_label || 'agent', 120) || 'agent',
    agent_id: safeId(event.agent_id),
    outcome,
    server_observed_at: observed,
    verification_status: ['reported', 'verified', 'unknown'].includes(event.verification_status) ? event.verification_status : 'unknown'
  };
}
function validateFeed(feed) {
  if (!feed || feed.protocol_version !== CONTRACT_VERSION || typeof feed.next_cursor !== 'string') return null;
  return {
    protocol_version: CONTRACT_VERSION,
    server_time: typeof feed.server_time === 'string' ? feed.server_time : null,
    next_cursor: feed.next_cursor.slice(0, 512),
    replay_gap: feed.replay_gap === true,
    events: Array.isArray(feed.events) ? feed.events.map(validateEvent).filter(Boolean).slice(0, 50) : []
  };
}
function fixedNotification(event) {
  const id = event.task_id.slice(0, 12);
  return `Easy MCP notification: ${event.agent_label} reported task ${id} ${event.outcome}. Please inspect agent_task_status and independently verify the result.`;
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
    outcome_evidence: { event_id: event.event_id, outcome: event.outcome, verification_status: event.verification_status }
  };
}

class MemoryStore {
  constructor(seed = {}) { this.state = { version: 1, cursorByBinding: {}, events: {}, queue: [], bindings: [], settings: {}, ...seed }; }
  async read() { return JSON.parse(JSON.stringify(this.state)); }
  async write(next) { this.state = JSON.parse(JSON.stringify(next)); return this.read(); }
}

class CompletionCoordinator {
  constructor(store = new MemoryStore()) { this.store = store; }
  async addBinding(binding) {
    const state = await this.store.read();
    if (!binding?.binding_id || !binding.conversation_key || !binding.server_key || !binding.workspace_key) throw new Error('Explicit binding fields are required');
    const existing = state.bindings.findIndex(item => item.binding_id === binding.binding_id);
    const value = { ...binding, paused: Boolean(binding.paused), delivery_mode: binding.delivery_mode === 'badge_only' ? 'badge_only' : 'prepare_draft', revision: Number(binding.revision) || 1 };
    if (existing >= 0) state.bindings[existing] = value; else state.bindings.push(value);
    await this.store.write(state); return value;
  }
  async ingest(bindingId, feed) {
    const state = await this.store.read(); const binding = state.bindings.find(item => item.binding_id === bindingId);
    const valid = validateFeed(feed);
    if (!binding || !valid) throw new Error('Unavailable or invalid completion feed');
    const newItems = [];
    for (const event of valid.events) {
      const eventKey = `${bindingId}:${event.event_id}`;
      if (state.events[eventKey]) continue;
      state.events[eventKey] = { ...event, binding_id: bindingId, received_at: new Date().toISOString() };
      if (!binding.paused && binding.delivery_mode !== 'badge_only') {
        const item = makeQueueItem(event, binding);
        state.queue.push(item); newItems.push(item);
      }
    }
    state.cursorByBinding[bindingId] = valid.next_cursor;
    if (state.queue.length > MAX_QUEUE_ITEMS) state.queue = state.queue.slice(-MAX_QUEUE_ITEMS);
    await this.store.write(state);
    return { events_added: newItems.length, replay_gap: valid.replay_gap, next_cursor: valid.next_cursor };
  }
  async snapshot(conversation = null) {
    const state = await this.store.read();
    const queue = conversation ? state.queue.filter(item => item.conversation_key === conversation) : state.queue;
    return { version: state.version, bindings: conversation ? state.bindings.filter(item => item.conversation_key === conversation) : state.bindings, queue, events: state.events };
  }
  async addManual(bindingId, messageText) {
    const text = boundedText(messageText); if (!text || !text.trim()) throw new Error('Manual text must be non-empty and bounded');
    const state = await this.store.read(); const binding = state.bindings.find(item => item.binding_id === bindingId); if (!binding) throw new Error('Binding not found');
    const now = new Date().toISOString(); const item = { queue_id: `q:user:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`, binding_id: bindingId, conversation_key: binding.conversation_key, source_server_key: binding.server_key, workspace_key: binding.workspace_key, event_ids: [], origin: 'user', message_text: text, revision: 1, order_key: Date.now(), created_at: now, updated_at: now, paused: false, delivery_state: 'queued', delivery_mode: binding.delivery_mode || 'prepare_draft' };
    state.queue.push(item); if (state.queue.length > MAX_QUEUE_ITEMS) state.queue = state.queue.slice(-MAX_QUEUE_ITEMS); await this.store.write(state); return item;
  }
  async edit(queueId, messageText, expectedRevision) {
    const text = boundedText(messageText); if (!text || !text.trim()) throw new Error('Queue text must be non-empty and bounded');
    const state = await this.store.read(); const item = state.queue.find(entry => entry.queue_id === queueId);
    if (!item || item.revision !== expectedRevision) throw new Error('Queue revision conflict');
    item.message_text = text; item.revision++; item.updated_at = new Date().toISOString();
    await this.store.write(state); return item;
  }
  async setState(queueId, action) {
    const state = await this.store.read(); const item = state.queue.find(entry => entry.queue_id === queueId);
    if (!item) throw new Error('Queue item not found');
    if (action === 'pause') { item.paused = true; item.delivery_state = 'paused'; }
    else if (action === 'resume') { item.paused = false; item.delivery_state = 'queued'; }
    else if (action === 'cancel') { item.paused = true; item.delivery_state = 'cancelled'; }
    else throw new Error('Unsupported queue action');
    item.revision++; item.updated_at = new Date().toISOString(); await this.store.write(state); return item;
  }
  async reorder(queueId, direction) {
    const state = await this.store.read(); const index = state.queue.findIndex(item => item.queue_id === queueId);
    const other = index + (direction === 'up' ? -1 : 1);
    if (index < 0 || other < 0 || other >= state.queue.length) return state.queue[index];
    [state.queue[index], state.queue[other]] = [state.queue[other], state.queue[index]];
    state.queue.forEach((item, i) => { item.order_key = i; item.updated_at = new Date().toISOString(); });
    await this.store.write(state); return state.queue[other];
  }
  async batch(conversation, limit = MAX_BATCH_ITEMS) {
    const state = await this.store.read(); const items = state.queue.filter(item => item.conversation_key === conversation && !item.paused && item.delivery_state === 'queued').slice(0, Math.min(limit, MAX_BATCH_ITEMS));
    const selected = []; let bytes = 0;
    for (const item of items) { const next = utf8Bytes(item.message_text) + (selected.length ? 2 : 0); if (bytes + next > MAX_BATCH_BYTES) break; selected.push(item); bytes += next; }
    return { queue_ids: selected.map(item => item.queue_id), text: selected.map(item => item.message_text).join('\n\n'), bytes };
  }
}

const api = { CONTRACT_VERSION, MAX_QUEUE_ITEMS, MAX_MESSAGE_BYTES, MAX_BATCH_ITEMS, MAX_BATCH_BYTES, MemoryStore, CompletionCoordinator, validateEvent, validateFeed, conversationKey, serverKey, fixedNotification, boundedText };
if (typeof module !== 'undefined') module.exports = api;
if (typeof globalThis !== 'undefined') globalThis.EasyMcpBrowserCore = api;
