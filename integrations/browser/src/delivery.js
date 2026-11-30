'use strict';

// Plan 05 next-generation delivery model. This module is deliberately
// transport-agnostic and ships with no real ChatGPT insertion or Send path.
const DELIVERY_VERSION = 2;
const MAX_ITEMS = 500;
const MAX_MESSAGE_BYTES = 16 * 1024;
const MAX_BATCH_ITEMS = 20;
const MAX_BATCH_BYTES = 8 * 1024;
const TERMINAL = new Set(['handled', 'archived', 'cancelled', 'failed', 'expired', 'uncertain']);
const ACTIVE = new Set(['queued', 'paused', 'waiting_for_target', 'waiting_for_idle', 'waiting_for_empty_draft', 'preparing', 'prepared']);

function bytes(value) { const text = String(value); return typeof TextEncoder === 'undefined' ? unescape(encodeURIComponent(text)).length : new TextEncoder().encode(text).length; }
function text(value) { return typeof value === 'string' && bytes(value) <= MAX_MESSAGE_BYTES && value.trim() ? value : null; }
function identity(value) { return typeof value === 'string' && value.length > 0 && value.length <= 256 ? value : null; }
function clone(value) { return JSON.parse(JSON.stringify(value)); }
function sameTarget(a, b) { return Boolean(a && b && a.profile === b.profile && a.window_id === b.window_id && a.tab_id === b.tab_id && a.origin === b.origin && a.conversation_id === b.conversation_id && a.document_id === b.document_id); }
function validTarget(value) { return Boolean(value && identity(value.profile) && identity(value.window_id) && identity(value.tab_id) && identity(value.origin) && identity(value.conversation_id) && identity(value.document_id)); }
function partitionKey(binding) { return `${binding.profile}:${binding.server_key}:${binding.workspace_key}:${binding.conversation_key}`; }

class DurableMemoryStore {
  constructor(seed = {}) { this.state = normalize(seed); this.lock = Promise.resolve(); }
  async read() { return clone(this.state); }
  async write(value) { this.state = normalize(value); return this.read(); }
  async update(fn) { const run = this.lock.then(async () => { const next = normalize(await this.read()); const result = await fn(next); await this.write(next); return result; }); this.lock = run.catch(() => {}); return run; }
}

function normalize(value) {
  const state = value && typeof value === 'object' ? value : {};
  return { version: DELIVERY_VERSION, global_paused: false, emergency_stop: false, bindings: {}, queue: [], events: {}, tombstones: {}, attempts: {}, leases: {}, history: [], ...clone(state), bindings: state.bindings && typeof state.bindings === 'object' ? state.bindings : {}, queue: Array.isArray(state.queue) ? state.queue : [], events: state.events && typeof state.events === 'object' ? state.events : {}, tombstones: state.tombstones && typeof state.tombstones === 'object' ? state.tombstones : {}, attempts: state.attempts && typeof state.attempts === 'object' ? state.attempts : {}, leases: state.leases && typeof state.leases === 'object' ? state.leases : {}, history: Array.isArray(state.history) ? state.history.slice(-MAX_ITEMS) : [] };
}

function reclaim(state) {
  const removable = state.queue.filter(item => TERMINAL.has(item.delivery_state));
  for (const item of removable) { for (const eventId of item.event_ids || []) state.tombstones[eventId] = { queue_id: item.queue_id, at: new Date().toISOString() }; state.queue = state.queue.filter(entry => entry.queue_id !== item.queue_id); }
  const ids = Object.keys(state.tombstones); for (const id of ids.slice(0, Math.max(0, ids.length - MAX_ITEMS))) delete state.tombstones[id];
}

function makeQueueItem(binding, message, origin = 'user', eventIds = []) {
  return { queue_id: `q:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`, binding_id: binding.binding_id, partition_key: partitionKey(binding), conversation_key: binding.conversation_key, server_key: binding.server_key || null, workspace_key: binding.workspace_key || null, profile: binding.profile, target: clone(binding.target), event_ids: eventIds, origin, message_text: message, revision: 1, created_at: new Date().toISOString(), updated_at: new Date().toISOString(), delivery_state: 'queued', paused: false, user_edited: origin === 'user' };
}

