'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const binary = process.env.EASY_MCP_ZELLIJ_BIN || '/usr/local/bin/zellij';
const count = Number(process.env.PLAN14_VOLUME_COUNT || 1000);
if (!Number.isInteger(count) || count < 1 || count > 10000) throw new Error('PLAN14_VOLUME_COUNT must be 1..10000');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-plan14-volume-'));
const socketDir = path.join(root, 'sockets');
const receipt = path.join(root, 'receipt.json');
const session = `easy-mcp-plan14-volume-${process.pid}-${Date.now()}`;
fs.mkdirSync(socketDir, { recursive: true, mode: 0o700 });
const env = { ...process.env, ZELLIJ_SOCKET_DIR: socketDir };
delete env.ZELLIJ;
delete env.ZELLIJ_SESSION_NAME;
const run = args => spawnSync(binary, args, { env, encoding: 'utf8', timeout: 30000 });
const fail = result => { if (result.status !== 0) throw new Error(result.stderr || result.stdout || `command failed: ${result.status}`); };
try {
  let result = run(['attach', '--create-background', session]); fail(result);
  result = run(['--session', session, 'run', '--', process.execPath, path.join(__dirname, '..', 'fixtures', 'plan14-receiver.js'), receipt]); fail(result);
  const started = Date.now();
  let paneId = null;
  while (Date.now() - started < 5000 && paneId == null) {
    result = run(['--session', session, 'action', 'list-panes', '--all', '--command', '--state', '--tab', '--json']); fail(result);
    const pane = JSON.parse(result.stdout).find(item => String(item.pane_command || '').includes('plan14-receiver'));
    if (pane) paneId = String(pane.id); else Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
  }
  if (paneId == null) throw new Error('receiver pane not found');
  const latencies = [];
  for (let i = 0; i < count; i += 1) {
    const before = Date.now();
    fail(run(['--session', session, 'action', 'paste', '--pane-id', paneId, `delivery-${i}-✓` ]));
    fail(run(['--session', session, 'action', 'write', '--pane-id', paneId, '13']));
    latencies.push(Date.now() - before);
  }
  const deadline = Date.now() + 10000;
  let record = null;
  while (Date.now() < deadline) {
    if (fs.existsSync(receipt)) record = JSON.parse(fs.readFileSync(receipt, 'utf8'));
    if (record?.paste_count === count && record?.enter_count === count) break;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
  }
  const sorted = [...latencies].sort((a, b) => a - b);
  const percentile = p => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))];
  const output = { count, pane_id: paneId, recorded: record, latency_ms: { p50: percentile(0.5), p95: percentile(0.95), max: sorted.at(-1), total: latencies.reduce((a, b) => a + b, 0) } };
  process.stdout.write(JSON.stringify(output) + '\n');
  if (!record || record.paste_count !== count || record.enter_count !== count) process.exitCode = 1;
} finally {
  run(['kill-session', session]);
  fs.rmSync(root, { recursive: true, force: true });
}

