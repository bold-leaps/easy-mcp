'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { EventEmitter } = require('node:events');
const unitRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'emcp-restart-unit-'));
process.env.HOME = unitRoot;
process.env.USERPROFILE = unitRoot;
process.env.EASY_MCP_AGENT_STORAGE_DIR = path.join(unitRoot, 'storage');
process.env.EASY_MCP_LOG_DIR = path.join(unitRoot, 'logs');
test.after(() => fs.rmSync(unitRoot, { recursive: true, force: true }));
const { createServerRestart } = require('../lib/server-restart');
const { startManagedServer, managedSettings, RESTART_EXIT, validHandoff, applyHandoff, workspaceProof } = require('../lib/managed-server');
const { createTools, toolList, callTool } = require('../lib/tools');

const TOKEN = 'managed-fixture-master';
const ADMIN = 'managed-fixture-admin';
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
function freePort() {
  return new Promise((resolve, reject) => {
    const s = http.createServer();
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(e => e ? reject(e) : resolve(p)); });
    s.on('error', reject);
  });
}
function request(port, route, { body, token = TOKEN, admin, method = body === undefined ? 'GET' : 'POST' } = {}) {
  return new Promise((resolve, reject) => {
    const headers = {};
    if (token) headers.Authorization = 'Bearer ' + token;
    if (admin) headers['x-easy-mcp-admin'] = admin;
    if (body !== undefined) headers['content-type'] = 'application/json';
    const req = http.request({ host: '127.0.0.1', port, path: route, method, headers, timeout: 5000 }, res => {
      let raw = '';
      res.on('data', chunk => raw += chunk);
      res.on('end', () => {
        let value; try { value = JSON.parse(raw); } catch { value = raw; }
        resolve({ status: res.statusCode, body: value, headers: res.headers });
      });
      res.on('error', reject);
    });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('request timeout')));
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
}
const rpc = (port, method, params = {}, token = TOKEN) => request(port, '/mcp', {
  token, body: { jsonrpc: '2.0', id: 1, method, params }
});
const tool = (port, name, args = {}, token = TOKEN) => rpc(port, 'tools/call', { name, arguments: args }, token);
function result(r) {
  assert.equal(r.status, 200);
  assert.equal(r.body.result.isError, false, JSON.stringify(r.body.result));
  return r.body.result.structuredContent || JSON.parse(r.body.result.content[0].text);
}
function refused(r, message) {
  assert.equal(r.status, 200);
  assert.equal(r.body.result.isError, true);
  assert.match(r.body.result.content[0].text, message);
}
async function waitFor(fn, timeout = 10000) {
  const end = Date.now() + timeout;
  let error;
  do {
    try { const r = await fn(); if (r) return r; } catch (e) { error = e; }
    await delay(50);
  } while (Date.now() < end);
  throw new Error('timed out waiting for fixture: ' + (error?.message || 'condition'));
}
async function fixture(t, { managed = true, publicUrl = '', realLauncher = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'emcp-managed-restart-'));
  const home = path.join(root, 'home');
  const projectA = path.join(root, 'a');
  const projectB = path.join(root, 'b');
  for (const dir of [home, projectA, projectB]) fs.mkdirSync(dir);
  const port = await freePort();
  // Never inherit a real Zellij session, tunnel, supervisor or config from
  // the developer's shell. HOME and all state are private to the fixture.
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(?:EASY_MCP_|ZELLIJ|HOME$|USERPROFILE$)/.test(k)));
  Object.assign(env, { HOME: home, USERPROFILE: home, EASY_MCP_PORT: String(port), EASY_MCP_TOKEN: TOKEN,
    EASY_MCP_ADMIN_SECRET: ADMIN, EASY_MCP_PROJECT: projectA, EASY_MCP_TUNNEL: 'none',
    EASY_MCP_PUBLIC_URL: publicUrl, EASY_MCP_ENABLE_SHELL: '1', EASY_MCP_ENABLE_AGENT_TASK_REPORTING: '1',
    EASY_MCP_AGENT_STORAGE_DIR: path.join(root, 'storage'), EASY_MCP_LOG_DIR: path.join(root, 'logs'),
    TEST_MANAGED_RESTART: managed ? '1' : '0' });
  const args = realLauncher
    ? [path.join(__dirname, '../easy-mcp.js'), '--enable-self-restart', '--enable-shell', '--no-tunnel', '--no-open', '--no-update-check', '--port', String(port), '--project', projectA]
    : [path.join(__dirname, '../fixtures/managed-server-runner.js')];
  const launcher = spawn(process.execPath, args, {
    cwd: root, env, stdio: ['ignore', 'ignore', 'pipe']
  });
  let launcherExit = null;
  launcher.once('exit', (code, signal) => { launcherExit = { code, signal }; });
  launcher.stderr.resume();
  t.after(async () => {
    if (!launcherExit) {
      launcher.kill('SIGTERM');
      try { await waitFor(() => launcherExit, 5000); }
      catch { launcher.kill('SIGKILL'); await waitFor(() => launcherExit, 5000); }
    }
    fs.rmSync(root, { recursive: true, force: true });
  });
  const status = async () => result(await tool(port, 'server_restart_status'));
  const initial = await waitFor(async () => { const v = await status(); return v.ready ? v : null; });
  return { root, home, projectA, projectB, port, launcher, status, initial,
    settings: body => request(port, '/api/settings', { admin: ADMIN, ...(body ? { body } : {}) }),
    stop: async () => { launcher.kill('SIGTERM'); return waitFor(() => launcherExit); }
  };
}
const restartArgs = (generation, request_id = 'restart-' + crypto.randomUUID()) => ({
  confirmation: true, expected_generation: generation, request_id
});
const processGone = pid => { try { process.kill(pid, 0); return false; } catch (e) { return e.code === 'ESRCH'; } };

