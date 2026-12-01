'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

class Element {
  constructor(tag = 'div', id = '') { this.tagName = tag; this.id = id; this.children = []; this.dataset = {}; this.style = {}; this.textContent = ''; this.value = ''; this.disabled = false; this.readOnly = false; this.checked = false; this.listeners = {}; }
  append(...items) { this.children.push(...items); }
  replaceChildren(...items) { this.children = items; }
  addEventListener(name, fn) { this.listeners[name] = fn; }
  querySelectorAll(selector) {
    const found = [];
    const visit = node => { if (selector === '[data-observer-task]' && node.dataset?.observerTask !== undefined) found.push(node); for (const child of node.children || []) visit(child); };
    visit(this); return found;
  }
  setAttribute() {}
}

class Document {
  constructor(ids) { this.nodes = Object.fromEntries(ids.map(id => [id, new Element('section', id)])); }
  getElementById(id) { return this.nodes[id]; }
  createElement(tag) { return new Element(tag); }
}

function loadFunctions({ options, configuration }) {
  const ids = ['browserObserverStatus', 'browserObserverChoices', 'browserObserverProvision', 'browserObserverOrigin', 'browserObserverOriginHelp', 'browserObserverOriginConfirm', 'browserObserverError', 'browserObserverResult', 'browserObserverSubscriptions'];
  const document = new Document(ids);
  const copied = [];
  const calls = [];
  const context = {
    document,
    window: { __easyMcpProject: options.project_root },
    navigator: { clipboard: { async writeText(value) { copied.push(value); } } },
    fetch: async (url, request = {}) => {
      calls.push({ url, request });
      if (request.method === 'POST') return { ok: true, async json() { return { success: true, configuration }; } };
      return { ok: true, async json() { return options; } };
    },
    browserObserverOptions: null,
    ADMIN: 'synthetic-admin',
    q: ''
  };
  context.globalThis = context;
  const html = fs.readFileSync(path.join(__dirname, '..', 'lib', 'dashboard.html'), 'utf8');
  const start = html.indexOf('async function refreshBrowserObserver');
  const end = html.indexOf('async function toggleJail');
  vm.createContext(context);
  vm.runInContext(`let browserObserverOptions = null; const ADMIN = 'synthetic-admin'; const q = '';\n${html.slice(start, end)}\nfunction getBrowserObserverOptions(){ return browserObserverOptions; }`, context);
  return { context, document, copied, calls };
}

test('dashboard browser onboarding renders bounded data and explicit copy/dismiss flow', async () => {
  const options = { enabled: true, server_id: 'server-a', workspace_id: 'workspace-a', project_root: '/safe/project', verified_origin: 'https://tunnel.example', tasks: [{ task_id: '11111111-1111-4111-8111-111111111111', agent_id: 'Hugo', state: 'completed' }], subscriptions: [] };
  const configuration = { schema: 'easy-mcp-browser-connection', version: 1, origin: 'https://tunnel.example', server_id: 'server-a', workspace_id: 'workspace-a', subscription_id: 'subscription-a', observer_token: 'synthetic-secret' };
  const ui = loadFunctions({ options, configuration });
  await ui.context.refreshBrowserObserver();
  assert.equal(ui.context.getBrowserObserverOptions().tasks.length, 1);
  const choices = ui.document.getElementById('browserObserverChoices');
  const task = choices.querySelectorAll('[data-observer-task]')[0];
  assert.equal(choices.querySelectorAll('[data-observer-task]').length, 1);
  assert.equal(task.dataset.observerTask, '0');
  assert.equal(task.checked, false);
  const taskList = choices.children.find(child => child.className === 'observer-task-list');
  assert.equal(taskList.children[0].children[1].children[1].textContent, 'Hugo · completed');
  task.checked = true;
  await ui.context.provisionBrowserObserver();
  const result = ui.document.getElementById('browserObserverResult');
  const json = result.children.find(child => child.tagName === 'textarea');
  assert.equal(json.value, JSON.stringify(configuration, null, 2));
  const copy = result.children.find(child => child.textContent === 'Copy configuration');
  await copy.listeners.click();
  assert.deepEqual(ui.copied, [json.value]);
  ui.context.clearBrowserObserverToken();
  assert.equal(result.children.length, 0);
  assert.equal(result.style.display, 'none');
  assert.equal(ui.calls.filter(call => call.request.method === 'POST').length, 1);
});

test('dashboard context recovery uses bounded single-flight status observations', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'lib', 'dashboard.html'), 'utf8');
  assert.match(html, /fetch\('\/api\/context-recovery' \+ q/);
  assert.match(html, /let tickInFlight = false/);
  assert.match(html, /if \(tickInFlight\) return/);
  assert.match(html, /setTimeout\(\(\) => controller\.abort\(\), 1500\)/);
  assert.match(html, /faults\.filter\(item => item\.fault\.observation_state === 'detected'\)/);
  assert.match(html, /Agents \$\{names\} observed at/);
  assert.match(html, /getElementById\('contextRecoveryBody'\)/);
  assert.match(html, /body\.textContent =/);
});
