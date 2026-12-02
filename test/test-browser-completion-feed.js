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
const { correctTaskResult, verifyTask } = require('../lib/agent-tasks');
const wireFixture = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'browser-completion-feed-v1.json'), 'utf8'));

test.after(() => fs.rmSync(storage, { recursive: true, force: true }));

test('synthetic validated task result produces scoped durable event and replay gap', () => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-browser-project-'));
  const taskId = '11111111-1111-4111-8111-111111111111';
  const taskRoot = path.join(storage, 'tasks'); fs.mkdirSync(taskRoot, { recursive: true });
  const resultPath = path.join(taskRoot, `${taskId}.json`);
  fs.writeFileSync(resultPath, JSON.stringify({ result_contract_version: 2, task_id: taskId, state: 'completed', summary: 'secret summary must not escape', artifacts: [] }));
  fs.writeFileSync(path.join(taskRoot, 'registry.json'), JSON.stringify([{ task_id: taskId, request_id: 'request', agent_id: 'tab:1/pane:2', project_root: fs.realpathSync(project), result_path: resultPath, created_ms: Date.now(), state: 'submitted', accepted: null, snapshots: [], verification: null }]));
  const state = { browserCompletionFeedEnabled: true, browserServerId: 'fixture-server' };
  const scope = { server_id: 'fixture-server', workspace_id: feed.workspaceId(project), project_root: fs.realpathSync(project), task_ids: [taskId] };
  const provisioned = feed.provision({ state, projectRoot: project, scope });
  const principal = feed.authenticate(provisioned.observer_token, state);
  const first = feed.poll({ state, principal, projectRoot: project, afterCursor: 0 });
  assert.equal(first.events.length, 1);
  assert.equal(first.events[0].protocol_version, 1);
  assert.equal(first.protocol_version, wireFixture.protocol_version);
  assert.deepEqual(Object.keys(first.events[0]).sort(), wireFixture.event_keys);
  assert.equal(first.events[0].outcome, 'completed');
  assert.equal(Object.prototype.hasOwnProperty.call(first.events[0], 'summary'), false);
  assert.equal(feed.poll({ state, principal, projectRoot: project, afterCursor: first.next_cursor }).events.length, 0);
  fs.writeFileSync(resultPath, JSON.stringify({ result_contract_version: 2, task_id: taskId, state: 'completed', summary: 'corrected fixture summary', artifacts: [] }));
  correctTaskResult(taskId, project, ['tab:1/pane:2'], null);
  const correction = feed.poll({ state, principal, projectRoot: project, afterCursor: first.next_cursor });
  assert.equal(correction.events.length, 1);
  assert.equal(correction.events[0].event_kind, 'correction');
  verifyTask(taskId, project, ['tab:1/pane:2'], null, { outcome: 'verified', evidence: 'synthetic fixture verification' });
  const verification = feed.poll({ state, principal, projectRoot: project, afterCursor: correction.next_cursor });
  assert.equal(verification.events.length, 1);
  assert.equal(verification.events[0].event_kind, 'verification_update');
  assert.equal(verification.events[0].revision, correction.events[0].revision);
  fs.writeFileSync(feed.EVENTS_FILE, JSON.stringify({ next_cursor: 501, retained_from_cursor: 500, identity: { server_id: 'fixture-server', workspace_id: feed.workspaceId(project), project_root: fs.realpathSync(project) }, emissions: [{ task_id: taskId, identity: { server_id: 'fixture-server', workspace_id: feed.workspaceId(project), project_root: fs.realpathSync(project) }, terminal_revision: first.events[0].revision, verification_status: 'unverified', last_cursor: 500 }], events: [{ ...first.events[0], cursor: 500, subscription_scope: { server_id: 'fixture-server', workspace_id: feed.workspaceId(project), project_root: fs.realpathSync(project) } }] }));
  const gap = feed.poll({ state, principal, projectRoot: project, afterCursor: 1 });
  assert.equal(gap.replay_gap, true);
  feed.revoke({ state, subscriptionId: provisioned.subscription_id });
  assert.equal(feed.authenticate(provisioned.observer_token, state), null);
  fs.rmSync(project, { recursive: true, force: true });
});

