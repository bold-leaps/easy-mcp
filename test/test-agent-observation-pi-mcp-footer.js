'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { statusResult, composerMatchesInstruction } = require('../lib/agent-observation');

const pane = { id: 4, tabId: 4, command: 'wsl', title: 'π - ai', exited: false, held: false };
const separator = '────────────────────────────────────────';
const screen = (editor = '', tail = ['🔌 MCP: 2 servers enabled']) => [
  separator,
  editor,
  separator,
  '~/repos/ai',
  '↑780k ↓211k R67M CH100.0% 56.9%/262k (auto) provider/model • xhigh',
  ...tail
].join('\n');

test('recognizes the current Pi editor behind a WSL pane with an MCP footer', () => {
  const result = statusResult(pane, screen());
  assert.equal(result.client_family, 'pi');
  assert.equal(result.client_identity_source, 'current_interface');
  assert.equal(result.input_readiness, 'ready');
  assert.deepEqual(result.submission_modes, ['auto']);
});

test('recognizes Pi MCP enabled and connected counts', () => {
  const footer = '↑1.1M ↓452k R176M CH99.4% 75.6%/262k (auto) lapilli/swift-qwen4-35b-a3b-q8_0-v100-256k • xhigh';
  const current = screen('', ['🔌 MCP: 2 servers enabled (2 connected)'])
    .replace('↑780k ↓211k R67M CH100.0% 56.9%/262k (auto) provider/model • xhigh', footer);
  const result = statusResult(pane, current);
  assert.equal(result.client_family, 'pi');
  assert.equal(result.input_readiness, 'ready');
  assert.deepEqual(result.submission_modes, ['auto']);
  assert.equal(statusResult(pane, current.replace('~/repos/ai', '/root/repos/ai')).input_readiness, 'ready');
  assert.equal(statusResult(pane, current.replace('2 servers enabled (2 connected)', '1 server enabled (0 connected)')).input_readiness, 'ready');
  assert.equal(statusResult(pane, current.replace('2 connected)', '2 connected) — select a server')).input_readiness === 'ready', false);
  assert.equal(statusResult(pane, screen('Read this instruction', ['🔌 MCP: 2 servers enabled (2 connected)'])).input_readiness, 'draft_present');
  assert.equal(composerMatchesInstruction(screen('Read this instruction', ['🔌 MCP: 2 servers enabled (2 connected)']), 'Read this instruction', 'pi'), true);
});

test('recognizes the current Pi max reasoning effort footer', () => {
  const current = screen().replace('↑780k ↓211k R67M CH100.0% 56.9%/262k (auto) provider/model • xhigh',
    '0.0%/262k (auto) provider/model • max');
  const result = statusResult(pane, current);
  assert.equal(result.client_family, 'pi');
  assert.equal(result.input_readiness, 'ready');
  assert.deepEqual(result.submission_modes, ['auto']);
});

test('preserves draft detection and exact own-paste matching with the MCP footer', () => {
  const result = statusResult(pane, screen('Read this instruction'));
  assert.equal(result.input_readiness, 'draft_present');
  assert.equal(composerMatchesInstruction(screen('Read this instruction'), 'Read this instruction', 'pi'), true);
  assert.equal(composerMatchesInstruction(screen('Read this instruction'), 'Different instruction', 'pi'), false);
});

test('rejects unknown, repeated and menu footers', () => {
  for (const tail of [
    ['🔌 MCP: 2 servers enabled', 'Approve?'],
    ['🔌 MCP: 2 servers enabled', '🔌 MCP: 3 servers enabled'],
    ['🔌 MCP: 2 servers enabled — select a server'],
    ['arbitrary text']
  ]) {
    assert.notEqual(statusResult(pane, screen('', tail)).input_readiness, 'ready');
  }
});

test('does not promote current work or permission menus to ready', () => {
  for (const prefix of ['• Working (2s • esc to interrupt)', 'Choose a model']) {
    const result = statusResult(pane, prefix + '\n' + screen());
    if (prefix.includes('Working')) assert.notEqual(result.input_readiness, 'ready');
    else assert.notEqual(result.input_readiness, 'ready');
  }
});
