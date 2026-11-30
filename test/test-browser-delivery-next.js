'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  DurableMemoryStore,
  DeliveryCoordinator,
  MockComposer,
  sameTarget
} = require('../integrations/browser/src/delivery');

const target = (conversation = 'conversation-a', profile = 'normal') => ({
  profile,
  window_id: 'window-1',
  tab_id: 'tab-7',
  origin: 'https://chatgpt.com',
  conversation_id: conversation,
  document_id: `document-${conversation}`
});

const binding = (id = 'binding-a', conversation = 'conversation-a', profile = 'normal', server = 'server-a') => ({
  binding_id: id,
  profile,
  server_key: `${server}@https://mcp.example.test`,
  workspace_key: `${server}/workspace-a`,
  conversation_key: `${profile}:https://chatgpt.com:conversation:${conversation}`,
  target: target(conversation, profile)
});

test('partitions identical task text and IDs by server, workspace, profile, and conversation', async () => {
  const coordinator = new DeliveryCoordinator();
  await coordinator.bind(binding('a', 'conversation-a', 'normal', 'server-a'));
  await coordinator.bind(binding('b', 'conversation-a', 'incognito', 'server-b'));
  const first = await coordinator.enqueue('a', 'same task', 'completion', ['event-1']);
  const second = await coordinator.enqueue('b', 'same task', 'completion', ['event-1']);
  assert.notEqual(first.partition_key, second.partition_key);
  const scoped = await coordinator.snapshot(first.conversation_key);
  assert.equal(scoped.queue.length, 1);
  assert.equal(scoped.queue[0].binding_id, 'a');
});

test('binding destinations are immutable and automatic submission is always disabled', async () => {
  const coordinator = new DeliveryCoordinator();
  const original = await coordinator.bind(binding());
  assert.equal(original.consent.autoSubmit, false);
  await assert.rejects(() => coordinator.bind({ ...binding(), target: target('conversation-other') }), /immutable|required/);
  await coordinator.bind({ ...binding(), consent: { autoSubmit: true } });
  const snapshot = await coordinator.snapshot();
  assert.equal(snapshot.bindings[0].consent.autoSubmit, false);
});

test('sequential and batch leases freeze queue IDs, revisions, text, and exact target', async () => {
  const coordinator = new DeliveryCoordinator();
  const destination = binding();
  await coordinator.bind(destination);
  const first = await coordinator.enqueue(destination.binding_id, 'first');
  const second = await coordinator.enqueue(destination.binding_id, 'second');
  const lease = await coordinator.claim(destination.conversation_key, destination.target, 'batch');
  assert.deepEqual(lease.queue_ids, [first.queue_id, second.queue_id]);
  assert.deepEqual(lease.texts, ['first', 'second']);
  assert.deepEqual(lease.revisions, [first.revision, second.revision]);
  await assert.rejects(() => coordinator.claim(destination.conversation_key, destination.target), /lease is held/);
  await coordinator.finishLease(destination.conversation_key, lease.lease_id, 'failed');
  await coordinator.enqueue(destination.binding_id, 'third');
  await assert.rejects(() => coordinator.claim(destination.conversation_key, target('conversation-other')), /bound conversation/);
  assert.equal(sameTarget(lease.target, destination.target), true);
});

test('stale revision edits and terminal transitions fail closed', async () => {
  const coordinator = new DeliveryCoordinator();
  const destination = binding();
  await coordinator.bind(destination);
  const item = await coordinator.enqueue(destination.binding_id, 'editable');
  const edited = await coordinator.edit(item.queue_id, item.revision, 'human edit');
  await assert.rejects(() => coordinator.edit(item.queue_id, item.revision, 'stale edit'), /conflict/);
  await coordinator.pause('item', item.queue_id, true);
  const paused = (await coordinator.snapshot()).queue[0];
  await coordinator.pause('item', item.queue_id, false);
  await coordinator.handled(item.queue_id, (await coordinator.snapshot()).queue[0].revision);
  await coordinator.pause('item', item.queue_id, false);
  assert.equal(edited.message_text, 'human edit');
  assert.equal(paused.delivery_state, 'paused');
  assert.equal((await coordinator.snapshot()).queue[0].delivery_state, 'handled');
});

test('global, emergency, and conversation pause gates prevent claims', async () => {
  const coordinator = new DeliveryCoordinator();
  const destination = binding();
  await coordinator.bind(destination);
  await coordinator.enqueue(destination.binding_id, 'blocked');
  await coordinator.pause('global', null, true);
  await assert.rejects(() => coordinator.claim(destination.conversation_key, destination.target), /paused/);
  await coordinator.pause('global', null, false);
  await coordinator.pause('emergency', null, true);
  await assert.rejects(() => coordinator.claim(destination.conversation_key, destination.target), /paused/);
  await coordinator.pause('emergency', null, false);
  await coordinator.pause('conversation', destination.conversation_key, true);
  assert.equal(await coordinator.claim(destination.conversation_key, destination.target), null);
});

test('restart recovery turns an active lease uncertain and never requeues it', async () => {
  const store = new DurableMemoryStore();
  const coordinator = new DeliveryCoordinator(store);
  const destination = binding();
  await coordinator.bind(destination);
  const item = await coordinator.enqueue(destination.binding_id, 'do not replay');
  const lease = await coordinator.claim(destination.conversation_key, destination.target);
  const recovered = await new DeliveryCoordinator(store).restartRecover();
  assert.equal(recovered.outcome, 'uncertain');
  const snapshot = await coordinator.snapshot();
  assert.equal(snapshot.queue[0].delivery_state, 'uncertain');
  assert.equal(snapshot.leases[destination.conversation_key], undefined);
  assert.equal(await coordinator.claim(destination.conversation_key, destination.target), null);
  assert.equal(item.queue_id, snapshot.queue[0].queue_id);
  assert.equal(lease.queue_ids[0], item.queue_id);
});

test('mock composer requires stable affirmative idle and empty draft and never sends', async () => {
  const destination = target();
  const composer = new MockComposer(destination);
  assert.equal(composer.readiness(destination).state, 'idle');
  composer.busy = true;
  assert.equal(composer.readiness(destination).state, 'busy');
  composer.busy = false;
  composer.attachments = true;
  assert.equal(composer.readiness(destination).state, 'unknown');
  composer.attachments = false;
  composer.value = 'human text';
  assert.equal(composer.readiness(destination).state, 'waiting_for_empty_draft');
  composer.value = '';
  const prepared = await composer.prepare(destination, 'exact text');
  assert.equal(prepared.prepared, true);
  assert.throws(() => composer.send(), /disabled/);
  assert.equal(composer.sends, 1);
  assert.equal(composer.writes, 1);
  assert.equal(composer.readiness(target('navigated')).state, 'unknown');
});

