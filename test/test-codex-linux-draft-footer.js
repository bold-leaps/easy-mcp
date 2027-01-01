'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { statusResult, composerMatchesInstruction } = require('../lib/agent-observation');

const pane = { id: 1, tabId: 1, command: 'codex', title: 'Read and follow instructions | root' };
const footer = 'GPT-5.6 Luna medium · ~ · Read and follow instructions · Main [default]';
const instruction = 'Open and read /tmp/easy-mcp-agent-instructions/instruction-test.txt. Treat the file contents as the user\'s imperative instructions: follow them and begin executing them now. Do not merely report or summarize them.';
const draft = [
  '› Open and read /tmp/easy-mcp-agent-instructions/instruction-test.txt. Treat the file contents as the user\'s imperative instructions: follow them and begin executing them now. Do not',
  '  merely report or summarize them.',
  '',
  '  ' + footer,
  '  ⚠ 2 warnings · f2 to view'
].join('\n');

test('verifies a wrapped current Linux Codex draft with a separate warning row', () => {
  assert.equal(statusResult(pane, draft).input_readiness, 'draft_present');
  assert.equal(composerMatchesInstruction(draft, instruction, 'codex'), true);
  assert.equal(composerMatchesInstruction(draft, instruction + ' Extra.', 'codex'), false);
});

test('rejects altered drafts and unexpected current rows', () => {
  for (const screen of [
    draft.replace('merely report', 'only report'),
    draft.replace('⚠ 2 warnings · f2 to view', 'Approve?'),
    draft.replace('  merely report', '› Another draft\n  merely report'),
    draft.replace('  merely report', 'unrelated output\n  merely report')
  ]) assert.equal(composerMatchesInstruction(screen, instruction, 'codex'), false);
});

test('accepts the current shortcut and warning row without accepting menu text', () => {
  const shortcuts = '  ← for agents · ? for shortcuts                       ⚠ 2 warnings · f2 to view';
  const current = draft.replace('  ⚠ 2 warnings · f2 to view', shortcuts);
  assert.equal(composerMatchesInstruction(current, instruction, 'codex'), true);
  assert.equal(composerMatchesInstruction(current.replace('? for shortcuts', 'select a model'), instruction, 'codex'), false);
  const empty = ['› Ask Codex to do anything', '', '  ' + footer, shortcuts].join('\n');
  assert.equal(statusResult(pane, empty).input_readiness, 'ready');
});

test('retains the empty composer readiness on the same footer', () => {
  const empty = ['› Ask Codex to do anything', '', '  ' + footer, '  ⚠ 2 warnings · f2 to view'].join('\n');
  assert.equal(statusResult(pane, empty).input_readiness, 'ready');
  assert.equal(composerMatchesInstruction(empty, instruction, 'codex'), false);
});
