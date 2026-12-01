'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { statusResult } = require('../lib/agent-observation');

const pane = (command, title = command, tabName = command) => ({ id: 0, tabId: 0, command, title, tabName, exited: false, held: false });
const semantic = result => {
  const copy = { ...result };
  delete copy.observed_at;
  delete copy.observedAt;
  delete copy.fingerprint;
  return copy;
};

test('identical current observations are interval and history invariant', () => {
  const screen = '• Working (2m 25s • esc to interrupt)\n› Ask Codex to do anything';
  const baseline = statusResult(pane('codex'), screen, null, 1000);
  for (const interval of [100, 1000, 3000, 10000, 60000, 1733, 48129]) {
    const observed = statusResult(pane('codex'), screen, {
      fingerprint: `different-${interval}`,
      changedAt: 1,
      observedAt: 2,
      status: 'idle'
    }, 1000 + interval);
    assert.deepEqual(semantic(observed), semantic(baseline), `interval ${interval} changed semantics`);
  }
});

test('historical reports do not become current execution or compaction evidence', () => {
  const report = [
    'Liv completed the task.',
    'The agent was working and then compacting context.',
    'Session.IsCompacting=false; session_before_compact was observed.',
    'Ken reported a working agent using Claude and GPT model names.',
    '› Ask Codex to do anything'
  ].join('\n');
  const result = statusResult(pane('codex'), report, null, 1000);
  assert.equal(result.status, 'waiting_for_input');
  assert.equal(result.input_readiness, 'ready');
  assert.notEqual(result.status, 'compacting_context');
  assert.ok(!result.signals.includes('progress_text'));
});

test('Codex compaction remains current through blank, tip, and quota rows', () => {
  const screen = [
    '• Compacting context (14s • esc to interrupt)',
    '',
    '  └ Making room to continue.',
    '',
    'Weekly limit warning: usage is approaching the limit.',
    '',
    '› Ask Codex to do anything'
  ].join('\n');
  const result = statusResult(pane('codex'), screen, null, 1000);
  assert.equal(result.status, 'compacting_context');
  assert.equal(result.input_readiness, 'not_ready');
  assert.ok(result.signals.includes('explicit_compaction_text'));
});

test('historical compaction prose outside the current footer window is ignored', () => {
  const screen = [
    '• Compacting context (14s • esc to interrupt)',
    ...Array.from({ length: 14 }, (_, index) => `historical report row ${index + 1}`),
    'Weekly limit warning: usage is approaching the limit.',
    '› Ask Codex to do anything'
  ].join('\n');
  const result = statusResult(pane('codex'), screen, null, 1000);
  assert.equal(result.status, 'waiting_for_input');
  assert.equal(result.input_readiness, 'ready');
  assert.ok(!result.signals.includes('explicit_compaction_text'));
});

test('client identity comes from pane metadata, not transcript model names', () => {
  const result = statusResult(pane('agy', 'Antigravity CLI 1.5.21', 'Agy'), 'Claude Opus and GPT-6 were mentioned in a report', null, 1000);
  assert.equal(result.client_family, 'antigravity');
  assert.equal(result.detector, 'antigravity');
  assert.equal(result.status, 'unknown');
});

test('real normalized shell metadata can recover Codex only from a complete current footer', () => {
  const shellPane = pane('bash', 'Inventory Actions artifacts | bos', 'Hugo');
  const capture = [
    '• Working (22m • esc to interrupt)',
    '1 background terminal running · /ps to view · /stop to close› Ask Codex to do anything  GPT-5.6-Luna medium · ~/repos/ai/bos · Inventory Actions artifacts  ← for agents · ? for shortcuts ... ⚠ 3 warnings · f2 to view'
  ].join('\n');
  const result = statusResult(shellPane, capture, null, 1000);
  assert.equal(result.detector, 'codex');
  assert.equal(result.background_working, true);
  assert.equal(result.input_readiness, 'unknown');
  const historical = statusResult(shellPane, 'Ken reported that a Codex agent was working and compacting context.', null, 1000);
  assert.equal(historical.detector, 'generic');
  assert.equal(historical.input_readiness, 'unknown');
});

test('verified process identity wins over shell command and display title', () => {
  const result = statusResult({ ...pane('bash', 'Read agent instructions | easy-mcp', 'Liv'), processIdentity: { family: 'codex' } }, '› Ask Codex to do anything', null, 1000);
  assert.equal(result.detector, 'codex');
  assert.equal(result.client_identity_source, 'verified_process');
});

test('Antigravity empty composer, draft, work, and permission menu remain distinct', () => {
  const base = [
    'Antigravity CLI 1.5.21',
    '────────────────────────────────',
    '> Accept-edits mode: file edits auto-approved (shift+tab to cycle)',
    '────────────────────────────────',
    '? for shortcuts    accept-edits · Gemini 4 Hydrogen · low'
  ];
  const empty = statusResult(pane('agy', 'Antigravity CLI 1.5.21', 'Agy'), base.join('\n'), null, 1000);
  assert.equal(empty.status, 'idle');
  assert.equal(empty.composer_state, 'empty');
  assert.equal(empty.input_readiness, 'ready');
  assert.equal(empty.input_mode, 'editor');

  const draft = statusResult(pane('agy', 'Antigravity CLI 1.5.21', 'Agy'), [...base.slice(0, 2), '> inspect this draft', ...base.slice(2)].join('\n'), null, 1000);
  assert.equal(draft.composer_state, 'draft');
  assert.equal(draft.input_readiness, 'draft_present');
  assert.equal(draft.accepts_input, false);

  const working = statusResult(pane('agy', 'Antigravity CLI 1.5.21', 'Agy'), [...base, 'Working…', 'Esc to interrupt'].join('\n'), null, 1000);
  assert.equal(working.status, 'working');
  assert.equal(working.input_readiness, 'unknown');
  assert.equal(working.accepts_input, null);

  const menu = statusResult(pane('agy', 'Antigravity CLI 1.5.21', 'Agy'), [...base.slice(0, -1), 'Allow once   Always allow   Reject', base.at(-1)].join('\n'), null, 1000);
  assert.equal(menu.interactive_menu_state, 'permission');
  assert.equal(menu.input_readiness, 'interactive_prompt');
  assert.equal(menu.accepts_input, false);
});

test('missing current anchors remain explicit uncertainty', () => {
  const result = statusResult(pane('pig', 'pig', 'Jin'), 'ordinary redraw\nquota 99%\nold report: working', null, 1000);
  assert.equal(result.status, 'unknown');
  assert.equal(result.execution_state, 'unknown');
  assert.equal(result.input_readiness, 'unknown');
  assert.equal(result.accepts_input, null);
});