test('real managed server: same port, credentials, project, safety state, durable receipt, replay and normal shutdown', { timeout: 30000 }, async t => {
  const f = await fixture(t, { realLauncher: true });
  const { port, initial } = f;
  assert.equal(initial.managed, true);
  assert.equal(initial.restart_available, true);
  const init = await rpc(port, 'initialize');
  const revision = init.body.result.serverInfo.catalog_revision;
  const listed = await rpc(port, 'tools/list');
  assert.ok(listed.body.result.tools.some(x => x.name === 'server_restart' && /submit_issue_report/.test(x.description)));

  assert.equal((await request(port, '/api/set-project', { admin: ADMIN, body: { path: f.projectB } })).status, 200);
  // Change runtime settings rather than the original CLI or environment.
  assert.equal((await f.settings({ disabledTools: ['write_file'], skipJail: false, disableShell: false })).status, 200);
  assert.equal((await f.settings({ readOnly: true })).status, 200);
  refused(await tool(port, 'server_restart', restartArgs(initial.generation)), /read-only/);
  assert.equal((await f.settings({ readOnly: false, disableShell: true })).status, 200);
  refused(await tool(port, 'server_restart', restartArgs(initial.generation)), /Shell is off/);
  assert.equal((await f.settings({ disableShell: false, disabledTools: ['write_file', 'server_restart'] })).status, 200);
  refused(await tool(port, 'server_restart', restartArgs(initial.generation)), /not available|disabled/);
  assert.equal((await f.settings({ disabledTools: ['write_file'] })).status, 200);
  refused(await tool(port, 'server_restart', restartArgs(crypto.randomUUID())), /generation_changed/);
  refused(await tool(port, 'server_restart', { ...restartArgs(initial.generation), confirmation: false }), /explicit_confirmation/);
  refused(await tool(port, 'server_restart', { ...restartArgs(initial.generation), command: 'not permitted' }), /explicit_confirmation/);
  assert.equal((await tool(port, 'server_restart', restartArgs(initial.generation), 'wrong-token')).status, 401);

  // Actual authenticated observer-role connection has no restart authority.
  const pairing = await request(port, '/api/agent-task-pairing', { admin: ADMIN, body: { role: 'observer', client_family: 'fixture' } });
  assert.equal(pairing.status, 200);
  const registration = await request(port, '/agent/register', { token: null, body: {
    pairingCode: pairing.body.pairing_code, projectRoot: f.projectB, clientFamily: 'fixture', clientVersion: 'test',
    capabilities: { event_feed: true }, protocolVersion: '1'
  } });
  assert.equal(registration.status, 200);
  assert.ok(registration.body.token);
  const observerList = await rpc(port, 'tools/list', {}, registration.body.token);
  assert.equal(observerList.body.result.tools.some(x => x.name.startsWith('server_restart')), false);
  refused(await tool(port, 'server_restart', restartArgs(initial.generation), registration.body.token), /role/);

  // A real running job is an admission blocker, not killed or forgotten.
  const job = await tool(port, 'start_job', { command: 'sleep 2' });
  assert.equal(job.body.result.isError, false);
  refused(await tool(port, 'server_restart', restartArgs(initial.generation)), /restart_busy/);
  await delay(2100);
  assert.equal((await f.status()).pid, initial.pid);

  const args = restartArgs(initial.generation);
  const accepted = result(await tool(port, 'server_restart', args));
  assert.equal(accepted.state, 'accepted');
  assert.equal(accepted.previous_pid, initial.pid);
  const replacement = await waitFor(async () => {
    const v = await f.status();
    return v.ready && v.generation !== initial.generation ? v : null;
  });
  assert.notEqual(replacement.pid, initial.pid);
  assert.equal(replacement.last_restart.state, 'replaced');
  assert.equal(replacement.last_restart.request_id, args.request_id);
  assert.equal(replacement.last_restart.previous_generation, initial.generation);
  assert.equal(processGone(initial.pid), true);
  const settings = await f.settings();
  assert.equal(settings.status, 200);
  assert.deepEqual(settings.body.disabledTools, ['write_file']);
  assert.equal(settings.body.disableShell, false);
  assert.equal(settings.body.skipJail, false);
  assert.equal(settings.body.readOnly, false);
  assert.equal(settings.body.enabledAgents.length, 0);
  const caps = result(await tool(port, 'get_capabilities'));
  assert.equal(caps.project_root, f.projectB);
  assert.equal(caps.unavailable_reasons.write_file, 'disabled_by_user');
  assert.equal((await rpc(port, 'initialize')).body.result.serverInfo.catalog_revision, revision);
  assert.equal((await rpc(port, 'tools/list', {}, registration.body.token)).status, 200);
  const replay = result(await tool(port, 'server_restart', args));
  assert.equal(replay.state, 'replaced');
  refused(await tool(port, 'server_restart', restartArgs(initial.generation)), /generation_changed/);
  await delay(150);
  assert.equal((await f.status()).pid, replacement.pid);

  // A second new generation-bound request also works, without rotating the
  // credentials or restarting the launcher.
  const second = restartArgs(replacement.generation);
  assert.equal(result(await tool(port, 'server_restart', second)).state, 'accepted');
  const final = await waitFor(async () => { const v = await f.status(); return v.ready && v.generation !== replacement.generation ? v : null; });
  assert.equal(final.last_restart.request_id, second.request_id);
  assert.equal(processGone(replacement.pid), true);
  assert.equal((await f.settings()).status, 200);
  assert.equal((await f.stop()).code, 0);
  assert.equal(processGone(final.pid), true);
});