test('browser connection origin requires a verified tunnel or explicit safe confirmation', () => {
  assert.equal(feed.connectionOrigin({ state: { publicUrl: 'https://tunnel.example' } }), 'https://tunnel.example');
  assert.equal(feed.connectionOrigin({ state: {}, origin: 'http://127.0.0.1:9494', originConfirmed: true }), 'http://127.0.0.1:9494');
  assert.throws(() => feed.connectionOrigin({ state: {}, origin: 'https://approved.example' }), /origin_confirmation_required/);
  assert.throws(() => feed.connectionOrigin({ state: {}, origin: 'http://remote.example', originConfirmed: true }), /origin_unsafe/);
  assert.throws(() => feed.connectionOrigin({ state: {}, origin: 'https://approved.example/mcp/secret' }), /path_confirmation_required/);
  assert.equal(feed.connectionOrigin({ state: {}, origin: 'https://approved.example/mcp', originConfirmed: true }), 'https://approved.example');
  assert.throws(() => feed.connectionOrigin({ state: {}, origin: 'https://approved.example/mcp?token=secret', originConfirmed: true }), /invalid_origin/);
});

test('browser monitoring subscriptions restore only inside their pinned server/workspace scope', () => {
  const projectA = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-browser-scope-a-'));
  const projectB = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-browser-scope-b-'));
  const stateA = { browserCompletionFeedEnabled: true, browserServerId: 'scope-server-a' };
  const stateB = { browserCompletionFeedEnabled: true, browserServerId: 'scope-server-b' };
  const records = [];
  for (const [index, project, state] of [[0, projectA, stateA], [1, projectB, stateB]]) {
    const root = fs.realpathSync(project);
    records.push({ subscription_id: `subscription-${String(index + 1).padStart(24, '0')}`, token_hash: `not-used-${index}`, scope: { server_id: state.browserServerId, workspace_id: feed.workspaceId(project), project_root: root, task_ids: ['66666666-6666-4666-8666-666666666666'] }, created_at: new Date().toISOString(), revoked_at: null });
  }
  fs.mkdirSync(path.dirname(feed.CREDENTIALS_FILE), { recursive: true }); fs.writeFileSync(feed.CREDENTIALS_FILE, JSON.stringify(records));
  assert.equal(feed.listSubscriptions({ state: stateA, projectRoot: projectA }).length, 1);
  assert.equal(feed.listSubscriptions({ state: stateA, projectRoot: projectB }).length, 0);
  assert.equal(feed.listSubscriptions({ state: stateB, projectRoot: projectB }).length, 1);
  fs.rmSync(projectA, { recursive: true, force: true }); fs.rmSync(projectB, { recursive: true, force: true });
});

