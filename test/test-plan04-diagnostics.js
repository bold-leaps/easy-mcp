'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  DEFAULT_MODEL_PROMPT_POLICY, observeBackground, prepareBackgroundDiagnostic,
  evaluateBackgroundReply, classifyModelPrompt, prepareModelSelection
} = require('../lib/plan04-diagnostics');

const menu = selected => [
  'historical transcript', 'Approaching rate limits', 'Switch to gpt-6-luna for lower credit usage?',
  `${selected === 1 ? '› ' : '  '}1. Switch to gpt-6-luna Fast and affordable model`,
  `${selected === 2 ? '› ' : '  '}2. Keep current model`,
  `${selected === 3 ? '› ' : '  '}3. Keep current model (never show again)`,
  'enter select · esc back'
].join('\n');

test('background diagnostic requires fresh foreground safety and explicit authorization', () => {
  const blocked = observeBackground({ backgroundWorking: true, foregroundInputReady: false, targetIdentity: 'agent-a', generation: 1 });
  assert.equal(blocked.state, 'blocked');
  const candidate = observeBackground({ backgroundWorking: true, foregroundInputReady: true, targetIdentity: 'agent-a', generation: 4 });
  const plan = prepareBackgroundDiagnostic({ observation: candidate, authorizedDelivery: true });
  assert.equal(plan.mutates_background_processes, false);
  assert.equal(Object.prototype.hasOwnProperty.call(plan, 'command'), false);
  assert.throws(() => prepareBackgroundDiagnostic({ observation: candidate }), /explicit_diagnostic_authorization/);
  assert.equal(evaluateBackgroundReply({ observation: candidate, reply: 'unrelated service', targetIdentity: 'agent-a', generation: 4, foregroundInputReady: true, disposition: 'unrelated_persistent_service' }).state, 'assignment_reviewable');
  assert.equal(evaluateBackgroundReply({ observation: candidate, reply: 'old', targetIdentity: 'agent-a', generation: 3, foregroundInputReady: true, disposition: 'unrelated_persistent_service' }).state, 'blocked');
});

test('model menu reliability defaults to option 2 and never emits arbitrary terminal input', () => {
  assert.equal(DEFAULT_MODEL_PROMPT_POLICY, '2');
  const candidate = classifyModelPrompt(menu(1));
  assert.equal(candidate.state, 'recognized_candidate');
  const planned = prepareModelSelection({ screen: menu(1), authorizedDelivery: true });
  assert.equal(planned.selected_option, '2');
  assert.equal(planned.arbitrary_keys_allowed, false);
  assert.equal(prepareModelSelection({ screen: menu(1), authorizedDelivery: true, seenOccurrences: [planned.occurrence_fingerprint] }).state, 'already_attempted');
  assert.equal(prepareModelSelection({ screen: menu(1), policy: 'manual', authorizedDelivery: true }).state, 'manual_required');
  assert.equal(prepareModelSelection({ screen: menu(1), authorizedDelivery: false }).state, 'blocked');
});

test('model menu fixtures reject partial, quoted, stale, and ambiguous text', () => {
  for (const fixture of [
    'Approaching rate limits\nSwitch to gpt-6-luna for lower credit usage?\n› 1. Switch\nenter select · esc back',
    'assistant quoted: Approaching rate limits\nSwitch to gpt-6-luna for lower credit usage?',
    `${menu(1)}\nnew unrelated output`,
    menu(1).replace('  2.', '› 2.')
  ]) assert.equal(classifyModelPrompt(fixture).state, 'unknown');
});