class DeliveryCoordinator {
  constructor(store = new DurableMemoryStore()) { this.store = store; }
  async bind(binding) {
    return this.store.update(state => { if (!binding?.binding_id || !identity(binding.conversation_key) || !identity(binding.profile) || !identity(binding.server_key) || !identity(binding.workspace_key) || !validTarget(binding.target) || binding.target.profile !== binding.profile || binding.target.conversation_id !== binding.conversation_key.split(':conversation:')[1]) throw new Error('Explicit immutable binding identity required'); const existing = state.bindings[binding.binding_id]; if (existing && (partitionKey(existing) !== partitionKey(binding) || !sameTarget(existing.target, binding.target))) throw new Error('Binding destination is immutable'); state.bindings[binding.binding_id] = { ...existing, ...binding, revision: (existing?.revision || 0) + 1, paused: Boolean(existing?.paused), consent: { draft: false, autoSubmit: false, ...(existing?.consent || {}), autoSubmit: false } }; return state.bindings[binding.binding_id]; });
  }
  async enqueue(bindingId, message, origin = 'user', eventIds = []) {
    return this.store.update(state => { const binding = state.bindings[bindingId]; const safe = text(message); if (!binding || binding.revoked) throw new Error('Binding unavailable'); if (!safe) throw new Error('Bounded non-empty message required'); if (state.queue.length >= MAX_ITEMS) reclaim(state); if (state.queue.length >= MAX_ITEMS) throw new Error('Delivery queue backpressure'); const item = makeQueueItem(binding, safe, origin, eventIds); state.queue.push(item); return item; });
  }
  async snapshot(conversationKey = null) { const state = await this.store.read(); const queue = conversationKey ? state.queue.filter(item => item.conversation_key === conversationKey) : state.queue; const bindings = conversationKey ? Object.values(state.bindings).filter(binding => binding.conversation_key === conversationKey) : Object.values(state.bindings); return { version: state.version, global_paused: state.global_paused, emergency_stop: state.emergency_stop, bindings, queue, attempts: state.attempts, leases: conversationKey ? { [conversationKey]: state.leases[conversationKey] } : state.leases, history: state.history.slice(-100) }; }
  async edit(queueId, revision, message) { return this.store.update(state => { const item = state.queue.find(entry => entry.queue_id === queueId); const safe = text(message); if (!item || item.revision !== revision || !safe) throw new Error('Queue revision conflict or invalid text'); if (!['queued', 'paused'].includes(item.delivery_state)) throw new Error('Only unclaimed queue items can be edited'); item.message_text = safe; item.user_edited = true; item.revision++; item.updated_at = new Date().toISOString(); return item; }); }
  async pause(scope, value, paused = true) { return this.store.update(state => { if (scope === 'global') state.global_paused = paused; else if (scope === 'emergency') state.emergency_stop = paused; else { for (const item of state.queue) { if ((scope === 'conversation' && item.conversation_key === value) || (scope === 'binding' && item.binding_id === value) || (scope === 'item' && item.queue_id === value)) { if (!TERMINAL.has(item.delivery_state) && item.delivery_state !== 'preparing' && item.delivery_state !== 'prepared') { item.paused = paused; item.delivery_state = paused ? 'paused' : 'queued'; item.revision++; item.updated_at = new Date().toISOString(); } } } } return { scope, value, paused }; }); }
  async claim(conversationKey, target, mode = 'sequential') {
    return this.store.update(state => { if (state.global_paused || state.emergency_stop) throw new Error('Delivery paused'); if (!validTarget(target)) throw new Error('Exact target identity required'); const existing = state.leases[conversationKey]; if (existing && existing.status === 'active') throw new Error('Conversation delivery lease is held'); const candidates = state.queue.filter(item => item.conversation_key === conversationKey && item.delivery_state === 'queued' && !item.paused); if (!candidates.length) return null; const binding = state.bindings[candidates[0].binding_id]; if (!binding || binding.revoked || !sameTarget(binding.target, target) || binding.conversation_key !== conversationKey) throw new Error('Target is not the bound conversation'); if (candidates.some(item => item.partition_key !== partitionKey(binding) || !sameTarget(item.target, target))) throw new Error('Queue partition or target mismatch'); const selected = mode === 'batch' ? candidates.slice(0, MAX_BATCH_ITEMS) : [candidates[0]]; const bytesTotal = selected.reduce((sum, item) => sum + bytes(item.message_text), 0); if (bytesTotal > MAX_BATCH_BYTES) throw new Error('Batch byte limit reached'); const lease = { lease_id: `lease:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`, conversation_key: conversationKey, partition_key: partitionKey(binding), target: clone(target), queue_ids: selected.map(item => item.queue_id), revisions: selected.map(item => item.revision), texts: selected.map(item => item.message_text), mode, status: 'active', created_at: new Date().toISOString() }; state.leases[conversationKey] = lease; for (const item of selected) { item.delivery_state = 'preparing'; item.attempt_id = lease.lease_id; item.revision++; } return lease; });
  }
  async finishLease(conversationKey, leaseId, outcome) { return this.store.update(state => { const lease = state.leases[conversationKey]; if (!lease || lease.lease_id !== leaseId || lease.status !== 'active') throw new Error('Lease ownership changed'); if (!['prepared', 'uncertain', 'failed'].includes(outcome)) throw new Error('Unsupported lease outcome'); lease.status = outcome; lease.finished_at = new Date().toISOString(); for (const id of lease.queue_ids) { const item = state.queue.find(entry => entry.queue_id === id); if (item && item.attempt_id === leaseId) { item.delivery_state = outcome; item.revision++; item.updated_at = lease.finished_at; } } state.history.push({ lease_id: leaseId, conversation_key: conversationKey, partition_key: lease.partition_key, outcome, queue_ids: lease.queue_ids, at: lease.finished_at }); delete state.leases[conversationKey]; return lease; }); }
  async handled(queueId, revision) { return this.store.update(state => { const item = state.queue.find(entry => entry.queue_id === queueId); if (!item || item.revision !== revision || TERMINAL.has(item.delivery_state)) throw new Error('Queue revision or state conflict'); item.delivery_state = 'handled'; item.paused = true; item.revision++; item.updated_at = new Date().toISOString(); return item; }); }
  async archive(queueId, revision) { return this.store.update(state => { const item = state.queue.find(entry => entry.queue_id === queueId); if (!item || item.revision !== revision || !TERMINAL.has(item.delivery_state)) throw new Error('Only terminal queue items can archive'); item.delivery_state = 'archived'; item.revision++; reclaim(state); return item; }); }
  async restartRecover() { return this.store.update(state => { for (const [conversation, lease] of Object.entries(state.leases)) { if (lease.status === 'active') { lease.status = 'uncertain'; for (const id of lease.queue_ids) { const item = state.queue.find(entry => entry.queue_id === id); if (item && item.attempt_id === lease.lease_id) { item.delivery_state = 'uncertain'; item.revision++; } } state.history.push({ lease_id: lease.lease_id, conversation_key: conversation, partition_key: lease.partition_key, outcome: 'uncertain', queue_ids: lease.queue_ids, at: new Date().toISOString() }); } delete state.leases[conversation]; } return state.history.slice(-1)[0] || null; }); }
}

