'use strict';

// Opt-in because this test creates and destroys a disposable upstream Zellij
// session. It never targets the caller's live session.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { probe, commandArgs } = require('../lib/zellij-capabilities');

const enabled = process.env.PLAN14_RUN_REAL_ZELLIJ === '1';
const binary = process.env.EASY_MCP_ZELLIJ_BIN || '/usr/local/bin/zellij';

function run(args, env) {
  return spawnSync(binary, args, { env, encoding: 'utf8', timeout: 10000 });
}

function waitFor(file, timeoutMs = 5000) {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const poll = () => {
      if (fs.existsSync(file)) return resolve(JSON.parse(fs.readFileSync(file, 'utf8')));
      if (Date.now() - started > timeoutMs) return reject(new Error(`timed out waiting for ${file}`));
      setTimeout(poll, 25);
    };
    poll();
  });
}

test('real upstream Zellij delivers inert Unicode paste and Enter to the selected pane', {
  skip: !enabled || !fs.existsSync(binary)
}, async () => {
  const capabilities = probe(binary);
  assert.equal(capabilities.available, true, JSON.stringify(capabilities));
  assert.equal(capabilities.capabilities.targeted_paste, true, JSON.stringify(capabilities));
  assert.equal(capabilities.capabilities.targeted_enter, true, JSON.stringify(capabilities));
  assert.equal(capabilities.capabilities.subscribe_json, true, JSON.stringify(capabilities));

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-plan14-zellij-'));
  const socketDir = path.join(root, 'sockets');
  const receipt = path.join(root, 'receipt.json');
  const session = `easy-mcp-plan14-${process.pid}-${Date.now()}`;
  fs.mkdirSync(socketDir, { recursive: true, mode: 0o700 });
  const env = { ...process.env, ZELLIJ_SOCKET_DIR: socketDir };
  delete env.ZELLIJ;
  delete env.ZELLIJ_SESSION_NAME;
  let stream;
  try {
    let result = run(['attach', '--create-background', session], env);
    assert.equal(result.status, 0, result.stderr || result.stdout);
    result = run(['--session', session, 'run', '--', process.execPath, path.join(__dirname, '..', 'fixtures', 'plan14-receiver.js'), receipt], env);
    assert.equal(result.status, 0, result.stderr || result.stdout);
    await new Promise(resolve => setTimeout(resolve, 300));
    result = run(['--session', session, 'action', 'list-panes', '--all', '--command', '--state', '--tab', '--json'], env);
    assert.equal(result.status, 0, result.stderr || result.stdout);
    const panes = JSON.parse(result.stdout);
    const receiver = panes.find(item => !item.is_plugin && !item.exited && String(item.pane_command || item.terminal_command || '').includes('plan14-receiver'));
    assert.ok(receiver, result.stdout);
    const paneId = String(receiver.id);

    const updates = [];
    stream = spawn(binary, commandArgs(['subscribe', '--format', 'json', '--pane-id', paneId], session), { env, stdio: ['ignore', 'pipe', 'pipe'] });
    stream.stdout.on('data', chunk => {
      for (const line of String(chunk).split('\n')) {
        if (!line.trim()) continue;
        try { updates.push(JSON.parse(line)); } catch {}
      }
    });
    await new Promise(resolve => setTimeout(resolve, 250));

    const payload = 'imperative ✓ 漢字 — wrapped content '.repeat(3);
    result = run(['--session', session, 'action', 'paste', '--pane-id', paneId, payload], env);
    assert.equal(result.status, 0, result.stderr || result.stdout);
    result = run(['--session', session, 'action', 'write', '--pane-id', paneId, '13'], env);
    assert.equal(result.status, 0, result.stderr || result.stdout);
    const record = await waitFor(receipt);
    assert.deepEqual(record, { paste_count: 1, enter_count: 1, payload });
    assert.ok(updates.length >= 1, 'subscribe produced no JSON render update');

    stream.kill('SIGTERM');
    stream = null;
    // A fresh observer is a new transport epoch and must still see the same
    // disposable target, rather than relying on stale output from the first.
    const reconnect = spawn(binary, commandArgs(['subscribe', '--format', 'json', '--pane-id', paneId], session), { env, stdio: ['ignore', 'pipe', 'pipe'] });
    const reconnectLine = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('timed out reconnecting subscribe')), 3000);
      reconnect.stdout.on('data', chunk => {
        const line = String(chunk).split('\n').find(item => item.trim());
        if (line) { clearTimeout(timer); resolve(JSON.parse(line)); }
      });
    });
    assert.equal(typeof reconnectLine, 'object');
    reconnect.kill('SIGTERM');
  } finally {
    if (stream) stream.kill('SIGTERM');
    run(['kill-session', session], env);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

