'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { EventEmitter } = require('node:events');

const { renderTuiView, renderActivityRow, TuiClient, startTui, stringWidth, stripAnsi } = require('../lib/tui');
const { buildToolArgumentPreview, truncateGrapheme, cellWidth } = require('../lib/argument-preview');
const { recordCall, getStats } = require('../lib/stats');
const { callTool } = require('../lib/tools');

test('tui: renderTuiView renders all dashboard fields correctly', () => {
  const mockData = {
    status: 'online',
    version: '2.3.1',
    project: '/root/test-project',
    mcpUrl: 'https://test.trycloudflare.com/mcp/secret123',
    dashboardUrl: 'http://127.0.0.1:9494/?token=secret123',
    readOnly: true,
    disableShell: false,
    skipJail: false,
    tunnelMode: 'cloudflare',
    totalCalls: 42,
    totalErrors: 1,
    uptimeSec: 3665,
    sseSessions: 2,
    toolsCount: 16,
    jobs: [
      { id: 'job-1', command: 'npm run dev', status: 'running' }
    ],
    recentCalls: [
      { ts: '2026-11-30T12:00:00.000Z', tool: 'read_file', ok: true, ms: 12 }
    ]
  };

  const output = renderTuiView(mockData, 80, 24, 'Settings updated', '');
  const clean = stripAnsi(output);
  assert.ok(clean.includes('Easy MCP v2.3.1'));
  assert.ok(clean.includes('Online'));
  assert.ok(clean.includes('/root/test-project'));
  assert.ok(clean.includes('https://test.trycloudflare.com/mcp/secret123'));
  assert.ok(clean.includes('[x] Read-Only'));
  assert.ok(clean.includes('[x] Allow Shell'));
  assert.ok(clean.includes('[x] Folder Jailed'));
  assert.ok(clean.includes('Total Calls:'));
  assert.ok(clean.includes('42'));
  assert.ok(clean.includes('01:01:05'));
  assert.ok(clean.includes('job-1'));
  assert.ok(clean.includes('read_file'));
  assert.ok(clean.includes('Settings updated'));
  assert.ok(clean.includes('[a] Agents'));
  assert.ok(clean.includes('[o] Tools'));
  const narrowFooter = stripAnsi(renderTuiView(mockData, 45, 24));
  assert.ok(narrowFooter.includes('[a] Agents'));
  assert.ok(narrowFooter.includes('[o] Tools'));

  // Test help overlay view
  const helpOutput = renderTuiView(mockData, 80, 24, '', '', true);
  const helpClean = stripAnsi(helpOutput);
  assert.ok(helpClean.includes('Keyboard Shortcuts & Help'));
  assert.ok(helpClean.includes('Navigation & Workspace'));
  assert.ok(helpClean.includes('Security & Controls'));

  const toolsOutput = renderTuiView({ tools: [
    { name: 'read_file', description: 'Read a file from the project.', enabled: true },
    { name: 'execute_command', description: 'Run a command in the project folder.', enabled: false }
  ] }, 80, 24, '', '', false, true, 1);
  const toolsClean = stripAnsi(toolsOutput);
  assert.ok(toolsClean.includes('Tool Access'));
  assert.ok(toolsClean.includes('[ ] execute_command'));
  assert.ok(toolsClean.includes('Run a command in the project folder.'));
  assert.ok(toolsClean.includes('[Esc]/[o] close'));

  const agentsOutput = renderTuiView({ rememberEnabledAgents: true, enablementRestore: { restored: 1, details: [{ agent_id: 'tab:2/pane:6', state: 'restored' }] }, zellij: {
    available: true,
    panes: [{ agentId: 'tab:2/pane:6', label: 'Agents', title: 'Codex', command: 'codex', cwd: '/tmp', enabled: false, focused: true, status: 'working', accepts_input: true, confidence: 0.72 }]
  } }, 80, 24, '', '', false, false, 0, true, 0);
  const agentsClean = stripAnsi(agentsOutput);
  assert.ok(agentsClean.includes('Zellij Agents'));
  assert.ok(agentsClean.includes('[ ] Agents'));
  assert.ok(agentsClean.includes('tab:2/pane:6'));
  assert.ok(agentsClean.includes('working'));
  assert.ok(agentsClean.includes('accepts input'));
  assert.ok(agentsClean.includes('[Space]/[Enter] toggle'));
  assert.ok(agentsClean.includes('restored 1'));

  const browserDisabled = stripAnsi(renderTuiView(mockData, 80, 24, '', '', false, false, 0, false, 0, null, true, { options: { enabled: false }, selectedTaskIds: [] }, 0, 0));
  assert.ok(browserDisabled.includes('Browser Setup'));
  assert.ok(browserDisabled.includes('EASY_MCP_ENABLE_BROWSER_COMPLETION_FEED=1'));
  assert.ok(!browserDisabled.includes('observer_token'));
  const browserJson = JSON.stringify({ schema: 'easy-mcp-browser-connection', version: 1, origin: 'https://verified.example', server_id: 'pinned', workspace_id: 'workspace-x', subscription_id: 'subscription-x' }, null, 2);
  const browserEnabled = stripAnsi(renderTuiView(mockData, 100, 30, '', '', false, false, 0, false, 0, null, true, {
    options: { enabled: true, server_id: 'pinned', workspace_id: 'workspace-x', verified_origin: 'https://verified.example', tasks: [{ task_id: '423e4567-e89b-42d3-a456-426614174000', agent_id: 'tab:1/pane:1', state: 'completed' }], subscriptions: [] },
    selectedTaskIds: ['423e4567-e89b-42d3-a456-426614174000'], originDraft: 'https://verified.example', resultJson: browserJson, jsonScroll: 0
  }, 0, 0));
  assert.ok(browserEnabled.includes('Generated connection JSON'));
  assert.ok(browserEnabled.includes('easy-mcp-browser-connection'));
  assert.ok(browserEnabled.includes('[Esc]/[e] close'));

  const promptOutput = stripAnsi(renderTuiView({
    codexModelPromptPolicy: '3',
    zellij: {
      available: true,
      panes: [{
        agentId: 'tab:2/pane:6', label: 'Agents', title: 'Codex',
        command: 'codex', cwd: '/tmp', enabled: true,
        status: 'interactive_prompt', accepts_input: false,
        codex_model_prompt: { state: 'recognized_candidate', selected_option: 1 },
        codex_model_prompt_action: { state: 'uncertain', selected_option: '3', error_code: 'action_uncertain' }
      }]
    }
  }, 100, 30, '', '', false, false, 0, true, 0));
  assert.ok(promptOutput.includes('policy 3'));
  assert.ok(promptOutput.includes('Option 1 highlighted'));
  assert.ok(promptOutput.includes('Last selection: uncertain, option 3'));

  // Test small terminal size handling
  const smallOutput = renderTuiView(mockData, 35, 10);
  assert.ok(stripAnsi(smallOutput).includes('Terminal window too small'));

  // Test string display width
  assert.strictEqual(stringWidth('hello'), 5);
  assert.strictEqual(stringWidth('中文'), 4);
});

