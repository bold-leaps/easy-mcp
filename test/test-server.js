'use strict';

const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');

const { resolveInProject, assertNotGitInternal, isPrivateHost } = require('../lib/security');
const { createTools, toolList, callTool } = require('../lib/tools');
const { handleRpc, sseSessions, notifyToolsChanged, CATALOG_REVISION } = require('../lib/mcp');
const { dashboardData } = require('../lib/dashboard');

test('security: resolveInProject jails properly', () => {
  const root = path.resolve(__dirname, '..');
  assert.strictEqual(resolveInProject('package.json', root, false), path.join(root, 'package.json'));
  assert.throws(() => resolveInProject('../../../etc/passwd', root, false), /Path escapes project folder/);
});

test('security: git internals blocked when shell disabled', () => {
  const root = path.resolve(__dirname, '..');
  assert.throws(() => assertNotGitInternal(path.join(root, '.git/config'), root, true), /Writing git internals is blocked/);
  assert.throws(() => assertNotGitInternal(path.join(root, '.git/config'), root, false), /Writing git internals/);
});

test('security: nested repository data is writable while metadata stays blocked', () => {
  const root = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'easy-mcp-nested-git-'));
  const nested = path.join(root, 'nested-repo');
  const worktree = path.join(root, 'nested-worktree');
  try {
    fs.mkdirSync(path.join(nested, '.git', 'objects'), { recursive: true });
    fs.mkdirSync(path.join(worktree, '.git'), { recursive: true });
    fs.writeFileSync(path.join(worktree, '.git', 'gitdir'), 'metadata');
    fs.writeFileSync(path.join(worktree, '.git'), path.join(nested, '.git'));
  } catch (error) {
    // A real worktree's .git is a file; retain the ordinary nested-repo case.
    if (error.code !== 'EISDIR') throw error;
  }
  try {
    assert.doesNotThrow(() => assertNotGitInternal(path.join(nested, 'src', 'new.js'), root, true));
    assert.doesNotThrow(() => assertNotGitInternal(path.join(nested, 'src', 'new.js'), root, false));
    assert.throws(() => assertNotGitInternal(path.join(nested, '.git', 'config'), root, true), /git internals/);
    assert.throws(() => assertNotGitInternal(path.join(root, '.gitmodules'), root, true), /git internals/);
    const alias = path.join(root, 'git-alias');
    fs.symlinkSync(path.join(nested, '.git'), alias, 'dir');
    assert.throws(() => assertNotGitInternal(path.join(alias, 'objects', 'x'), root, true), /git internals/);
    assert.doesNotThrow(() => assertNotGitInternal(path.join(nested, 'src', 'new.js'), root, false));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('tools: nested repository files support write, edit, binary, and delete', async () => {
  const root = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'easy-mcp-nested-tools-'));
  fs.mkdirSync(path.join(root, 'repo', '.git'), { recursive: true });
  const state = { projectRoot: root, recentProjects: [], readOnly: false, disableShell: true, skipJail: false, publicUrl: '', tunnelMode: 'none', tunnelError: '', startedAt: Date.now(), disabledTools: [], enabledAgents: [] };
  const tools = createTools(state, () => {});
  try {
    await callTool(tools, 'write_file', { path: 'repo/src/new.txt', content: 'before' }, state);
    await callTool(tools, 'edit_file', { path: 'repo/src/new.txt', old_text: 'before', new_text: 'after' }, state);
    await callTool(tools, 'write_file_binary', { path: 'repo/src/data.bin', data: 'AAE=' }, state);
    assert.strictEqual(fs.readFileSync(path.join(root, 'repo/src/new.txt'), 'utf8'), 'after');
    await callTool(tools, 'delete_file', { path: 'repo/src/new.txt' }, state);
    await assert.rejects(() => callTool(tools, 'write_file', { path: 'repo/.git/config', content: 'unsafe' }, state), /git internals/);
    await assert.rejects(() => callTool(tools, 'write_file', { path: 'repo/src/blocked.txt', content: 'no' }, { ...state, readOnly: true }), /read-only/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('security: isPrivateHost detects local and private IP addresses', () => {
  assert.strictEqual(isPrivateHost('localhost'), true);
  assert.strictEqual(isPrivateHost('127.0.0.1'), true);
  assert.strictEqual(isPrivateHost('10.0.0.1'), true);
  assert.strictEqual(isPrivateHost('192.168.1.1'), true);
  assert.strictEqual(isPrivateHost('::ffff:127.0.0.1'), true);
  assert.strictEqual(isPrivateHost('fc00::1'), true);
  assert.strictEqual(isPrivateHost('example.com'), false);
});

test('tools: basic read, list, and mcp toolList work in ordinary and linked worktrees', async () => {
  const fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-server-git-fixture-'));
  const repository = path.join(fixtureRoot, 'repository');
  const linked = path.join(fixtureRoot, 'linked-worktree');
  const runGit = (cwd, args) => execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    timeout: 5000,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GIT_AUTHOR_NAME: 'Easy MCP Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid', GIT_COMMITTER_NAME: 'Easy MCP Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid', GIT_AUTHOR_DATE: '2000-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2000-01-01T00:00:00Z' }
  });
  try {
    fs.mkdirSync(repository, { recursive: true });
    runGit(repository, ['init', '-q']);
    runGit(repository, ['config', 'user.name', 'Easy MCP Fixture']);
    runGit(repository, ['config', 'user.email', 'fixture@example.invalid']);
    fs.writeFileSync(path.join(repository, 'fixture.txt'), 'deterministic fixture\n');
    runGit(repository, ['add', 'fixture.txt']);
    runGit(repository, ['commit', '-q', '-m', 'deterministic fixture commit', '--date', '2000-01-01T00:00:00Z']);
    runGit(repository, ['worktree', 'add', '-q', linked, 'HEAD']);
    const state = {
      projectRoot: fixtureRoot,
      recentProjects: [],
      readOnly: false,
      disableShell: true,
      skipJail: false,
      publicUrl: '',
      tunnelMode: 'none',
      tunnelError: '',
      startedAt: Date.now()
    };
    for (const [repositoryPath, filePath] of [['repository', 'repository/fixture.txt'], ['linked-worktree', 'linked-worktree/fixture.txt']]) {
      const tools = createTools(state, () => {});
      const list = toolList(tools, state.skipJail);
      assert.ok(list.some(t => t.name === 'read_file'));
      assert.ok(list.some(t => t.name === 'list_directory'));

      const result = await callTool(tools, 'read_file', { path: filePath }, state);
      assert.match(result, /deterministic fixture/);
      assert.match(await callTool(tools, 'git_log', { path: repositoryPath, limit: 1 }, state), /deterministic fixture commit/);
      assert.ok((await callTool(tools, 'list_projects', {}, state)).includes('projects'));
      const capabilityTool = list.find(t => t.name === 'get_capabilities');
      assert.ok(capabilityTool.outputSchema);
      const readOnly = { ...state, readOnly: true, disableShell: false };
      await assert.rejects(() => callTool(tools, 'execute_command', { command: 'echo unsafe' }, readOnly), /read-only/);
    }
  } finally {
    fs.rmSync(fixtureRoot, { recursive: true, force: true });
  }
});