test('unmanaged server advertises read-only status but refuses restart', { timeout: 15000 }, async t => {
  const f = await fixture(t, { managed: false });
  assert.equal(f.initial.managed, false);
  assert.equal(f.initial.restart_available, false);
  const list = await rpc(f.port, 'tools/list');
  assert.equal(list.body.result.tools.some(x => x.name === 'server_restart'), false);
  refused(await tool(f.port, 'server_restart', restartArgs(crypto.randomUUID())), /not available/);
  const call = await request(f.port, '/call', { body: { name: 'server_restart', arguments: restartArgs(crypto.randomUUID()) } });
  assert.equal(call.status, 400);
  assert.match(call.body.error, /restart_launcher_unavailable/);
  assert.equal((await f.status()).pid, f.initial.pid);
});

test('custom URL is preserved as configured without allocating a new tunnel', { timeout: 15000 }, async t => {
  const f = await fixture(t, { publicUrl: 'https://fixture.invalid' });
  const accepted = result(await tool(f.port, 'server_restart', restartArgs(f.initial.generation)));
  assert.equal(accepted.state, 'accepted');
  const final = await waitFor(async () => { const v = await f.status(); return v.ready && v.generation !== f.initial.generation ? v : null; });
  assert.equal(final.endpoint_continuity_verified, true);
  const meta = await request(f.port, '/api/status', { admin: ADMIN });
  assert.equal(meta.status, 200);
  // Verify public origin through the actual OAuth metadata (no external
  // network or bogus claim that the fixture domain is publicly reachable).
  const oauth = await request(f.port, '/.well-known/oauth-protected-resource');
  assert.equal(oauth.status, 200);
  assert.match(JSON.stringify(oauth.body), /https:\/\/fixture\.invalid/);
});