test('tui: argument previews are allowlisted, bounded, inert, and exact-width', () => {
  const safe = buildToolArgumentPreview('read_file', { path: 'lib/工具.js', start_line: 12, end_line: 40, content: 'do not show this' });
  assert.ok(safe.preview.includes('path=lib/工具.js'));
  assert.ok(safe.preview.includes('lines=12-40'));
  assert.ok(!safe.preview.includes('do not show'));
  const secrets = buildToolArgumentPreview('fetch_url', { url: 'https://user:password@example.org/path?token=secret' });
  assert.strictEqual(secrets.preview, 'host=[omitted]');
  assert.strictEqual(buildToolArgumentPreview('fetch_url', { url: 'https://example.org/public' }).preview, 'host=[omitted]');
  const unknown = buildToolArgumentPreview('new_role_tool', { prompt: 'hidden', token: 'secret', value: 'also hidden' });
  assert.strictEqual(unknown.preview, 'args=1');
  const inert = buildToolArgumentPreview('search_files', { path: 'docs', query: '\u001b[31msecret\nquery' });
  assert.strictEqual(inert.preview, 'path=docs query=[redacted]');
  assert.strictEqual(buildToolArgumentPreview('read_file', { path: 'docs/naïve/工具.js' }).preview, 'path=docs/naïve/工具.js');
  for (const path of [
    'https://user:pass@example.org/file',
    'docs/file?sig=secret',
    'docs/file#fragment',
    'docs/%2e%2e/private',
    'docs/\u001b[31mprivate',
    'docs/@user/file'
  ]) {
    const preview = buildToolArgumentPreview('read_file', { path }).preview;
    assert.equal(preview, 'path=[omitted]', `unsafe path leaked: ${path}`);
    assert.ok(!preview.includes('private') && !preview.includes('secret'));
  }
  const manyKeys = {};
  for (let i = 0; i < 1000; i += 1) manyKeys[`secret_${i}_${'x'.repeat(200)}`] = 'hidden';
  manyKeys.safe = 'not shown';
  const boundedUnknown = buildToolArgumentPreview('future_tool', manyKeys);
  assert.equal(boundedUnknown.preview, '');
  assert.ok(!boundedUnknown.preview.includes('hidden') && !boundedUnknown.preview.includes('safe'));
  assert.equal(buildToolArgumentPreview('send_agent_message', { agent_id: `tab:${'9'.repeat(40)}/pane:2`, text: 'hidden' }).preview, 'text=[6 bytes]');

  for (const width of [45, 50, 60, 80, 100, 120, 160]) {
    const boxW = width - 2;
    const row = renderActivityRow({ ts: '2026-11-30T20:00:00.000Z', tool: 'search_files', ok: true, ms: 12, preview: 'path=docs/plans query=registrations and more', preview_truncated: false }, boxW);
    assert.strictEqual(stringWidth(row), boxW, `row width at ${width}`);
    assert.ok(!row.includes('\n'));
    assert.ok(stripAnsi(row).startsWith('│  '));
    assert.ok(stripAnsi(row).endsWith('  │'));
  }
  const clipped = renderActivityRow({ ts: '2026-11-30T20:00:00.000Z', tool: 'read_file', ok: false, ms: 99, preview: 'path=docs/very-long-name', preview_truncated: true }, 58);
  assert.strictEqual((stripAnsi(clipped).match(/\.\.\./g) || []).length, 1);
  assert.ok(!stripAnsi(clipped).includes('…'));
  const hidden = renderActivityRow({ ts: '2026-11-30T20:00:00.000Z', tool: 'read_file', ok: true, ms: 1, preview: 'path=secret' }, 78, false);
  assert.ok(!stripAnsi(hidden).includes('path=secret'));

  const noPreview = { ts: '2026-11-30T20:00:00.000Z', tool: 'read_file', ok: true, ms: 1 };
  const previewText = 'path=docs/this-is-a-long-preview';
  const availableFor = boxW => {
    const plain = stripAnsi(renderActivityRow(noPreview, boxW));
    const content = plain.slice(3, -3).replace(/\s+$/, '');
    return boxW - 6 - stringWidth(content) - 2;
  };
  for (const boundary of [0, 1, 2, 3]) {
    const boxW = Array.from({ length: 180 }, (_, i) => i + 30).find(width => availableFor(width) === boundary);
    assert.ok(boxW, `found width for remaining=${boundary}`);
    const row = stripAnsi(renderActivityRow({ ...noPreview, preview: previewText }, boxW));
    if (boundary < 3) assert.ok(!row.includes(previewText) && !row.includes('...'));
    else assert.ok(row.includes('...'));
  }
  const upstream = stripAnsi(renderActivityRow({ ...noPreview, preview: 'x', preview_truncated: true }, 70));
  assert.ok(upstream.includes('x...'));
  const cluster = truncateGrapheme('👩‍💻🇺🇸1️⃣e\u0301', 2, cellWidth);
  assert.strictEqual(cluster.text, '👩‍💻');
  const malicious = buildToolArgumentPreview('read_file', { path: 'C:\\Users\\alice\\.ssh\\id_rsa' });
  assert.ok(!malicious.preview.includes('id_rsa'));
  const huge = buildToolArgumentPreview('read_files', { paths: Array.from({ length: 100000 }, () => 'secret-token.txt') });
  assert.ok(huge.preview.length < 100);
  const agent = buildToolArgumentPreview('send_agent_message', { agent_id: 'not-an-agent', submission_mode: 'danger', text: 'hidden' });
  assert.strictEqual(agent.preview, 'text=[6 bytes]');
  const worker = buildToolArgumentPreview('browser_worker_result', { assignment_id: 'assignment-1', result: { token: 'do-not-leak', prompt: 'private' }, authorization: 'secret' });
  assert.ok(!worker.preview.includes('do-not-leak') && !worker.preview.includes('private') && !worker.preview.includes('secret'));
  const unicodeRow = stripAnsi(renderActivityRow({ ts: '2026-11-30T20:00:00.000Z', tool: 'read_file', ok: true, ms: 1, preview: 'path=文書/👩‍💻/e\u0301' }, 70));
  assert.equal(stringWidth(unicodeRow), 70);
  assert.ok(!unicodeRow.includes('…') && !unicodeRow.includes('\n'));
});