test('mcp: handleRpc handles initialize, tools/list, and ping', async () => {
  const state = {
    projectRoot: path.resolve(__dirname, '..'),
    recentProjects: [],
    readOnly: false,
    disableShell: true,
    skipJail: false,
    publicUrl: '',
    tunnelMode: 'none',
    tunnelError: '',
    startedAt: Date.now()
  };
  const tools = createTools(state, () => {});

  const initRes = await handleRpc({ id: 1, method: 'initialize', params: {} }, { tools, state, version: '2.3.1' });
  assert.strictEqual(initRes.result.serverInfo.name, 'Easy MCP');
  assert.strictEqual(initRes.result.serverInfo.catalog_revision, CATALOG_REVISION);
  assert.strictEqual(initRes.result.capabilities.tools.listChanged, true);

  const pingRes = await handleRpc({ id: 2, method: 'ping' }, { tools, state });
  assert.deepStrictEqual(pingRes.result, {});

  const listRes = await handleRpc({ id: 3, method: 'tools/list' }, { tools, state });
  assert.ok(listRes.result.tools.length > 5);
  assert.strictEqual(listRes.result._meta.easy_mcp_catalog_revision, CATALOG_REVISION);
  const binary = listRes.result.tools.find(tool => tool.name === 'write_file_binary');
  assert.strictEqual(binary.inputSchema.properties.data.type, 'string');
  assert.ok(listRes.result.tools.find(tool => tool.name === 'get_capabilities').outputSchema);
  const structuredRes = await handleRpc({ id: 4, method: 'tools/call', params: { name: 'get_capabilities', arguments: {} } }, { tools, state });
  assert.ok(structuredRes.result.structuredContent);
  assert.ok(structuredRes.result.content[0].text.includes('callable_tools'));
  assert.strictEqual(JSON.parse(structuredRes.result.content[0].text).catalog_revision, CATALOG_REVISION);

  const writes = [];
  sseSessions.set('test-notification', { write: value => writes.push(value) });
  try { notifyToolsChanged(); } finally { sseSessions.delete('test-notification'); }
  assert.match(writes[0], /notifications\/tools\/list_changed/);
});

