'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const core = require('../integrations/browser/src/core');

function loadHandler({ badgeFails = false } = {}) {
  const binding = (id, conversation) => ({ binding_id: id, server_id: 'server', workspace_id: 'workspace', subscription_id: `sub-${id}`, server_key: 'server@https://mcp.example.test', workspace_key: 'server/workspace', conversation_key: conversation, revision: 1, paused: false });
  const state = { bindings: [binding('one', 'normal:https://chatgpt.com:conversation:abc'), binding('two', 'normal:https://chatgpt.com:conversation:def')], queue: [{ queue_id: 'q-one', binding_id: 'one', conversation_key: 'normal:https://chatgpt.com:conversation:abc', revision: 1, delivery_state: 'queued', paused: false, message_text: 'one', event_ids: [] }, { queue_id: 'q-two', binding_id: 'two', conversation_key: 'normal:https://chatgpt.com:conversation:def', revision: 1, delivery_state: 'queued', paused: false, message_text: 'two', event_ids: [] }], events: {}, cursorByBinding: {} };
  const listeners = {}; const tab = { id: 7, windowId: 3, active: true, incognito: false, url: 'https://chatgpt.com/c/abc' };
  const local = { async get(key) { if (key === 'easyMcpState') return { easyMcpState: state }; if (Array.isArray(key)) return { easyMcpBindings: [], easyMcpState: state }; return {}; }, async set(value) { if (value.easyMcpState) Object.assign(state, value.easyMcpState); } };
  const api = { runtime: { id: 'extension-id', getURL: file => `chrome-extension://extension-id/${file}`, onMessage: { addListener(fn) { listeners.message = fn; } }, onInstalled: { addListener() {} }, onStartup: { addListener() {} } }, storage: { local }, tabs: { async get() { return tab; }, async query() { return [tab]; }, async sendMessage() { return { prepared: true, state: 'prepared' }; }, async update() {} }, alarms: { onAlarm: { addListener() {} }, create() {} }, action: { async setBadgeText() { if (badgeFails) throw new Error('badge unavailable'); }, async setBadgeBackgroundColor() { if (badgeFails) throw new Error('badge unavailable'); } }, windows: { async create() { return { id: 1 }; } } };
  const context = { chrome: api, browser: undefined, console, URL, setTimeout, clearTimeout, Date, Promise, Math, indexedDB: undefined }; context.globalThis = context; vm.createContext(context); context.importScripts = file => vm.runInContext(fs.readFileSync(require('node:path').join(__dirname, '../integrations/browser/src', file), 'utf8'), context); vm.runInContext(fs.readFileSync(require('node:path').join(__dirname, '../integrations/browser/src/background.js'), 'utf8'), context);
  const invoke = (message, sender) => new Promise(resolve => listeners.message(message, sender, resolve)); return { invoke, popup: { id: 'extension-id', url: 'chrome-extension://extension-id/popup.html' }, control: { id: 'extension-id', url: 'chrome-extension://extension-id/control-center.html' }, content: { id: 'extension-id', url: 'https://chatgpt.com/c/abc' }, missingId: { url: 'chrome-extension://extension-id/popup.html' } };
}

test('background handler derives page scope and rejects content or missing-ID callers', async () => {
  const harness = loadHandler();
  assert.equal((await harness.invoke({ type: 'control_snapshot' }, harness.content)).ok, false);
  assert.equal((await harness.invoke({ type: 'control_snapshot' }, harness.missingId)).ok, false);
  assert.equal((await harness.invoke({ type: 'control_snapshot' }, harness.popup)).ok, false);
  assert.equal((await harness.invoke({ type: 'control_snapshot' }, harness.control)).ok, true);
});