function unitHarness(overrides = {}) {
  const state = { projectRoot: '/fixture', readOnly: false, disableShell: false, disabledTools: [], tunnelMode: 'none', publicUrl: '', keepTunnel: false, ...overrides.state };
  const channel = new EventEmitter();
  channel.connected = true;
  const messages = [], exits = [];
  channel.send = (message, cb) => { messages.push(message); cb?.(); };
  const generation = crypto.randomUUID();
  let active = 1, busy = false, authorized = true, finish, abort;
  const service = createServerRestart({ launch: { generation, handoff: null }, state, port: 9494, token: TOKEN,
    findTunnel: overrides.findTunnel || (() => null), hasOwnedTunnel: overrides.hasOwnedTunnel || (() => false),
    activeRequests: () => active, busy: () => busy, shutdown: code => exits.push(code), proveWorkspace: () => ({ resolved: '/fixture', device: '1', inode: '2' }), channel });
  service.markReady();
  const context = { singleRestartCall: true, reauthenticate: () => authorized ? { role: 'supervisor' } : null,
    onResponseFinished: (a, b) => { finish = a; abort = b; } };
  const args = restartArgs(generation);
  return { state, channel, messages, exits, service, context, args,
    finish: () => { active = 0; finish(); }, abort: () => abort(),
    setActive: n => active = n, setBusy: b => busy = b, revoke: () => authorized = false,
    ack: () => channel.emit('message', { kind: 'restart-decision', generation, request_id: args.request_id, accepted: true }) };
}

