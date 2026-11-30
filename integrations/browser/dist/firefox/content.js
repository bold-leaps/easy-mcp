'use strict';
// Draft-only, fail-closed ChatGPT adapter. It never reads conversation text or clicks Send.
function visibleComposer() {
  const candidate = document.querySelector('textarea, [contenteditable="true"]');
  if (!candidate || candidate.disabled || candidate.getAttribute('aria-disabled') === 'true') return null;
  return candidate;
}
function readiness() {
  const composer = visibleComposer();
  if (!composer) return { state: 'unknown', reason: 'composer unavailable' };
  const value = composer.value ?? composer.textContent ?? '';
  const busy = Boolean(document.querySelector('button[aria-label*="Stop"], button[data-testid*="stop"], [data-is-streaming="true"]'));
  if (busy) return { state: 'busy', reason: 'visible generation control' };
  if (value) return { state: 'waiting_for_empty_draft', reason: 'human draft present' };
  return { state: 'idle', reason: 'empty editable composer and no visible generation control' };
}
function prepareDraft(text) {
  const state = readiness(); if (state.state !== 'idle') return { prepared: false, ...state };
  const composer = visibleComposer(); if (!composer || (composer.value ?? composer.textContent ?? '')) return { prepared: false, state: 'unknown', reason: 'composer changed' };
  if ('value' in composer) { composer.value = text; composer.dispatchEvent(new Event('input', { bubbles: true, composed: true })); }
  else { composer.textContent = text; composer.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, inputType: 'insertText', data: text })); }
  const landed = (composer.value ?? composer.textContent ?? '') === text;
  return landed ? { prepared: true, state: 'prepared' } : { prepared: false, state: 'unknown', reason: 'visible insertion could not be verified' };
}
globalThis.EasyMcpDraftAdapter = { readiness, prepareDraft };