function request(port, route, { method = 'GET', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, path: route, method, headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers } }, res => {
    let text = ''; res.on('data', chunk => { text += chunk; }); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: text ? (String(res.headers['content-type'] || '').includes('application/json') ? JSON.parse(text) : text) : null }));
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
    const taskId = '22222222-2222-4222-8222-222222222222';
    const httpTaskRoot = path.join(httpStorage, 'tasks'); fs.mkdirSync(httpTaskRoot, { recursive: true });
    fs.writeFileSync(path.join(httpTaskRoot, 'registry.json'), JSON.stringify([{ task_id: taskId, request_id: 'http-request', agent_id: 'http-agent', project_root: fs.realpathSync(project), result_path: path.join(httpTaskRoot, `${taskId}.json`), created_ms: Date.now(), state: 'submitted', accepted: null, snapshots: [], verification: null }]));
    const scope = { server_id: 'fixture-http-server', workspace_id: feed.workspaceId(project), project_root: fs.realpathSync(project), task_ids: [taskId] };
    const provision = await request(port, '/api/browser-observer/provision', { method: 'POST', headers: { 'X-Easy-Mcp-Admin': 'fixture-admin-secret' }, body: { scope, origin: `http://127.0.0.1:${port}`, origin_confirmed: true } });
    assert.equal(provision.status, 200);
    assert.equal(provision.headers['cache-control'], 'no-store');
    assert.deepEqual(Object.keys(provision.body.configuration).sort(), ['observer_token', 'origin', 'schema', 'server_id', 'subscription_id', 'version', 'workspace_id'].sort());
    assert.equal(provision.body.configuration.schema, 'easy-mcp-browser-connection');
    assert.equal(provision.body.configuration.version, 1);
    assert.equal(provision.body.configuration.origin, `http://127.0.0.1:${port}`);
    assert.equal(Object.prototype.hasOwnProperty.call(provision.body, 'observer_token'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(provision.body.configuration, 'project_root'), false);
    const token = provision.body.configuration.observer_token;
    const unauthorized = await request(port, '/browser/completions?after_cursor=0', { headers: { Authorization: 'Bearer wrong-token' } });
    assert.equal(unauthorized.status, 401);
    const empty = await request(port, '/browser/completions?after_cursor=0', { headers: { Authorization: `Bearer ${token}` } });
    assert.equal(empty.status, 200);
    assert.equal(empty.body.protocol_version, 1);
    assert.equal(empty.body.replay_gap, false);
    const invalidLimit = await request(port, '/browser/completions?after_cursor=0&limit=0', { headers: { Authorization: `Bearer ${token}` } });
    assert.equal(invalidLimit.status, 400);
    assert.equal(invalidLimit.body.error, 'browser_observer_invalid_limit');
    const dashboard = await request(port, '/', { headers: { 'X-Easy-Mcp-Admin': 'fixture-admin-secret' } });
    assert.equal(dashboard.status, 200);
    assert.match(String(dashboard.body), /Browser Completion Observer/);
    const dashboardSource = fs.readFileSync(path.join(__dirname, '..', 'lib', 'dashboard.html'), 'utf8');
    assert.match(dashboardSource, /Copy configuration/);
    assert.match(dashboardSource, /Warning: this one-time JSON contains a read-only secret/);
    assert.match(dashboardSource, /replaceChildren\(\)/);
    assert.doesNotMatch(dashboardSource, /result\.innerHTML\s*=.*observer_token/);
    const options = await request(port, '/api/browser-observer/options', { headers: { 'X-Easy-Mcp-Admin': 'fixture-admin-secret' } });
    assert.equal(options.status, 200);
    assert.equal(Object.prototype.hasOwnProperty.call(options.body, 'observer_token'), false);
    for (const [route, method, body] of [['/mcp', 'POST', {}], ['/sse', 'GET', null], ['/messages', 'POST', {}], ['/call', 'POST', { name: 'ping', arguments: {} }], ['/api/browser-observer/provision', 'POST', { scope, origin: `http://127.0.0.1:${port}`, origin_confirmed: true }], ['/oauth/token', 'POST', {}]]) {
      const blocked = await request(port, route, { method, headers: { Authorization: `Bearer ${token}`, ...(route.startsWith('/api/') ? { 'X-Easy-Mcp-Admin': 'not-the-admin' } : {}) }, body });
      assert.equal(blocked.status, 403, `${method} ${route} accepted browser credential`);
      assert.equal(blocked.body.error, 'browser_observer_endpoint_only');
    }
    const revoked = await request(port, '/api/browser-observer/revoke', { method: 'POST', headers: { 'X-Easy-Mcp-Admin': 'fixture-admin-secret' }, body: { subscription_id: provision.body.configuration.subscription_id } });
    assert.equal(revoked.status, 200);
    const afterRevoke = await request(port, '/browser/completions?after_cursor=0', { headers: { Authorization: `Bearer ${token}` } });
    assert.equal(afterRevoke.status, 401);
    fs.writeFileSync(path.join(httpStorage, 'browser-completion-feed', 'credentials.json'), '{malformed');
    const legacy = await request(port, '/mcp', { method: 'POST', headers: { Authorization: 'Bearer fixture-master-token' }, body: { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} } });
    assert.equal(legacy.status, 200);
    const unavailable = await request(port, '/browser/completions?after_cursor=0', { headers: { Authorization: `Bearer ${token}` } });
    assert.equal(unavailable.status, 503);
    assert.equal(unavailable.body.error, 'browser_completion_feed_unavailable');
  } finally { server.kill('SIGTERM'); fs.rmSync(project, { recursive: true, force: true }); fs.rmSync(httpStorage, { recursive: true, force: true }); }
});

