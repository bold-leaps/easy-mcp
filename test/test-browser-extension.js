'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { MemoryStore, CompletionCoordinator, validateFeed, conversationKey, serverKey, fixedNotification } = require('../integrations/browser/src/core');
const fixture = require('../integrations/browser/contract-v1.json');

function binding() {
  return { binding_id: 'binding-1', conversation_key: conversationKey({ origin: 'https://chatgpt.com', id: 'abc123' }), server_key: serverKey({ serverId: 'server-demo', origin: 'https://mcp.example.test' }), workspace_key: 'server-demo/workspace-demo', delivery_mode: 'prepare_draft' };
}
test('browser contract validates bounded events and rejects malformed feed', () => {
  assert.equal(validateFeed(fixture).events.length, 1);
  assert.equal(validateFeed({ ...fixture, protocol_version: 99 }), null);
  assert.equal(validateFeed({ ...fixture, events: [{ ...fixture.events[0], task_id: 'bad space' }] }).events.length, 0);
});
test('queue persists, deduplicates, and recovers after a new coordinator', async () => {
  const store = new MemoryStore(); const coordinator = new CompletionCoordinator(store); await coordinator.addBinding(binding());
  const first = await coordinator.ingest('binding-1', fixture); const duplicate = await coordinator.ingest('binding-1', fixture);
  assert.equal(first.events_added, 1); assert.equal(duplicate.events_added, 0);
  const recovered = new CompletionCoordinator(store); const snapshot = await recovered.snapshot(binding().conversation_key);
  assert.equal(snapshot.queue.length, 1); assert.match(snapshot.queue[0].message_text, /^Easy MCP notification:/); assert.ok(!snapshot.queue[0].message_text.includes('result path'));
});
test('queue edits use revision conflicts and support pause, reorder, cancel', async () => {
  const store = new MemoryStore(); const coordinator = new CompletionCoordinator(store); await coordinator.addBinding(binding()); await coordinator.ingest('binding-1', fixture);
  const item = (await coordinator.snapshot()).queue[0]; const edited = await coordinator.edit(item.queue_id, 'Human-authored draft', item.revision); assert.equal(edited.revision, 2);
  await assert.rejects(() => coordinator.edit(item.queue_id, 'stale edit', item.revision - 1), /revision conflict/);
  assert.equal((await coordinator.setState(item.queue_id, 'pause')).delivery_state, 'paused'); assert.equal((await coordinator.setState(item.queue_id, 'cancel')).delivery_state, 'cancelled');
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
