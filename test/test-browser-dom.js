'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
function fixture({ value = '', busy = false, disabled = false, verify = true } = {}) {
  const composer = { value, disabled, getAttribute: () => null, dispatchEvent() { if (!verify) this.value = ''; } };
  const document = { querySelector(selector) { if (selector.includes('Stop') || selector.includes('stop') || selector.includes('streaming')) return busy ? {} : null; return composer; } };
  function Event() {}
  function InputEvent() {}
  const context = { document, Event, InputEvent, globalThis: {} }; vm.createContext(context); vm.runInContext(require('node:fs').readFileSync(require('node:path').join(__dirname, '../integrations/browser/src/content.js'), 'utf8'), context); return { adapter: context.globalThis.EasyMcpDraftAdapter, composer };
}
test('DOM adapter only prepares an empty affirmative idle composer', () => {
  const idle = fixture(); const ready = idle.adapter.readiness(); assert.equal(ready.state, 'idle'); assert.equal(ready.reason, 'empty editable composer and no visible generation control'); assert.equal(idle.adapter.prepareDraft('safe draft').prepared, true); assert.equal(idle.composer.value, 'safe draft');
  assert.equal(fixture({ busy: true }).adapter.prepareDraft('safe draft').prepared, false); assert.equal(fixture({ value: 'human draft' }).adapter.prepareDraft('safe draft').prepared, false); assert.equal(fixture({ disabled: true }).adapter.prepareDraft('safe draft').prepared, false); assert.equal(fixture({ verify: false }).adapter.prepareDraft('safe draft').prepared, false);
});