test('restart handoff waits for a successful response and exact launcher acknowledgment', () => {
  const h = unitHarness();
  assert.equal(h.service.request(h.args, h.context).state, 'accepted');
  assert.deepEqual(h.messages, []);
  assert.deepEqual(h.exits, []);
  h.finish();
  assert.equal(h.messages.length, 1);
  assert.equal(h.messages[0].kind, 'request-restart');
  assert.ok(validHandoff(h.messages[0].handoff));
  h.ack();
  assert.deepEqual(h.exits, [RESTART_EXIT]);
});
test('aborted response, revoked authorization and changed activity never exit', () => {
  for (const mode of ['response', 'authority', 'busy', 'other-request', 'changed-settings']) {
    const h = unitHarness();
    h.service.request(h.args, h.context);
    if (mode === 'response') h.abort();
    else {
      h.finish();
      if (mode === 'authority') h.revoke();
      if (mode === 'busy') h.setBusy(true);
      if (mode === 'other-request') h.setActive(1);
      if (mode === 'changed-settings') h.state.disableShell = true;
      h.ack();
    }
    assert.deepEqual(h.exits, [], mode);
    assert.equal(h.service.status().last_restart.state, 'aborted', mode);
    assert.equal(h.state.restartPending, false, mode);
  }
});
test('non-kept and unverifiable quick tunnels refuse, verified kept endpoint produces fixed descriptor', () => {
  for (const state of [
    { tunnelMode: 'cloudflare', publicUrl: 'https://example.invalid' },
    { tunnelMode: 'custom', publicUrl: 'https://example.invalid', keepTunnel: true, tunnelId: 'missing-tunnel' },
    { tunnelMode: 'custom', publicUrl: 'https://example.invalid', publicMcpUrl: 'https://example.invalid/mcp/wrong-token' }
  ]) {
    const h = unitHarness({ state });
    assert.throws(() => h.service.request(h.args, h.context), /restart_endpoint_unverified/);
    assert.deepEqual(h.messages, []);
  }
  const state = { tunnelMode: 'cloudflare', publicUrl: 'https://example.invalid', keepTunnel: true, tunnelId: 'fixture-tunnel-id' };
  const entry = { id: state.tunnelId, port: 9494, url: state.publicUrl, kind: 'cloudflare-quick' };
  const verified = unitHarness({ state, findTunnel: () => entry });
  assert.deepEqual(verified.service.endpoint(), { mode: 'kept', url: entry.url, id: entry.id });
  const wrongPort = unitHarness({ state, findTunnel: () => ({ ...entry, port: 9999 }) });
  assert.throws(() => wrongPort.service.request(wrongPort.args, wrongPort.context), /endpoint_unverified/);
  const owned = unitHarness({ state: { tunnelMode: 'custom', publicUrl: state.publicUrl }, hasOwnedTunnel: () => true });
  assert.throws(() => owned.service.request(owned.args, owned.context), /endpoint_unverified/);
});
test('generation, role and availability gate cannot be bypassed with a direct callTool', async () => {
  const h = unitHarness();
  const tools = createTools(h.state, () => {}, null, { serverRestart: h.service });
  assert.equal(toolList(tools, false, h.state, 'agent').some(x => x.name === 'server_restart'), false);
  await assert.rejects(() => callTool(tools, 'server_restart', h.args, h.state, 'agent', { role: 'agent' }, h.context), /role/);
  await assert.rejects(() => callTool(tools, 'server_restart', h.args, h.state, 'supervisor'), /authorization_required/);
  await assert.rejects(() => callTool(tools, 'server_restart', h.args, { ...h.state, disableShell: true }, 'supervisor', null, h.context), /Shell is off/);
  assert.deepEqual(h.messages, []);
});

test('launcher requires both matching private ticket and special exit, never restarts unexpected failures', () => {
  for (const scenario of ['no-ticket', 'wrong-generation', 'wrong-pid', 'ordinary-exit', 'crash', 'accepted']) {
    const launched = [], exits = [];
    const spawnImpl = (_file, _args, options) => {
      const c = new EventEmitter();
      c.pid = launched.length + 100;
      c.connected = true;
      c.messages = [];
      c.send = (m, cb) => { c.messages.push(m); cb?.(); };
      c.kill = () => c.emit('exit', 0, null);
      launched.push({ c, options });
      return c;
    };
    const controller = startManagedServer({ args: ['fixed-server.js'], env: { EASY_MCP_PORT: '9494' }, stdio: ['ignore', 'ignore', 'ignore'], enabled: true, spawnImpl, verifyHandoff: () => true, onExit: code => exits.push(code) });
    const first = launched[0];
    const generation = first.options.env.EASY_MCP_MANAGED_GENERATION;
    const handoff = { projectRoot: '/fixture', workspace: { resolved: '/fixture', device: '1', inode: '2' }, settings: managedSettings({}), disabledTools: [], tunnel: { mode: 'none', url: '', id: null },
      request_id: 'fixture-restart', previous_generation: generation, previous_pid: first.c.pid };
    if (scenario !== 'no-ticket') first.c.emit('message', { kind: 'request-restart', generation: scenario === 'wrong-generation' ? crypto.randomUUID() : generation,
      handoff: { ...handoff, previous_pid: scenario === 'wrong-pid' ? 8888 : first.c.pid } });
    first.c.emit('exit', scenario === 'ordinary-exit' ? 0 : scenario === 'crash' ? 1 : RESTART_EXIT, null);
    assert.equal(launched.length, scenario === 'accepted' ? 2 : 1, scenario);
    if (scenario === 'accepted') {
      assert.equal(launched[1].options.env.EASY_MCP_PORT, '9494');
      assert.notEqual(launched[1].options.env.EASY_MCP_MANAGED_GENERATION, generation);
      assert.equal(JSON.parse(launched[1].options.env.EASY_MCP_MANAGED_HANDOFF).request_id, handoff.request_id);
      // Unexpected replacement startup exit must not loop.
      launched[1].c.emit('exit', 1, null);
      assert.equal(launched.length, 2);
    }
    controller.stop();
    assert.equal(exits.length, 1);
  }
});

