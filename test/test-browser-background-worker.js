'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const vm = require('node:vm');
const { spawn } = require('node:child_process');

class FakeRequest { constructor() { this.result = null; this.error = null; } }
class FakeIndexedDB {
  constructor() { this.records = { credentials: new Map(), worker_credentials: new Map() }; }
  open() {
    const request = new FakeRequest();
    setImmediate(() => {
      request.result = {
        objectStoreNames: { contains: name => Object.hasOwn(this.records, name) },
        transaction: names => { const tx = { oncomplete: null }; tx.objectStore = name => this.store(name, () => setImmediate(() => tx.oncomplete?.())); return tx; }
      };
      request.onupgradeneeded?.(); request.onsuccess?.();
    });
    return request;
  }
  store(name, complete) {
    const records = this.records[name];
    return {
      get: key => { const request = new FakeRequest(); setImmediate(() => { request.result = records.get(key); request.onsuccess?.(); }); return request; },
      getAll: () => { const request = new FakeRequest(); setImmediate(() => { request.result = [...records.values()]; request.onsuccess?.(); }); return request; },
      put: value => { records.set(value.binding_id || value.worker_id, value); complete?.(); return {}; },
      delete: key => { records.delete(key); complete?.(); return {}; }
    };
  }
}

function loadBackground({ storage, indexedDB }) {
  const listeners = {};
  const local = {
    async get(key) { if (key === 'easyMcpWorkerAssignments') return { easyMcpWorkerAssignments: storage.assignments || [] }; if (key === 'easyMcpState') return { easyMcpState: storage.state || {} }; return {}; },
    async set(value) { if (value.easyMcpWorkerAssignments) storage.assignments = value.easyMcpWorkerAssignments; if (value.easyMcpState) storage.state = value.easyMcpState; }
  };
  const api = {
    runtime: { id: 'fixture-extension', getURL: file => `chrome-extension://fixture-extension/${file}`, onMessage: { addListener(fn) { listeners.message = fn; } }, onInstalled: { addListener(fn) { listeners.installed = fn; } }, onStartup: { addListener(fn) { listeners.startup = fn; } } },
    storage: { local },
    tabs: { async get() { return { id: 7, windowId: 1, active: true, incognito: false, url: 'https://chatgpt.com/c/fixture' }; }, async query() { return []; }, async update() {} },
    permissions: { async contains() { return true; }, async request() { return true; } },
    alarms: { onAlarm: { addListener(fn) { listeners.alarm = fn; } }, create() {} },
    action: { async setBadgeText() {}, async setBadgeBackgroundColor() {} }
  };
  const context = { chrome: api, browser: undefined, console, URL, URLSearchParams, Promise, Math, Date, TextEncoder, TextDecoder, AbortController, fetch, setTimeout, clearTimeout, setImmediate, indexedDB, crypto: { randomUUID: () => 'fixture-generation' } };
  context.globalThis = context; vm.createContext(context);
  context.importScripts = file => vm.runInContext(fs.readFileSync(path.join(__dirname, '../integrations/browser/src', file), 'utf8'), context);
  context.importScripts('core.js');
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../integrations/browser/src/background.js'), 'utf8'), context);
  const invoke = (message, sender = { id: 'fixture-extension', url: 'chrome-extension://fixture-extension/control-center.html', tab: { id: 99 } }) => new Promise(resolve => listeners.message(message, sender, resolve));
  return { invoke, alarm: listeners.alarm, control: { id: 'fixture-extension', url: 'chrome-extension://fixture-extension/control-center.html', tab: { id: 99 } } };
}

