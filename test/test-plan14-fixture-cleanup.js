'use strict';

// Fixture-cleanup regression: the harness must never leave a disposable
// server process alive after stopServer resolves. Historic orphans on this
// host (multi-hour list-panes shims and recreated /tmp roots) came from a
// stopServer that resolved after its grace window without escalating, so a
// server ignoring SIGTERM outlived the test and its removed roots.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const h = require('./disposable-agent-harness');

function processAlive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

test('stopServer reaps a child that ignores SIGTERM', async () => {
  const child = spawn(process.execPath, ['-e', 'process.on("SIGTERM",()=>{});setInterval(()=>{},1000)'], { stdio: 'ignore' });
  const pid = child.pid;
  await new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
  assert.ok(processAlive(pid));
  await h.stopServer(child);
  assert.equal(processAlive(pid), false, 'stopServer must escalate to SIGKILL instead of resolving with the child alive');
  assert.ok(child.exitCode != null || child.signalCode != null, 'the child must be reaped before stopServer resolves');
});

test('stopServer resolves immediately for an already-exited child', async () => {
  const child = spawn(process.execPath, ['-e', 'process.exit(0)']);
  await new Promise(resolve => child.once('exit', resolve));
  await h.stopServer(child);
  assert.equal(child.exitCode, 0);
});

test('responsiveness shims self-limit: no unbounded fixture may be spawned by the current lane', () => {
  const lane = fs.readFileSync(path.join(__dirname, 'test-zellij-reconciliation-responsiveness.js'), 'utf8');
  const stallShims = lane.match(/process\.on\("SIGTERM",\(\)=>\{\}\);setTimeout\(\(\)=>process\.exit\(0\),4500\)/g) || [];
  assert.equal(stallShims.length, 2, 'both stalled-shim definitions carry a hard 4.5s self-exit deadline');
  const unbounded = lane.split('\n').filter(line => line.includes('process.on("SIGTERM"') && !line.includes('process.exit(0)'));
  assert.deepEqual(unbounded, [], 'no SIGTERM-ignoring shim may lack a self-exit deadline');
});


test('disposable server environment cannot inherit live tunnel, credentials or managed generation', () => {
  const env = h.isolatedServerEnvironment({ PATH: '/fixture/bin', HOME: '/operator',
    EASY_MCP_KEEP_TUNNEL: '1', EASY_MCP_TUNNEL_ID: 'live-id',
    EASY_MCP_PUBLIC_URL: 'https://live.invalid', EASY_MCP_TOKEN: 'live-token',
    EASY_MCP_MANAGED_GENERATION: 'live-generation', EASY_MCP_AGENT_STORAGE_DIR: '/operator/state',
    ZELLIJ_SESSION_NAME: 'live-session' });
  assert.deepEqual(env, { PATH: '/fixture/bin', EASY_MCP_TUNNEL: 'none',
    EASY_MCP_KEEP_TUNNEL: '0', EASY_MCP_TUNNEL_ID: '', EASY_MCP_PUBLIC_URL: '' });
});
