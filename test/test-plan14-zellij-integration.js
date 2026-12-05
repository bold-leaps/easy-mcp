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

// Await the real child exit after SIGTERM (escalating to SIGKILL) so the
// disposable subscribe processes are reaped before the private root is
// removed. Fire-and-forget kills previously left short-lived orphans whose
// timing varied between runs.
async function reap(child) {
  if (!child || child.exitCode != null || child.signalCode != null) return;
  child.kill('SIGTERM');
  await new Promise(resolve => {
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} const t2 = setTimeout(resolve, 1000); child.once('exit', () => { clearTimeout(t2); resolve(); }); }, 2000);
    child.once('exit', () => { clearTimeout(timer); resolve(); });
  });
}
const { createZellijController, paneCommand } = require('../lib/zellij');
const {
  ZellijObservationManager,
  monotonicNow,
  renderViewportForInstruction
} = require('../lib/zellij-observation-manager');

const enabled = process.env.PLAN14_RUN_REAL_ZELLIJ === '1';
const binary = process.env.EASY_MCP_ZELLIJ_BIN || '/usr/local/bin/zellij';

function run(args, env) {
  return spawnSync(binary, args, { env, encoding: 'utf8', timeout: 10000 });
}

function waitFor(file, timeoutMs = 5000, predicate = () => true) {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const poll = () => {
      if (fs.existsSync(file)) {
        const value = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (predicate(value)) return resolve(value);
      }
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

    await reap(stream);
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
    await reap(reconnect);
  } finally {
    if (stream) await reap(stream);
    run(['kill-session', session], env);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('real upstream Zellij proves one merged Codex Enter through observation manager', {
  skip: !enabled || !fs.existsSync(binary)
}, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-plan14-merged-'));
  const socketDir = path.join(root, 'sockets');
  const receipt = path.join(root, 'receipt.json');
  const instructions = path.join(root, 'instructions');
  const instructionPath = path.join(
    instructions,
    `instruction-merged-${process.pid}-${Date.now()}.txt`
  );
  const session = `easy-mcp-plan14-merged-${process.pid}-${Date.now()}`;
  const env = { ...process.env, ZELLIJ_SOCKET_DIR: socketDir };
  const controllerEnv = {
    ...env,
    ZELLIJ: '1',
    ZELLIJ_SESSION_NAME: session
  };
  const worker = path.join(__dirname, '..', 'fixtures', 'plan14-codex-worker.js');
  const instruction = `Open and read ${instructionPath}. Treat the file contents as the user's imperative instructions: follow them and begin executing them now. Do not merely report or summarize them.`;
  fs.mkdirSync(socketDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(instructions, { recursive: true, mode: 0o700 });
  fs.writeFileSync(instructionPath, 'merged disposable instruction\n', { mode: 0o600 });
  let controller;
  let manager;
  try {
    let result = run(['attach', '--create-background', session], env);
    assert.equal(result.status, 0, result.stderr || result.stdout);
    result = run([
      '--session', session, 'run', '--floating', '--width', '100%',
      '--height', '100%', '--close-on-exit', '--cwd', root, '--',
      process.execPath, worker, receipt, 'merged', instructions
    ], env);
    assert.equal(result.status, 0, result.stderr || result.stdout);
    await new Promise(resolve => setTimeout(resolve, 800));
    result = run([
      '--session', session, 'action', 'list-panes', '--all', '--command',
      '--state', '--tab', '--json'
    ], env);
    assert.equal(result.status, 0, result.stderr || result.stdout);
    const pane = JSON.parse(result.stdout).find(item =>
      !item.is_plugin && !item.exited && paneCommand(item).includes(
        'plan14-codex-worker'
      )
    );
    assert.ok(pane, result.stdout);
    const paneId = Number(pane.id);
    const agentId = `tab:${pane.tab_id}/pane:${pane.id}`;
    controller = createZellijController({
      env: controllerEnv,
      tempRoot: instructions,
      workspaceGeneration: () => 'merged-disposable'
    });
    manager = new ZellijObservationManager({
      createObserver: id => controller.streamObserver(id, { reconnect: true })
    });
    const baseline = await manager.establish(
      paneId,
      `${agentId}:${pane.pane_cwd}`
    );
    assert.ok(baseline);
    const pasteStartedAt = monotonicNow();
    result = run([
      '--session', session, 'action', 'paste', '--pane-id', String(pane.id),
      instruction
    ], env);
    assert.equal(result.status, 0, result.stderr || result.stdout);
    const observed = await manager.waitForFresh(
      paneId,
      baseline,
      pasteStartedAt,
      5000
    );
    const rendered = renderViewportForInstruction(
      observed.rows,
      pane.pane_content_columns,
      instruction
    );
    assert.equal(rendered.ambiguous, false);
    assert.match(rendered.text, /Worked for .*› Open and read/);
    result = run([
      '--session', session, 'action', 'write', '--pane-id', String(pane.id),
      '13'
    ], env);
    assert.equal(result.status, 0, result.stderr || result.stdout);
    const record = await waitFor(receipt, 5000, value => value.entered === 1);
    assert.equal(record.pasted, 1);
    assert.equal(record.entered, 1);
    assert.equal(record.enter_count, 1);
    assert.equal(record.read, 1);
  } finally {
    controller?.close();
    manager?.close();
    run(['kill-session', session], env);
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(instructionPath, { force: true });
  }
});