test('tui: owner sees bounded actual shell commands rather than omission', async () => {
  for (const name of ['execute_command', 'start_job']) {
    const command = 'git status --short';
    const preview = buildToolArgumentPreview(name, { command });
    assert.deepEqual(preview, { preview: `command=${command}`, truncated: false });
    const row = { ts: '2026-11-30T20:00:00.000Z', tool: name, ok: true, ms: 158, preview: preview.preview };
    assert.ok(stripAnsi(renderActivityRow(row, 100)).includes(`command=${command}`));
    assert.ok(!stripAnsi(renderActivityRow(row, 100, false)).includes(command));
    const long = buildToolArgumentPreview(name, { command: 'echo ' + 'x'.repeat(10000) });
    assert.ok(long.preview.startsWith('command=echo '));
    assert.equal(long.truncated, true);
    assert.ok(Buffer.byteLength(long.preview) <= 512);
    const inert = buildToolArgumentPreview(name, { command: 'echo a\n\u001b[31mecho b' });
    assert.equal(inert.preview, 'command=echo a echo b');
  }
  const tools = [
    { name: 'execute_command', run: async () => 'ok' },
    { name: 'start_job', run: async () => { throw new Error('fixture failure'); } }
  ];
  await callTool(tools, 'execute_command', { command: 'git status --short' }, {});
  await assert.rejects(() => callTool(tools, 'start_job', { command: 'echo failure' }, {}), /fixture failure/);
  assert.ok(getStats().recentCalls.some(c => c.tool === 'execute_command' && c.ok && c.preview === 'command=git status --short'));
  assert.ok(getStats().recentCalls.some(c => c.tool === 'start_job' && !c.ok && c.preview === 'command=echo failure'));
});

test('tui: recent-call previews are optional bounded in-memory fields', () => {
  const before = getStats().recentCalls.length;
  const safePreview = buildToolArgumentPreview('write_file', { path: 'docs/plan.md', content: 'private content' });
  recordCall('write_file', false, 7, safePreview);
  const recent = getStats().recentCalls[0];
  assert.ok(getStats().recentCalls.length >= before);
  assert.strictEqual(recent.tool, 'write_file');
  assert.ok(recent.preview.includes('path=docs/plan.md'));
  assert.ok(!recent.preview.includes('private content'));
});

