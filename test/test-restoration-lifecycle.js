'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');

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
  const port = 21000 + Math.floor(Math.random() * 500); const admin = 'fixture-restoration-admin';
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js'), '--no-tunnel'], { env: { ...process.env, HOME: home, EASY_MCP_HOME: home, EASY_MCP_PORT: String(port), EASY_MCP_PROJECT: rootA, EASY_MCP_TOKEN: 'fixture-token', EASY_MCP_ADMIN_SECRET: admin, EASY_MCP_TUNNEL: 'none', EASY_MCP_AGENT_STORAGE_DIR: path.join(home, 'agent-storage') }, stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    await new Promise((resolve, reject) => { const timer = setTimeout(() => reject(new Error('server start timeout')), 5000); child.stdout.on('data', data => { if (String(data).includes('Easy MCP server on')) { clearTimeout(timer); resolve(); } }); child.on('error', reject); });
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
    child.kill('SIGTERM'); fs.rmSync(home, { recursive: true, force: true }); fs.rmSync(projectA, { recursive: true, force: true }); fs.rmSync(projectB, { recursive: true, force: true });
  }
});
