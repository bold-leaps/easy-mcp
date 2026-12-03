'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const {
  commandArgs,
  parseSubscribeLine,
  probe,
  ZellijStreamObserver
} = require('../lib/zellij-capabilities');

test('zellij capabilities probe is field-specific and session-targeted', () => {
  const calls = [];
  const fake = (binary, args) => {
    calls.push([binary, args]);
    if (args.at(-1) === '--version') return 'zellij 0.44.1';
    if (args.includes('paste')) return 'paste --pane-id <pane-id>';
    if (args.includes('write')) return 'write <bytes> --pane-id <pane-id>';
    if (args.includes('list-panes')) return '--json --pane-id';
    if (args.includes('subscribe')) return '--format <raw|json> --pane-id';
    throw new Error('Found argument events');
  };
  const result = probe('zellij', { env: {}, execSync: fake, session: 'disposable' });
  assert.deepEqual(result.version, { major: 0, minor: 44, patch: 1, text: 'zellij 0.44.1' });
  assert.equal(result.available, true);
  assert.deepEqual(result.capabilities, {
    targeted_paste: true,
    targeted_enter: true,
    pane_json: true,
    subscribe_json: true,
    lifecycle_events: false
  });
  assert.ok(calls.slice(1).every(([, args]) => args[0] === '--session' && args[1] === 'disposable'));
});

test('subscribe lines are bounded and object-only', () => {
  assert.deepEqual(parseSubscribeLine('{"pane_id":1}'), { ok: true, value: { pane_id: 1 } });
  assert.equal(parseSubscribeLine('[]').error, 'object_required');
  assert.equal(parseSubscribeLine('{bad').error, 'invalid_json');
  assert.equal(parseSubscribeLine('12345', 3).error, 'line_too_large');
});

test('stream observer emits observations and advances epoch after reconnect', async () => {
  const children = [];
  const spawnImpl = () => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => child.emit('close', 0, null);
    children.push(child);
    return child;
  };
  const observer = new ZellijStreamObserver({
    binary: 'zellij', paneId: 7, env: {}, spawnImpl
  });
  const observations = [];
  observer.on('observation', item => observations.push(item));
  observer.start();
  children[0].stdout.emit('data', Buffer.from('{"screen":"first"}\n'));
  children[0].emit('close', 0, null);
  await new Promise(resolve => setTimeout(resolve, 125));
  assert.equal(children.length, 2);
  children[1].stdout.emit('data', Buffer.from('{"screen":"second"}\n'));
  assert.deepEqual(observations.map(item => item.value.screen), ['first', 'second']);
  assert.equal(observations[0].epoch, 1);
  assert.equal(observations[1].epoch, 2);
  observer.stop();
});