test('handoff refuses a replaced workspace and respects a newer durable permission refusal', () => {
  const root = fs.mkdtempSync(path.join(unitRoot, 'workspace-'));
  const handoff = { projectRoot: root, workspace: workspaceProof(root),
    settings: managedSettings({ gitCommitEnabled: true, allowUnknownReadiness: true, disableShell: false }),
    disabledTools: ['write_file'], tunnel: { mode: 'none', url: '', id: null },
    request_id: 'fixture-workspace', previous_generation: crypto.randomUUID(), previous_pid: 123 };
  const state = { gitCommitEnabled: true, allowUnknownReadiness: true, disableShell: true };
  applyHandoff(state, handoff, { gitCommitEnabled: false });
  assert.equal(state.gitCommitEnabled, false);
  assert.equal(state.allowUnknownReadiness, true);
  assert.equal(state.disableShell, false);
  fs.renameSync(root, root + '-old');
  fs.mkdirSync(root);
  assert.throws(() => applyHandoff({}, handoff), /workspace.*changed/);
});

test('legacy SSE restart flushes accepted result before closing and reconnecting', { timeout: 15000 }, async t => {
  const f = await fixture(t);
  const streamEvents = [];
  let endpoint, streamClosed = false, client;
  await new Promise((resolve, reject) => {
    client = http.get({ host: '127.0.0.1', port: f.port, path: '/sse', headers: { Authorization: 'Bearer ' + TOKEN } }, res => {
      assert.equal(res.statusCode, 200);
      let raw = '';
      res.on('data', chunk => {
        raw += chunk.toString();
        let boundary;
        while ((boundary = raw.indexOf('\n\n')) >= 0) {
          const event = raw.slice(0, boundary); raw = raw.slice(boundary + 2);
          const data = event.split('\n').find(line => line.startsWith('data: '))?.slice(6);
          if (event.startsWith('event: endpoint') && data) { endpoint = data; resolve(); }
          if (event.startsWith('event: message') && data) streamEvents.push(JSON.parse(data));
        }
      });
      res.on('end', () => { streamClosed = true; });
      res.on('close', () => { streamClosed = true; });
    });
    client.on('error', reject);
  });
  t.after(() => client?.destroy());
  const args = restartArgs(f.initial.generation);
  const posted = await request(f.port, endpoint, { token: null, body: {
    jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'server_restart', arguments: args }
  } });
  assert.equal(posted.status, 202);
  const event = await waitFor(() => streamEvents.find(x => x.id === 8));
  assert.equal(event.result.structuredContent.state, 'accepted');
  await waitFor(() => streamClosed);
  const final = await waitFor(async () => { const v = await f.status(); return v.ready && v.generation !== f.initial.generation ? v : null; });
  assert.equal(final.last_restart.request_id, args.request_id);
  assert.equal(final.last_restart.state, 'replaced');
});
