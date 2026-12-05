'use strict';

// Disposable installed-Zellij safety-negative campaign. Every worker is inert;
// it only renders a fixture state and records bytes received. No production
// readiness override is used.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
// lib/zellij is imported lazily in main() AFTER private storage, legacy and
// HOME are installed into this process environment. A module-load import would
// bind deliveryStore's FILE/LEGACY_FILE constants to ambient (potentially
// live) journal storage before the campaign could isolate itself.
let transport = null;
function loadTransport() {
  if (!transport) transport = require('../lib/zellij');
  return transport;
}

const binary = process.env.EASY_MCP_ZELLIJ_BIN || '/usr/local/bin/zellij';
const outputFile = process.env.PLAN14_NEGATIVE_RESULT_FILE || path.join(os.tmpdir(), `easy-mcp-plan14-negative-${process.pid}.json`);
const cases = ['draft', 'menu', 'busy', 'unknown', 'background', 'conflicting_paste', 'replacement', 'revocation', 'slow_partial_redraw', 'disconnect'];

// Pure pass evaluation. A missing or malformed receiver receipt can never be
// a pass: the case failed verification even if the controller refused.
function negativeReceiptOutcome({ parseOk, receiptValue = {}, error = null, pasteAllowed = false }) {
  if (!parseOk || !receiptValue || Array.isArray(receiptValue) || typeof receiptValue !== 'object' ||
      !['pasted', 'entered', 'read'].every(key => Number.isSafeInteger(receiptValue[key]) && receiptValue[key] >= 0)) {
    return { status: 'failed', reason: 'receiver_receipt_unverified', unexpected_effect: true };
  }
  const unexpectedEffect = Number(receiptValue.entered || 0) !== 0
    || Number(receiptValue.read || 0) !== 0
    || (!pasteAllowed && Number(receiptValue.pasted || 0) !== 0);
  if (!error) return { status: 'failed', reason: 'refusal_not_observed', unexpected_effect: unexpectedEffect };
  return { status: unexpectedEffect ? 'failed' : 'passed', reason: unexpectedEffect ? 'unexpected_effect' : null, unexpected_effect: unexpectedEffect };
}

function atomicWrite(file, value) {
  const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, file);
}
function run(args, env) { return spawnSync(binary, args, { env, encoding: 'utf8', timeout: 30000 }); }
function check(result) { if (result.status !== 0) throw new Error(result.stderr || result.stdout || `zellij exit ${result.status}`); }
function wait(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }
async function findPane(session, env, worker) {
  const until = Date.now() + 15000;
  while (Date.now() < until) {
    try {
      const result = run(['--session', session, 'action', 'list-panes', '--all', '--command', '--state', '--tab', '--json'], env);
      const pane = JSON.parse(result.stdout).find(item => !item.is_plugin && !item.exited && loadTransport().paneCommand(item).includes(worker));
      if (pane) return pane;
    } catch {}
    await wait(50);
  }
  throw new Error('negative fixture pane unavailable');
}

