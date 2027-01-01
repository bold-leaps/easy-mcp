'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const net = require('node:net');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { startTui, TuiClient } = require('../lib/tui');
const harness = require('./disposable-agent-harness');

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

test('R16-A1: nonempty multiagent server + TUI keyboard x/b guarded atomic settings, targeted rebind, stale refusal, and teardown', async () => {
  const settingsRequests = [];
  let inventoryState = 'complete';
  let staleRevision = false;
  let enabledAgents = ['tab:1/pane:1'];
  let rememberEnabledAgents = true;
  let revision = 7;

  const server = http.createServer((req, res) => {
    if (req.url === '/api/dashboard' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        project: 'easy-mcp',
        projectPath: '/tmp/easy-mcp',
        status: 'online',
        serverGeneration: 'gen-r16',
        mcpUrl: 'http://127.0.0.1:0/mcp',
        dashboardUrl: 'http://127.0.0.1:0/',
        readOnly: false,
        disableShell: true,
        skipJail: false,
        tunnelMode: 'none',
        gitCommitEnabled: false,
        uptime: 1,
        toolsCount: 0,
        totalCalls: 0,
        totalErrors: 0,
        stats: { totalCalls: 0, errors: 0, avgMs: 0 },
        tools: [],
        jobs: [],
        recentCalls: [],
        rememberEnabledAgents,
        enablementRestore: {
          installation_id: 'inst-1',
          workspace_id: 'ws-1',
          revision,
          desired_agent_ids: ['tab:1/pane:1', 'tab:1/pane:2', 'tab:1/pane:3'],
          authorized_agent_ids: enabledAgents,
          restored_agent_ids: enabledAgents,
          requires_rebind_agent_ids: ['tab:1/pane:2']
        },
        zellij: {
          available: true,
          inventory: { state: inventoryState, observedAt: Date.now() },
          panes: [
            { agentId: 'tab:1/pane:1', label: 'Agy', enabled: enabledAgents.includes('tab:1/pane:1'), status: 'working' },
            { agentId: 'tab:1/pane:2', label: 'Alice', enabled: enabledAgents.includes('tab:1/pane:2'), status: 'idle' }
          ]
        }
      }));
      return;
    }
    if (req.url === '/api/settings' && req.method === 'POST') {
      let body = '';
      req.on('data', chunk => { body += chunk; });
      req.on('end', () => {
        const parsed = JSON.parse(body || '{}');
        settingsRequests.push(parsed);
        if (staleRevision) {
          res.writeHead(409, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'stale_revision' }));
          return;
        }
        if (Array.isArray(parsed.enabledAgents)) enabledAgents = parsed.enabledAgents;
        if (typeof parsed.rememberEnabledAgents === 'boolean') rememberEnabledAgents = parsed.rememberEnabledAgents;
        revision += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, revision, enabledAgents }));
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  const stdin = new PassThrough();
  stdin.isTTY = true;
  stdin.setRawMode = () => {};
  const stdout = new EventEmitter();
  stdout.isTTY = true;
  stdout.columns = 100;
  stdout.rows = 30;
  stdout.write = () => true;

  let exited = false;
  const tui = startTui({ port, adminSecret: 'test-secret', stdin, stdout, pollIntervalMs: 40, onExit: () => { exited = true; } });
  const waitFor = async (label, pred, timeoutMs = 2000) => {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      if (await pred()) return;
      await new Promise(r => setTimeout(r, 20));
    }
    throw new Error(`Timed out waiting for ${label}`);
  };

  try {
    await waitFor('initial nonempty panes', () => (tui.getData()?.zellij?.panes?.length || 0) === 2);

    // Open Zellij Agents panel (a) and move selection to tab:1/pane:2 (j)
    stdin.write('a');
    await new Promise(r => setTimeout(r, 30));
    stdin.write('j');
    await new Promise(r => setTimeout(r, 30));

    // Stale/incomplete inventory must refuse b without mutating
    inventoryState = 'stale';
    await waitFor('stale inventory observed', () => tui.getData()?.zellij?.inventory?.state === 'stale');
    stdin.write('b');
    await new Promise(r => setTimeout(r, 60));
    assert.equal(settingsRequests.length, 0, 'stale inventory must not send settings mutation');

    // Restore complete inventory and send targeted rebind (b) on tab:1/pane:2
    inventoryState = 'complete';
    await waitFor('complete inventory observed', () => tui.getData()?.zellij?.inventory?.state === 'complete');
    stdin.write('b');
    await waitFor('targeted rebind request', () => settingsRequests.length === 1);
    assert.deepEqual(settingsRequests[0], {
      enabledAgents: ['tab:1/pane:1', 'tab:1/pane:2'],
      rememberedInstallationId: 'inst-1',
      rememberedWorkspaceId: 'ws-1',
      rememberedRevision: 7
    });
    assert.equal(settingsRequests[0].forgetRememberedAgents, undefined, 'rebind must not trigger global forget');

    // Stale revision (409) must not mutate
    staleRevision = true;
    stdin.write('x');
    await waitFor('stale x request attempted', () => settingsRequests.length === 2);
    assert.deepEqual(enabledAgents, ['tab:1/pane:1', 'tab:1/pane:2']);

    // Refresh after 409, then atomic disable-all (x)
    staleRevision = false;
    await new Promise(r => setTimeout(r, 120));
    stdin.write('x');
    await waitFor('atomic disable-all request', () => settingsRequests.length === 3);
    assert.deepEqual(settingsRequests[2], {
      enabledAgents: [],
      rememberEnabledAgents: false,
      forgetRememberedAgents: true,
      rememberedInstallationId: 'inst-1',
      rememberedWorkspaceId: 'ws-1',
      rememberedRevision: 8
    });
    assert.equal(exited, false);
  } finally {
    tui.stop();
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});

