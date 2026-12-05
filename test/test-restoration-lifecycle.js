'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { freePort, startServer, stopServer, processAlive, isolatedServerEnvironment } = require('./disposable-agent-harness');

function request(port, route, method, body, admin) {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, path: route, method, headers: { 'X-Easy-Mcp-Admin': admin, ...(body ? { 'Content-Type': 'application/json' } : {}) } }, res => { let text = ''; res.on('data', chunk => { text += chunk; }); res.on('end', () => resolve(JSON.parse(text))); });
    req.on('error', reject); if (body) req.end(JSON.stringify(body)); else req.end();
  });
}

test('disposable server startup and A-to-B-to-A workspace switching preserve revocation and stable generations', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-restoration-home-'));
  const projectA = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-restoration-a-'));
  const projectB = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-restoration-b-'));
  const rootA = fs.realpathSync(projectA); const rootB = fs.realpathSync(projectB);
  const configDir = path.join(home, '.easy-mcp'); fs.mkdirSync(configDir, { recursive: true });
  fs.writeFileSync(path.join(configDir, 'config.json'), JSON.stringify({ rememberedAgentWorkspaces: { [rootA]: { version: 2, policy: 'on', revoked: true, revision: 4, grants: [{ agent_id: 'tab:1/pane:1' }] } }, rememberEnabledAgents: true }));
  const port = await freePort(); const admin = 'fixture-restoration-admin';
  const env = { ...isolatedServerEnvironment(), HOME: home, EASY_MCP_HOME: home, EASY_MCP_PORT: String(port), EASY_MCP_PROJECT: rootA, EASY_MCP_TOKEN: 'fixture-token', EASY_MCP_ADMIN_SECRET: admin, EASY_MCP_TUNNEL: 'none', EASY_MCP_AGENT_STORAGE_DIR: path.join(home, 'agent-storage'), EASY_MCP_LOG_DIR: path.join(home, 'logs') };
  let child = null;
  try {
    // Deterministic startup: the harness resolves only on the real ready
    // line and rejects immediately (with stderr) on early exits such as a
    // bound port, instead of a blind 5-second timeout on a random port.
    child = await startServer(env);
    const first = await request(port, '/api/settings', 'GET', null, admin);
    assert.equal(first.rememberEnabledAgents, false);
    assert.deepEqual(first.enabledAgents, []);
    assert.equal(first.enablementRestore.skipped, 'remembered_enablement_revoked');
    const generationA = first.enablementRestore.workspace_id;
    assert.equal((await request(port, '/api/set-project', 'POST', { path: rootB }, admin)).success, true);
    const second = await request(port, '/api/settings', 'GET', null, admin);
    assert.deepEqual(second.enabledAgents, []);
    assert.equal((await request(port, '/api/set-project', 'POST', { path: rootA }, admin)).success, true);
    const third = await request(port, '/api/settings', 'GET', null, admin);
    assert.equal(third.rememberEnabledAgents, false);
    assert.deepEqual(third.enabledAgents, []);
    assert.equal(third.enablementRestore.workspace_id, generationA);
  } finally {
    // Teardown must await the real process exit before removing roots:
    // the previous fire-and-forget kill raced shutdown writes and left
    // orphaned /tmp/easy-mcp-restoration-home-* directories behind.
    await stopServer(child);
    fs.rmSync(home, { recursive: true, force: true }); fs.rmSync(projectA, { recursive: true, force: true }); fs.rmSync(projectB, { recursive: true, force: true });
  }
  assert.equal(processAlive(child.pid), false, 'the disposable server must be reaped before teardown returned');
  assert.equal(fs.existsSync(home), false, 'awaited shutdown must leave no recreated storage home');
});