test('durable emission authority prevents repeats after eviction and reload', () => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-browser-many-'));
  const root = fs.realpathSync(project);
  const ids = [];
  const events = [];
  const emissions = [];
  for (let i = 0; i < 501; i += 1) {
    const taskId = `${String(i + 1).padStart(8, '0')}-1111-4111-8111-111111111111`;
    ids.push(taskId);
    const revision = `revision-${i}`;
    events.push({ event_id: `completion-${String(i + 1).padStart(24, '0')}`, cursor: i + 1, subscription_scope: { server_id: 'many-server', workspace_id: feed.workspaceId(project), project_root: root }, task_id: taskId, agent_id: `tab:${i + 1}/pane:1`, outcome: 'completed', event_kind: 'completion', server_observed_at: new Date().toISOString(), verification_status: 'unverified', revision });
    emissions.push({ task_id: taskId, identity: { server_id: 'many-server', workspace_id: feed.workspaceId(project), project_root: root }, terminal_revision: revision, verification_status: 'unverified', last_cursor: i + 1 });
  }
  fs.writeFileSync(path.join(storage, 'tasks', 'registry.json'), JSON.stringify(ids.slice(5, 100).map(taskId => ({ task_id: taskId, request_id: taskId, agent_id: 'agent', project_root: root, result_path: path.join(storage, 'tasks', `${taskId}.json`), created_ms: Date.now(), state: 'completed', accepted: { result_contract_version: 2, task_id: taskId, state: 'completed', summary: 'capacity fixture', artifacts: [] }, snapshots: [], verification: null }))));
  fs.writeFileSync(feed.EVENTS_FILE, JSON.stringify({ next_cursor: 502, retained_from_cursor: 2, identity: { server_id: 'many-server', workspace_id: feed.workspaceId(project), project_root: root }, events: events.slice(-500), emissions }));
  fs.rmSync(feed.CREDENTIALS_FILE, { force: true });
  const state = { browserCompletionFeedEnabled: true, browserServerId: 'many-server' };
  const subscriptions = [];
  const scope = { server_id: 'many-server', workspace_id: feed.workspaceId(project), project_root: root, task_ids: ids.slice(5, 100) };
  const provisioned = feed.provision({ state, projectRoot: project, scope });
  subscriptions.push({ principal: feed.authenticate(provisioned.observer_token, state), project });
  assert.throws(() => feed.poll({ state, principal: subscriptions[0].principal, projectRoot: project, afterCursor: 0 }), /browser_completion_feed_capacity/);
  delete require.cache[require.resolve('../lib/browser-completion-feed')];
  const reloaded = require('../lib/browser-completion-feed');
  assert.throws(() => reloaded.poll({ state, principal: subscriptions[0].principal, projectRoot: project, afterCursor: 0 }), /browser_completion_feed_capacity/);
  fs.rmSync(project, { recursive: true, force: true });
});