class MockComposer {
  constructor(target) { this.target = clone(target); this.value = ''; this.busy = false; this.attachments = false; this.modal = false; this.voice = false; this.writes = 0; this.sends = 0; }
  readiness(target) { if (!sameTarget(this.target, target)) return { state: 'unknown', reason: 'target changed' }; if (this.busy) return { state: 'busy', reason: 'generation active' }; if (this.attachments || this.modal || this.voice) return { state: 'unknown', reason: 'composer auxiliary state present' }; if (this.value) return { state: 'waiting_for_empty_draft', reason: 'human draft present' }; return { state: 'idle', reason: 'mock composer affirmative idle' }; }
  async prepare(target, textValue) { const first = this.readiness(target); if (first.state !== 'idle') return { prepared: false, ...first }; await Promise.resolve(); const second = this.readiness(target); if (second.state !== 'idle') return { prepared: false, ...second }; this.value = textValue; this.writes++; return this.value === textValue ? { prepared: true, state: 'prepared' } : { prepared: false, state: 'unknown', reason: 'write verification failed' }; }
  send() { this.sends++; throw new Error('Mock send is disabled in this release'); }
}

const api = { DELIVERY_VERSION, MAX_ITEMS, MAX_BATCH_ITEMS, MAX_BATCH_BYTES, DurableMemoryStore, DeliveryCoordinator, MockComposer, sameTarget, normalize };
if (typeof module !== 'undefined') module.exports = api;
if (typeof globalThis !== 'undefined') globalThis.EasyMcpDelivery = api;
