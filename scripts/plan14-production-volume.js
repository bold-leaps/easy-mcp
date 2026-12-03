'use strict';

// Opt-in production-coordinator campaign. It uses createZellijController's
// real sendMessage transaction against an isolated upstream Zellij session and
// an inert Codex-shaped PTY worker. It never evaluates or executes payloads.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn, spawnSync } = require('node:child_process');
const { createZellijController } = require('../lib/zellij');

if (process.env.PLAN14_RUN_PRODUCTION_VOLUME !== '1') {
  console.error('set PLAN14_RUN_PRODUCTION_VOLUME=1 to run this disposable campaign');
  process.exitCode = 2;
}

const binary = process.env.EASY_MCP_ZELLIJ_BIN || '/usr/local/bin/zellij';
const count = Number(process.env.PLAN14_VOLUME_COUNT || 1000);
if (!Number.isInteger(count) || count < 1 || count > 10000) throw new Error('PLAN14_VOLUME_COUNT must be 1..10000');

function run(args, env) {
  return spawnSync(binary, args, { env, encoding: 'utf8', timeout: 30000 });
}
function check(result) {
  if (result.status !== 0) throw new Error(result.stderr || result.stdout || `zellij exited ${result.status}`);
}
function waitFor(checker, timeoutMs = 10000) {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const poll = () => {
      try { const value = checker(); if (value) return resolve(value); } catch {}
      if (Date.now() - started > timeoutMs) return reject(new Error('timed out waiting for production fixture'));
      setTimeout(poll, 25);
    };
    poll();
  });
}

async function main() {
  if (process.env.PLAN14_RUN_PRODUCTION_VOLUME !== '1') return;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-plan14-production-volume-'));
  const socketDir = `/tmp/emcp-pv-${process.pid}-${Date.now().toString(36)}`;
  const storage = path.join(root, 'storage');
  const project = path.join(root, 'project');
  const workers = Number(process.env.PLAN14_VOLUME_WORKERS || 1);
  if (!Number.isInteger(workers) || workers < 1 || workers > 4) throw new Error('PLAN14_VOLUME_WORKERS must be 1..4');
  const receipts = Array.from({ length: workers }, (_, index) => path.join(root, `receipt-${index}.json`));
  const session = `easy-mcp-plan14-production-${process.pid}-${Date.now()}`;
  fs.mkdirSync(socketDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(project, { recursive: true, mode: 0o700 });
  const env = { ...process.env, ZELLIJ_SOCKET_DIR: socketDir, EASY_MCP_AGENT_STORAGE_DIR: storage, ZELLIJ: '1', ZELLIJ_SESSION_NAME: session };
  const zellijCliEnv = { ...env, ZELLIJ: undefined, ZELLIJ_SESSION_NAME: undefined };
  let child = null;
  try {
    check(run(['attach', '--create-background', session], { ...env, ZELLIJ: undefined, ZELLIJ_SESSION_NAME: undefined }));
    const worker = path.join(__dirname, '..', 'fixtures', 'plan14-codex-worker.js');
    for (const receipt of receipts) check(run(['--session', session, 'run', '--floating', '--width', '100%', '--height', '100%', '--close-on-exit', '--cwd', project, '--', process.execPath, worker, receipt], zellijCliEnv));
    const panes = () => JSON.parse(run(['--session', session, 'action', 'list-panes', '--all', '--command', '--state', '--tab', '--json'], zellijCliEnv).stdout)
      .filter(item => !item.is_plugin && !item.exited && String(item.pane_command || '').includes('plan14-codex-worker'));
    const paneList = await waitFor(() => panes().length >= workers ? panes().slice(0, workers) : null);
    const agentIds = paneList.map(pane => `tab:${pane.tab_id}/pane:${pane.id}`);
    // Let the disposable PTY finish its first redraw and let Zellij publish
    // the pane/process binding before the first transaction. Without this
    // settling interval the first observation can race pane publication and
    // produce a genuine unavailable-target refusal.
    await new Promise(resolve => setTimeout(resolve, 750));
    const controller = createZellijController({ env, workspaceGeneration: () => 'plan14-production-generation' });
    const latencies = [];
    const perRequest = [];
    let submitted = 0;
    let refused = 0;
    const failures = [];
    await Promise.all(agentIds.map(async (agentId, workerIndex) => {
      for (let i = workerIndex; i < count; i += workers) {
        const requestId = crypto.randomUUID();
        const started = Date.now();
        try {
          const result = await controller.sendMessage(agentId, [agentId], `production coordinator fixture delivery ${i} ✓`, {
            request_id: requestId,
            project_root: project,
            // This campaign is an explicitly authorized production-coordinator
            // exercise of the retained unknown-readiness path. The campaign
            // still records every refusal; it does not manufacture readiness.
            allow_unknown_readiness: true,
            unknown_readiness_policy: true
          });
          if (result.delivery_state !== 'submitted') throw new Error(`unexpected delivery state ${result.delivery_state}`);
          const evidence = result.evidence || [];
          const paste = evidence.find(item => item.state === 'paste_accepted')?.observed_at;
          const enter = evidence.find(item => item.state === 'enter_accepted')?.observed_at;
          if (paste && enter) latencies.push(Date.parse(enter) - Date.parse(paste));
          else latencies.push(Date.now() - started);
          perRequest.push({ worker: workerIndex, index: i, request_id: requestId, instruction_path: result.path, delivery_state: result.delivery_state, evidence });
          submitted += 1;
        } catch (error) {
          refused += 1;
          if (failures.length < 20) {
            let screen = null;
            try { screen = (await controller.readTerminal(agentId, [agentId], 12)).lines.slice(-800); } catch {}
            failures.push({ worker: workerIndex, index: i, error: String(error.message || error).slice(0, 240), screen });
          }
        }
      }
    }));
    const sorted = latencies.filter(Number.isFinite).sort((a, b) => a - b);
    const percentile = p => sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] : null;
    const records = await Promise.all(receipts.map(receipt => waitFor(() => fs.existsSync(receipt) && JSON.parse(fs.readFileSync(receipt, 'utf8')), 20000)));
    const received = records.flatMap(item => item.received || []);
    const expected = perRequest.map(item => item.instruction_path);
    const exactReceipts = expected.length === received.length && new Set(expected).size === expected.length && expected.every(item => received.includes(item)) && new Set(received).size === received.length;
    const receiver = { pasted: records.reduce((sum, item) => sum + item.pasted, 0), entered: records.reduce((sum, item) => sum + item.entered, 0), read: records.reduce((sum, item) => sum + item.read, 0), exact_receipts: exactReceipts, received_instruction_paths: received, workers: records };
    const output = { count, workers, eligible: count, submitted, refused, per_request: perRequest, receiver, failures, latency_ms: { p50: percentile(0.5), p95: percentile(0.95), p99: percentile(0.99), max: sorted.at(-1) || null, samples: sorted.length } };
    process.stdout.write(JSON.stringify(output) + '\n');
    if (submitted !== count || receiver.pasted !== count || receiver.entered !== count || receiver.read !== count || !exactReceipts) process.exitCode = 1;
  } finally {
    try { run(['kill-session', session], zellijCliEnv || env); } catch {}
    if (child && child.exitCode == null) child.kill('SIGTERM');
    fs.rmSync(socketDir, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  }
}
main().catch(error => { console.error(error.stack || error); process.exitCode = 1; });

