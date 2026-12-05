'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');
// Collision-free port allocation: the previous fixed random ranges flaked
// when concurrent lanes (or the full suite in another worktree) bound the
// same port. These tests keep their own server lifecycle; only ports change.
const { freePort } = require('./disposable-agent-harness');

function request(port, route, method, body, admin) {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, path: route, method, headers: { 'X-Easy-Mcp-Admin': admin, ...(body ? { 'Content-Type': 'application/json' } : {}) } }, res => {
      let text = '';
      res.on('data', chunk => { text += chunk; });
      res.on('end', () => resolve(JSON.parse(text)));
    });
    req.on('error', reject);
    if (body) req.end(JSON.stringify(body)); else req.end();
  });
}

function waitForStart(child, port) {
  return new Promise((resolve, reject) => {
    let output = '';
    const timer = setTimeout(() => reject(new Error(`server start timeout: ${output}`)), 5000);
    child.stdout.on('data', data => {
      output += String(data);
      if (output.includes(`Easy MCP server on http://127.0.0.1:${port}`)) { clearTimeout(timer); resolve(); }
    });
    child.once('error', reject);
  });
}

async function stop(child) {
  if (!child || child.exitCode != null) return;
  child.kill('SIGTERM');
  await new Promise(resolve => { const timer = setTimeout(resolve, 3000); child.once('exit', () => { clearTimeout(timer); resolve(); }); });
}

function fakeZellij(bin, modeFile) {
  const file = path.join(bin, 'zellij');
  fs.writeFileSync(file, `#!/bin/sh
if [ "$1" = "--version" ]; then echo 'zellij 0.40.1'; exit 0; fi
if [ -f "${modeFile}" ] && [ "$(cat "${modeFile}")" = "incomplete" ]; then echo 'not-json'; exit 0; fi
echo '[{"id":0,"tab_id":0,"tab_name":"Fixture","title":"codex","pane_command":"codex","pane_cwd":"${process.cwd()}","pane_pid":1}]'
`);
  fs.chmodSync(file, 0o755);
}

function envFor(home, port, admin, bin, project, modeFile) {
  return { ...process.env, HOME: home, EASY_MCP_HOME: home, EASY_MCP_PORT: String(port), EASY_MCP_PROJECT: project, EASY_MCP_TOKEN: 'fixture-token', EASY_MCP_ADMIN_SECRET: admin, EASY_MCP_TUNNEL: 'none', EASY_MCP_AGENT_STORAGE_DIR: path.join(home, 'agent-storage'), ZELLIJ: '1', ZELLIJ_SESSION_NAME: 'fixture-effective-auth', EASY_MCP_ZELLIJ_SESSION: 'fixture-effective-auth', PATH: `${bin}:${process.env.PATH}`, FAKE_ZELLIJ_MODE_FILE: modeFile };
}

test('disposable server preserves ephemeral grants and does not adopt external remembered policy', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-effective-auth-home-'));
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-effective-auth-project-'));
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-effective-auth-bin-'));
  const modeFile = path.join(home, 'zellij-mode');
  fs.writeFileSync(modeFile, 'complete');
  fakeZellij(bin, modeFile);
  const admin = 'fixture-effective-auth-admin';
  const port = await freePort();
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js'), '--no-tunnel'], { env: envFor(home, port, admin, bin, project, modeFile), stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    await waitForStart(child, port);
    const agent = 'tab:0/pane:0';
    const manual = await request(port, '/api/settings', 'POST', { enabledAgents: [agent], rememberEnabledAgents: false }, admin);
    assert.deepEqual(manual.enabledAgents, [agent]);
    await new Promise(resolve => setTimeout(resolve, 5200));
    assert.deepEqual((await request(port, '/api/settings', 'GET', null, admin)).enabledAgents, [agent], 'timer must not erase a memory-only manual grant');

    const configFile = path.join(home, '.easy-mcp', 'config.json');
    const config = JSON.parse(fs.readFileSync(configFile, 'utf8'));
    const workspace = fs.realpathSync(project);
    config.rememberedAgentWorkspaces = { [workspace]: { version: 2, policy: 'on', revoked: false, revision: 99, grants: [] } };
    fs.writeFileSync(configFile, JSON.stringify(config));
    await new Promise(resolve => setTimeout(resolve, 5200));
    const external = await request(port, '/api/settings', 'GET', null, admin);
    assert.deepEqual(external.enabledAgents, [agent], 'external remembered preference must not implicitly opt this process in');

    const optedIn = await request(port, '/api/settings', 'POST', { enabledAgents: [agent], rememberEnabledAgents: true }, admin);
    assert.deepEqual(optedIn.enabledAgents, [agent]);
    assert.ok(optedIn.sessionOnlyAgents.includes(agent) || optedIn.enablementRestore.restored === 1, 'manual selection must be represented as session-only or an exact durable grant');
    await new Promise(resolve => setTimeout(resolve, 15500));
    const afterTicks = await request(port, '/api/settings', 'GET', null, admin);
    assert.deepEqual(afterTicks.enabledAgents, [agent], 'Remember ON must not erase a current-session selection across reconciliation ticks');
    assert.ok(afterTicks.sessionOnlyAgents.includes(agent) || afterTicks.enablementRestore.restored === 1, 'reconciliation must retain honest session or exact durable authorization');
    const revokedConfig = JSON.parse(fs.readFileSync(configFile, 'utf8'));
    revokedConfig.rememberedAgentWorkspaces[workspace] = { ...revokedConfig.rememberedAgentWorkspaces[workspace], policy: 'off', revoked: true, revision: 101, grants: [] };
    fs.writeFileSync(configFile, JSON.stringify(revokedConfig));
    await new Promise(resolve => setTimeout(resolve, 5200));
    assert.deepEqual((await request(port, '/api/settings', 'GET', null, admin)).enabledAgents, [], 'external revocation must remove remembered authorization');
  } finally {
    await stop(child);
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(project, { recursive: true, force: true });
    fs.rmSync(bin, { recursive: true, force: true });
  }
});

