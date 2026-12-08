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
const {
  ZellijObservationManager,
  renderViewportForInstruction,
  viewportRows
} = require('../lib/zellij-observation-manager');

test('viewport rows are bounded by fresh pane geometry and preserve top-down order', () => {
  const rows = viewportRows({ viewport: ['current', 'footer', 'obsolete draft', 'old model menu'] }, {
    rows: 2, columns: 240, cursor: [2, 1]
  });
  assert.deepEqual(rows, ['current', 'footer']);
  assert.equal(viewportRows({ viewport: ['short'] }, {
    rows: 2, columns: 240, cursor: [2, 1]
  }), null);
  assert.equal(viewportRows({ viewport: ['current', 'footer'] }, {
    rows: 2, columns: 240, cursor: [2, 2]
  }), null);
});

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
  const result = probe(process.execPath, { env: {}, execSync: fake, session: 'disposable' });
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

test(
  'observation manager rejects stale and foreign post-paste frames',
  async () => {
  let now = 0;
  const observers = [];
  const manager = new ZellijObservationManager({
    now: () => now,
    createObserver: paneId => {
      const observer = new EventEmitter();
      observer.start = () => {};
      observer.stop = () => {};
      observer.paneId = paneId;
      observers.push(observer);
      return observer;
    }
  });

  const baselinePromise = manager.establish(4, 'binding-a');
  now = 1;
  observers[0].emit('observation', {
    epoch: 1,
    value: { pane_id: 'terminal_4', is_initial: true, viewport: ['old'] }
  });
  const baseline = await baselinePromise;
  now = 10;
  const freshPromise = manager.waitForFresh(4, baseline, 5);
  observers[0].emit('observation', {
    epoch: 1,
    value: { pane_id: 'terminal_9', viewport: ['foreign'] }
  });
  observers[0].emit('observation', {
    epoch: 1,
    value: { pane_id: 'terminal_4', viewport: ['matching'] }
  });
  observers[0].emit('observation', {
    epoch: 1,
    value: { pane_id: 'terminal_4', viewport: [] }
  });
  now = 20;
  observers[0].emit('observation', {
    epoch: 1,
    value: { pane_id: 'terminal_4', viewport: ['conflicting'] }
  });
  const fresh = await freshPromise;
  assert.equal(fresh.sequence, 3);
  assert.equal(fresh.text, 'conflicting');
  manager.close();
});

test('observation manager rejects stale binding and accepts a resized viewport', async () => {
  const observers = [];
  let geometry = { paneId: 4, binding: 'binding-a', rows: 2, columns: 80, cursor: [0, 1] };
  const manager = new ZellijObservationManager({
    getPaneMetadata: () => geometry,
    createObserver: paneId => {
      const observer = new EventEmitter();
      observer.start = () => {};
      observer.stop = () => {};
      observers.push(observer);
      return observer;
    }
  });
  const baselinePromise = manager.establish(4, 'binding-a');
  observers[0].emit('observation', {
    epoch: 1,
    value: { pane_id: 'terminal_4', is_initial: true, viewport: ['ready', 'footer', 'obsolete'] }
  });
  const baseline = await baselinePromise;
  assert.deepEqual(baseline.rows, ['ready', 'footer']);
  geometry = { ...geometry, rows: 3, cursor: [0, 2] };
  const freshPromise = manager.waitForFresh(4, baseline, 0);
  observers[0].emit('observation', {
    epoch: 1,
    value: { pane_id: 'terminal_4', viewport: ['ready', 'new footer', 'current'] }
  });
  assert.deepEqual((await freshPromise).rows, ['ready', 'new footer', 'current']);
  geometry = { ...geometry, binding: 'binding-b' };
  observers[0].emit('observation', {
    epoch: 1,
    value: { pane_id: 'terminal_4', viewport: ['stale'] }
  });
  assert.equal(manager.entries.get(4).latest.rows.join('\n'), 'ready\nnew footer\ncurrent');
  manager.close();
});

test(
  'observation manager survives reconnect and invalidates replaced bindings',
  async () => {
  let now = 0;
  const observers = [];
  const stopped = [];
  const manager = new ZellijObservationManager({
    now: () => now,
    createObserver: paneId => {
      const observer = new EventEmitter();
      observer.start = () => {};
      observer.stop = () => stopped.push(paneId);
      observers.push(observer);
      return observer;
    }
  });

  const baselinePromise = manager.establish(7, 'binding-a');
  now = 1;
  observers[0].emit('observation', {
    epoch: 1,
    value: { pane_id: 'terminal_7', is_initial: true, viewport: ['ready'] }
  });
  const baseline = await baselinePromise;
  const stalePromise = manager.waitForFresh(7, baseline, 2);
  observers[0].emit('close', { epoch: 1 });
  await assert.rejects(stalePromise, /disconnected/);
  const reconnectBaselinePromise = manager.establish(7, 'binding-a');
  now = 3;
  observers[0].emit('observation', {
    epoch: 2,
    value: { pane_id: 'terminal_7', is_initial: true, viewport: ['ready'] }
  });
  const reconnectBaseline = await reconnectBaselinePromise;
  const freshPromise = manager.waitForFresh(7, reconnectBaseline, 3);
  now = 4;
  observers[0].emit('observation', {
    epoch: 2,
    value: { pane_id: 'terminal_7', viewport: ['ready', 'changed'] }
  });
  const fresh = await freshPromise;
  assert.equal(fresh.epoch, 2);
  assert.equal(fresh.text, 'ready\nchanged');

  manager.invalidate(7, 'replacement');
  assert.deepEqual(stopped, [7]);
  manager.close();
});

