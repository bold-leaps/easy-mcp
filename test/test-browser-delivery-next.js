'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const core = require('../integrations/browser/src/core');
const { MockComposer, MockDeliveryScheduler } = require('./mock-delivery-harness');
const fixture = require('../integrations/browser/contract-v1.json');

const makeTarget = (id = 'abc', profile = 'normal') => ({ profile, window_id: 'window-1', tab_id: 'tab-7', origin: 'https://chatgpt.com', conversation_id: id, document_id: `document-${id}` });
const makeBinding = (id = 'binding-a', conversation = 'abc', server = 'server-a') => ({ binding_id: id, server_id: server, workspace_id: 'workspace-a', subscription_id: `subscription-${id}`, server_key: `${server}@https://mcp.example.test`, workspace_key: `${server}/workspace-a`, conversation_key: core.conversationKey({ origin: 'https://chatgpt.com', id: conversation }), target: makeTarget(conversation), revision: 1 });

test('one core queue scopes snapshots, attempts, leases, and history', async () => {
  const coordinator = new core.CompletionCoordinator();
  const first = makeBinding(); const second = makeBinding('binding-b', 'def', 'server-b');
  await coordinator.addBinding(first); await coordinator.addBinding(second);
  const a = await coordinator.addManual(first.binding_id, 'first'); const b = await coordinator.addManual(second.binding_id, 'second');
  const scheduler = new MockDeliveryScheduler(coordinator); const lease = await scheduler.prepare(a.queue_id, a.revision, first.target, 'attempt-a', new MockComposer(first.target));
  assert.equal(lease.review_required, true);
  const scoped = await coordinator.snapshot(first.conversation_key); const global = await coordinator.snapshot();
  assert.equal(scoped.queue.length, 1); assert.equal(scoped.attempts['attempt-a'].state, 'prepared'); assert.ok(scoped.leases[first.conversation_key]); assert.equal(scoped.history.length, 0); assert.equal(global.queue.some(item => item.queue_id === b.queue_id), true);
});

test('prepared work keeps its lease until explicit human review', async () => {
  const coordinator = new core.CompletionCoordinator(); const destination = makeBinding(); await coordinator.addBinding(destination);
  const item = await coordinator.addManual(destination.binding_id, 'review me'); const scheduler = new MockDeliveryScheduler(coordinator);
  await scheduler.prepare(item.queue_id, item.revision, destination.target, 'attempt-review', new MockComposer(destination.target));
  let snapshot = await coordinator.snapshot(destination.conversation_key); assert.equal(snapshot.queue[0].delivery_state, 'prepared'); assert.ok(snapshot.leases[destination.conversation_key]);
  const handled = await scheduler.reviewHandled(item.queue_id, snapshot.queue[0].revision); assert.equal(handled.delivery_state, 'handled'); snapshot = await coordinator.snapshot(destination.conversation_key); assert.equal(snapshot.leases[destination.conversation_key], undefined); assert.equal(snapshot.history[0].outcome, 'handled');
});

test('prepared lease rejects stale edit and reorder mutations', async () => {
  const coordinator = new core.CompletionCoordinator(); const destination = makeBinding(); await coordinator.addBinding(destination); const first = await coordinator.addManual(destination.binding_id, 'frozen'); const second = await coordinator.addManual(destination.binding_id, 'later'); const scheduler = new MockDeliveryScheduler(coordinator); await scheduler.prepare(first.queue_id, first.revision, destination.target, 'attempt-frozen', new MockComposer(destination.target));
  const snapshot = await coordinator.snapshot(destination.conversation_key); const prepared = snapshot.queue.find(item => item.queue_id === first.queue_id); await assert.rejects(() => coordinator.edit(first.queue_id, 'changed', prepared.revision), /Only unclaimed/); await assert.rejects(() => coordinator.reorder(first.queue_id, 'down'), /Active delivery lease/); assert.equal((await coordinator.snapshot(destination.conversation_key)).queue.find(item => item.queue_id === second.queue_id).message_text, 'later');
});

