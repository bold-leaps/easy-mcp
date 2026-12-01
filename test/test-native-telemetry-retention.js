'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { NativeTelemetryServer, PROTOCOL_VERSION } = require('../lib/native-telemetry');
const { MAX_RETAINED_BYTES, resetRetention, retainEvent } = require('../lib/native-telemetry-retention');

const bytes = value => Buffer.byteLength(JSON.stringify(value), 'utf8');

function fixture(options = {}) {
  const server = new NativeTelemetryServer({ clock: () => 1000, ...options });
  const pairing = server.createPairing({ projectRoot: '/tmp/project', clientFamily: 'codex' });
  const registration = server.register({
    pairingCode: pairing.pairing_code, projectRoot: '/tmp/project',
    clientFamily: 'codex', clientSessionId: 'session-one'
  });
  const event = (sequence, key = '界'.repeat(199) + sequence, session = registration) => ({
    protocol_version: PROTOCOL_VERSION,
    instance_id: session.instance_id, session_id: session.session_id,
    epoch: session.epoch, sequence, idempotency_key: key,
    event_type: 'codex.UserPromptSubmit',
    fields: { execution: 'working', readiness: 'unknown', source: 'codex-hook' }
  });
  return { server, registration, token: registration.token, event };
}

test('retention counts UTF-8 bytes and JSON framing, including exact boundary', () => {
  const session = {};
  resetRetention(session);
  const a = { text: '界😀' };
  const b = { text: 'a' };
  const c = { text: 'b' };
  const budget = bytes([a, b]);
  retainEvent(session, a, 10, budget);
  retainEvent(session, b, 10, budget);
  assert.equal(session.retainedBytes, budget);
  assert.equal(session.retainedBytes, bytes(session.events));
  retainEvent(session, c, 10, budget);
  assert.deepEqual(session.events, [b, c]);
  assert.equal(session.retainedBytes, bytes([b, c]));
  const before = session.events.slice();
  assert.throws(() => retainEvent(session, { text: '界'.repeat(budget) }, 10, budget), /retention capacity/);
  assert.deepEqual(session.events, before);
  assert.equal(session.retainedBytes, bytes(before));
  resetRetention(session);
  assert.equal(session.retainedBytes, 2);
  assert.deepEqual(session.events, []);
});

test('native history evicts by actual stored bytes, reports gaps, and deduplicates retained events', () => {
  const sample = fixture();
  const a = sample.server.append(sample.token, sample.event(1));
  const b = sample.server.append(sample.token, sample.event(2));
  const budget = bytes([a, b]);

  const { server, token, event } = fixture({ maxRetainedBytes: budget, maxEvents: 200 });
  server.append(token, event(1));
  server.append(token, event(2));
  assert.equal(bytes(server.replay(token, 0).events), budget);
  assert.equal(server.replay(token, 0).replay_gap, false);
  assert.equal(server.append(token, event(2)).duplicate, true);
  assert.equal(bytes(server.replay(token, 0).events), budget);

  server.append(token, event(3));
  const replay = server.replay(token, 0);
  assert.equal(replay.cursor, 3);
  assert.equal(replay.replay_gap, true);
  assert.deepEqual(replay.events.map(e => e.cursor), [2, 3]);
  assert.equal(bytes(replay.events), budget);
  assert.equal(server.replay(token, 1).replay_gap, false);
  assert.equal(server.replay(token, 2).replay_gap, false);
  assert.deepEqual(server.replay(token, 3).events, []);
  assert.throws(() => server.replay(token, 4), /ahead/);
  assert.throws(() => server.append(token, event(1)), /monotonically/);
  assert.equal(server.replay(token, 0).cursor, 3);
});

test('an oversized stored event is rejected without consuming a cursor or sequence', () => {
  const sample = fixture();
  const budget = bytes([sample.server.append(sample.token, sample.event(1, 'a'))]);
  const { server, token, event } = fixture({ maxRetainedBytes: budget });
  assert.throws(() => server.append(token, event(1)), /retention capacity/);
  assert.deepEqual(server.replay(token, 0), { cursor: 0, replay_gap: false, events: [] });
  assert.deepEqual(server.snapshot(token).fields, {});
  const accepted = server.append(token, event(1, 'a'));
  assert.equal(accepted.cursor, 1);
  assert.equal(bytes(server.replay(token, 0).events), budget);
});

test('count retention remains bounded and reconnect resets byte budget and cursor', () => {
  const { server, token, registration, event } = fixture({ maxEvents: 2 });
  for (let seq = 1; seq <= 3; seq++) server.append(token, event(seq));
  assert.deepEqual(server.replay(token, 0).events.map(e => e.cursor), [2, 3]);
  assert.equal(server.replay(token, 0).replay_gap, true);
  const next = server.reconnect(token, registration.session_id, 'session-next');
  assert.deepEqual(server.replay(token, 0), { cursor: 0, replay_gap: false, events: [] });
  assert.throws(() => server.replay(token, 3), /ahead/);
  assert.deepEqual(server.snapshot(token).fields, {});
  assert.throws(() => server.append(token, event(4)), /session_id|epoch/);
  const accepted = server.append(token, event(1, 'new', next));
  assert.equal(accepted.cursor, 1);
  assert.equal(server.sessions.get(token).retainedBytes, bytes([accepted]));
});

test('default cap holds under sustained multi-byte events', () => {
  const { server, token, event } = fixture();
  for (let seq = 1; seq <= 250; seq++) {
    server.append(token, event(seq, '界'.repeat(196) + String(seq).padStart(4, '0')));
    const replay = server.replay(token, 0);
    assert.ok(bytes(replay.events) <= MAX_RETAINED_BYTES);
    assert.ok(replay.events.length <= 200);
    assert.equal(server.sessions.get(token).retainedBytes, bytes(replay.events));
  }
  assert.equal(server.replay(token, 0).replay_gap, true);
});

test('invalid retention limits are rejected at initialization', () => {
  for (const options of [{ maxEvents: 0 }, { maxEvents: NaN }, { maxRetainedBytes: 1 }, { maxRetainedBytes: Infinity }]) {
    assert.throws(() => new NativeTelemetryServer(options), /retention capacity/);
  }
});