test(
  'observation manager resolves concurrent waiters without retaining them',
  async () => {
  const observers = [];
  const manager = new ZellijObservationManager({
    createObserver: paneId => {
      const observer = new EventEmitter();
      observer.start = () => {};
      observer.stop = () => {};
      observers.push(observer);
      return observer;
    }
  });
  const baselinePromise = manager.establish(2, 'binding-a');
  observers[0].emit('observation', {
    epoch: 1,
    value: { pane_id: 'terminal_2', is_initial: true, viewport: ['a'] }
  });
  const baseline = await baselinePromise;
  const first = manager.waitForFresh(2, baseline, 0);
  const second = manager.waitForFresh(2, baseline, 0);
  observers[0].emit('observation', {
    epoch: 1,
    value: { pane_id: 'terminal_2', viewport: ['b'] }
  });
  assert.equal((await first).text, 'b');
  assert.equal((await second).text, 'b');
  manager.close();
});

test('viewport folding uses only measured physical wrap boundaries', () => {
  assert.deepEqual(
    renderViewportForInstruction(
      ['› summariz', 'ethem', 'GPT-5 medium · /tmp · footer'],
      9,
      'summarizethem'
    ),
    { text: '› summarizethem\nGPT-5 medium · /tmp · footer', ambiguous: false }
  );
  assert.deepEqual(
    renderViewportForInstruction(
      ['› summarize', 'them', 'GPT-5 medium · /tmp · footer'],
      8,
      'summarize them'
    ),
    { text: '› summarize them\nGPT-5 medium · /tmp · footer', ambiguous: false }
  );
  assert.deepEqual(
    renderViewportForInstruction(
      ['› 漢字漢', '字語', 'GPT-5 medium · /tmp · footer'],
      8,
      '漢字漢字語'
    ),
    { text: '› 漢字漢字語\nGPT-5 medium · /tmp · footer', ambiguous: false }
  );
  assert.deepEqual(
    renderViewportForInstruction(
      ['› prompt', 'GPT-5 medium · /tmp · footer'],
      7,
      'prompt'
    ),
    { text: '› prompt\nGPT-5 medium · /tmp · footer', ambiguous: false }
  );
  assert.equal(
    renderViewportForInstruction(
      ['› summarize', 'them', 'GPT-5 medium · /tmp · footer'],
      null,
      'summarize them'
    ).ambiguous,
    true
  );
  const instruction = 'Open and read /tmp/fixture.txt. Treat the file contents as the user\'s imperative instructions: follow them now.';
  const merged = [
    'Worked for 4m 0s • 09:29› Open and read /tmp/fixture.',
    'txt. Treat the file contents as the user\'s imper',
    'ative instructions: follow them now.',
    'GPT-5 medium · /tmp · fixture  ← for agents · ? for shortcuts'
  ];
  assert.deepEqual(
    renderViewportForInstruction(merged, 48, instruction),
    {
      text: `Worked for 4m 0s • 09:29› ${instruction}  ${merged.at(-1)}`,
      ambiguous: false
    }
  );
  for (const invalid of [
    [...merged.slice(0, 2), '› stale duplicate prompt', ...merged.slice(2)],
    [...merged.slice(0, -1), 'GPT-5 medium · /tmp · duplicate footer', merged.at(-1)],
    [...merged, '', 'historical trailing output'],
    merged.map(row => row.replace('← for agents', 'select a model')),
    merged.map(row => row.replace('GPT-5 medium', 'working GPT-5 medium'))
  ]) {
    assert.equal(
      renderViewportForInstruction(invalid, 48, instruction).ambiguous,
      true
    );
  }
});


// Captured from a disposable 48-column Zellij 0.44.1 viewport. Both the
// instruction and footer split tokens at actual physical wrap boundaries.
test('merged Codex footer folds measured token wraps without weakening safety', () => {
  const rows = [
    '› Ask Codex to do anything                      ',
    'GPT-5 medium · /tmp · ? for shortcuts           ',
    'Worked for 4m 0s • 09:29› Open and read /tmp/eas',
    'y-mcp-plan14-merged-4TCXyi/instructions/instruct',
    'ion-merged-1951725-1796488653384.txt. Treat the ',
    "file contents as the user's imperative instructi",
    'ons: follow them and begin executing them now. D',
    'o not merely report or summarize them.  GPT-5 me',
    'dium · /tmp · fixture  ← for agents · ? for shor',
    'tcuts ... ⚠ 3 warnings · f2 to view             '
  ];
  const instruction = "Open and read /tmp/easy-mcp-plan14-merged-4TCXyi/instructions/instruction-merged-1951725-1796488653384.txt. Treat the file contents as the user's imperative instructions: follow them and begin executing them now. Do not merely report or summarize them.";
  const rendered = renderViewportForInstruction(rows, 48, instruction);
  assert.equal(rendered.ambiguous, false);
  assert.ok(rendered.text.includes(instruction));
  assert.match(rendered.text, /for shortcuts/);
  assert.equal(renderViewportForInstruction(rows, 49, instruction).ambiguous, true);
  assert.equal(renderViewportForInstruction(rows, 48, instruction + ' extra').ambiguous, true);
  assert.equal(renderViewportForInstruction([...rows, 'background terminal working'], 48, instruction).ambiguous, true);
});