test('batch scheduler freezes same-destination IDs and text in one lease', async () => {
  const coordinator = new core.CompletionCoordinator(); const destination = makeBinding(); await coordinator.addBinding(destination);
  const first = await coordinator.addManual(destination.binding_id, 'batch first'); const second = await coordinator.addManual(destination.binding_id, 'batch second'); const scheduler = new MockDeliveryScheduler(coordinator);
  const result = await scheduler.prepareBatch([first, second], destination.target, 'attempt-batch', new MockComposer(destination.target));
  assert.equal(result.prepared, true); assert.deepEqual(result.queue_ids, [first.queue_id, second.queue_id]); const snapshot = await coordinator.snapshot(destination.conversation_key); assert.deepEqual(snapshot.queue.map(item => item.delivery_state), ['prepared', 'prepared']); assert.equal(snapshot.leases[destination.conversation_key].mode, 'batch');
});

test('pause settings affect future work and invalidate in-flight leases without replay', async () => {
  const coordinator = new core.CompletionCoordinator(); const destination = makeBinding(); await coordinator.addBinding(destination);
  const first = await coordinator.addManual(destination.binding_id, 'first'); const scheduler = new MockDeliveryScheduler(coordinator); await scheduler.prepare(first.queue_id, first.revision, destination.target, 'attempt-pause', new MockComposer(destination.target));
  await coordinator.pause('binding', destination.binding_id, true); const second = await coordinator.addManual(destination.binding_id, 'future'); const snapshot = await coordinator.snapshot(destination.conversation_key);
  assert.equal(snapshot.queue.find(item => item.queue_id === first.queue_id).delivery_state, 'uncertain'); assert.equal(snapshot.queue.find(item => item.queue_id === second.queue_id).delivery_state, 'paused'); assert.equal(snapshot.leases[destination.conversation_key], undefined);
  await coordinator.pause('binding', destination.binding_id, false); await assert.rejects(() => coordinator.beginAttempt(second.queue_id, second.revision, 'attempt-replay'), /eligible/);
});

test('navigation and human-draft races fail closed and preserve the queue record', async () => {
  const coordinator = new core.CompletionCoordinator(); const destination = makeBinding(); await coordinator.addBinding(destination); const item = await coordinator.addManual(destination.binding_id, 'exact text'); const scheduler = new MockDeliveryScheduler(coordinator);
  await assert.rejects(() => scheduler.prepare(item.queue_id, item.revision, makeTarget('different'), 'attempt-navigation', new MockComposer(destination.target)), /target identity/);
  const second = await coordinator.addManual(destination.binding_id, 'human draft'); const composer = new MockComposer(destination.target); composer.value = 'human text'; const human = await scheduler.prepare(second.queue_id, second.revision, destination.target, 'attempt-human', composer); assert.equal(human.prepared, false); assert.equal(human.state, 'waiting_for_empty_draft');
});

test('cancellation during awaited mock preparation cannot be overwritten by a late result', async () => {
  const coordinator = new core.CompletionCoordinator(); const destination = makeBinding(); await coordinator.addBinding(destination); const item = await coordinator.addManual(destination.binding_id, 'cancel race'); let release; const gate = new Promise(resolve => { release = resolve; }); const adapter = { async prepare() { await gate; return { prepared: true, state: 'prepared' }; } }; const scheduler = new MockDeliveryScheduler(coordinator);
  const pending = scheduler.prepare(item.queue_id, item.revision, destination.target, 'attempt-cancel-race', adapter); await new Promise(resolve => setImmediate(resolve)); const claimed = await coordinator.snapshot(destination.conversation_key); await coordinator.setState(item.queue_id, 'cancel'); release(); await assert.rejects(() => pending, /ownership changed/); const final = await coordinator.snapshot(destination.conversation_key); assert.equal(final.queue[0].delivery_state, 'cancelled'); assert.equal(final.leases[destination.conversation_key], undefined);
});