test('popup mutation cannot omit scope to reach another conversation', async () => {
  const harness = loadHandler();
  const rejected = await harness.invoke({ type: 'queue_state', tabId: 7, conversationKey: 'normal:https://chatgpt.com:conversation:abc', bindingId: 'two', bindingRevision: 1, queueId: 'q-two', revision: 1, action: 'cancel' }, harness.popup);
  assert.equal(rejected.ok, false);
  const accepted = await harness.invoke({ type: 'queue_state', tabId: 7, conversationKey: 'normal:https://chatgpt.com:conversation:abc', bindingId: 'one', bindingRevision: 1, queueId: 'q-one', revision: 1, action: 'pause' }, harness.popup);
  assert.equal(accepted.ok, true);
  const stale = await harness.invoke({ type: 'queue_state', tabId: 7, conversationKey: 'normal:https://chatgpt.com:conversation:abc', bindingId: 'one', bindingRevision: 1, queueId: 'q-one', revision: 1, action: 'resume' }, harness.popup);
  assert.equal(stale.ok, false);
  assert.match(stale.error, /revision|paused/);
});

test('production queue handlers require finite integer item revisions and binding CAS for revoke', async () => {
  const harness = loadHandler();
  for (const type of ['queue_edit', 'queue_state', 'queue_handled', 'queue_archive', 'queue_reorder']) {
    const base = { type, tabId: 7, conversationKey: 'normal:https://chatgpt.com:conversation:abc', bindingId: 'one', bindingRevision: 1, queueId: 'q-one', action: 'pause', direction: 'down', text: 'updated' };
    assert.equal((await harness.invoke(base, harness.popup)).ok, false, `${type} must reject omitted revision`);
    assert.match((await harness.invoke({ ...base, revision: Number.NaN }, harness.popup)).error, /revision/);
    assert.match((await harness.invoke({ ...base, revision: 99 }, harness.popup)).error, /revision/);
  }
  assert.match((await harness.invoke({ type: 'revoke_binding', surface: 'control', bindingId: 'one' }, harness.control)).error, /revision/);
  assert.match((await harness.invoke({ type: 'revoke_binding', surface: 'control', bindingId: 'one', bindingRevision: 99 }, harness.control)).error, /revision/);
});

test('a committed queue mutation remains committed when badge reconciliation fails', async () => {
  const harness = loadHandler({ badgeFails: true });
  const result = await harness.invoke({ type: 'queue_state', tabId: 7, conversationKey: 'normal:https://chatgpt.com:conversation:abc', bindingId: 'one', bindingRevision: 1, queueId: 'q-one', revision: 1, action: 'pause' }, harness.popup);
  assert.equal(result.ok, true); assert.equal(result.result.delivery_state, 'paused'); assert.equal(result.result.badge_status, 'pending');
});

test('control-only mock preparation uses the authoritative queue and holds the lease for review', async () => {
  const harness = loadHandler();
  const target = { profile: 'normal', window_id: 'window-3', tab_id: '7', origin: 'https://chatgpt.com', conversation_id: 'abc', document_id: 'doc-1' };
  const result = await harness.invoke({ type: 'prepare_mock_draft', test_only: true, tabId: 7, bindingId: 'one', bindingRevision: 1, queueId: 'q-one', revision: 1, target, attemptId: 'attempt-1' }, harness.control);
  assert.equal(result.ok, false);
  assert.match(result.error, /unavailable in production/);
});

test('permission request is initiated by the control-center form and packaged assets are present', () => {
  const control = fs.readFileSync(require('node:path').join(__dirname, '../integrations/browser/src/control-center.js'), 'utf8'); assert.match(control, /permissions\?\.request/); assert.match(control, /binding-form/); assert.match(control, /\.onsubmit/);
  for (const browser of ['chrome', 'firefox']) { const dir = require('node:path').join(__dirname, `../integrations/browser/dist/${browser}`); const manifest = JSON.parse(fs.readFileSync(require('node:path').join(dir, 'manifest.json'), 'utf8')); assert.equal(manifest.manifest_version, 3); assert.equal(manifest.content_scripts, undefined); assert.ok(fs.existsSync(require('node:path').join(dir, 'icon.png'))); assert.equal(fs.existsSync(require('node:path').join(dir, 'content.js')), false); if (browser === 'chrome') { assert.equal(manifest.background.service_worker, 'background.js'); assert.equal(manifest.background.scripts, undefined); assert.match(manifest.name, /Chrome MV3/); } else { assert.deepEqual(manifest.background.scripts, ['core.js', 'background.js']); assert.equal(manifest.background.service_worker, undefined); assert.match(manifest.name, /Firefox/); } }
});