test('pagination advances only through matching events and empty pages do not skip', () => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-browser-pagination-'));
  const root = fs.realpathSync(project);
  const matchingId = '33333333-3333-4333-8333-333333333333';
  const otherId = '44444444-4444-4444-8444-444444444444';
  const events = [];
  for (let cursor = 1; cursor <= 100; cursor += 1) events.push({ event_id: `completion-${cursor}`, cursor, subscription_scope: { server_id: 'page-server', workspace_id: feed.workspaceId(project), project_root: root }, task_id: cursor % 2 === 0 ? matchingId : otherId, agent_id: 'agent', outcome: 'completed', event_kind: 'completion', server_observed_at: new Date().toISOString(), verification_status: 'unverified', revision: `r-${cursor}` });
  fs.writeFileSync(path.join(storage, 'tasks', 'registry.json'), JSON.stringify([matchingId, otherId, '55555555-5555-4555-8555-555555555555'].map(taskId => ({ task_id: taskId, request_id: taskId, agent_id: 'agent', project_root: root, result_path: path.join(storage, 'tasks', `${taskId}.json`), created_ms: Date.now(), state: 'submitted', accepted: null, snapshots: [], verification: null }))));
  fs.writeFileSync(feed.EVENTS_FILE, JSON.stringify({ next_cursor: 101, retained_from_cursor: 1, identity: { server_id: 'page-server', workspace_id: feed.workspaceId(project), project_root: root }, events, emissions: [] }));
  const state = { browserCompletionFeedEnabled: true, browserServerId: 'page-server' };
  const provisioned = feed.provision({ state, projectRoot: project, scope: { server_id: 'page-server', workspace_id: feed.workspaceId(project), project_root: root, task_ids: [matchingId] } });
  const principal = feed.authenticate(provisioned.observer_token, state);
  const first = feed.poll({ state, principal, projectRoot: project, afterCursor: 0, limit: 10 });
  assert.equal(first.events.length, 10);
  assert.equal(first.events.at(-1).cursor, 20);
  assert.equal(first.next_cursor, 20);
  const second = feed.poll({ state, principal, projectRoot: project, afterCursor: first.next_cursor, limit: 50 });
  assert.equal(second.events.at(-1).cursor, 100);
  assert.equal(second.next_cursor, 100);
  const emptyProvision = feed.provision({ state, projectRoot: project, scope: { server_id: 'page-server', workspace_id: feed.workspaceId(project), project_root: root, task_ids: ['55555555-5555-4555-8555-555555555555'] } });
  const empty = feed.poll({ state, principal: feed.authenticate(emptyProvision.observer_token, state), projectRoot: project, afterCursor: 0 });
  assert.equal(empty.events.length, 0);
  assert.equal(empty.next_cursor, 100);
  fs.writeFileSync(feed.EVENTS_FILE, '{not-json');
  assert.throws(() => feed.poll({ state, principal, projectRoot: project, afterCursor: 0 }), /Unexpected token|JSON/);
  fs.rmSync(feed.EVENTS_FILE, { force: true });
  fs.rmSync(project, { recursive: true, force: true });
});

test('first live milestone requires exact approved task enrollment', () => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-browser-binding-'));
  const root = fs.realpathSync(project);
  const taskRoot = path.join(storage, 'tasks'); fs.mkdirSync(taskRoot, { recursive: true });
  const good = '66666666-6666-4666-8666-666666666666';
  const bad = '77777777-7777-4777-8777-777777777777';
  const records = [good, bad].map((taskId, index) => {
    const resultPath = path.join(taskRoot, `${taskId}.json`);
    const accepted = { result_contract_version: 2, task_id: taskId, state: 'completed', summary: `fixture-${index}`, artifacts: [] };
    fs.writeFileSync(resultPath, JSON.stringify(accepted));
    return { task_id: taskId, request_id: `request-${index}`, agent_id: 'agent-1', project_root: root, result_path: resultPath, created_ms: Date.now() + index, state: 'completed', accepted, target: { session_id: 'session-1', pane_identity: index === 0 ? 'pane-1' : 'pane-replaced' }, snapshots: [], verification: null };
  });
  fs.writeFileSync(path.join(taskRoot, 'registry.json'), JSON.stringify(records));
  const state = { browserCompletionFeedEnabled: true, browserServerId: 'binding-server' };
  const scope = { server_id: 'binding-server', workspace_id: feed.workspaceId(project), project_root: root, task_ids: [good] };
  const provisioned = feed.provision({ state, projectRoot: project, scope });
  assert.throws(() => feed.provision({ state, projectRoot: project, scope: { ...scope, task_ids: [], agent_bindings: [{ agent_id: 'agent-1', session_id: 'session-1', pane_identity: 'pane-1' }] }, validateTarget: binding => ({ ...binding }) }), /browser_observer_scope_mismatch/);
  assert.throws(() => feed.provision({ state, projectRoot: project, scope: { ...scope, task_ids: ['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'] } }), /browser_observer_task_not_found/);
  const result = feed.poll({ state, principal: feed.authenticate(provisioned.observer_token, state), projectRoot: project, afterCursor: 0 });
  assert.deepEqual(result.events.map(event => event.task_id), [good]);
  fs.rmSync(project, { recursive: true, force: true });
});