test('wire surfaces hide unsupported Git preview and report capability reasons', async () => {
  const state = { projectRoot: path.resolve(__dirname, '..'), recentProjects: [], readOnly: false, disableShell: true, skipJail: false, disabledTools: [], enabledAgents: [], gitCommitEnabled: true, gitCommitSupported: false, agentTaskReportingEnabled: false, nativeGoalController: { capabilities: () => ({ supported: false, operations: [], reason: 'native_goal_interface_unavailable' }) }, startedAt: Date.now() };
  const tools = createTools(state, () => {});
  const listed = await handleRpc({ id: 1, method: 'tools/list', params: {} }, { tools, state, role: 'supervisor' });
  assert.equal(listed.result.tools.some(tool => tool.name === 'git_commit_preview'), false);
  const caps = JSON.parse((await callTool(tools, 'get_capabilities', {}, state)));
  assert.equal(caps.git_commit_enabled, true);
  assert.equal(caps.git_commit_supported, false);
  assert.equal(caps.callable_tools.includes('git_commit_preview'), false);
  assert.equal(caps.unavailable_reasons.git_commit_preview, 'git_commit_transaction_unavailable');
  const dashboard = dashboardData({ state, stats: { totalCalls: 0, totalErrors: 0, recentCalls: [] }, jobs: new Map(), tools, sseSessions: new Map(), port: 0, token: '' });
  const gitRow = dashboard.tools.find(tool => tool.name === 'git_commit_preview');
  assert.equal(gitRow.enabled, false);
  assert.equal(gitRow.unavailable_reason, 'git_commit_transaction_unavailable');
  assert.deepEqual(dashboard.nativeGoalCapabilities, { supported: false, operations: [], reason: 'native_goal_interface_unavailable' });
});

test('browser worker continuation tools are supervisor-only and default-off', async () => {
  const state = { projectRoot: path.resolve(__dirname, '..'), recentProjects: [], readOnly: false, disableShell: true, skipJail: false, disabledTools: [], enabledAgents: [], browserWorkerBridgeEnabled: false, browserServerId: 'server-test', startedAt: Date.now() };
  const tools = createTools(state, () => {});
  const supervisor = await handleRpc({ id: 1, method: 'tools/list', params: {} }, { tools, state, role: 'supervisor' });
  const observer = await handleRpc({ id: 2, method: 'tools/list', params: {} }, { tools, state, role: 'observer' });
  assert.ok(supervisor.result.tools.some(tool => tool.name === 'browser_worker_assign'));
  assert.ok(supervisor.result.tools.some(tool => tool.name === 'browser_worker_review'));
  assert.ok(supervisor.result.tools.some(tool => tool.name === 'browser_worker_continue'));
  assert.ok(supervisor.result.tools.some(tool => tool.name === 'browser_worker_wakeups'));
  assert.equal(observer.result.tools.some(tool => tool.name === 'browser_worker_assign'), false);
  assert.equal(observer.result.tools.some(tool => tool.name === 'browser_worker_review'), false);
  const result = await handleRpc({ id: 3, method: 'tools/call', params: { name: 'browser_worker_wakeups', arguments: {} } }, { tools, state, role: 'supervisor' });
  assert.equal(result.result.isError, true); assert.match(result.result.content[0].text, /browser_worker_bridge_unavailable/);
});

