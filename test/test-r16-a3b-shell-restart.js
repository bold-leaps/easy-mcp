'use strict';

// R16-A3b: independent disposable REAL shell-launched restart/rebind
// acceptance against the installed Zellij transport. Fixes the recorded
// Agy scaffold PTY blocker by using the proven isolated pattern: a
// private ZELLIJ_SOCKET_DIR plus `zellij attach --create-background`
// (works from non-TTY process contexts) so the run can never address
// the operator's live session. A shell-launched foreground `codex`
// fixture (sleep copy) lives under the session's own server; the Easy
// MCP server itself is launched INSIDE the disposable session so the
// A3a current-server foreground identity path resolves exactly as in
// production. Phases: identity proof vs independent /proc ground truth,
// durable grant, real server restart, replacement refusal (rebind
// required, never silent), and legacy unsupported preferences that
// must never convert into grants. Opt-in; no live panes, no pushes.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { randomUUID } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const harness = require('./disposable-agent-harness');

const RUN = process.env.EASY_MCP_RUN_ZELLIJ_ACCEPTANCE === '1';
const ZELLIJ_BIN = process.env.EASY_MCP_A3B_ZELLIJ_BIN || 'zellij';
const REPO = path.resolve(__dirname, '..');
const ADMIN = 'a3b-admin-secret-0123456789abcdef';

function request(port, method, route, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const data = body == null ? '' : JSON.stringify(body);
    const req = http.request({ host: '127.0.0.1', port, method, path: route, headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data), 'x-easy-mcp-admin': ADMIN, ...headers } }, res => {
      let text = '';
      res.on('data', chunk => { text += chunk; });
      res.on('end', () => { let value = null; try { value = text ? JSON.parse(text) : null; } catch { value = text; } resolve({ status: res.statusCode, body: value }); });
    });
    req.on('error', reject);
    req.end(data);
  });
}

async function waitFor(check, timeoutMs, label) {
  const started = Date.now();
  for (;;) {
    let value = null;
    try { value = await check(); } catch { value = null; }
    if (value) return value;
    if (Date.now() - started > timeoutMs) throw new Error(`timed out: ${label}`);
    await new Promise(resolve => setTimeout(resolve, 200));
  }
}

// Independent ground truth: the unique /proc process whose exe basename
// is `codex` and whose environ names this disposable session. Never uses
// the module under review.
function liveCodexPids(session) {
  const pids = [];
  for (const entry of fs.readdirSync('/proc').filter(name => /^\d+$/.test(name))) {
    const pid = Number(entry);
    try {
      if (path.basename(fs.readlinkSync(`/proc/${pid}/exe`)) !== 'codex') continue;
      const environ = fs.readFileSync(`/proc/${pid}/environ`).toString('utf8').split('\0');
      if (environ.includes(`ZELLIJ_SESSION_NAME=${session}`)) pids.push(pid);
    } catch {}
  }
  return pids;
}

function findPidByCmdline(matchers, session) {
  for (const entry of fs.readdirSync('/proc').filter(name => /^\d+$/.test(name))) {
    const pid = Number(entry);
    try {
      const cmdline = fs.readFileSync(`/proc/${pid}/cmdline`).toString('utf8').replace(/\0/g, ' ');
      if (!matchers.every(fragment => cmdline.includes(fragment))) continue;
      const environ = fs.readFileSync(`/proc/${pid}/environ`).toString('utf8').split('\0');
      if (!session || environ.includes(`ZELLIJ_SESSION_NAME=${session}`)) return pid;
    } catch {}
  }
  return null;
}

