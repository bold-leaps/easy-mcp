'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

test('workspace generations are stable per installation and distinguish workspaces', () => {
  const config = require('../lib/config');
  assert.equal(config.stableWorkspaceGeneration('/workspace/a'), config.stableWorkspaceGeneration('/workspace/a'));
  assert.notEqual(config.stableWorkspaceGeneration('/workspace/a'), config.stableWorkspaceGeneration('/workspace/b'));
});

test('remembered workspace writes use an atomic revision check across processes', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-config-home-'));
  const script = `const { saveWorkspaceRecord } = require(${JSON.stringify(path.join(__dirname, '..', 'lib', 'config.js'))}); const result = saveWorkspaceRecord('/workspace/a', 0, { version: 2, policy: 'on', grants: [], revoked: false, revision: 1 }); process.stdout.write(JSON.stringify(result));`;
  const run = () => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', script], { env: { ...process.env, HOME: home, EASY_MCP_AGENT_STORAGE_DIR: path.join(home, 'agent-storage'), EASY_MCP_PROJECT: '/workspace/a', EASY_MCP_TUNNEL: 'none' } });
    let output = ''; child.stdout.on('data', chunk => { output += chunk; }); child.on('error', reject); child.on('close', code => code === 0 ? resolve(JSON.parse(output)) : reject(new Error(`child exited ${code}`)));
  });
  const results = await Promise.all([run(), run()]);
  assert.equal(results.filter(item => item.ok).length, 1);
  assert.equal(results.filter(item => item.error === 'REMEMBERED_AGENT_REVISION_CONFLICT').length, 1);
  const saved = JSON.parse(fs.readFileSync(path.join(home, '.easy-mcp', 'config.json'), 'utf8'));
  assert.equal(saved.rememberedAgentWorkspaces['/workspace/a'].revision, 1);
  fs.rmSync(home, { recursive: true, force: true });
});
