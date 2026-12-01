'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

class Element {
  constructor(tag = 'div', id = '') { this.tagName = tag; this.id = id; this.children = []; this.attributes = {}; this.textContent = ''; this.value = ''; this.innerHTML = ''; this.disabled = false; this.readOnly = false; this.onclick = null; this.onsubmit = null; }
  append(...items) { this.children.push(...items); }
  appendChild(item) { this.children.push(item); return item; }
  setAttribute(name, value) { this.attributes[name] = String(value); }
  querySelector(selector) { if (selector.startsWith('#')) { if (this.id === selector.slice(1)) return this; } for (const child of this.children) { const result = child.querySelector?.(selector); if (result) return result; } return null; }
  set innerHTML(value) { this._innerHTML = value; this.children = []; }
  get innerHTML() { return this._innerHTML || ''; }
}
class Document {
  constructor(ids) { this.nodes = Object.fromEntries(ids.map(id => [id, new Element('section', id)])); }
  querySelector(selector) { return selector.startsWith('#') ? this.nodes[selector.slice(1)] || null : null; }
  createElement(tag) { return new Element(tag); }
}
function makeSnapshot() {
  return {
    bindings: [{ binding_id: 'binding-a', server_id: 'server-a', workspace_id: 'workspace-a', conversation_key: 'normal:https://chatgpt.com:conversation:abc', revision: 4 }, { binding_id: 'binding-b', server_id: 'server-b', workspace_id: 'workspace-b', conversation_key: 'normal:https://chatgpt.com:conversation:abc', revision: 9 }],
    queue: [{ queue_id: 'queue-a', binding_id: 'binding-a', revision: 2, delivery_state: 'queued', paused: false, message_text: 'A' }, { queue_id: 'queue-b', binding_id: 'binding-b', revision: 7, delivery_state: 'queued', paused: false, message_text: 'B' }],
    healthByBinding: { 'binding-a': { state: 'online' }, 'binding-b': { state: 'disconnected', last_error: 'server unavailable' } }, gapByBinding: { 'binding-a': { active: false }, 'binding-b': { active: true } }
  };
}
function loadPage(file, ids, initial, options = {}) {
  const document = new Document(ids); const calls = []; let snapshot = initial; const active = { id: 7 }; const messages = options.messages || {};
  const api = { tabs: { async query() { if (options.tabsError) throw options.tabsError; return [active]; } }, runtime: { async sendMessage(message) { calls.push(message); if (options.runtimeError) throw options.runtimeError; if (message.type === 'popup_snapshot') return { ok: true, result: { tabId: active.id, conversationKey: 'normal:https://chatgpt.com:conversation:abc', supported: true, snapshot } }; if (message.type === 'control_snapshot') return { ok: true, result: snapshot }; const response = messages[message.type]; if (typeof response === 'function') return response(message); return response || { ok: true, result: {} }; } } };
  const context = { browser: api, chrome: undefined, document, navigator: options.navigator || {}, console, Promise, setTimeout, clearTimeout, URL, FormData: class {}, window: { prompt() { return null; }, alert() {} } }; context.globalThis = context; vm.createContext(context); vm.runInContext(fs.readFileSync(path.join(__dirname, '../integrations/browser/src', file), 'utf8'), context); return { document, calls, active, setSnapshot(value) { snapshot = value; } };
}
function buttons(row) { return row.children.filter(child => child.tagName === 'button'); }

test('popup DOM actions use each item binding revision and recover refresh errors', async () => {
  const state = loadPage('popup.js', ['scope', 'queue', 'control'], makeSnapshot(), { navigator: {} }); await new Promise(resolve => setImmediate(resolve)); const rows = state.document.querySelector('#queue').children.filter(child => child.tagName === 'article'); assert.equal(rows.length, 2);
  const second = rows[1]; second.children.find(child => child.tagName === 'textarea').value = 'edited B'; await buttons(second)[1].onclick(); const save = state.calls.find(call => call.type === 'queue_edit'); assert.equal(save.bindingId, 'binding-b'); assert.equal(save.bindingRevision, 9); assert.equal(save.revision, 7); assert.equal(save.text, 'edited B');
  assert.match(second.children[0].textContent, /revision|queued/);
});