test('remembered authorization fails closed on an incomplete inventory while preserving no stale grant', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-effective-auth-restore-'));
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-effective-auth-restore-project-'));
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-effective-auth-restore-bin-'));
  const modeFile = path.join(home, 'zellij-mode');
  fs.writeFileSync(modeFile, 'complete');
  fakeZellij(bin, modeFile);
  const admin = 'fixture-effective-auth-restore-admin';
  const portA = await freePort();
  const childA = spawn(process.execPath, [path.join(__dirname, '..', 'server.js'), '--no-tunnel'], { env: envFor(home, portA, admin, bin, project, modeFile), stdio: ['ignore', 'pipe', 'pipe'] });
  let childB;
  try {
    await waitForStart(childA, portA);
    const agent = 'tab:0/pane:0';
    assert.deepEqual((await request(portA, '/api/settings', 'POST', { enabledAgents: [agent], rememberEnabledAgents: true }, admin)).enabledAgents, [agent]);
    await stop(childA);
    fs.writeFileSync(modeFile, 'incomplete');
    const portB = await freePort();
    childB = spawn(process.execPath, [path.join(__dirname, '..', 'server.js'), '--no-tunnel'], { env: envFor(home, portB, admin, bin, project, modeFile), stdio: ['ignore', 'pipe', 'pipe'] });
    await waitForStart(childB, portB);
    const settings = await request(portB, '/api/settings', 'GET', null, admin);
    assert.deepEqual(settings.enabledAgents, []);
    assert.equal(settings.enablementRestore.details[0].state, 'observation_pending');
  } finally {
    await stop(childA); await stop(childB);
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(project, { recursive: true, force: true });
    fs.rmSync(bin, { recursive: true, force: true });
  }
});

test('disposable server startup with unavailable Zellij does not retain remembered authorization', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-effective-auth-unavailable-home-'));
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-effective-auth-unavailable-project-'));
  const workspace = fs.realpathSync(project);
  const configDir = path.join(home, '.easy-mcp'); fs.mkdirSync(configDir, { recursive: true });
  fs.writeFileSync(path.join(configDir, 'config.json'), JSON.stringify({ rememberedAgentWorkspaces: { [workspace]: { version: 2, policy: 'on', revoked: false, revision: 1, grants: [{ agent_id: 'tab:0/pane:0' }] } }, rememberEnabledAgents: true }));
  const admin = 'fixture-effective-auth-unavailable-admin';
  const port = await freePort();
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js'), '--no-tunnel'], { env: { ...process.env, HOME: home, EASY_MCP_HOME: home, EASY_MCP_PORT: String(port), EASY_MCP_PROJECT: project, EASY_MCP_TOKEN: 'fixture-token', EASY_MCP_ADMIN_SECRET: admin, EASY_MCP_TUNNEL: 'none', EASY_MCP_AGENT_STORAGE_DIR: path.join(home, 'agent-storage'), ZELLIJ: '' }, stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    await waitForStart(child, port);
    const settings = await request(port, '/api/settings', 'GET', null, admin);
    assert.deepEqual(settings.enabledAgents, []);
    // No Zellij transport means no current observation, not a complete
    // inventory in which some grants failed identity reconciliation.
    const restore = settings.enablementRestore;
    assert.equal(restore.skipped, 'zellij_unavailable');
    assert.equal(restore.restored, 0);
    assert.deepEqual(restore.authorized_agent_ids, []);
    assert.deepEqual(restore.restored_agent_ids, []);
    assert.equal(restore.observed_at, null);
    assert.deepEqual(restore.present, {
      agent_ids: null, unsupported_agent_ids: null, observed_at: null,
      complete: false, reason: 'zellij_unavailable'
    });
    assert.ok(restore.desired_agent_ids.includes('tab:0/pane:0'),
      'transport unavailability must preserve the remembered preference');
  } finally {
    await stop(child);
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(project, { recursive: true, force: true });
  }
});