for (const managed of [false, true]) test(`R16-A3b/R17: shell-launched foreground identity and ${managed ? 'MCP-managed' : 'direct'} restart in an isolated real Zellij session`, { skip: RUN ? false : 'opt-in: set EASY_MCP_RUN_ZELLIJ_ACCEPTANCE=1', timeout: 240_000 }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-r16-a3b-'));
  const home = path.join(root, 'home');
  const project = path.join(root, 'project');
  const binDir = path.join(root, 'bin');
  const socketDir = path.join(root, 'sock');
  for (const dir of [home, project, binDir, socketDir]) fs.mkdirSync(dir, { recursive: true });
  const session = `r16-a3b-${process.pid}-${Date.now()}`;
  const port = await harness.freePort();

  // codex look-alike: a copy of sleep so /proc exe basename is 'codex'.
  const codexBin = path.join(binDir, 'codex');
  fs.copyFileSync('/bin/sleep', codexBin);
  fs.chmodSync(codexBin, 0o755);

  // Shell-launched agent pane: interactive-style monitor job control so
  // codex runs as the foreground process group leader; respawns after a
  // kill to create the replacement scenario.
  const agentSh = path.join(binDir, 'agent.sh');
  fs.writeFileSync(agentSh, `#!/bin/bash -m\nwhile :; do\n  ${codexBin} 600\ndone\n`, { mode: 0o755 });

  // Construct a closed, fixture-only environment. Never serialize the
  // operator's environment (tokens, tunnel settings or startup hooks) into a
  // pane script. The session itself also gets private HOME and socket storage.
  const tEnv = { PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin', HOME: home,
    TERM: 'xterm-256color', SHELL: '/bin/bash', ZELLIJ_SOCKET_DIR: socketDir };
  const serverEnv = { ...tEnv, ZELLIJ: '1', ZELLIJ_SESSION_NAME: session,
    EASY_MCP_ZELLIJ_SESSION: session, EASY_MCP_ZELLIJ_BIN: ZELLIJ_BIN,
    EASY_MCP_HOME: home, EASY_MCP_PORT: String(port), EASY_MCP_PROJECT: project,
    EASY_MCP_TOKEN: 'fixture-supervisor-token', EASY_MCP_ADMIN_SECRET: ADMIN,
    EASY_MCP_TUNNEL: 'none', EASY_MCP_ENABLE_SHELL: '1', EASY_MCP_AGENT_STORAGE_DIR: path.join(home, 'agent-storage') };
  const quote = value => "'" + String(value).replace(/'/g, "'" + '"' + "'" + '"' + "'") + "'";
  const z = args => {
    const result = spawnSync(ZELLIJ_BIN, args, { env: tEnv, cwd: project, encoding: 'utf8', timeout: 20000 });
    assert.equal(result.status, 0, `disposable Zellij ${args.join(' ')} failed: ${result.stderr}`);
    return result.stdout;
  };
  const runPane = file => z(['--session', session, 'run', '--', file]);
  const listPanes = () => JSON.parse(z(['--session', session, 'action', 'list-panes', '--all', '--command', '--state', '--tab', '--json']))
    .filter(pane => !pane.is_plugin && !pane.exited && !pane.is_suppressed);
  const serverSh = path.join(binDir, 'server.sh');
  const entrypoint = managed ? 'easy-mcp.js' : 'server.js';
  const extraArgs = managed ? ['--enable-self-restart', '--enable-shell', '--no-open', '--no-update-check'] : [];
  fs.writeFileSync(serverSh, '#!/bin/sh\nexec env -i ' +
    Object.entries(serverEnv).map(([key, value]) => key + '=' + quote(value)).join(' ') +
    ' ' + [process.execPath, path.join(REPO, entrypoint), '--no-tunnel', '--port', String(port), '--project', project, ...extraArgs].map(quote).join(' ') + '\n',
    { mode: 0o700 });

  const stopServerProcess = async () => {
    const pid = findPidByCmdline([process.execPath, path.join(REPO, entrypoint), `--port ${port}`], session);
    if (!pid) return;
    try { process.kill(pid, 'SIGTERM'); } catch {}
    await waitFor(() => !fs.existsSync(`/proc/${pid}`), 8000, 'old server process gone');
  };
  const bootServer = () => {
    runPane(serverSh);
    return waitFor(async () => (await request(port, 'GET', '/api/status')).status === 200, 60000, 'server http ready');
  };
  const rpc = async (method, params = {}) => {
    const response = await request(port, 'POST', '/mcp', { jsonrpc: '2.0', id: 1, method, params },
      { Authorization: 'Bearer fixture-supervisor-token' });
    assert.equal(response.status, 200);
    assert.equal(response.body?.result?.isError, false);
    return response.body.result.structuredContent || JSON.parse(response.body.result.content[0].text);
  };
  const restartServer = async () => {
    if (!managed) { await stopServerProcess(); await bootServer(); return; }
    const status = () => rpc('tools/call', { name: 'server_restart_status', arguments: {} });
    const before = await waitFor(async () => { const s = await status(); return s.ready && s.restart_available && s; }, 10000, 'managed restart ready');
    const parent = findPidByCmdline([process.execPath, path.join(REPO, entrypoint), `--port ${port}`], session);
    assert.ok(parent && before.pid !== parent, 'separate managed launcher and server');
    const requestId = 'zellij-restart-' + randomUUID();
    const result = await rpc('tools/call', { name: 'server_restart', arguments: { confirmation: true, expected_generation: before.generation, request_id: requestId } });
    assert.equal(result.state, 'accepted');
    const after = await waitFor(async () => { const s = await status(); return s.ready && s.generation !== before.generation && s; }, 15000, 'managed replacement ready');
    assert.notEqual(after.pid, before.pid);
    assert.equal(after.last_restart.request_id, requestId);
    assert.equal(after.last_restart.state, 'replaced');
    assert.equal(findPidByCmdline([process.execPath, path.join(REPO, entrypoint), `--port ${port}`], session), parent, 'launcher remains in its pane');
    assert.ok(!fs.existsSync(`/proc/${before.pid}`), 'old child reaped');
  };
  try {
    z(['attach', '--create-background', session]);
    runPane(agentSh);
    const firstCodex = await waitFor(() => liveCodexPids(session)[0] || null, 20000, 'agent codex process appears');
    assert.equal(liveCodexPids(session).length, 1, 'exactly one codex process in this disposable session');
    const paneIdFromEnv = Number(fs.readFileSync(`/proc/${firstCodex}/environ`).toString('utf8').split('\0').find(entry => entry.startsWith('ZELLIJ_PANE_ID='))?.split('=')[1]);
    assert.ok(Number.isSafeInteger(paneIdFromEnv) && paneIdFromEnv >= 0, 'codex carries its pane binding');
    const agentPane = await waitFor(() => listPanes()
      .find(pane => pane.id === paneIdFromEnv) || null, 15000, 'agent pane listing');
    assert.ok(agentPane, 'agent pane exists');

    await bootServer();
    const agentId = `tab:${agentPane.tab_id}/pane:${agentPane.id}`;

    // --- Phase C(first): explicit operator grant through the real settings.
    const settings = await request(port, 'POST', '/api/settings', { enabledAgents: [agentId], rememberEnabledAgents: true });
    assert.equal(settings.status, 200);

    // --- Phase B: A3a identity resolution matches independent /proc truth
    // and the production observation path reports it as a verified process.
    const identityEntry = await waitFor(async () => {
      const dash = await request(port, 'GET', '/api/agent-status?agent_id=' + encodeURIComponent(agentId), null);
      const entry = (dash.body?.agents || []).find(item => item.agent_id === agentId);
      return entry && entry.client_identity_source === 'verified_process' ? entry : null;
    }, 40000, 'server-verified process identity');
    assert.equal(identityEntry.detector, 'codex', 'shell-launched codex family resolved without a pane pid');

    // --- Phase C2: the grant persists durably in the config record.
    await waitFor(async () => {
      const raw = JSON.parse(fs.readFileSync(path.join(home, '.easy-mcp', 'config.json'), 'utf8'));
      const record = raw.rememberedAgentWorkspaces?.[fs.realpathSync(project)];
      return (record?.grants || []).some(grant => grant?.agent_id === agentId) ? true : null;
    }, 20000, 'durable grant recorded');

    // --- Phase D: REAL server restart — same agent process must survive and
    // the durable grant must be restored by the fresh server process.
    await restartServer();
    const afterRestart = await waitFor(async () => {
      const dash = await request(port, 'GET', '/api/dashboard', null);
      const entry = (dash.body?.zellij?.panes || []).find(item => item.agentId === agentId);
      return entry && entry.enabled === true ? entry : null;
    }, 40000, 'grant restored after real server restart');
    assert.ok(afterRestart);
    const survivors = liveCodexPids(session);
    assert.deepEqual(survivors, [firstCodex], 'the same foreground process survived the server restart');

    // --- Phase E: replacement refusal. Kill the codex process; the shell
    // loop respawns a DIFFERENT pid. The remembered grant (bound to the old
    // process lifetime) must require an explicit rebind, never silently
    // authorize the replacement.
    process.kill(firstCodex, 'SIGKILL');
    const replacement = await waitFor(() => {
      const pids = liveCodexPids(session).filter(pid => pid !== firstCodex);
      return pids.length === 1 ? pids[0] : null;
    }, 20000, 'replacement codex pid');
    assert.notEqual(replacement, firstCodex);
    // Force the server to re-evaluate: hit status then restart it so the
    // durable restoration layer re-runs against the fresh inventory.
    await waitFor(async () => {
      const dash = await request(port, 'GET', '/api/agent-status?agent_id=' + encodeURIComponent(agentId), null);
      const entry = (dash.body?.agents || [])[0];
      return entry && entry.client_identity_source === 'verified_process' ? entry : null;
    }, 20000, 'replacement identity verified process');
    await restartServer();
    const postReplace = await waitFor(async () => {
      const dash = await request(port, 'GET', '/api/dashboard', null);
      return dash.body?.zellij ? dash.body : null;
    }, 30000, 'dashboard after replacement restart');
    const restoredIds = postReplace.enablementRestore?.restored_agent_ids ?? [];
    const rebindIds = postReplace.enablementRestore?.requires_rebind_agent_ids ?? [];
    assert.ok(!restoredIds.includes(agentId), `replacement must not auto-restore the old grant: ${JSON.stringify(postReplace.enablementRestore).slice(0, 400)}`);
    assert.ok(rebindIds.includes(agentId), 'replacement must surface explicit rebind requirement');
    const paneAfterReplace = (postReplace.zellij?.panes || []).find(item => item.agentId === agentId);
    assert.notEqual(paneAfterReplace?.enabled, true, 'a replaced process is never silently authorized');

    // --- Phase F: legacy unsupported preferences must never become grants.
    await stopServerProcess();
    const configPath = path.join(home, '.easy-mcp', 'config.json');
    const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    config.rememberEnabledAgents = true;
    config.rememberedAgents = [{ agent_id: agentId, remembered_at: '2020-01-01T00:00:00.000Z' }];
    config.rememberedAgentWorkspaces[fs.realpathSync(project)] = [{ agent_id: agentId }];
    fs.writeFileSync(configPath, JSON.stringify(config));
    await bootServer();
    const legacyDash = await waitFor(async () => {
      const dash = await request(port, 'GET', '/api/dashboard', null);
      return dash.body?.zellij ? dash.body : null;
    }, 30000, 'dashboard after legacy-preference seed');
    const legacyRestored = legacyDash.enablementRestore?.restored_agent_ids ?? [];
    assert.ok(!legacyRestored.includes(agentId), `legacy array-form preferences must not convert into grants: ${JSON.stringify(legacyDash.enablementRestore).slice(0, 400)}`);
    const legacyPane = (legacyDash.zellij?.panes || []).find(item => item.agentId === agentId);
    assert.notEqual(legacyPane?.enabled, true, 'no silent enablement from unsupported preference shape');
    assert.ok(Array.isArray(legacyDash.enablementRestore?.requires_rebind_agent_ids));
  } finally {
    try { await stopServerProcess(); } catch {}
    try { z(['kill-session', session]); } catch {}
    try { z(['delete-session', session]); } catch {}
    harness.killDisposableSession({ socketDir, session });
    assert.deepEqual(liveCodexPids(session), [], 'no codex fixture survives the disposable session teardown');
    fs.rmSync(root, { recursive: true, force: true });
  }
});