test('popup reports a failed mutation without claiming refresh success', async () => {
  const state = loadPage('popup.js', ['scope', 'queue', 'control'], makeSnapshot(), { messages: { queue_state: { ok: false, error: 'stale revision' } } }); await new Promise(resolve => setImmediate(resolve)); const row = state.document.querySelector('#queue').children.find(child => child.tagName === 'article'); await buttons(row)[2].onclick(); assert.match(row.children[0].textContent, /Action failed|stale revision/);
});

test('popup distinguishes a disconnected background service from an unsupported conversation', async () => {
  const disconnected = loadPage('popup.js', ['scope', 'queue', 'control'], makeSnapshot(), { runtimeError: new Error('Could not establish connection') }); await new Promise(resolve => setImmediate(resolve)); assert.match(disconnected.document.querySelector('#scope').textContent, /background service is unavailable|extension manager/);
  const noTab = loadPage('popup.js', ['scope', 'queue', 'control'], makeSnapshot(), { tabsError: new Error('Tabs permission denied') }); await new Promise(resolve => setImmediate(resolve)); assert.match(noTab.document.querySelector('#scope').textContent, /active tab|Tabs permission/);
});

test('popup copy never lies without clipboard and blocks stale active navigation', async () => {
  const state = loadPage('popup.js', ['scope', 'queue', 'control'], makeSnapshot(), { navigator: {} }); await new Promise(resolve => setImmediate(resolve)); const row = state.document.querySelector('#queue').children.find(child => child.tagName === 'article'); await buttons(row)[0].onclick(); assert.match(row.children[0].textContent, /Copy unavailable/);
  const copied = []; const fresh = loadPage('popup.js', ['scope', 'queue', 'control'], makeSnapshot(), { navigator: { clipboard: { async writeText(value) { copied.push(value); } } } }); await new Promise(resolve => setImmediate(resolve)); fresh.active.id = 99; const freshRow = fresh.document.querySelector('#queue').children.find(child => child.tagName === 'article'); await buttons(freshRow)[0].onclick(); assert.equal(copied.length, 0); assert.match(freshRow.children[0].textContent, /active conversation or queue revision changed/);
});

test('popup exposes explicit handled and archive actions with stale-safe messages', async () => {
  const state = loadPage('popup.js', ['scope', 'queue', 'control'], makeSnapshot()); await new Promise(resolve => setImmediate(resolve)); const row = state.document.querySelector('#queue').children.find(child => child.tagName === 'article'); const rowButtons = buttons(row); await rowButtons[4].onclick(); await rowButtons[5].onclick(); assert.equal(state.calls.filter(call => call.type === 'queue_handled').length, 1); assert.equal(state.calls.filter(call => call.type === 'queue_archive').length, 1); assert.equal(state.calls.find(call => call.type === 'queue_handled').bindingRevision, 4);
});

test('Control Center DOM groups both bindings and exposes health, gap, and queue controls', async () => {
  const state = loadPage('control-center.js', ['bindings', 'queue', 'destination', 'manual', 'batch', 'binding-form'], makeSnapshot()); await new Promise(resolve => setImmediate(resolve)); const groups = state.document.querySelector('#bindings').children; assert.equal(groups.length, 2); const bindingRow = groups[1].children[1]; assert.match(bindingRow.children[0].textContent, /disconnected/); assert.match(bindingRow.children[3].textContent, /Action required/); const queueRows = state.document.querySelector('#queue').children; assert.equal(queueRows.length, 2); assert.equal(buttons(queueRows[0]).length, 7); assert.equal(state.document.querySelector('#destination').children.length, 2); const secondText = queueRows[1].children.find(child => child.tagName === 'textarea'); secondText.value = 'control edit'; await buttons(queueRows[1])[0].onclick(); const edit = state.calls.find(call => call.type === 'queue_edit'); assert.equal(edit.bindingId, 'binding-b'); assert.equal(edit.bindingRevision, 9); assert.equal(edit.revision, 7);
});
