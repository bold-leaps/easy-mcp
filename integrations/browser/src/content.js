'use strict';
// Draft-only, fail-closed ChatGPT adapter. It never reads conversation text or clicks Send.
function visibleComposer() {
  const candidates = [...document.querySelectorAll('textarea[aria-label*="message" i], textarea[data-testid*="prompt" i], [contenteditable="true"][role="textbox"]')].filter(candidate => !candidate.disabled && candidate.getAttribute('aria-disabled') !== 'true');
  return candidates.length === 1 ? candidates[0] : null;
}
function readiness() {
  const composer = visibleComposer();
  if (!composer) return { state: 'unknown', reason: 'composer unavailable' };
  const value = composer.value ?? composer.textContent ?? '';
  const busy = Boolean(document.querySelector('button[aria-label*="Stop"], button[data-testid*="stop"], [data-is-streaming="true"]'));
  if (busy) return { state: 'busy', reason: 'visible generation control' };
  if (value) return { state: 'waiting_for_empty_draft', reason: 'human draft present' };
  if (document.querySelector('[role="dialog"], [data-testid*="attachment" i], input[type="file"]')) return { state: 'unknown', reason: 'modal or attachment state present' };
  const sends = [...document.querySelectorAll('button[aria-label*="Send" i], button[data-testid*="send" i]')].filter(button => !button.disabled && button.getAttribute('aria-disabled') !== 'true');
  if (sends.length !== 1) return { state: 'unknown', reason: 'unique enabled send control not confirmed' };
  return { state: 'idle', reason: 'empty editable composer and no visible generation control' };
}
function currentConversationKey() {
  try { const url = new URL(location.href); if (!['https://chatgpt.com', 'https://chat.openai.com'].includes(url.origin)) return null; const match = url.pathname.match(/^\/c\/([A-Za-z0-9_-]+)$/); return match ? `normal:${url.origin}:conversation:${match[1]}` : null; } catch { return null; }
}
async function prepareDraft(text, options = {}) {
  if (typeof text !== 'string' || !text || text.length > 16384 || options.attempt_id == null || options.targetConversationKey !== currentConversationKey()) return { prepared: false, state: 'unknown', reason: 'exact target or attempt ownership not confirmed' };
  const state = readiness(); if (state.state !== 'idle') return { prepared: false, ...state };
  if (options.stableDelayMs !== 0) await new Promise(resolve => setTimeout(resolve, options.stableDelayMs || 1000));
  const stable = readiness(); if (stable.state !== 'idle') return { prepared: false, ...stable };
  const composer = visibleComposer(); if (!composer || (composer.value ?? composer.textContent ?? '')) return { prepared: false, state: 'unknown', reason: 'composer changed' };
  if ('value' in composer) { composer.value = text; composer.dispatchEvent(new Event('input', { bubbles: true, composed: true })); }
  else { composer.textContent = text; composer.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, inputType: 'insertText', data: text })); }
  const landed = (composer.value ?? composer.textContent ?? '') === text;
  return landed ? { prepared: true, state: 'prepared' } : { prepared: false, state: 'unknown', reason: 'visible insertion could not be verified' };
}
globalThis.EasyMcpDraftAdapter = { readiness, prepareDraft, currentConversationKey };
const extensionApi = globalThis.browser || globalThis.chrome;
extensionApi?.runtime?.onMessage?.addListener((message, sender, sendResponse) => {
  if (!message || message.type !== 'prepare_draft') return undefined;
  prepareDraft(message.text, { targetConversationKey: message.targetConversationKey, attempt_id: message.attempt_id }).then(sendResponse); return true;
});
