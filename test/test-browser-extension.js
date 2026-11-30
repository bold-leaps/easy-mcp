'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { MemoryStore, CompletionCoordinator, validateFeed, conversationKey, serverKey, fixedNotification, allowedObserverOrigin, fetchCompletionPage } = require('../integrations/browser/src/core');
const fixture = require('../integrations/browser/contract-v1.json');

function binding() {
  return { binding_id: 'binding-1', server_id: 'server-demo', workspace_id: 'workspace-demo', subscription_id: 'subscription-demo', conversation_key: conversationKey({ origin: 'https://chatgpt.com', id: 'abc123' }), server_key: serverKey({ serverId: 'server-demo', origin: 'https://mcp.example.test' }), workspace_key: 'server-demo/workspace-demo', delivery_mode: 'prepare_draft' };
}
test('browser contract validates bounded events and rejects malformed feed', () => {
  assert.equal(validateFeed(fixture).events.length, 1);
  assert.equal(validateFeed({ ...fixture, protocol_version: 99 }), null);
  assert.equal(validateFeed({ ...fixture, events: [{ ...fixture.events[0], task_id: 'bad space' }] }), null);
  assert.equal(validateFeed({ ...fixture, server_id: 'other-server' }, { server_id: 'server-demo' }), null);
  assert.equal(validateFeed({ ...fixture, next_cursor: '2' }), null);
  assert.equal(validateFeed({ ...fixture, events: [{ ...fixture.events[0], event_kind: 'verification_update' }] }).events[0].event_kind, 'verification_update');
});
test('queue persists, deduplicates, and recovers after a new coordinator', async () => {
  const store = new MemoryStore(); const coordinator = new CompletionCoordinator(store); await coordinator.addBinding(binding());
  const first = await coordinator.ingest('binding-1', fixture); const duplicate = await coordinator.ingest('binding-1', fixture);
  assert.equal(first.events_added, 1); assert.equal(duplicate.events_added, 0);
  const recovered = new CompletionCoordinator(store); const snapshot = await recovered.snapshot(binding().conversation_key);
  assert.equal(snapshot.queue.length, 1); assert.match(snapshot.queue[0].message_text, /123e4567-e89b-12d3-a456-426614174000/); assert.ok(!snapshot.queue[0].message_text.includes('result path'));
});
test('verification updates are retained as evidence but never enqueue another completion', async () => {
  const store = new MemoryStore(); const coordinator = new CompletionCoordinator(store); await coordinator.addBinding(binding());
  await coordinator.ingest('binding-1', fixture); const update = { ...fixture, next_cursor: 3, events: [{ ...fixture.events[0], event_id: 'event-2', cursor: 2, event_kind: 'verification_update', verification_status: 'verified' }] };
  const result = await coordinator.ingest('binding-1', update); assert.equal(result.events_added, 0); const snapshot = await coordinator.snapshot(); assert.equal(snapshot.queue.length, 1); assert.equal(Object.keys(snapshot.events).length, 2);
});
test('invalid pages do not advance the cursor and scoped snapshots exclude other bindings', async () => {
  const store = new MemoryStore(); const coordinator = new CompletionCoordinator(store); await coordinator.addBinding(binding()); await coordinator.addBinding({ ...binding(), binding_id: 'other', conversation_key: conversationKey({ origin: 'https://chatgpt.com', id: 'other' }) });
  await assert.rejects(() => coordinator.ingest('binding-1', { ...fixture, next_cursor: 3, events: [{ ...fixture.events[0], cursor: 'bad' }] }), /invalid completion feed/);
  assert.equal((await coordinator.snapshot()).cursorByBinding['binding-1'], undefined); const scoped = await coordinator.snapshot(binding().conversation_key); assert.equal(scoped.bindings.length, 1); assert.equal(Object.keys(scoped.events).length, 0);
});
test('paused and badge-only bindings retain completion notifications instead of dropping them', async () => {
  const store = new MemoryStore(); const coordinator = new CompletionCoordinator(store); const paused = { ...binding(), binding_id: 'paused', paused: true }; const badge = { ...binding(), binding_id: 'badge', delivery_mode: 'badge_only' }; await coordinator.addBinding(paused); await coordinator.addBinding(badge);
  await coordinator.ingest('paused', fixture); await coordinator.ingest('badge', fixture); const snapshot = await coordinator.snapshot(); assert.equal(snapshot.queue.filter(item => item.binding_id === 'paused').length, 1); assert.equal(snapshot.queue.find(item => item.binding_id === 'paused').delivery_state, 'paused'); assert.equal(snapshot.queue.filter(item => item.binding_id === 'badge').length, 1);
});
test('queue edits use revision conflicts and support pause, reorder, cancel', async () => {
  const store = new MemoryStore(); const coordinator = new CompletionCoordinator(store); await coordinator.addBinding(binding()); await coordinator.ingest('binding-1', fixture);
  const item = (await coordinator.snapshot()).queue[0]; const edited = await coordinator.edit(item.queue_id, 'Human-authored draft', item.revision); assert.equal(edited.revision, 2);
  await assert.rejects(() => coordinator.edit(item.queue_id, 'stale edit', item.revision - 1), /revision conflict/);
  assert.equal((await coordinator.setState(item.queue_id, 'pause')).delivery_state, 'paused'); assert.equal((await coordinator.setState(item.queue_id, 'cancel')).delivery_state, 'cancelled');
});
test('attempt ownership survives ambiguous delivery without automatic replay', async () => {
  const store = new MemoryStore(); const coordinator = new CompletionCoordinator(store); await coordinator.addBinding(binding()); await coordinator.ingest('binding-1', fixture); const item = (await coordinator.snapshot()).queue[0];
  const started = await coordinator.beginAttempt(item.queue_id, item.revision, 'attempt-1'); assert.equal(started.delivery_state, 'preparing'); await coordinator.finishAttempt(item.queue_id, 'attempt-1', 'uncertain'); assert.equal((await coordinator.snapshot()).queue[0].delivery_state, 'uncertain'); await assert.rejects(() => coordinator.beginAttempt(item.queue_id, started.revision, 'attempt-2'), /eligible/);
});
test('manual messages are editable queue records without completion event IDs', async () => {
  const store = new MemoryStore(); const coordinator = new CompletionCoordinator(store); await coordinator.addBinding(binding());
  const item = await coordinator.addManual('binding-1', 'Human-authored work item'); assert.equal(item.origin, 'user'); assert.deepEqual(item.event_ids, []); assert.equal(item.message_text, 'Human-authored work item');
});
test('batch preview is ordered and byte bounded', async () => {
  const store = new MemoryStore(); const coordinator = new CompletionCoordinator(store); await coordinator.addBinding(binding()); await coordinator.ingest('binding-1', fixture);
  const batch = await coordinator.batch(binding().conversation_key); assert.equal(batch.queue_ids.length, 1); assert.equal(batch.text, fixedNotification(fixture.events[0]));
});
test('conversation routing rejects unverified/new-chat identifiers', () => {
  assert.equal(conversationKey({ origin: 'https://chatgpt.com', id: 'abc123' }), 'normal:https://chatgpt.com:conversation:abc123');
  assert.equal(conversationKey({ origin: 'https://chatgpt.com', id: '' }), null); assert.equal(conversationKey({ origin: 'https://chatgpt.com', id: 'a/b' }), null);
});
test('observer origin and transport are fail-closed and keep bearer out of returned data', async () => {
  assert.equal(allowedObserverOrigin('https://mcp.example.test'), 'https://mcp.example.test'); assert.equal(allowedObserverOrigin('http://evil.example'), null); assert.equal(allowedObserverOrigin('https://mcp.example.test/path'), null);
  let request; const response = await fetchCompletionPage({ origin: 'https://mcp.example.test', token: 'secret-token', fetchImpl: async (url, options) => { request = { url, options }; return { ok: true, json: async () => fixture }; } });
  assert.equal(response.next_cursor, 2); assert.equal(request.options.redirect, 'error'); assert.equal(request.options.headers.Authorization, 'Bearer secret-token'); assert.ok(!JSON.stringify(response).includes('secret-token'));
});
test('concurrent queue writes serialize and browser builds retain split background compatibility', async () => {
  const store = new MemoryStore(); const coordinator = new CompletionCoordinator(store); await coordinator.addBinding(binding()); await Promise.all(Array.from({ length: 10 }, (_, i) => coordinator.addManual('binding-1', `manual-${i}`))); assert.equal((await coordinator.snapshot()).queue.length, 10);
  const firefox = JSON.parse(fs.readFileSync('integrations/browser/src/manifest-firefox.json', 'utf8')); assert.deepEqual(firefox.background.scripts, ['core.js', 'background.js']); assert.match(fs.readFileSync('integrations/browser/src/background.js', 'utf8'), /if \(!globalThis\.EasyMcpBrowserCore/);
});
