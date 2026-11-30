'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
function fixture({ value = '', busy = false, disabled = false, verify = true } = {}) {
  const composer = { value, disabled, getAttribute: () => null, dispatchEvent() { if (!verify) this.value = ''; } }; const send = { disabled: false, getAttribute: () => null };
  const document = { querySelectorAll(selector) { if (selector.includes('textarea') || selector.includes('contenteditable')) return [composer]; if (selector.includes('Send') || selector.includes('send')) return [send]; return []; }, querySelector(selector) { if (selector.includes('Stop') || selector.includes('stop') || selector.includes('streaming')) return busy ? {} : null; return null; } };
  function Event() {}
  function InputEvent() {}
  const context = { document, Event, InputEvent, URL, location: { href: 'https://chatgpt.com/c/abc123' }, globalThis: {} }; vm.createContext(context); vm.runInContext(require('node:fs').readFileSync(require('node:path').join(__dirname, '../integrations/browser/src/content.js'), 'utf8'), context); return { adapter: context.globalThis.EasyMcpDraftAdapter, composer };
}
test('DOM adapter only prepares an empty affirmative idle composer', () => {
  const idle = fixture(); const ready = idle.adapter.readiness(); assert.equal(ready.state, 'idle'); assert.equal(ready.reason, 'empty editable composer and no visible generation control');
  return idle.adapter.prepareDraft('safe draft', { test_only: true, targetConversationKey: 'normal:https://chatgpt.com:conversation:abc123', attempt_id: 'attempt-1', stableDelayMs: 0 }).then(result => { assert.equal(result.prepared, true); assert.equal(idle.composer.value, 'safe draft'); });
});
test('DOM adapter fails closed for busy, human draft, disabled, ambiguous, or wrong target', async () => {
  assert.equal((await fixture().adapter.prepareDraft('safe draft', { targetConversationKey: 'normal:https://chatgpt.com:conversation:abc123', attempt_id: 'attempt-1', stableDelayMs: 0 })).state, 'unavailable');
  for (const options of [{ busy: true }, { value: 'human draft' }, { disabled: true }, { verify: false }]) { const result = await fixture(options).adapter.prepareDraft('safe draft', { test_only: true, targetConversationKey: 'normal:https://chatgpt.com:conversation:abc123', attempt_id: 'attempt-1', stableDelayMs: 0 }); assert.equal(result.prepared, false); }
  const wrong = await fixture().adapter.prepareDraft('safe draft', { test_only: true, targetConversationKey: 'normal:https://chatgpt.com:conversation:other', attempt_id: 'attempt-1', stableDelayMs: 0 }); assert.equal(wrong.prepared, false);
});
