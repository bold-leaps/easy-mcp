'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  classifyCodexModelPrompt,
  normalizePolicy
} = require('../lib/codex-model-prompt');
const { loadPolicy, savePolicy } = require('../lib/codex-model-policy-store');
const { statusResult } = require('../lib/zellij');

const menu = selected => `Approaching rate limits
Switch to gpt-6-luna for lower credit usage?
${selected === 1 ? '› ' : '  '}1. Switch to gpt-6-luna Fast and affordable model for easier tasks.
${selected === 2 ? '› ' : '  '}2. Keep current model
${selected === 3 ? '› ' : '  '}3. Keep current model (never show again) Hide future rate limit reminders about switching models

enter select · esc back`;

test('Codex model prompt recognizes complete menu and selected option', () => {
  for (const option of [1, 2, 3]) {
    const result = classifyCodexModelPrompt(menu(option));
    assert.equal(result.state, 'recognized_candidate');
    assert.equal(result.selected_option, option);
    assert.equal(result.model, 'gpt-6-luna');
  }
});

test('Codex model prompt accepts ANSI styling and model-label variants', () => {
  const styled = menu(2)
    .replaceAll('gpt-6-luna', 'gpt-6.1_luna')
    .replace('Approaching rate limits', '\u001b[1mApproaching rate limits\u001b[0m');
  assert.equal(classifyCodexModelPrompt(styled).state, 'recognized_candidate');
});

test('Codex model prompt accepts harmless terminal wrapping', () => {
  const wrapped = `Approaching rate limits
Switch to gpt-6-luna
for lower credit usage?
› 1. Switch to gpt-6-luna
Fast and affordable model for easier tasks.
  2. Keep current
model
  3. Keep current model (never show again)
Hide future rate limit reminders about switching models
enter select ·
esc back`;
  assert.equal(classifyCodexModelPrompt(wrapped).state, 'recognized_candidate');
});

test('Codex model prompt rejects incomplete, quoted, stale, and contradictory text', () => {
  const cases = [
    menu(2).split('\n').slice(0, 4).join('\n'),
    `Previous output:\n${menu(2)}`,
    menu(2).replace('› 2.', '  2.'),
    `${menu(2)}\ncommand output after the menu`,
    menu(2).replace('2. Keep current model', '2. Approve command'),
    `${menu(1)}\n${menu(2)}`
  ];
  for (const value of cases) {
    assert.equal(classifyCodexModelPrompt(value).state, 'unknown');
  }
});

test('prompt policy accepts only disabled, manual, and explicit options', () => {
  assert.equal(normalizePolicy(undefined), '2');
  assert.equal(normalizePolicy('disabled'), 'disabled');
  assert.equal(normalizePolicy('manual'), 'manual');
  for (const option of ['1', '2', '3']) assert.equal(normalizePolicy(option), option);
  assert.equal(normalizePolicy('4'), '2');
});

test('recognized model menu is not ordinary agent readiness', () => {
  const pane = {
    id: 1,
    tabId: 1,
    tabName: 'Work',
    title: 'Codex',
    command: 'codex',
    agentId: 'tab:1/pane:1',
    exited: false,
    held: false
  };
  const result = statusResult(pane, menu(2));
  assert.equal(result.status, 'interactive_prompt');
  assert.equal(result.accepts_input, false);
  assert.deepEqual(result.submission_modes, []);
  assert.equal(result.codex_model_prompt.selected_option, 2);
});

test('model policy persistence is isolated from unrelated configuration', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-policy-store-'));
  const legacyConfig = path.join(directory, 'config.json');
  const policyFile = path.join(directory, 'codex-policy.json');
  const original = '{"unrelated":"preserve me"}\n';
  fs.writeFileSync(legacyConfig, original);
  try {
    assert.equal(savePolicy(policyFile, '3'), true);
    assert.equal(loadPolicy(policyFile), '3');
    assert.equal(fs.readFileSync(legacyConfig, 'utf8'), original);
    assert.equal(savePolicy(policyFile, 'invalid'), false);
    assert.equal(loadPolicy(policyFile), '3');
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