test('authority cap rejects an append atomically at the global limit', () => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-browser-cap-'));
  const root = fs.realpathSync(project);
  const taskId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const secondTaskId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  const identity = { server_id: 'cap-server', workspace_id: feed.workspaceId(project), project_root: root };
  const emissions = [];
  for (let i = 0; i < 99; i += 1) emissions.push({ task_id: `${String(i + 1).padStart(8, '0')}-aaaa-4aaa-8aaa-aaaaaaaaaaaa`, identity, terminal_revision: `r-${i}`, verification_status: 'unverified', last_cursor: i + 1 });
  fs.mkdirSync(path.join(storage, 'tasks'), { recursive: true });
  const records = [taskId, secondTaskId].map((id, index) => {
    const resultPath = path.join(storage, 'tasks', `${id}.json`);
    const accepted = { result_contract_version: 2, task_id: id, state: 'completed', summary: `cap append ${index}`, artifacts: [] };
    fs.writeFileSync(resultPath, JSON.stringify(accepted));
    return { task_id: id, request_id: id, agent_id: 'cap-agent', project_root: root, result_path: resultPath, created_ms: Date.now() + index, state: 'completed', accepted, snapshots: [], verification: null };
  });
  fs.writeFileSync(path.join(storage, 'tasks', 'registry.json'), JSON.stringify(records));
  fs.writeFileSync(feed.EVENTS_FILE, JSON.stringify({ next_cursor: 101, retained_from_cursor: 1, events: [], emissions }));
  const before = fs.readFileSync(feed.EVENTS_FILE, 'utf8');
  const state = { browserCompletionFeedEnabled: true, browserServerId: 'cap-server' };
  const provisioned = feed.provision({ state, projectRoot: project, scope: { ...identity, task_ids: [taskId, secondTaskId] } });
  assert.throws(() => feed.poll({ state, principal: feed.authenticate(provisioned.observer_token, state), projectRoot: project, afterCursor: 0 }), /browser_completion_feed_capacity/);
  assert.equal(fs.readFileSync(feed.EVENTS_FILE, 'utf8'), before);
  fs.rmSync(feed.EVENTS_FILE, { force: true });
  fs.rmSync(feed.CREDENTIALS_FILE, { force: true });
  fs.rmSync(project, { recursive: true, force: true });
});

