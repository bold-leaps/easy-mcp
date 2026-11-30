'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');

const storage = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-browser-feed-'));
process.env.EASY_MCP_AGENT_STORAGE_DIR = storage;
const feed = require('../lib/browser-completion-feed');

test.after(() => fs.rmSync(storage, { recursive: true, force: true }));

test('synthetic validated task result produces scoped durable event and replay gap', () => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-browser-project-'));
  const taskId = '11111111-1111-4111-8111-111111111111';
  const taskRoot = path.join(storage, 'tasks'); fs.mkdirSync(taskRoot, { recursive: true });
  const resultPath = path.join(taskRoot, `${taskId}.json`);
  fs.writeFileSync(resultPath, JSON.stringify({ result_contract_version: 2, task_id: taskId, state: 'completed', summary: 'secret summary must not escape', artifacts: [] }));
  fs.writeFileSync(path.join(taskRoot, 'registry.json'), JSON.stringify([{ task_id: taskId, request_id: 'request', agent_id: 'tab:1/pane:2', project_root: fs.realpathSync(project), result_path: resultPath, created_ms: Date.now(), state: 'submitted', accepted: null, snapshots: [], verification: null }]));
  const state = { browserCompletionFeedEnabled: true, browserServerId: 'fixture-server' };
  const provisioned = feed.provision({ state, projectRoot: project, scope: {} });
  const principal = feed.authenticate(provisioned.observer_token, state);
  const first = feed.poll({ state, principal, projectRoot: project, afterCursor: 0 });
  assert.equal(first.events.length, 1);
  assert.equal(first.events[0].outcome, 'completed');
  assert.equal(Object.prototype.hasOwnProperty.call(first.events[0], 'summary'), false);
  assert.equal(feed.poll({ state, principal, projectRoot: project, afterCursor: first.next_cursor }).events.length, 0);
  fs.writeFileSync(feed.EVENTS_FILE, JSON.stringify({ next_cursor: 600, events: [{ ...first.events[0], cursor: 500 }] }));
  const gap = feed.poll({ state, principal, projectRoot: project, afterCursor: 1 });
  assert.equal(gap.replay_gap, true);
  feed.revoke({ state, subscriptionId: provisioned.subscription_id });
  assert.equal(feed.authenticate(provisioned.observer_token, state), null);
  fs.rmSync(project, { recursive: true, force: true });
});

function request(port, route, { method = 'GET', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, path: route, method, headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers } }, res => {
      let text = ''; res.on('data', chunk => { text += chunk; }); res.on('end', () => resolve({ status: res.statusCode, body: text ? JSON.parse(text) : null }));
    });
    req.on('error', reject); if (body) req.end(JSON.stringify(body)); else req.end();
  });
}

test('HTTP observer authorization and replay contract are explicit', async () => {
  const port = 19000 + Math.floor(Math.random() * 500);
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-browser-http-'));
  const httpStorage = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-browser-http-storage-'));
  const server = spawn(process.execPath, [path.join(__dirname, '..', 'server.js'), '--no-tunnel'], { env: { ...process.env, EASY_MCP_PORT: String(port), EASY_MCP_TOKEN: 'fixture-master-token', EASY_MCP_ADMIN_SECRET: 'fixture-admin-secret', EASY_MCP_PROJECT: project, EASY_MCP_TUNNEL: 'none', EASY_MCP_AGENT_STORAGE_DIR: httpStorage, EASY_MCP_ENABLE_BROWSER_COMPLETION_FEED: '1', EASY_MCP_BROWSER_SERVER_ID: 'fixture-http-server' }, stdio: ['ignore', 'pipe', 'pipe'] });
  await new Promise((resolve, reject) => { const timer = setTimeout(() => reject(new Error('server start timeout')), 5000); server.stdout.on('data', data => { if (data.toString().includes('Easy MCP server on')) { clearTimeout(timer); resolve(); } }); server.on('error', reject); });
  try {
    const provision = await request(port, '/api/browser-observer/provision', { method: 'POST', headers: { 'X-Easy-Mcp-Admin': 'fixture-admin-secret' }, body: { scope: {} } });
    assert.equal(provision.status, 200);
    const token = provision.body.observer_token;
    const unauthorized = await request(port, '/browser/completions?after_cursor=0', { headers: { Authorization: 'Bearer wrong-token' } });
    assert.equal(unauthorized.status, 401);
    const empty = await request(port, '/browser/completions?after_cursor=0', { headers: { Authorization: `Bearer ${token}` } });
    assert.equal(empty.status, 200);
    assert.equal(empty.body.protocol_version, 1);
    assert.equal(empty.body.replay_gap, false);
    const revoked = await request(port, '/api/browser-observer/revoke', { method: 'POST', headers: { 'X-Easy-Mcp-Admin': 'fixture-admin-secret' }, body: { subscription_id: provision.body.subscription_id } });
    assert.equal(revoked.status, 200);
    const afterRevoke = await request(port, '/browser/completions?after_cursor=0', { headers: { Authorization: `Bearer ${token}` } });
    assert.equal(afterRevoke.status, 401);
  } finally { server.kill('SIGTERM'); fs.rmSync(project, { recursive: true, force: true }); fs.rmSync(httpStorage, { recursive: true, force: true }); }
});