test('tui: dispatch records safe previews for success and failure', async () => {
  const tools = [
    { name: 'write_file', run: async () => 'ok' },
    { name: 'read_file', run: async () => { throw new Error('fixture failure'); } }
  ];
  await callTool(tools, 'write_file', { path: 'docs/plan.md', content: 'do not log this' }, {});
  await assert.rejects(() => callTool(tools, 'read_file', { path: 'docs/plan.md' }, {}), /fixture failure/);
  const recent = getStats().recentCalls.filter(call => ['write_file', 'read_file'].includes(call.tool));
  assert.ok(recent.some(call => call.tool === 'write_file' && call.ok === true && call.preview === 'path=docs/plan.md content=[15 bytes]'));
  assert.ok(recent.some(call => call.tool === 'read_file' && call.ok === false && call.preview === 'path=docs/plan.md'));
  assert.ok(recent.every(call => !String(call.preview || '').includes('do not log this')));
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

test('tui: TuiClient integrates with server API', async () => {
  const TEST_PORT = await getFreePort();
  const testHome = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-tui-home-'));
  const TEST_TOKEN = 'testtuitoken1234567890abcdef123';
  const TEST_ADMIN_SECRET = 'testadminsecret1234567890abcdef123';
  const serverPath = path.join(__dirname, '..', 'server.js');

  const srv = spawn(process.execPath, [serverPath, '--no-tunnel'], {
    env: {
      ...process.env,
      EASY_MCP_PORT: String(TEST_PORT),
      EASY_MCP_TOKEN: TEST_TOKEN,
      EASY_MCP_ADMIN_SECRET: TEST_ADMIN_SECRET,
      EASY_MCP_PROJECT: path.resolve(__dirname, '..'),
      EASY_MCP_TUNNEL: 'none',
      EASY_MCP_ALLOW_UNKNOWN_READINESS: '0',
      ZELLIJ: '',
      ZELLIJ_SESSION_NAME: '',
      ZELLIJ_PANE_ID: '',
      // os.homedir() uses USERPROFILE on Windows and HOME on POSIX.
      // Both must point at the disposable home before the server starts.
      HOME: testHome,
      USERPROFILE: testHome
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });

  // Wait for server to start
  await new Promise((resolve, reject) => {
    srv.stdout.on('data', d => {
      if (d.toString().includes('Easy MCP server on')) resolve();
    });
    srv.on('error', reject);
    setTimeout(() => reject(new Error('Server start timeout')), 5000);
  });

  try {
    const client = new TuiClient({ port: TEST_PORT, adminSecret: TEST_ADMIN_SECRET, token: TEST_TOKEN });

    // 1. Test getDashboard()
    const data = await client.getDashboard();
    assert.strictEqual(data.status, 'online');
    assert.strictEqual(typeof data.toolsCount, 'number');
    // The operator-only setting must be persisted and visible on fresh reads.
    assert.strictEqual(data.allowUnknownReadiness, false);
    for (const enabled of [true, false]) {
      await client.setSettings({ allowUnknownReadiness: enabled });
      assert.strictEqual((await client.getDashboard()).allowUnknownReadiness, enabled);
      assert.strictEqual(JSON.parse(fs.readFileSync(path.join(testHome, '.easy-mcp', 'config.json'), 'utf8')).allowUnknownReadiness, enabled);
    }

    // 2. Test setSettings()
    const updateRes = await client.setSettings({ readOnly: true, disableShell: false });
    assert.strictEqual(updateRes.success, true);
    assert.strictEqual(updateRes.readOnly, true);
    assert.strictEqual(updateRes.disableShell, false);

    const rememberRes = await client.setSettings({ rememberEnabledAgents: true, enabledAgents: [] });
    assert.strictEqual(rememberRes.rememberEnabledAgents, true);
    const remembered = JSON.parse(fs.readFileSync(path.join(testHome, '.easy-mcp', 'config.json'), 'utf8'));
    assert.strictEqual(remembered.rememberEnabledAgents, true);
    const revokeRes = await client.setSettings({ rememberEnabledAgents: false, enabledAgents: [] });
    assert.strictEqual(revokeRes.rememberEnabledAgents, false);
    const revoked = JSON.parse(fs.readFileSync(path.join(testHome, '.easy-mcp', 'config.json'), 'utf8'));
    assert.strictEqual(revoked.rememberEnabledAgents, false);
    assert.deepStrictEqual(revoked.rememberedAgents, []);

    // 3. Test setTunnel()
    const tunnelRes = await client.setTunnel('none');
    assert.strictEqual(tunnelRes.tunnelMode, 'none');

    // 4. Verify updated dashboard reflects settings
    const updatedData = await client.getDashboard();
    assert.strictEqual(updatedData.readOnly, true);
    assert.strictEqual(updatedData.disableShell, false);

    // 5. Switch to a disposable project rather than a host-specific checkout.
    const otherProject = path.join(testHome, 'other-project');
    fs.mkdirSync(otherProject);
    const projectRes = await client.setProject(otherProject);
    assert.strictEqual(projectRes.success, true);
    assert.strictEqual(projectRes.project, otherProject);

    const projectData = await client.getDashboard();
    assert.strictEqual(projectData.project, otherProject);

  } finally {
    srv.kill('SIGKILL');
    fs.rmSync(testHome, { recursive: true, force: true });
  }
});

test('tui: failed refresh retains last verified dashboard and never overlaps polls', async () => {
  const stdin = new EventEmitter();
  stdin.isTTY = false;
  const writes = [];
  const stdout = new EventEmitter();
  stdout.columns = 100;
  stdout.rows = 30;
  stdout.write = value => { writes.push(String(value)); return true; };
  let calls = 0;
  let active = 0;
  let maxActive = 0;
  const client = {
    request: async () => {
      calls++;
      active++;
      maxActive = Math.max(maxActive, active);
      await new Promise(resolve => setTimeout(resolve, calls === 1 ? 2 : 8));
      active--;
      if (calls > 1) throw Object.assign(new Error('fixture timeout'), { code: 'ETIMEDOUT' });
      return { status: 200, data: {
        status: 'online', project: '/verified/project', mcpUrl: 'https://stable.example/mcp/token',
        dashboardUrl: 'http://127.0.0.1:9494/', serverGeneration: 'fixture-1', readOnly: false, disableShell: true, skipJail: false, gitCommitEnabled: false,
        toolsCount: 1, tools: [{ name: 'read_file', description: 'Read files', enabled: true }],
        jobs: [], recentCalls: [], totalCalls: 1, totalErrors: 0, uptimeSec: 1, sseSessions: 0
      } };
    }
  };
  let exited = false;
  const tui = startTui({ client, stdin, stdout, pollIntervalMs: 5, onExit: () => { exited = true; } });
  await new Promise(resolve => setTimeout(resolve, 25));
  assert.strictEqual(maxActive, 1);
  assert.strictEqual(tui.getData().project, '/verified/project');
  assert.ok(writes.some(value => value.includes('/verified/project')));
  assert.ok(!writes.slice(1).some(value => value.includes('(none)')));
  tui.stop();
  assert.strictEqual(exited, true);
});

test('tui: HTTP and schema failures are rejected instead of reported as success', async () => {
  const server = require('node:http').createServer((req, res) => {
    if (req.url === '/slow') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.write('{"partial":');
      setTimeout(() => res.end('true}'), 250);
      return;
    }
    res.writeHead(req.url === '/error' ? 500 : 200, { 'Content-Type': 'application/json' });
    res.end(req.url === '/error' ? JSON.stringify({ error: 'nope' }) : JSON.stringify({ partial: true }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const port = server.address().port;
    const client = new TuiClient({ port });
    await assert.rejects(() => client.request('/error'), error => error.code === 'HTTP_ERROR' && error.status === 500);
    await assert.rejects(() => client.getDashboard(), error => error.code === 'SCHEMA_ERROR');
    await assert.rejects(() => client.request('/slow', 'GET', null, { timeoutMs: 100 }), error => error.code === 'ETIMEDOUT');
  } finally {
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});

test('tui: browser observer client uses the existing local-admin routes', async () => {
  const requests = [];
  const server = require('node:http').createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    requests.push({ method: req.method, path: req.url, body: body ? JSON.parse(body) : null, admin: req.headers['x-easy-mcp-admin'] });
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/api/browser-observer/options') return res.end(JSON.stringify({ enabled: true, server_id: 'pinned', workspace_id: 'workspace-x', project_root: '/verified/project', verified_origin: 'https://verified.example', origin_requires_confirmation: false, tasks: [], subscriptions: [] }));
    if (req.url === '/api/browser-observer/provision') return res.end(JSON.stringify({ success: true, configuration: { schema: 'easy-mcp-browser-connection', version: 1, origin: 'https://verified.example', server_id: 'pinned', workspace_id: 'workspace-x', subscription_id: 'subscription-x' } }));
    if (req.url === '/api/browser-observer/revoke') return res.end(JSON.stringify({ success: true, subscription_id: 'subscription-x', revoked: true }));
    res.writeHead(404); res.end(JSON.stringify({ error: 'not found' }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const client = new TuiClient({ port: server.address().port, adminSecret: 'local-admin-fixture' });
    assert.strictEqual((await client.getBrowserObserverOptions()).server_id, 'pinned');
    assert.strictEqual((await client.provisionBrowserObserver({ server_id: 'pinned', workspace_id: 'workspace-x', project_root: '/verified/project', task_ids: ['423e4567-e89b-42d3-a456-426614174000'] }, 'https://verified.example', true)).success, true);
    assert.strictEqual((await client.revokeBrowserObserver('subscription-x')).revoked, true);
    assert.deepStrictEqual(requests.map(item => item.path), ['/api/browser-observer/options', '/api/browser-observer/provision', '/api/browser-observer/revoke']);
    assert.strictEqual(requests[1].body.origin_confirmed, true);
    assert.strictEqual(requests[2].body.subscription_id, 'subscription-x');
  } finally {
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});

test('tui: browser setup panel selects exact tasks, confirms provisioning, copies, and clears on close', async () => {
  const stdin = new EventEmitter();
  stdin.isTTY = false;
  const writes = [];
  const stdout = new EventEmitter();
  stdout.columns = 100;
  stdout.rows = 32;
  stdout.write = value => { writes.push(String(value)); return true; };
  const calls = [];
  const options = {
    enabled: true,
    server_id: 'pinned',
    workspace_id: 'workspace-x',
    project_root: '/verified/project',
    verified_origin: 'https://verified.example',
    origin_requires_confirmation: false,
    tasks: [{ task_id: '423e4567-e89b-42d3-a456-426614174000', agent_id: 'tab:1/pane:1', state: 'completed' }],
    subscriptions: []
  };
  const client = {
    request: async () => ({ status: 200, data: {
      status: 'online', project: '/verified/project', serverGeneration: 'fixture-1', mcpUrl: 'https://stable.example/mcp', dashboardUrl: 'http://127.0.0.1:9494/',
      readOnly: false, disableShell: true, skipJail: false, gitCommitEnabled: false, toolsCount: 0, tools: [], jobs: [], recentCalls: [], totalCalls: 0, totalErrors: 0, uptimeSec: 1, sseSessions: 0
    } }),
    getBrowserObserverOptions: async () => options,
    provisionBrowserObserver: async (scope, origin, originConfirmed) => { calls.push({ type: 'provision', scope, origin, originConfirmed }); return { success: true, configuration: { schema: 'easy-mcp-browser-connection', version: 1, origin, server_id: scope.server_id, workspace_id: scope.workspace_id, subscription_id: 'subscription-x' } }; },
    revokeBrowserObserver: async () => ({ success: true, revoked: true }),
    getAgentStatuses: async () => ({ agents: [] })
  };
  const tui = startTui({ client, stdin, stdout, pollIntervalMs: 1000, onExit: () => {} });
  await new Promise(resolve => setTimeout(resolve, 20));
  stdin.emit('data', 'e');
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.ok(writes.some(frame => frame.includes('Browser Setup')));
  stdin.emit('data', ' ');
  stdin.emit('data', 'p');
  await new Promise(resolve => setTimeout(resolve, 10));
  stdin.emit('data', 'YES\r');
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.strictEqual(calls.length, 1);
  assert.deepStrictEqual(calls[0].scope.task_ids, ['423e4567-e89b-42d3-a456-426614174000']);
  assert.strictEqual(calls[0].originConfirmed, true);
  assert.ok(writes.some(frame => frame.includes('Generated connection JSON')));
  stdin.emit('data', 'c');
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.ok(writes.some(frame => frame.includes('\u001b]52;c;')));
  stdin.emit('data', 'e');
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.ok(!writes[writes.length - 1].includes('Generated connection JSON'));
  tui.stop();
});

test('tui: browser task selection survives option reordering by UUID, not array index', async () => {
  const stdin = new EventEmitter(); stdin.isTTY = false;
  const writes = []; const stdout = new EventEmitter(); stdout.columns = 100; stdout.rows = 32; stdout.write = value => { writes.push(String(value)); return true; };
  const taskA = { task_id: '423e4567-e89b-42d3-a456-426614174000', agent_id: 'agent-a', state: 'completed' };
  const taskB = { task_id: '523e4567-e89b-42d3-a456-426614174000', agent_id: 'agent-b', state: 'completed' };
  let refreshes = 0;
  const client = {
    request: async () => ({ status: 200, data: { status: 'online', project: '/verified/project', serverGeneration: 'fixture-1', mcpUrl: 'https://stable.example/mcp', dashboardUrl: 'http://127.0.0.1:9494/', readOnly: false, disableShell: true, skipJail: false, gitCommitEnabled: false, toolsCount: 0, tools: [], jobs: [], recentCalls: [], totalCalls: 0, totalErrors: 0, uptimeSec: 1, sseSessions: 0 } }),
    getBrowserObserverOptions: async () => ({ enabled: true, server_id: 'pinned', workspace_id: 'workspace-x', project_root: '/verified/project', verified_origin: 'https://verified.example', tasks: refreshes++ ? [taskB, taskA] : [taskA, taskB], subscriptions: [] }),
    getAgentStatuses: async () => ({ agents: [] })
  };
  const tui = startTui({ client, stdin, stdout, pollIntervalMs: 1000, onExit: () => {} });
  await new Promise(resolve => setTimeout(resolve, 20)); stdin.emit('data', 'e'); await new Promise(resolve => setTimeout(resolve, 20));
  stdin.emit('data', ' '); await new Promise(resolve => setTimeout(resolve, 5)); stdin.emit('data', 'r'); await new Promise(resolve => setTimeout(resolve, 30));
  const latest = stripAnsi(writes[writes.length - 1]);
  assert.ok(latest.indexOf('[x] 423e4567-e89b-42d3-a456-426614174000') >= 0);
  assert.ok(latest.indexOf('[ ] 523e4567-e89b-42d3-a456-426614174000') >= 0);
  tui.stop();
});

test('tui: late browser provisioning cannot restore JSON after panel close', async () => {
  const stdin = new EventEmitter(); stdin.isTTY = false;
  const writes = []; const stdout = new EventEmitter(); stdout.columns = 100; stdout.rows = 32; stdout.write = value => { writes.push(String(value)); return true; };
  let resolveProvision;
  const client = {
    request: async () => ({ status: 200, data: { status: 'online', project: '/verified/project', serverGeneration: 'fixture-1', mcpUrl: 'https://stable.example/mcp', dashboardUrl: 'http://127.0.0.1:9494/', readOnly: false, disableShell: true, skipJail: false, gitCommitEnabled: false, toolsCount: 0, tools: [], jobs: [], recentCalls: [], totalCalls: 0, totalErrors: 0, uptimeSec: 1, sseSessions: 0 } }),
    getBrowserObserverOptions: async () => ({ enabled: true, server_id: 'pinned', workspace_id: 'workspace-x', project_root: '/verified/project', verified_origin: 'https://verified.example', tasks: [{ task_id: '423e4567-e89b-42d3-a456-426614174000', agent_id: 'agent-a', state: 'completed' }], subscriptions: [] }),
    provisionBrowserObserver: async () => new Promise(resolve => { resolveProvision = resolve; }),
    getAgentStatuses: async () => ({ agents: [] })
  };
  const tui = startTui({ client, stdin, stdout, pollIntervalMs: 1000, onExit: () => {} });
  await new Promise(resolve => setTimeout(resolve, 20)); stdin.emit('data', 'e'); await new Promise(resolve => setTimeout(resolve, 20));
  stdin.emit('data', ' '); stdin.emit('data', 'p'); await new Promise(resolve => setTimeout(resolve, 10)); stdin.emit('data', 'YES\r');
  await new Promise(resolve => setTimeout(resolve, 20)); assert.strictEqual(typeof resolveProvision, 'function');
  stdin.emit('data', 'e'); await new Promise(resolve => setTimeout(resolve, 10));
  resolveProvision({ success: true, configuration: { schema: 'easy-mcp-browser-connection', version: 1, subscription_id: 'subscription-late' } });
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.ok(!stripAnsi(writes[writes.length - 1]).includes('Generated connection JSON'));
  tui.stop();
});

test('tui: stale snapshots refuse consequential actions and normal frames avoid full clears', async t => {
  const stdin = new EventEmitter();
  stdin.isTTY = false;
  const writes = [];
  const stdout = new EventEmitter();
  stdout.columns = 100;
  stdout.rows = 30;
  stdout.write = value => { writes.push(String(value)); return true; };
  let dashboardCalls = 0;
  let settingsCalls = 0;
  const snapshot = {
    status: 'online', project: '/verified/project', mcpUrl: 'https://stable.example/mcp/token', dashboardUrl: 'http://127.0.0.1:9494/',
    serverGeneration: 'fixture-1', readOnly: false, disableShell: true, skipJail: false, gitCommitEnabled: false, toolsCount: 1, totalCalls: 0, totalErrors: 0,
    tools: [{ name: 'read_file', description: 'Read files', enabled: true }], recentCalls: [], jobs: [], sseSessions: 0
  };
  const client = {
    request: async () => {
      dashboardCalls++;
      if (dashboardCalls > 1) throw Object.assign(new Error('fixture offline'), { code: 'ETIMEDOUT' });
      return { status: 200, data: snapshot };
    },
    setSettings: async () => { settingsCalls++; return { success: true }; },
    getAgentStatuses: async () => ({ agents: [] })
  };
  const tui = startTui({ client, stdin, stdout, pollIntervalMs: 5, onExit: () => {} });
  t.after(() => tui.stop());
  const waitFor = async (predicate, description) => {
    const deadline = Date.now() + 3000;
    while (!predicate()) {
      if (Date.now() >= deadline) assert.fail(`timed out waiting for ${description}`);
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  };
  await waitFor(() => writes.some(frame => stripAnsi(frame).includes('retaining last known data')), 'observed stale server state');
  stdin.emit('data', 'r');
  await waitFor(() => tui.getStatusMsg().includes('Server is offline'), 'stale mutation refusal');
  assert.strictEqual(settingsCalls, 0);
  const initialFrame = writes.findIndex(frame => frame.includes('\u001b[2J\u001b[H'));
  assert.ok(initialFrame >= 0);
  assert.ok(writes.slice(initialFrame + 1).every(frame => !frame.includes('\u001b[2J')));
  assert.ok(writes.slice(initialFrame + 1).every(frame => !frame.includes('\u001b[J')));
  const beforeResize = writes.length;
  stdout.emit('resize');
  await waitFor(() => writes.slice(beforeResize).some(frame => frame.includes('\u001b[J')), 'resize tail clear');
});

test('tui: agent selection follows stable identity across reorder and refuses removed panes', async () => {
  const stdin = new EventEmitter();
  stdin.isTTY = false;
  const stdout = new EventEmitter();
  stdout.columns = 100;
  stdout.rows = 30;
  stdout.write = () => true;
  let dashboardCalls = 0;
  const settings = [];
  const pane = (agentId, enabled = false) => ({ agentId, label: agentId, title: agentId, enabled });
  const snapshot = panes => ({
    status: 'online', project: '/verified/project', serverGeneration: 'fixture-1', mcpUrl: 'https://stable.example/mcp/token', dashboardUrl: 'http://127.0.0.1:9494/',
    readOnly: false, disableShell: true, skipJail: false, gitCommitEnabled: false, toolsCount: 0, totalCalls: 0, totalErrors: 0, tools: [], recentCalls: [], jobs: [], sseSessions: 0,
    zellij: { available: true, panes, inventory: { state: 'complete', complete: true, ageMs: 0, generation: dashboardCalls } }
  });
  const client = {
    request: async () => {
      dashboardCalls++;
      return { status: 200, data: dashboardCalls === 1 ? snapshot([pane('A'), pane('B')]) : dashboardCalls === 2 ? snapshot([pane('B'), pane('A')]) : snapshot([pane('B')]) };
    },
    getAgentStatuses: async () => ({ agents: [] }),
    setSettings: async body => { settings.push(body); return { success: true }; }
  };
  const tui = startTui({ client, stdin, stdout, pollIntervalMs: 1000, onExit: () => {} });
  await new Promise(resolve => setTimeout(resolve, 20));
  stdin.emit('data', 'a');
  await new Promise(resolve => setTimeout(resolve, 20));
  stdin.emit('data', ' ');
  await new Promise(resolve => setTimeout(resolve, 30));
  stdin.emit('data', ' ');
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepStrictEqual(settings, [{ enabledAgents: ['A'] }]);
  tui.stop();
});

test('tui: aged complete inventory is treated as stale for agent mutations', async () => {
  const stdin = new EventEmitter();
  stdin.isTTY = false;
  const stdout = new EventEmitter();
  stdout.columns = 100;
  stdout.rows = 30;
  stdout.write = () => true;
  let settingsCalls = 0;
  const client = {
    request: async () => ({ status: 200, data: {
      status: 'online', project: '/verified/project', serverGeneration: 'fixture-1', mcpUrl: 'https://stable.example/mcp/token', dashboardUrl: 'http://127.0.0.1:9494/',
      readOnly: false, disableShell: true, skipJail: false, gitCommitEnabled: false, toolsCount: 0, totalCalls: 0, totalErrors: 0, tools: [], recentCalls: [], jobs: [], sseSessions: 0,
      zellij: { available: true, panes: [{ agentId: 'A', label: 'A', enabled: false }], inventory: { state: 'stale', complete: true, ageMs: 5000, generation: 1 } }
    } }),
    getAgentStatuses: async () => ({ agents: [] }),
    setSettings: async () => { settingsCalls++; return { success: true }; }
  };
  const tui = startTui({ client, stdin, stdout, pollIntervalMs: 1000, maxInventoryAgeMs: 1000, onExit: () => {} });
  await new Promise(resolve => setTimeout(resolve, 20));
  stdin.emit('data', 'a');
  await new Promise(resolve => setTimeout(resolve, 20));
  stdin.emit('data', ' ');
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.strictEqual(settingsCalls, 0);
  tui.stop();
});

test('tui: stale model prompt confirmation sends no selection', async () => {
  const stdin = new EventEmitter();
  stdin.isTTY = false;
  const output = [];
  const stdout = new EventEmitter();
  stdout.columns = 120;
  stdout.rows = 36;
  stdout.write = value => { output.push(String(value)); return true; };
  const fingerprint = 'a'.repeat(64);
  let liveFingerprint = fingerprint;
  let actionCalls = 0;
  let agentStatusCalls = 0;
  const snapshot = {
    status: 'online', project: '/repo', serverGeneration: 'model-prompt-tui',
    mcpUrl: 'http://127.0.0.1:9494/mcp/token', dashboardUrl: 'http://127.0.0.1:9494/',
    readOnly: false, disableShell: true, skipJail: false, gitCommitEnabled: false,
    codexModelPromptPolicy: '2', toolsCount: 0, totalCalls: 0, totalErrors: 0,
    tools: [], recentCalls: [], jobs: [], sseSessions: 0,
    zellij: {
      available: true,
      inventory: { state: 'complete', complete: true, ageMs: 0, generation: 1 },
      panes: [{
        agentId: 'tab:1/pane:1', label: 'Codex', title: 'Codex', command: 'codex',
        cwd: '/repo', enabled: true, status: 'interactive_prompt', accepts_input: false
      }]
    }
  };
  const client = {
    request: async () => ({ status: 200, data: snapshot }),
    getAgentStatuses: async () => { agentStatusCalls += 1; return ({ agents: [{
      agent_id: 'tab:1/pane:1', status: 'interactive_prompt',
      codex_model_prompt: {
        state: 'recognized_candidate', model: 'gpt-6-luna', selected_option: 1,
        occurrence_fingerprint: liveFingerprint
      }
    }] }); },
    resolveCodexModelPrompt: async (agentId, occurrence, model, option) => {
      actionCalls += 1;
      assert.equal(agentId, 'tab:1/pane:1');
      assert.equal(occurrence, fingerprint);
      assert.equal(model, 'gpt-6-luna');
      assert.equal(option, '2');
      return { success: true, result: { state: 'accepted' } };
    }
  };
  const tui = startTui({ client, stdin, stdout, pollIntervalMs: 1000, onExit: () => {} });
  try {
    await new Promise(resolve => setTimeout(resolve, 25));
    stdin.emit('data', 'a');
    await new Promise(resolve => setTimeout(resolve, 25));
    stdin.emit('data', 'm');
    await new Promise(resolve => setTimeout(resolve, 250));
    assert.equal(actionCalls, 0);
    assert.ok(agentStatusCalls >= 2, `status reads=${agentStatusCalls}`);
    assert.equal(tui.isInputMode(), true, output.join(''));
    assert.ok(output.join('').includes('Verify Codex UI; type YES to select option 2 for gpt-6-luna'), output.join(''));
    liveFingerprint = 'b'.repeat(64);
    stdin.emit('data', 'YES\r');
    await new Promise(resolve => setTimeout(resolve, 60));
    assert.equal(actionCalls, 0);
  } finally {
    tui.stop();
  }
});

test('tui: stop removes signal listeners and drains the latest backpressured frame', async () => {
  const stdin = new EventEmitter();
  stdin.isTTY = false;
  const stdout = new EventEmitter();
  stdout.columns = 100;
  stdout.rows = 30;
  let writes = 0;
  stdout.write = () => { writes++; return writes > 1; };
  const snapshot = {
    status: 'online', project: '/verified/project', serverGeneration: 'fixture-1', mcpUrl: 'https://stable.example/mcp/token', dashboardUrl: 'http://127.0.0.1:9494/',
    readOnly: false, disableShell: true, skipJail: false, gitCommitEnabled: false, toolsCount: 0, totalCalls: 0, totalErrors: 0, tools: [], recentCalls: [], jobs: [], sseSessions: 0
  };
  const client = { request: async () => ({ status: 200, data: snapshot }) };
  const before = [process.listenerCount('SIGINT'), process.listenerCount('SIGTERM'), process.listenerCount('SIGWINCH')];
  const tui = startTui({ client, stdin, stdout, pollIntervalMs: 1000, onExit: () => {} });
  await new Promise(resolve => setTimeout(resolve, 20));
  tui.render();
  stdout.emit('drain');
  await new Promise(resolve => setImmediate(resolve));
  tui.stop();
  assert.ok(writes >= 2);
  assert.deepStrictEqual([process.listenerCount('SIGINT'), process.listenerCount('SIGTERM'), process.listenerCount('SIGWINCH')], before);
});

test('tui: mutation invalidates and waits for an older in-flight poll before reconciliation', async () => {
  const stdin = new EventEmitter();
  stdin.isTTY = false;
  const stdout = new EventEmitter();
  stdout.columns = 100;
  stdout.rows = 30;
  stdout.write = () => true;
  const make = project => ({
    status: 'online', project, serverGeneration: 'fixture-1', mcpUrl: 'https://stable.example/mcp/token', dashboardUrl: 'http://127.0.0.1:9494/',
      readOnly: false, disableShell: true, skipJail: false, gitCommitEnabled: false, toolsCount: 0, totalCalls: 0, totalErrors: 0, tools: [], recentCalls: [], jobs: [], sseSessions: 0
  });
  let calls = 0;
  let resolveOld;
  const settings = [];
  const client = {
    request: async () => {
      calls++;
      if (calls === 2) return new Promise(resolve => { resolveOld = () => resolve({ status: 200, data: make('/old') }); });
      return { status: 200, data: make(calls >= 3 ? '/new' : '/initial') };
    },
    setSettings: async body => { settings.push(body); return { success: true }; }
  };
  const tui = startTui({ client, stdin, stdout, pollIntervalMs: 1000, onExit: () => {} });
  await new Promise(resolve => setTimeout(resolve, 20));
  const oldPoll = tui.poll();
  await new Promise(resolve => setTimeout(resolve, 10));
  stdin.emit('data', 'r');
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepStrictEqual(settings, []);
  resolveOld();
  await oldPoll;
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.deepStrictEqual(settings, [{ readOnly: true }]);
  assert.strictEqual(tui.getData().project, '/new');
  tui.stop();
});

test('tui: unknown-readiness fallback displays verified state and toggles only on operator input', async t => {
  const stdin = new EventEmitter();
  stdin.isTTY = false;
  const stdout = new EventEmitter();
  stdout.columns = 120;
  stdout.rows = 40;
  stdout.write = () => true;
  const base = {
    status: 'online', project: '/verified/project', serverGeneration: 'fixture-1',
    mcpUrl: 'https://stable.example/mcp', dashboardUrl: 'http://127.0.0.1:9494/',
    readOnly: false, disableShell: true, skipJail: false, gitCommitEnabled: false,
    toolsCount: 0, tools: [], recentCalls: [], jobs: [], totalCalls: 0, totalErrors: 0
  };
  let policy = false;
  let unavailable = false;
  let offline = false;
  let applyUpdate = true;
  const settings = [];
  const client = {
    request: async () => {
      if (offline) throw Object.assign(new Error('offline fixture'), { code: 'ETIMEDOUT' });
      return { status: 200, data: { ...base, ...(unavailable ? {} : { allowUnknownReadiness: policy }) } };
    },
    setSettings: async body => {
      settings.push(body);
      if (applyUpdate) policy = body.allowUnknownReadiness;
      return { success: true };
    }
  };
  const tui = startTui({ client, stdin, stdout, pollIntervalMs: 10000, onExit: () => {} });
  t.after(() => tui.stop());
  const waitFor = async (predicate, label) => {
    const deadline = Date.now() + 3000;
    while (!predicate()) {
      if (Date.now() >= deadline) assert.fail(`timed out: ${label}`);
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  };
  const key = async char => {
    stdin.emit('data', char);
    await waitFor(() => !tui.isInputProcessing(), 'input settled');
  };
  await waitFor(() => tui.getData()?.allowUnknownReadiness === false, 'initial verified policy');
  assert.match(stripAnsi(renderTuiView(tui.getData(), 120, 40)), /\[ \] Unknown-readiness fallback \(u\)/);
  assert.deepStrictEqual(settings, []);
  await key('u');
  assert.strictEqual(tui.getData().allowUnknownReadiness, true);
  assert.match(stripAnsi(renderTuiView(tui.getData(), 120, 40)), /\[x\] Unknown-readiness fallback \(u\)/);
  assert.match(tui.getStatusMsg(), /enabled.*per-call opt-in/);
  await key('U');
  assert.strictEqual(tui.getData().allowUnknownReadiness, false);
  assert.deepStrictEqual(settings, [{ allowUnknownReadiness: true }, { allowUnknownReadiness: false }]);
  // Help owns the key as page-up, not a settings mutation.
  await key('?');
  assert.strictEqual(tui.isHelpMode(), true);
  await key('u');
  assert.strictEqual(settings.length, 2);
  await key('?');
  // Acknowledgment without a matching fresh read is not success.
  applyUpdate = false;
  await key('u');
  assert.match(tui.getStatusMsg(), /not verified/);
  assert.strictEqual(tui.getData().allowUnknownReadiness, false);
  // Older servers omit the policy: no optimistic enablement.
  unavailable = true;
  await tui.poll();
  assert.match(stripAnsi(renderTuiView(tui.getData(), 120, 40)), /\[\?\] Unknown-readiness fallback/);
  await key('u');
  assert.strictEqual(settings.length, 3);
  assert.match(tui.getStatusMsg(), /policy unavailable/);
  // Retained snapshots cannot authorize the operation when the server is offline.
  unavailable = false;
  await tui.poll();
  offline = true;
  await tui.poll();
  await key('u');
  assert.strictEqual(settings.length, 3);
  assert.match(tui.getStatusMsg(), /fresh verified server snapshot/);
});
