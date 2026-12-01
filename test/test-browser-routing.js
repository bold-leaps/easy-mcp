'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const core = require('../integrations/browser/src/core');

function loadBackground({ tab, extensionTabs = [], windows = {}, tabs = {} } = {}) {
  const listeners = {}; const updates = []; const api = {
    runtime: { id: 'extension-id', getURL: file => `chrome-extension://extension-id/${file}`, onMessage: { addListener(fn) { listeners.message = fn; } }, onInstalled: { addListener() {} }, onStartup: { addListener() {} }, openOptionsPage: windows.openOptionsPage },
    storage: { local: { async get() { return { easyMcpState: {} }; }, async set() {} } },
    tabs: { async get() { return tab; }, async query(query) { if (query.url !== undefined || Object.keys(query).length === 0) return extensionTabs; return tabs.query ? tabs.query(query) : [tab]; }, async update(id, change) { updates.push({ type: 'tab', id, change }); return { id }; }, async create(options) { if (tabs.create) return tabs.create(options); return { id: 22, ...options }; } },
    windows: { async update(id, change) { updates.push({ type: 'window', id, change }); }, async create(options) { if (windows.create) return windows.create(options); return { id: 33, ...options }; } },
    alarms: { onAlarm: { addListener() {} }, create() {} }, action: { async setBadgeText() {}, async setBadgeBackgroundColor() {} }
  };
  const context = { chrome: api, browser: undefined, console, URL, setTimeout, clearTimeout, Date, Promise, Math, indexedDB: undefined }; context.globalThis = context;
  vm.createContext(context); context.importScripts = file => vm.runInContext(fs.readFileSync(path.join(__dirname, '../integrations/browser/src', file), 'utf8'), context); vm.runInContext(fs.readFileSync(path.join(__dirname, '../integrations/browser/src/background.js'), 'utf8'), context);
  const invoke = (message, sender = { id: 'extension-id', url: 'chrome-extension://extension-id/popup.html' }) => new Promise(resolve => listeners.message(message, sender, resolve));
  return { invoke, updates };
}

test('strict parser accepts ordinary and Project ChatGPT routes with one identity', () => {
  const ordinary = core.parseChatConversationUrl('https://chatgpt.com/c/123e4567-e89b-42d3-a456-426614174000');
  const project = core.parseChatConversationUrl('https://chatgpt.com/g/g-p-demo-run-models-locally/c/123e4567-e89b-42d3-a456-426614174000');
  assert.deepEqual(ordinary, { origin: 'https://chatgpt.com', conversationId: '123e4567-e89b-42d3-a456-426614174000', projectSlug: null });
  assert.equal(project.conversationId, ordinary.conversationId); assert.equal(core.conversationKey({ profile: 'normal', ...ordinary, id: ordinary.conversationId }), core.conversationKey({ profile: 'normal', ...project, id: project.conversationId }));
});

test('strict parser rejects unsupported origins, malformed IDs, encoded separators, queries, and extra segments', () => {
  for (const url of [
    'https://example.test/c/abc', 'https://chatgpt.com/', 'https://chatgpt.com/c/a%2Fb', 'https://chatgpt.com/c/abc/extra',
    'https://chatgpt.com/g//c/abc', 'https://chatgpt.com/g/g-p-demo/c/a.b', 'https://chatgpt.com/g/g-p-demo/c/abc?x=1',
    'https://chatgpt.com/g/g-p-demo/c/abc#fragment', 'https://chatgpt.com/g/g%2Fp-demo/c/abc', 'https://chatgpt.com/u/user/c/abc'
  ]) assert.equal(core.parseChatConversationUrl(url), null, url);
});

test('background uses the shared parser for Project routes and rejects unsupported routes', async () => {
  const projectTab = { id: 7, windowId: 3, active: true, incognito: false, url: 'https://chatgpt.com/g/g-p-demo-run-models-locally/c/123e4567-e89b-42d3-a456-426614174000' };
  const project = await loadBackground({ tab: projectTab }).invoke({ type: 'popup_snapshot', tabId: 7 });
  assert.equal(project.ok, true); assert.equal(project.result.supported, true); assert.match(project.result.conversationKey, /conversation:123e4567-e89b-42d3-a456-426614174000$/); assert.equal(project.result.route, 'project');
  const unsupported = await loadBackground({ tab: { ...projectTab, url: 'https://chatgpt.com/g/g-p-demo/c/not-a.valid-id/extra' } }).invoke({ type: 'popup_snapshot', tabId: 7 });
  assert.equal(unsupported.ok, true); assert.equal(unsupported.result.supported, false); assert.equal(unsupported.result.reason, 'unsupported_url');
});