test('mcp: structured outputs and bounded binary file round trip', async () => {
  const root = fs.mkdtempSync(path.join(require('os').tmpdir(), 'easy-mcp-binary-'));
  const state = { projectRoot: root, recentProjects: [], readOnly: false, disableShell: true, skipJail: false, publicUrl: '', tunnelMode: 'none', tunnelError: '', startedAt: Date.now(), disabledTools: [], enabledAgents: [] };
  const tools = createTools(state, () => {});
  try {
    const bytes = Buffer.from([0, 1, 2, 250, 255]);
    const written = JSON.parse(await callTool(tools, 'write_file_binary', { path: 'icon.bin', data: bytes.toString('base64') }, state));
    assert.strictEqual(written.bytes, bytes.length);
    const read = JSON.parse(await callTool(tools, 'read_file_binary', { path: 'icon.bin' }, state));
    assert.deepStrictEqual(Buffer.from(read.data, 'base64'), bytes);
    await assert.rejects(() => callTool(tools, 'write_file_binary', { path: 'bad.bin', data: 'not base64!' }, state), /strict base64/);
    const output = await handleRpc({ id: 5, method: 'tools/call', params: { name: 'get_capabilities', arguments: {} } }, { tools, state });
    assert.ok(output.result.structuredContent && typeof output.result.structuredContent === 'object');
    assert.ok(!Array.isArray(output.result.structuredContent));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('execution gates cannot be bypassed through MCP role filtering', async () => {
  const state = { projectRoot: path.resolve(__dirname, '..'), recentProjects: [], readOnly: false, disableShell: true, skipJail: false, disabledTools: [], enabledAgents: ['tab:1/pane:1'], gitCommitEnabled: true, gitCommitSupported: false, agentTaskReportingEnabled: false, startedAt: Date.now() };
  const tools = createTools(state, () => {});
  const supervisorList = await handleRpc({ id: 1, method: 'tools/list', params: {} }, { tools, state, role: 'supervisor' });
  assert.equal(supervisorList.result.tools.some(tool => tool.name === 'git_commit_preview'), false);
  const agentList = await handleRpc({ id: 2, method: 'tools/list', params: {} }, { tools, state, role: 'agent' });
  assert.equal(agentList.result.tools.some(tool => tool.name === 'agent_report_completion'), false);
  await assert.rejects(() => callTool(tools, 'git_commit_preview', { repository: '.', paths: ['package.json'], message: 'blocked' }, state, 'supervisor'), /transaction recovery/);
  await assert.rejects(() => callTool(tools, 'agent_report_completion', { run_id: 'run', outcome: 'completed', summary: 'blocked' }, state, 'agent'), /lifecycle authority/);
});

const net = require('node:net');

function getFreePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const port = s.address().port;
      s.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

test('server: full HTTP server integration', async () => {
  const TEST_PORT = await getFreePort();
  const TEST_TOKEN = 'testtoken1234567890abcdef12345678';
  const TEST_ADMIN = 'test-admin-secret';
  const serverPath = path.join(__dirname, '..', 'server.js');

  const srv = spawn(process.execPath, [serverPath, '--no-tunnel'], {
    env: {
      ...process.env,
      EASY_MCP_PORT: String(TEST_PORT),
      EASY_MCP_TOKEN: TEST_TOKEN,
      EASY_MCP_ADMIN_SECRET: TEST_ADMIN,
      EASY_MCP_PROJECT: path.resolve(__dirname, '..'),
      EASY_MCP_TUNNEL: 'none'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });

  // Wait for server to start
  await new Promise((resolve, reject) => {
    srv.stdout.on('data', d => {
      if (d.toString().includes('Easy MCP server on')) resolve();
    });
    srv.stderr.on('data', d => console.error('stderr:', d.toString()));
    srv.on('error', reject);
    setTimeout(() => reject(new Error('Server start timeout')), 5000);
  });

  try {
    // 1. Test GET / dashboard
    const dashRes = await new Promise((resolve, reject) => {
      http.get(`http://127.0.0.1:${TEST_PORT}/`, (res) => {
        let body = '';
        res.on('data', d => body += d);
        res.on('end', () => resolve({ status: res.statusCode, body }));
      }).on('error', reject);
    });
    assert.strictEqual(dashRes.status, 200);
    assert.ok(dashRes.body.includes('Easy MCP'));

    const postJson = (route, body, headers = {}) => new Promise((resolve, reject) => {
      const req = http.request(`http://127.0.0.1:${TEST_PORT}${route}`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers } }, res => {
        let text = ''; res.on('data', chunk => { text += chunk; }); res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(text) }));
      });
      req.on('error', reject); req.end(JSON.stringify(body));
    });
    const nativeRegistration = await postJson('/agent/register', { pairingCode: 'blocked', agentId: 'tab:1/pane:1', projectRoot: path.resolve(__dirname, '..') }, { Authorization: `Bearer ${TEST_TOKEN}` });
    assert.strictEqual(nativeRegistration.status, 503);
    assert.strictEqual(nativeRegistration.body.error, 'agent_task_reporting_unavailable');
    const nativePairing = await postJson('/api/agent-pairing', { role: 'observer' }, { 'X-Easy-Mcp-Admin': TEST_ADMIN });
    assert.strictEqual(nativePairing.status, 503);
    assert.strictEqual(nativePairing.body.error, 'native_agent_interfaces_unavailable');

    // 2. Test GET /.well-known/oauth-authorization-server
    const wellKnownRes = await new Promise((resolve, reject) => {
      http.get(`http://127.0.0.1:${TEST_PORT}/.well-known/oauth-authorization-server`, (res) => {
        let body = '';
        res.on('data', d => body += d);
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: JSON.parse(body) }));
      }).on('error', reject);
    });
    assert.strictEqual(wellKnownRes.status, 200);
    assert.strictEqual(wellKnownRes.body.token_endpoint_auth_methods_supported.includes('client_secret_post'), true);

    // 3. Test POST /mcp JSON-RPC initialize
    const rpcInitRes = await new Promise((resolve, reject) => {
      const req = http.request(`http://127.0.0.1:${TEST_PORT}/mcp`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${TEST_TOKEN}`
        }
      }, (res) => {
        let body = '';
        res.on('data', d => body += d);
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: JSON.parse(body) }));
      });
      req.on('error', reject);
      req.end(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }));
    });
    assert.strictEqual(rpcInitRes.status, 200);
    assert.strictEqual(rpcInitRes.body.result.serverInfo.name, 'Easy MCP');
    assert.strictEqual(rpcInitRes.body.result.serverInfo.catalog_revision, CATALOG_REVISION);
    assert.ok(rpcInitRes.headers['mcp-session-id']);

    const rpcListRes = await new Promise((resolve, reject) => {
      const req = http.request(`http://127.0.0.1:${TEST_PORT}/mcp`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${TEST_TOKEN}`,
          'Mcp-Session-Id': rpcInitRes.headers['mcp-session-id']
        }
      }, (res) => {
        let body = '';
        res.on('data', d => body += d);
        res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(body) }));
      });
      req.on('error', reject);
      req.end(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }));
    });
    assert.strictEqual(rpcListRes.status, 200);
    assert.strictEqual(rpcListRes.body.result._meta.easy_mcp_catalog_revision, CATALOG_REVISION);
    const binaryTool = rpcListRes.body.result.tools.find(tool => tool.name === 'write_file_binary');
    assert.strictEqual(binaryTool.inputSchema.properties.data.type, 'string');

    // 4. Test POST /call convenience tool call
    const callRes = await new Promise((resolve, reject) => {
      const req = http.request(`http://127.0.0.1:${TEST_PORT}/call`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${TEST_TOKEN}`
        }
      }, (res) => {
        let body = '';
        res.on('data', d => body += d);
        res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(body) }));
      });
      req.on('error', reject);
      req.end(JSON.stringify({ name: 'read_file', arguments: { path: 'package.json' } }));
    });
    assert.strictEqual(callRes.status, 200);
    assert.strictEqual(callRes.body.success, true);
    assert.ok(callRes.body.result.includes('easy-mcp'));

  } finally {
    srv.kill('SIGKILL');
  }
});