test('corrections during an in-flight lease preserve frozen text and mark review evidence', async () => {
  const coordinator = new core.CompletionCoordinator(); const destination = { ...makeBinding(), server_id: 'server-demo', workspace_id: 'workspace-demo', subscription_id: 'subscription-demo' }; await coordinator.addBinding(destination); const feed = { ...fixture, server_id: 'server-demo', workspace_id: 'workspace-demo', subscription_id: 'subscription-demo', events: [{ ...fixture.events[0], event_id: 'inflight-event', cursor: 1 }] }; await coordinator.ingest(destination.binding_id, feed); const item = (await coordinator.snapshot(destination.conversation_key)).queue[0]; await coordinator.beginAttempt(item.queue_id, item.revision, 'attempt-correction', destination.target); const correction = { ...feed, next_cursor: 4, events: [{ ...feed.events[0], event_id: 'correction-event', cursor: 3, event_kind: 'correction', outcome: 'failed', revision: 'revision-correction' }] }; await coordinator.ingest(destination.binding_id, correction); const snapshot = await coordinator.snapshot(destination.conversation_key); assert.equal(snapshot.queue[0].message_text, item.message_text); assert.equal(snapshot.queue[0].correction_pending, true); assert.equal(snapshot.leases[destination.conversation_key].texts[0], item.message_text);
});

test('restart recovery marks prepared and active attempts uncertain with no silent replay', async () => {
  const store = new core.MemoryStore(); const coordinator = new core.CompletionCoordinator(store); const destination = makeBinding(); await coordinator.addBinding(destination); const item = await coordinator.addManual(destination.binding_id, 'restart me'); const scheduler = new MockDeliveryScheduler(coordinator); await scheduler.prepare(item.queue_id, item.revision, destination.target, 'attempt-restart', new MockComposer(destination.target));
  const recovered = await new core.CompletionCoordinator(store).recoverAfterRestart(); assert.deepEqual(recovered, ['attempt-restart']); const snapshot = await coordinator.snapshot(destination.conversation_key); assert.equal(snapshot.queue[0].delivery_state, 'uncertain'); assert.equal(snapshot.leases[destination.conversation_key], undefined); assert.deepEqual(await scheduler.recoverAfterRestart(), []);
});

test('HTTP fixture to polling to authoritative queue to mock composer works', async () => {
  const server = http.createServer((request, response) => { assert.match(request.url, /after_cursor=0/); response.setHeader('content-type', 'application/json'); response.end(JSON.stringify(fixture)); }); await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const origin = `http://127.0.0.1:${server.address().port}`; const destination = { ...makeBinding(), server_id: 'server-demo', workspace_id: 'workspace-demo', subscription_id: 'subscription-demo', server_key: `server-demo@${origin}`, workspace_key: 'server-demo/workspace-demo' }; const coordinator = new core.CompletionCoordinator(); await coordinator.addBinding(destination); const feed = await core.fetchCompletionPage({ origin, token: 'mock-token', afterCursor: 0 }); await coordinator.ingest(destination.binding_id, feed); const item = (await coordinator.snapshot(destination.conversation_key)).queue[0]; const scheduler = new MockDeliveryScheduler(coordinator); const result = await scheduler.prepare(item.queue_id, item.revision, destination.target, 'attempt-http', new MockComposer(destination.target)); assert.equal(result.prepared, true); assert.equal((await coordinator.snapshot(destination.conversation_key)).queue[0].delivery_state, 'prepared');
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('tombstones are binding-scoped and do not suppress a same-ID event from another server', async () => {
  const coordinator = new core.CompletionCoordinator(); const first = makeBinding('binding-a', 'abc', 'server-a'); const second = makeBinding('binding-b', 'def', 'server-b'); await coordinator.addBinding(first); await coordinator.addBinding(second);
  await coordinator.addManual(first.binding_id, 'cancelled'); const item = (await coordinator.snapshot(first.conversation_key)).queue[0]; await coordinator.setState(item.queue_id, 'cancel'); const state = await coordinator.snapshot(); assert.ok(Object.keys(state.tombstones).every(key => key.startsWith('binding-a\0') || !key));
  const feed = { ...fixture, server_id: 'server-b', workspace_id: 'workspace-a', subscription_id: 'subscription-binding-b', next_cursor: 2, events: [{ ...fixture.events[0], event_id: 'shared-event', cursor: 1 }] }; await coordinator.ingest(second.binding_id, feed); assert.equal((await coordinator.snapshot(second.conversation_key)).queue.length, 1);
});

test('mock composer cannot send and test-only adapters are not network/browser writers', () => {
  const composer = new MockComposer(makeTarget()); assert.throws(() => composer.send(), /disabled/); assert.equal(composer.writes, 0); assert.equal(composer.sends, 1);
});