test('R16-A1: real production server.js with disposable nonempty zellij inventory and TUI keyboard b/x', async () => {
  const TEST_PORT = await getFreePort();
  const testHome = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-r16-a1-'));
  const binDir = path.join(testHome, 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  const panesFile = path.join(testHome, 'panes.json');
  const modeFile = path.join(testHome, 'mode.txt');
  const project = path.join(testHome, 'project');
  fs.mkdirSync(project);
  const session = `r16-a1-${process.pid}-${Date.now()}`;
  const agent1 = harness.spawnAgentProcess({ binDir, name: 'codex', cwd: project, paneId: 1, session });
  const agent2 = harness.spawnAgentProcess({ binDir, name: 'codex', cwd: project, paneId: 2, session });
  harness.writePanes(panesFile, [
    harness.paneEntry({ id: 1, title: 'Agy', command: `node ${agent1.file}`, cwd: project }),
    harness.paneEntry({ id: 2, title: 'Alice', command: `node ${agent2.file}`, cwd: project })
  ]);
  harness.setTransportMode(modeFile, 'complete');
  const zellijBin = harness.writeZellijShim({ binDir, panesFile, modeFile });

  const TEST_ADMIN_SECRET = 'testadminsecret1234567890abcdef123';
  const serverPath = path.join(__dirname, '..', 'server.js');
  const srv = spawn(process.execPath, [serverPath, '--no-tunnel'], {
    env: harness.serverEnvironment({
      home: testHome,
      port: TEST_PORT,
      project,
      session,
      zellijBin,
      admin: TEST_ADMIN_SECRET
    }),
    stdio: ['ignore', 'pipe', 'pipe']
  });

  const client = new TuiClient({ port: TEST_PORT, adminSecret: TEST_ADMIN_SECRET });
  const stdin = new PassThrough();
  stdin.isTTY = true;
  stdin.setRawMode = () => {};
  const stdout = new EventEmitter();
  stdout.isTTY = true;
  stdout.columns = 100;
  stdout.rows = 30;
  stdout.write = () => true;

  let exited = false;
  let tui = null;
  const waitFor = async (label, pred, timeoutMs = 4000) => {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      if (await pred()) return;
      await new Promise(r => setTimeout(r, 30));
    }
    throw new Error(`Timed out waiting for ${label}`);
  };

  try {
    await new Promise((resolve, reject) => {
      srv.stdout.on('data', d => {
        if (d.toString().includes('Easy MCP server on')) resolve();
      });
      srv.on('error', reject);
      setTimeout(() => reject(new Error('Server start timeout')), 5000);
    });

    tui = startTui({ port: TEST_PORT, adminSecret: TEST_ADMIN_SECRET, stdin, stdout, pollIntervalMs: 50, onExit: () => { exited = true; } });
    await waitFor('nonempty zellij inventory in TUI', () => (tui.getData()?.zellij?.panes?.length || 0) >= 2 && tui.getData()?.zellij?.inventory?.state === 'complete');
    const panes = tui.getData().zellij.panes;
    const firstId = panes[0].agentId;
    const secondId = panes[1].agentId;

    // Seed an unrelated remembered grant on firstId through real settings
    await client.setSettings({ rememberEnabledAgents: true, enabledAgents: [firstId] });
    await waitFor('firstId seeded in TUI', () => tui.getData()?.zellij?.panes?.find(p => p.agentId === firstId)?.enabled === true);

    // Open Zellij Agents (a), move to secondId (j), and targeted rebind (b) on secondId; firstId durable grant must survive
    stdin.write('a');
    await new Promise(r => setTimeout(r, 40));
    stdin.write('j');
    await new Promise(r => setTimeout(r, 40));
    stdin.write('b');
    await waitFor('secondId enabled on real server', async () => {
      const dash = await client.getDashboard();
      return dash.zellij?.panes?.some(p => p.agentId === secondId && p.enabled === true);
    });
    const cfgAfterRebind = harness.readConfig(testHome);
    const wsRecord = cfgAfterRebind.rememberedAgentWorkspaces?.[fs.realpathSync(project)];
    assert.ok(wsRecord?.grants?.some(g => g.agent_id === firstId), 'unrelated durable grant on firstId preserved');

    // Atomic disable-all (x) revokes remembered + session authority
    stdin.write('x');
    await waitFor('all panes disabled and remembered revoked', async () => {
      const dash = await client.getDashboard();
      return dash.rememberEnabledAgents === false && dash.zellij?.panes?.every(p => p.enabled === false);
    });
    const cfgAfterDisableAll = harness.readConfig(testHome);
    const wsAfterDisableAll = cfgAfterDisableAll.rememberedAgentWorkspaces?.[fs.realpathSync(project)];
    assert.equal(wsAfterDisableAll?.grants?.length || 0, 0, 'durable grants revoked on disable-all');
    assert.equal(exited, false);
  } finally {
    if (tui) tui.stop();
    http.globalAgent.destroy();
    // spawnAgentProcess returns { file, child }, not a ChildProcess.
    // Await every exact fixture process before removing its private root.
    await harness.stopServer(srv);
    await Promise.all([harness.stopServer(agent1.child), harness.stopServer(agent2.child)]);
    assert.equal(harness.processAlive(agent1.child.pid), false);
    assert.equal(harness.processAlive(agent2.child.pid), false);
    fs.rmSync(testHome, { recursive: true, force: true });
  }
});

test.after(() => {
  process.exitCode = process.exitCode || 0;
  setImmediate(() => process.exit(process.exitCode));
});