test('server identity changes cannot reuse task emission authority', () => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-browser-identity-'));
  const root = fs.realpathSync(project);
  const taskId = '88888888-8888-4888-8888-888888888888';
  const taskRoot = path.join(storage, 'tasks'); fs.mkdirSync(taskRoot, { recursive: true });
  const resultPath = path.join(taskRoot, `${taskId}.json`);
  const accepted = { result_contract_version: 2, task_id: taskId, state: 'completed', summary: 'identity fixture', artifacts: [] };
  fs.writeFileSync(resultPath, JSON.stringify(accepted));
  fs.writeFileSync(path.join(taskRoot, 'registry.json'), JSON.stringify([{ task_id: taskId, request_id: 'identity-request', agent_id: 'agent', project_root: root, result_path: resultPath, created_ms: Date.now(), state: 'completed', accepted, snapshots: [], verification: null }]));
  const state = { browserCompletionFeedEnabled: true, browserServerId: 'identity-one' };
  const scope = { server_id: 'identity-one', workspace_id: feed.workspaceId(project), project_root: root, task_ids: [taskId] };
  const first = feed.provision({ state, projectRoot: project, scope });
  feed.poll({ state, principal: feed.authenticate(first.observer_token, state), projectRoot: project, afterCursor: 0 });
  state.browserServerId = 'identity-two';
  const secondScope = { ...scope, server_id: 'identity-two' };
  const second = feed.provision({ state, projectRoot: project, scope: secondScope });
  assert.throws(() => feed.poll({ state, principal: feed.authenticate(second.observer_token, state), projectRoot: project, afterCursor: 0 }), /browser_completion_feed_identity_changed/);
  fs.rmSync(project, { recursive: true, force: true });
});

test('foreign workspace authority survives A to B to A polling', () => {
  const projectA = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-browser-a-'));
  const projectB = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-browser-b-'));
  const rootA = fs.realpathSync(projectA); const rootB = fs.realpathSync(projectB);
  const idA = '99999999-9999-4999-8999-999999999999'; const idB = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const identityA = { server_id: 'multi-server', workspace_id: feed.workspaceId(projectA), project_root: rootA };
  const identityB = { server_id: 'multi-server', workspace_id: feed.workspaceId(projectB), project_root: rootB };
  const event = (id, identity, cursor) => ({ protocol_version: 1, event_id: `completion-${cursor}`, cursor, subscription_scope: identity, task_id: id, agent_id: 'agent', outcome: 'completed', event_kind: 'completion', server_observed_at: new Date().toISOString(), verification_status: 'unverified', revision: `revision-${cursor}` });
  fs.writeFileSync(feed.EVENTS_FILE, JSON.stringify({ next_cursor: 3, retained_from_cursor: 1, events: [event(idA, identityA, 1), event(idB, identityB, 2)], emissions: [
    { task_id: idA, identity: identityA, terminal_revision: 'revision-1', verification_status: 'unverified', last_cursor: 1 },
    { task_id: idB, identity: identityB, terminal_revision: 'revision-2', verification_status: 'unverified', last_cursor: 2 }
  ] }));
  fs.writeFileSync(path.join(storage, 'tasks', 'registry.json'), JSON.stringify([idA, idB].map((taskId, index) => ({ task_id: taskId, request_id: taskId, agent_id: `agent-${index}`, project_root: index === 0 ? rootA : rootB, result_path: path.join(storage, 'tasks', `${taskId}.json`), created_ms: Date.now(), state: 'submitted', accepted: null, snapshots: [], verification: null }))));
  const state = { browserCompletionFeedEnabled: true, browserServerId: 'multi-server' };
  const a = feed.provision({ state, projectRoot: projectA, scope: { ...identityA, task_ids: [idA] } });
  const b = feed.provision({ state, projectRoot: projectB, scope: { ...identityB, task_ids: [idB] } });
  const firstA = feed.poll({ state, principal: feed.authenticate(a.observer_token, state), projectRoot: projectA, afterCursor: 0 });
  const firstB = feed.poll({ state, principal: feed.authenticate(b.observer_token, state), projectRoot: projectB, afterCursor: 0 });
  const secondA = feed.poll({ state, principal: feed.authenticate(a.observer_token, state), projectRoot: projectA, afterCursor: 0 });
  assert.deepEqual(firstA.events.map(item => item.task_id), [idA]);
  assert.deepEqual(firstB.events.map(item => item.task_id), [idB]);
  assert.deepEqual(secondA.events.map(item => item.task_id), [idA]);
  fs.rmSync(projectA, { recursive: true, force: true }); fs.rmSync(projectB, { recursive: true, force: true });
});
