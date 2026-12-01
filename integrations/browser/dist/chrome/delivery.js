'use strict';

// The scheduler is an adapter over CompletionCoordinator's authoritative
// durable queue. It deliberately contains no browser automation or Send path.
const DELIVERY_MAX_MESSAGE_BYTES = 16 * 1024;
function bytes(value) { const valueText = String(value); return typeof TextEncoder === 'undefined' ? unescape(encodeURIComponent(valueText)).length : new TextEncoder().encode(valueText).length; }
function clone(value) { return JSON.parse(JSON.stringify(value)); }
function sameTarget(a, b) { return Boolean(a && b && a.profile === b.profile && a.window_id === b.window_id && a.tab_id === b.tab_id && a.origin === b.origin && a.conversation_id === b.conversation_id && a.document_id === b.document_id); }
function validText(value) { return typeof value === 'string' && value.trim() && bytes(value) <= DELIVERY_MAX_MESSAGE_BYTES; }

class MockComposer {
  constructor(target) { this.target = clone(target); this.value = ''; this.busy = false; this.attachments = false; this.modal = false; this.voice = false; this.writes = 0; this.sends = 0; }
  readiness(target) { if (!sameTarget(this.target, target)) return { state: 'unknown', reason: 'target changed' }; if (this.busy) return { state: 'busy', reason: 'generation active' }; if (this.attachments || this.modal || this.voice) return { state: 'unknown', reason: 'composer auxiliary state present' }; if (this.value) return { state: 'waiting_for_empty_draft', reason: 'human draft present' }; return { state: 'idle', reason: 'mock composer affirmative idle' }; }
  async prepare(target, text) { if (!validText(text)) return { prepared: false, state: 'unknown', reason: 'bounded non-empty text required' }; const first = this.readiness(target); if (first.state !== 'idle') return { prepared: false, ...first }; await Promise.resolve(); const second = this.readiness(target); if (second.state !== 'idle') return { prepared: false, ...second }; this.value = text; this.writes++; return this.value === text ? { prepared: true, state: 'prepared' } : { prepared: false, state: 'unknown', reason: 'write verification failed' }; }
  send() { this.sends++; throw new Error('Mock send is disabled in this release'); }
}

class MockDeliveryScheduler {
  constructor(coordinator, composerFactory = target => new MockComposer(target)) { if (!coordinator || typeof coordinator.beginAttempt !== 'function') throw new Error('CompletionCoordinator is required'); this.coordinator = coordinator; this.composerFactory = composerFactory; }
  async prepare(queueId, revision, target, attemptId, composer = null) {
    const item = await this.coordinator.beginAttempt(queueId, revision, attemptId, target);
    const adapter = composer || this.composerFactory(target);
    let result;
    try { result = await adapter.prepare(target, item.message_text); } catch (error) { result = { prepared: false, state: 'uncertain', reason: error.message }; }
    await this.coordinator.finishAttempt(queueId, attemptId, result.prepared ? 'prepared' : (result.state === 'unknown' || result.state === 'uncertain' ? 'uncertain' : 'failed'));
    return { ...result, queue_id: queueId, attempt_id: attemptId, review_required: Boolean(result.prepared) };
  }
  async prepareBatch(items, target, attemptId, composer = null) {
    if (!Array.isArray(items) || !items.length) throw new Error('Batch items are required');
    const lease = await this.coordinator.beginBatch(items.map(item => item.queue_id), items.map(item => item.revision), attemptId, target);
    const adapter = composer || this.composerFactory(target); const results = [];
    for (const [index, text] of lease.texts.entries()) { const result = await adapter.prepare(target, text); results.push(result); if (!result.prepared) { await this.coordinator.finishAttempt(lease.queue_ids[0], attemptId, result.state === 'unknown' ? 'uncertain' : 'failed'); return { prepared: false, results, review_required: false }; } if (index < lease.texts.length - 1) adapter.value = ''; }
    for (const queueId of lease.queue_ids.slice(1)) { const snapshot = await this.coordinator.snapshot(lease.conversation_key); const item = snapshot.queue.find(entry => entry.queue_id === queueId); if (item) await this.coordinator.finishAttempt(queueId, attemptId, 'prepared'); }
    await this.coordinator.finishAttempt(lease.queue_ids[0], attemptId, 'prepared');
    return { prepared: true, results, queue_ids: lease.queue_ids, attempt_id: attemptId, review_required: true };
  }
  async reviewHandled(queueId, revision) { return this.coordinator.markHandled(queueId, revision); }
  async recoverAfterRestart() { return this.coordinator.recoverAfterRestart(); }
}

const deliveryApi = { MAX_MESSAGE_BYTES: DELIVERY_MAX_MESSAGE_BYTES, MockComposer, MockDeliveryScheduler, sameTarget, validText };
if (typeof module !== 'undefined') module.exports = deliveryApi;
if (typeof globalThis !== 'undefined') globalThis.EasyMcpBrowserDelivery = deliveryApi;
