'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function loadControlApi() {
  const nodes = new Map(['destination', 'manual', 'batch', 'binding-form'].map(id => [id, { onchange: null, onclick: null, onsubmit: null }]));
  const api = { runtime: { async sendMessage() { return { ok: true, result: { bindings: [], queue: [], healthByBinding: {}, gapByBinding: {} } }; } } };
  const context = { browser: api, chrome: undefined, document: { querySelector(selector) { return nodes.get(selector.slice(1)) || null; } }, console, URL, URLSearchParams, TextEncoder, FormData: class {}, Promise, crypto: { randomUUID: () => 'local-id' }, location: { search: '' }, window: { prompt() { return null; }, alert() {} } }; context.globalThis = context;
  vm.createContext(context); vm.runInContext(fs.readFileSync(path.join(__dirname, '../integrations/browser/src/control-center.js'), 'utf8'), context); return context.EasyMcpBrowserControl;
}

test('connection import accepts the exact bounded schema and normalizes safe origins', () => {
  const control = loadControlApi(); const value = control.validateConnectionText(JSON.stringify({ schema: 'easy-mcp-browser-connection', version: 1, origin: 'https://observer.example', server_id: 'server-1', workspace_id: 'workspace-1', subscription_id: 'subscription-1', observer_token: 'token_123' }));
  assert.equal(value.origin, 'https://observer.example'); assert.equal(value.version, 1); assert.equal(value.observer_token, 'token_123');
});

test('connection import rejects malformed, oversize, unknown, unsafe, and credential-shaped variants', () => {
  const control = loadControlApi(); const valid = { schema: 'easy-mcp-browser-connection', version: 1, origin: 'https://observer.example', server_id: 'server-1', workspace_id: 'workspace-1', subscription_id: 'subscription-1', observer_token: 'token_123' };
  for (const value of ['{', { ...valid, extra: true }, { ...valid, version: 2 }, { ...valid, origin: 'https://observer.example/mcp/token' }, { ...valid, observer_token: 'bad token' }]) assert.throws(() => control.validateConnectionText(typeof value === 'string' ? value : JSON.stringify(value)), /invalid|unknown|missing|unsupported|origin|whitespace|JSON/i);
  assert.throws(() => control.validateConnectionText('x'.repeat(8193)), /8 KB/);
});

test('onboarding source is transient and redacts credentials from the preview/persistence surfaces', () => {
  const source = fs.readFileSync(path.join(__dirname, '../integrations/browser/src/control-center.js'), 'utf8'); const background = fs.readFileSync(path.join(__dirname, '../integrations/browser/src/background.js'), 'utf8');
  assert.doesNotMatch(source, /localStorage|storage\.local/); assert.match(source, /One-time token held in memory until Connect/); assert.match(source, /source_tab_id/); assert.match(background, /Observer credential does not match/); assert.match(background, /credentialStore\.put/);
  assert.match(source, /configure_worker/); assert.match(source, /worker_ack/); assert.match(source, /worker_result/); assert.match(source, /role_intent/); assert.match(background, /worker_credentials/); assert.match(background, /easyMcpWorkerAssignments/);
});