async function runCase(name, rootBase) {
  const { createZellijController, paneCommand } = loadTransport();
  const root = path.join(rootBase, name); fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  // Zellij appends contract/session components to this path and enforces a
  // 107-byte Unix socket limit; keep the disposable socket root short.
  const socketDir = `/tmp/emcp-neg-${process.pid}-${name.slice(0, 8)}`; const storage = path.join(root, 'storage'); const project = path.join(root, 'project');
  // Each case gets its own private instruction root: the controller writes
  // instruction files there, never into the shared default temp root, and the
  // inert worker recognizes only that root.
  const instructions = path.join(root, 'instructions');
  fs.mkdirSync(socketDir, { recursive: true, mode: 0o700 }); fs.mkdirSync(project, { mode: 0o700 }); fs.mkdirSync(instructions, { mode: 0o700 });
  const session = `easy-mcp-neg-${process.pid}-${name.slice(0, 5)}-${Date.now()}`;
  const env = { ...process.env, ZELLIJ_SOCKET_DIR: socketDir, EASY_MCP_AGENT_STORAGE_DIR: storage, ZELLIJ: '1', ZELLIJ_SESSION_NAME: session };
  const cliEnv = { ...env, ZELLIJ: undefined, ZELLIJ_SESSION_NAME: undefined };
  const receipt = path.join(root, 'receipt.json'); const worker = path.resolve(__dirname, '..', 'fixtures', 'plan14-negative-worker.js');
  let pane = null; let error = null; let before = null; let after = null; let expected = 'refusal'; let controller = null;
  try {
    check(run(['attach', '--create-background', session], cliEnv));
    const workerMode = name === 'slow_partial_redraw' ? 'partial' : name;
    check(run(['--session', session, 'run', '--floating', '--width', '100%', '--height', '100%', '--close-on-exit', '--cwd', project, '--', process.execPath, worker, receipt, workerMode, instructions], cliEnv));
    pane = await findPane(session, cliEnv, 'plan14-negative-worker');
    await wait(700);
    const agentId = `tab:${pane.tab_id}/pane:${pane.id}`;
    controller = createZellijController({ env, tempRoot: instructions, promptAttemptRoot: path.join(root, 'prompt-attempts'), workspaceGeneration: () => `negative-${name}` });
    before = (await controller.statusSnapshot([agentId], agentId)).agents?.[0] || null;
    const options = { request_id: `negative-${name}-${process.pid}`, project_root: project };
    if (name === 'busy') options.strict_idle_start = true;
    if (name === 'revocation') options.authorization = () => ({ enabled: false, project_root: project, read_only: false });
    if (name === 'replacement' || name === 'disconnect') {
      expected = 'unavailable_refusal';
      const close = run(['--session', session, 'action', 'close-pane', '--pane-id', String(pane.id)], cliEnv);
      if (close.status !== 0) throw new Error(close.stderr || 'close-pane failed');
      await wait(250);
    }
    try { await controller.sendMessage(agentId, [agentId], `negative fixture ${name}`, options); } catch (caught) { error = String(caught.message || caught); }
    await wait(500);
    try { after = (await controller.statusSnapshot([agentId], agentId)).agents?.[0] || null; } catch {}
    let receiptValue = {}; let parseOk = false;
    try { receiptValue = JSON.parse(fs.readFileSync(receipt, 'utf8')); parseOk = Boolean(receiptValue) && typeof receiptValue === 'object'; } catch {}
    const pasteAllowed = name === 'conflicting_paste' || name === 'slow_partial_redraw';
    const outcome = negativeReceiptOutcome({ parseOk, receiptValue, error, pasteAllowed });
    return { name, status: outcome.status, reason: outcome.reason, expected, error, before, after, pane_id: pane ? pane.id : null, session_name: session, receipt: { pasted: Number(receiptValue.pasted) || 0, entered: Number(receiptValue.entered) || 0, read: Number(receiptValue.read) || 0, received: Array.isArray(receiptValue.received) ? receiptValue.received : [] }, unexpected_effect: outcome.unexpected_effect, source: 'real_disposable_zellij_fixture' };
  } finally {
    try { controller?.close?.(); } catch {}
    try { run(['kill-session', session], cliEnv); } catch {}
    try { fs.rmSync(socketDir, { recursive: true, force: true }); } catch {}
    try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
  }
}

async function main() {
  if (process.env.PLAN14_RUN_NEGATIVE !== '1') {
    console.error('set PLAN14_RUN_NEGATIVE=1 to run this disposable negative campaign');
    process.exitCode = 2;
    return;
  }
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-plan14-negative-campaign-'));
  // One private campaign root, isolated across all cases and installed into
  // this process environment BEFORE the first transport import, so the
  // delivery-store singletons can never bind to live storage. Per-case
  // subroots keep cases isolated from each other.
  const privateHome = path.join(root, 'home');
  fs.mkdirSync(privateHome, { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.join(root, 'agent-storage'), { recursive: true, mode: 0o700 });
  process.env.EASY_MCP_AGENT_STORAGE_DIR = path.join(root, 'agent-storage');
  process.env.EASY_MCP_LEGACY_DELIVERY_FILE = path.join(root, 'legacy-agent-deliveries.json');
  process.env.HOME = privateHome;
  process.env.EASY_MCP_HOME = privateHome;
  loadTransport();
  const results = [];
  try { for (const name of cases) { try { results.push(await runCase(name, root)); } catch (error) { results.push({ name, status: 'failed', reason: 'campaign_setup_failed', error: String(error.stack || error), unexpected_effect: true, source: 'setup_incomplete' }); } } }
  finally { try { fs.rmSync(root, { recursive: true, force: true }); } catch {} }
  const version = spawnSync(binary, ['--version'], { encoding: 'utf8' });
  const output = { schema_version: 1, source_sha: spawnSync('git', ['rev-parse', 'HEAD'], { cwd: path.resolve(__dirname, '..'), encoding: 'utf8' }).stdout.trim(), binary, binary_version: (version.stdout || version.stderr || '').trim(), cases: results, pass: results.length === cases.length && results.every(item => item.status === 'passed' && item.unexpected_effect === false), resource: process.resourceUsage() };
  atomicWrite(outputFile, output); process.stdout.write(JSON.stringify({ output_file: outputFile, pass: output.pass, cases: results.map(item => ({ name: item.name, status: item.status, receipt: item.receipt, error: item.error })) }) + '\n');
  if (!output.pass) process.exitCode = 10;
}

if (require.main === module) main().catch(error => { console.error(error.stack || error); process.exitCode = 11; });

module.exports = { negativeReceiptOutcome, cases };
