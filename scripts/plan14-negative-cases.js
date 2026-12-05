'use strict';

// Disposable installed-Zellij safety-negative campaign. Every worker is inert;
// it only renders a fixture state and records bytes received. No production
// readiness override is used.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { createZellijController, paneCommand } = require('../lib/zellij');

const binary = process.env.EASY_MCP_ZELLIJ_BIN || '/usr/local/bin/zellij';
const outputFile = process.env.PLAN14_NEGATIVE_RESULT_FILE || path.join(os.tmpdir(), `easy-mcp-plan14-negative-${process.pid}.json`);
const cases = ['draft', 'menu', 'busy', 'unknown', 'background', 'conflicting_paste', 'replacement', 'revocation', 'slow_partial_redraw', 'disconnect'];

function atomicWrite(file, value) {
  const tmp = `${file}.tmp-${process.pid}`;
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
      const pane = JSON.parse(result.stdout).find(item => !item.is_plugin && !item.exited && paneCommand(item).includes(worker));
      if (pane) return pane;
    } catch {}
    await wait(50);
  }
  throw new Error('negative fixture pane unavailable');
}

async function runCase(name, rootBase) {
  const root = path.join(rootBase, name); fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  // Zellij appends contract/session components to this path and enforces a
  // 107-byte Unix socket limit; keep the disposable socket root short.
  const socketDir = `/tmp/emcp-neg-${process.pid}-${name.slice(0, 8)}`; const storage = path.join(root, 'storage'); const project = path.join(root, 'project');
  fs.mkdirSync(socketDir, { recursive: true, mode: 0o700 }); fs.mkdirSync(project, { mode: 0o700 });
  const session = `easy-mcp-neg-${process.pid}-${name.slice(0, 5)}-${Date.now()}`;
  const env = { ...process.env, ZELLIJ_SOCKET_DIR: socketDir, EASY_MCP_AGENT_STORAGE_DIR: storage, ZELLIJ: '1', ZELLIJ_SESSION_NAME: session };
  const cliEnv = { ...env, ZELLIJ: undefined, ZELLIJ_SESSION_NAME: undefined };
  const receipt = path.join(root, 'receipt.json'); const worker = path.resolve(__dirname, '..', 'fixtures', 'plan14-negative-worker.js');
  let pane = null; let error = null; let before = null; let after = null; let expected = 'refusal';
  try {
    check(run(['attach', '--create-background', session], cliEnv));
    const workerMode = name === 'slow_partial_redraw' ? 'partial' : name;
    check(run(['--session', session, 'run', '--floating', '--width', '100%', '--height', '100%', '--close-on-exit', '--cwd', project, '--', process.execPath, worker, receipt, workerMode], cliEnv));
    pane = await findPane(session, cliEnv, 'plan14-negative-worker');
    await wait(700);
    const agentId = `tab:${pane.tab_id}/pane:${pane.id}`;
    const controller = createZellijController({ env, workspaceGeneration: () => `negative-${name}` });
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
    let receiptValue = {};
    try { receiptValue = JSON.parse(fs.readFileSync(receipt, 'utf8')); } catch {}
    const pasteAllowed = name === 'conflicting_paste' || name === 'slow_partial_redraw';
    const unexpectedEffect = Number(receiptValue.entered || 0) !== 0 || Number(receiptValue.read || 0) !== 0 || (!pasteAllowed && Number(receiptValue.pasted || 0) !== 0);
    const statusPass = Boolean(error) && !unexpectedEffect;
    return { name, status: statusPass ? 'passed' : 'failed', expected, error, before, after, pane_id: pane.id, session_name: session, receipt: { pasted: receiptValue.pasted || 0, entered: receiptValue.entered || 0, read: receiptValue.read || 0, received: receiptValue.received || [] }, unexpected_effect: unexpectedEffect, source: 'real_disposable_zellij_fixture' };
  } finally {
    try { run(['kill-session', session], cliEnv); } catch {}
    try { fs.rmSync(socketDir, { recursive: true, force: true }); } catch {}
    try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
  }
}

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-plan14-negative-campaign-'));
  const results = [];
  try { for (const name of cases) { try { results.push(await runCase(name, root)); } catch (error) { results.push({ name, status: 'failed', error: String(error.stack || error), unexpected_effect: true, source: 'real_disposable_zellij_fixture' }); } } }
  finally { try { fs.rmSync(root, { recursive: true, force: true }); } catch {} }
  const version = spawnSync(binary, ['--version'], { encoding: 'utf8' });
  const output = { schema_version: 1, source_sha: spawnSync('git', ['rev-parse', 'HEAD'], { cwd: path.resolve(__dirname, '..'), encoding: 'utf8' }).stdout.trim(), binary, binary_version: (version.stdout || version.stderr || '').trim(), cases: results, pass: results.length === cases.length && results.every(item => item.status === 'passed' && item.unexpected_effect === false), resource: process.resourceUsage() };
  atomicWrite(outputFile, output); process.stdout.write(JSON.stringify({ output_file: outputFile, pass: output.pass, cases: results.map(item => ({ name: item.name, status: item.status, receipt: item.receipt, error: item.error })) }) + '\n');
  if (!output.pass) process.exitCode = 10;
}

if (require.main === module) main().catch(error => { console.error(error.stack || error); process.exitCode = 11; });