function port() { return new Promise((resolve, reject) => { const server = net.createServer(); server.listen(0, '127.0.0.1', () => { const value = server.address().port; server.close(error => error ? reject(error) : resolve(value)); }); }); }
function request(portNumber, route, method, body, admin) { return fetch(`http://127.0.0.1:${portNumber}${route}`, { method, headers: { 'content-type': 'application/json', 'X-Easy-Mcp-Admin': admin }, ...(body == null ? {} : { body: JSON.stringify(body) }) }).then(async response => ({ status: response.status, value: await response.json() })); }
async function start(env) { const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js'), '--no-tunnel'], { env, stdio: ['ignore', 'pipe', 'pipe'] }); await new Promise((resolve, reject) => { const timer = setTimeout(() => reject(new Error('server start timeout')), 5000); child.stdout.on('data', data => { if (String(data).includes(`Easy MCP server on http://127.0.0.1:${env.EASY_MCP_PORT}`)) { clearTimeout(timer); resolve(); } }); child.once('error', reject); }); return child; }
async function stop(child) { if (!child || child.exitCode != null) return; child.kill('SIGTERM'); await new Promise(resolve => { const timer = setTimeout(resolve, 3000); child.once('exit', () => { clearTimeout(timer); resolve(); }); }); }

test('service-worker restart recovers an ambiguous manual delivery before exposing snapshots', async () => {
  const binding = {
    binding_id: 'binding-recovery', server_id: 'server-recovery', workspace_id: 'workspace-recovery',
    subscription_id: 'subscription-recovery', server_key: 'server-recovery@https://mcp.example.test',
    workspace_key: 'server-recovery/workspace-recovery', conversation_key: 'normal:https://chatgpt.com:conversation:recovery',
    target: { profile: 'normal', window_id: 'window-1', tab_id: 'tab-7', origin: 'https://chatgpt.com', conversation_id: 'recovery', document_id: 'document-recovery' }, revision: 1
  };
  const browserStorage = {
    state: {
      version: 1, bindings: [binding], events: {}, tombstones: {}, cursorByBinding: {}, healthByBinding: {}, gapByBinding: {}, settings: {},
      queue: [{ queue_id: 'queue-recovery', event_ids: [], task_id: null, origin: 'user', message_text: 'manual recovery', binding_id: binding.binding_id, source_server_key: binding.server_key, workspace_key: binding.workspace_key, conversation_key: binding.conversation_key, target: binding.target, delivery_state: 'preparing', paused: false, revision: 2, attempt_id: 'attempt-recovery', order_key: 0, user_edited: false }],
      leases: { [binding.conversation_key]: { lease_id: 'attempt-recovery', attempt_id: 'attempt-recovery', conversation_key: binding.conversation_key, binding_id: binding.binding_id, target: binding.target, queue_ids: ['queue-recovery'], revisions: [1], texts: ['manual recovery'], status: 'active', created_at: new Date().toISOString() } },
      attempts: { 'attempt-recovery': { attempt_id: 'attempt-recovery', binding_id: binding.binding_id, conversation_key: binding.conversation_key, queue_ids: ['queue-recovery'], state: 'preparing', started_at: new Date().toISOString() } }, history: []
    }
  };
  const harness = loadBackground({ storage: browserStorage, indexedDB: new FakeIndexedDB() });
  const snapshot = await harness.invoke({ type: 'control_snapshot', surface: 'control' });
  assert.equal(snapshot.ok, true);
  assert.equal(snapshot.result.queue[0].delivery_state, 'uncertain');
  assert.equal(snapshot.result.queue[0].paused, true);
  assert.equal(snapshot.result.leases[binding.conversation_key], undefined);
  assert.equal(snapshot.result.history.at(-1).outcome, 'uncertain');
  assert.equal(snapshot.result.history.at(-1).reason, 'restart recovery');
});

test('actual extension background persists worker credentials and assignments across reload and server restart', async () => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-browser-background-project-'));
  const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-browser-background-storage-'));
  const portNumber = await port(); const admin = 'background-worker-admin'; const serverId = 'background-worker-server';
  const env = { ...process.env, EASY_MCP_PORT: String(portNumber), EASY_MCP_TOKEN: 'background-master', EASY_MCP_ADMIN_SECRET: admin, EASY_MCP_PROJECT: project, EASY_MCP_TUNNEL: 'none', EASY_MCP_AGENT_STORAGE_DIR: storageDir, EASY_MCP_ENABLE_BROWSER_WORKER_BRIDGE: '1', EASY_MCP_BROWSER_SERVER_ID: serverId };
  let server; const browserStorage = {}; const indexedDB = new FakeIndexedDB();
  try {
    server = await start(env); const origin = `http://127.0.0.1:${portNumber}`; const workspaceId = `workspace-${require('node:crypto').createHash('sha256').update(fs.realpathSync(project)).digest('hex').slice(0, 32)}`;
    const provisioned = await request(portNumber, '/api/browser-worker/provision', 'POST', { worker_id: 'background-worker' }, admin);
    assert.equal(provisioned.status, 200);
    const assignment = await request(portNumber, '/api/browser-worker/assign', 'POST', { worker_id: 'background-worker', task_id: 'task-background', attempt_id: 'attempt-background-1', assignment_id: 'assignment-background-1', target: { binding_id: 'binding-background', conversation_key: 'normal:https://chatgpt.com:conversation:fixture' }, payload: { instruction_ref: 'task-background' } }, admin);
    assert.equal(assignment.status, 200);
    let harness = loadBackground({ storage: browserStorage, indexedDB });
    const configured = await harness.invoke({ type: 'configure_worker', surface: 'control', origin, token: provisioned.value.worker_token, server_id: serverId, workspace_id: workspaceId, worker_id: 'background-worker' });
    assert.equal(configured.ok, true); assert.equal(configured.result.assignments, 1);
    let snapshot = await harness.invoke({ type: 'worker_snapshot', surface: 'control' });
    assert.equal(snapshot.result.assignments[0].assignment_id, 'assignment-background-1');
    if (!snapshot.result.assignments[0].attempt_id) throw new Error(`assignment attempt missing: ${JSON.stringify(snapshot.result.assignments[0])}`);
    const originalTarget = browserStorage.assignments[0].target;
    browserStorage.assignments[0].target = { ...originalTarget, conversation_key: 'normal:https://chatgpt.com:conversation:other' };
    const crossConversation = await harness.invoke({ type: 'worker_ack', surface: 'control', assignment_id: 'assignment-background-1', revision: 1 });
    assert.equal(crossConversation.ok, false, 'background must not route an assignment to another conversation');
    browserStorage.assignments[0].target = originalTarget;
    const ack = await harness.invoke({ type: 'worker_ack', surface: 'control', assignment_id: 'assignment-background-1', revision: 1 });
    assert.equal(ack.ok, true, `${ack.error || 'worker ack failed'} assignment=${JSON.stringify(snapshot.result.assignments[0])}`); assert.equal(ack.result.state, 'acknowledged');
    const result = await harness.invoke({ type: 'worker_result', surface: 'control', assignment_id: 'assignment-background-1', revision: ack.result.revision, outcome: 'completed', summary: 'background fixture complete', result: { checkpoint: 'background' } });
    assert.equal(result.ok, true); assert.equal(result.result.state, 'completed');
    const wakeups = await request(portNumber, '/api/browser-worker/wakeups?after_cursor=0', 'GET', null, admin);
    assert.equal(wakeups.status, 200); assert.equal(wakeups.value.events.length, 1);
    assert.equal(wakeups.value.events[0].target.conversation_key, 'normal:https://chatgpt.com:conversation:fixture');
    assert.equal(wakeups.value.events[0].payload.result_ref.assignment_id, 'assignment-background-1');
    assert.equal(Object.hasOwn(wakeups.value.events[0].payload, 'result'), false);
    const noAutomaticSend = await harness.invoke({ type: 'prepare_draft', surface: 'control' });
    assert.equal(noAutomaticSend.ok, false); assert.match(noAutomaticSend.error, /unavailable|manual/i);
    await stop(server); server = await start(env);
    const reviewed = await request(portNumber, '/api/browser-worker/review', 'POST', { assignment_id: 'assignment-background-1', attempt_id: 'attempt-background-1', target: { binding_id: 'binding-background', conversation_key: 'normal:https://chatgpt.com:conversation:fixture' }, outcome: 'verified', evidence: 'independent background fixture review' }, admin);
    assert.equal(reviewed.status, 200);
    const continuation = await request(portNumber, '/api/browser-worker/continue', 'POST', { parent_assignment_id: 'assignment-background-1', parent_attempt_id: 'attempt-background-1', parent_target: { binding_id: 'binding-background', conversation_key: 'normal:https://chatgpt.com:conversation:fixture' }, task_id: 'task-background-next', attempt_id: 'attempt-background-2', assignment_id: 'assignment-background-2', payload: { instruction_ref: 'next' } }, admin);
    assert.equal(continuation.status, 200);
    harness = loadBackground({ storage: browserStorage, indexedDB });
    await harness.alarm({ name: 'easy-mcp-poll' });
    snapshot = await harness.invoke({ type: 'worker_snapshot', surface: 'control' });
    assert.equal(JSON.stringify(snapshot.result.assignments.map(item => item.assignment_id)), JSON.stringify(['assignment-background-1', 'assignment-background-2']));
    const revoked = await request(portNumber, '/api/browser-worker/revoke', 'POST', { worker_id: 'background-worker' }, admin); assert.equal(revoked.status, 200);
    await harness.alarm({ name: 'easy-mcp-poll' });
    snapshot = await harness.invoke({ type: 'worker_snapshot', surface: 'control' });
    assert.equal(snapshot.result.assignments.length, 2, 'durable local assignments remain visible after revocation');
    const rejected = await harness.invoke({ type: 'worker_ack', surface: 'control', assignment_id: 'assignment-background-2', revision: 1 });
    assert.equal(rejected.ok, false); assert.match(rejected.error, /401|authorization|transport/i);
  } finally { await stop(server); fs.rmSync(project, { recursive: true, force: true }); fs.rmSync(storageDir, { recursive: true, force: true }); }
});