test('binding submission revalidates the selected source tab and rejects stale targets before storage', async () => {
  const tab = { id: 7, windowId: 3, active: true, incognito: false, url: 'https://chatgpt.com/g/g-p-demo/c/123e4567-e89b-42d3-a456-426614174000' }; const harness = await loadBackground({ tab });
  const result = await harness.invoke({ type: 'configure_binding', surface: 'control', binding_id: 'local-binding', server_id: 'server', workspace_id: 'workspace', subscription_id: 'subscription', origin: 'https://observer.example', token: 'token', chat_origin: 'https://chatgpt.com', conversation_id: '123e4567-e89b-42d3-a456-426614174000', profile: 'normal', source_tab_id: 7, source_conversation_key: 'normal:https://chatgpt.com:conversation:stale' }, { id: 'extension-id', url: 'chrome-extension://extension-id/control-center.html' });
  assert.equal(result.ok, false); assert.match(result.error, /changed|target/);
});

test('background preserves normal/incognito identity and focuses an existing control-center window', async () => {
  const base = { id: 7, windowId: 3, active: true, url: 'https://chatgpt.com/g/g-p-demo/c/123e4567-e89b-42d3-a456-426614174000' };
  const normal = await loadBackground({ tab: { ...base, incognito: false } }).invoke({ type: 'popup_snapshot', tabId: 7 });
  const incognito = await loadBackground({ tab: { ...base, incognito: true } }).invoke({ type: 'popup_snapshot', tabId: 7 });
  assert.match(normal.result.conversationKey, /^normal:/); assert.match(incognito.result.conversationKey, /^incognito:/); assert.notEqual(normal.result.conversationKey, incognito.result.conversationKey);
  const existing = loadBackground({ tab: base, extensionTabs: [{ id: 44, windowId: 9, url: 'chrome-extension://extension-id/control-center.html' }] });
  const opened = await existing.invoke({ type: 'open_control_center' }); assert.equal(opened.ok, true); assert.equal(existing.updates.length, 2); assert.equal(existing.updates[0].type, 'window'); assert.equal(existing.updates[0].id, 9); assert.equal(existing.updates[0].change.focused, true); assert.equal(existing.updates[1].type, 'tab'); assert.equal(existing.updates[1].id, 44); assert.equal(existing.updates[1].change.active, true);
});

test('existing Control Center receives a durable transient target mailbox without page messaging', async () => {
  const source = { id: 7, windowId: 3, active: true, incognito: false, url: 'https://chatgpt.com/g/g-p-demo/c/123e4567-e89b-42d3-a456-426614174000' }; const controlTab = { id: 44, windowId: 9, active: true, url: 'chrome-extension://extension-id/control-center.html' }; const harness = loadBackground({ tab: source, extensionTabs: [controlTab] });
  const key = 'normal:https://chatgpt.com:conversation:123e4567-e89b-42d3-a456-426614174000'; const opened = await harness.invoke({ type: 'open_control_center', tabId: 7, conversationKey: key }); assert.equal(opened.ok, true);
  const snapshot = await harness.invoke({ type: 'control_snapshot' }, { id: 'extension-id', tab: controlTab, url: 'chrome-extension://extension-id/control-center.html' }); assert.equal(snapshot.ok, true); assert.equal(snapshot.result.pending_source_target.source_tab_id, 7); assert.equal(snapshot.result.pending_source_target.source_conversation_key, key);
  assert.doesNotMatch(fs.readFileSync(path.join(__dirname, '../integrations/browser/src/background.js'), 'utf8'), /tabs\.sendMessage/);
});

test('control-center opening falls back from window to tab to options page with visible failure path', async () => {
  let optionsOpened = false; const fallback = loadBackground({ tab: { id: 7, windowId: 3, active: true, url: 'https://example.test/' }, windows: { async create() { throw new Error('window denied'); }, async openOptionsPage() { optionsOpened = true; } }, tabs: { async create() { throw new Error('tab denied'); } } });
  const result = await fallback.invoke({ type: 'open_control_center' }); assert.equal(result.ok, true); assert.equal(optionsOpened, true);
  const failed = loadBackground({ tab: { id: 7, windowId: 3, active: true, url: 'https://example.test/' }, windows: { async create() { throw new Error('window denied'); }, async openOptionsPage() { throw new Error('options denied'); } }, tabs: { async create() { throw new Error('tab denied'); } } });
  const error = await failed.invoke({ type: 'open_control_center' }); assert.equal(error.ok, false); assert.match(error.error, /Could not open Easy MCP Control Center|service worker/);
});
