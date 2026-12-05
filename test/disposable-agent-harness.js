'use strict';

// Disposable harness shared by workspace-restoration and onboarding identity
// regressions.
//
// It provides three real, disposable pieces instead of handcrafted permissive
// state: a long-lived fixture agent process whose /proc lifetime Easy MCP can
// bind, a deterministic Zellij shim that reports chosen pane metadata for that
// exact process, and a disposable server driven only through its public HTTP
// control plane. Nothing here touches a live session, a live credential, or a
// real client installation.

const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn, spawnSync } = require('node:child_process');

const REPO_ROOT = path.resolve(__dirname, '..');
const IDLE_AGENT_SOURCE = "#!/usr/bin/env node\nprocess.stdin.resume();\nsetInterval(() => {}, 1000);\n";

function tempRoot(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

// Zellij IPC socket paths are limited to 107 bytes, so an installed-transport
// acceptance root stays short while remaining private and disposable.
function shortTempRoot(prefix) {
  const base = process.env.EASY_MCP_DISPOSABLE_TMP || '/tmp';
  return fs.mkdtempSync(path.join(base, `${prefix}-`));
}

function freePort() {
  return new Promise((resolve, reject) => {
    const listener = net.createServer();
    listener.listen(0, '127.0.0.1', () => {
      const port = listener.address().port;
      listener.close(error => (error ? reject(error) : resolve(port)));
    });
    listener.on('error', reject);
  });
}

// A real process whose command line, cwd and Zellij pane environment match the
// pane metadata the shim will report. The name must carry a client family
// token (for example "codex") because identity discovery is family aware.
function writeAgentExecutable({ binDir, name }) {
  // A long-lived fixture client process whose name carries a known family
  // token, so identity discovery can bind a real pane to a real lifetime.
  const file = path.join(binDir, name);
  fs.mkdirSync(binDir, { recursive: true });
  fs.writeFileSync(file, IDLE_AGENT_SOURCE);
  fs.chmodSync(file, 0o755);
  return file;
}

function spawnAgentProcess({ binDir, name, cwd, paneId, session }) {
  const file = writeAgentExecutable({ binDir, name });
  const child = spawn(process.execPath, [file], {
    cwd,
    env: { ...process.env, ZELLIJ_PANE_ID: String(paneId), ZELLIJ_SESSION_NAME: session },
    stdio: ['ignore', 'ignore', 'ignore']
  });
  return { file, child };
}

function paneEntry({ id, tabId = 0, command, cwd }) {
  return {
    id,
    tab_id: tabId,
    tab_name: `Tab ${tabId + 1}`,
    title: 'fixture pane',
    pane_command: command,
    pane_cwd: cwd,
    is_plugin: false,
    exited: false,
    is_suppressed: false,
    is_selectable: true,
    is_focused: false,
    is_held: false
  };
}

function writePanes(panesFile, panes) {
  fs.writeFileSync(panesFile, JSON.stringify(panes) + '\n');
}

// Deterministic stand-in for the installed transport: it only answers
// --version and list-panes from the file the test controls, so no test can
// accidentally address a live session.
function writeZellijShim({ binDir, panesFile, modeFile }) {
  const file = path.join(binDir, 'zellij');
  fs.mkdirSync(binDir, { recursive: true });
  fs.writeFileSync(file, [
    '#!/bin/sh',
    'case " $* " in *" --version "*) echo "zellij 0.44.1"; exit 0 ;; esac',
    `if [ -f "${modeFile}" ] && [ "$(cat "${modeFile}")" = "incomplete" ]; then echo "not-json"; exit 1; fi`,
    `cat "${panesFile}"`,
    ''
  ].join('\n'));
  fs.chmodSync(file, 0o755);
  return file;
}

function setTransportMode(modeFile, mode) {
  fs.writeFileSync(modeFile, mode);
}

// A test launched through the live MCP shell inherits its kept-tunnel ID,
// public URL and managed-launch state. Never let a disposable fixture adopt
// that endpoint or create a recovery tunnel when its private registry is empty.
function isolatedServerEnvironment(source = process.env) {
  const inherited = Object.fromEntries(Object.entries(source).filter(([key]) =>
    !/^(?:EASY_MCP_|ZELLIJ|HOME$|USERPROFILE$)/.test(key)));
  return { ...inherited, EASY_MCP_TUNNEL: 'none', EASY_MCP_KEEP_TUNNEL: '0',
    EASY_MCP_TUNNEL_ID: '', EASY_MCP_PUBLIC_URL: '' };
}

function serverEnvironment({ home, port, project, session, zellijBin, admin, socketDir = null, extra = {} }) {
  // Strip any ambient Zellij identity so a disposable server can never bind
  // the operator's real session.
  const inherited = isolatedServerEnvironment();
  return {
    ...inherited,
    ZELLIJ: '1',
    ZELLIJ_SESSION_NAME: session,
    EASY_MCP_ZELLIJ_SESSION: session,
    EASY_MCP_ZELLIJ_BIN: zellijBin,
    HOME: home,
    EASY_MCP_HOME: home,
    EASY_MCP_PORT: String(port),
    EASY_MCP_PROJECT: project,
    EASY_MCP_TOKEN: 'fixture-supervisor-token',
    EASY_MCP_ADMIN_SECRET: admin,
    EASY_MCP_TUNNEL: 'none',
    EASY_MCP_AGENT_STORAGE_DIR: path.join(home, 'agent-storage'),
    EASY_MCP_LOG_DIR: path.join(home, 'logs'),
    ...(socketDir ? { ZELLIJ_SOCKET_DIR: socketDir } : {}),
    ...(extra || {})
  };
}

// Installed-transport helpers. Every command is pinned to a private socket
// directory and a unique session name, so a disposable acceptance run can
// never address the operator's live Zellij session.
// Transport helper for the disposable Zellij command line. It deliberately
// omits ZELLIJ_SESSION_NAME: an existing session identity makes the CLI treat
// the caller as already attached and it refuses to attach to the same name.
function transportEnvironment({ zellijBin, socketDir }) {
  const inherited = { ...process.env };
  for (const key of ['ZELLIJ', 'ZELLIJ_SESSION_NAME', 'ZELLIJ_SESSION_ID', 'ZELLIJ_PANE_ID', 'EASY_MCP_ZELLIJ_SESSION', 'EASY_MCP_ZELLIJ_BIN']) delete inherited[key];
  return { ...inherited, ZELLIJ_SOCKET_DIR: socketDir, EASY_MCP_ZELLIJ_BIN: zellijBin };
}

function transport(zellijBin, args, env, cwd) {
  const result = spawnSync(zellijBin, args, { env, encoding: 'utf8', timeout: 20000, cwd });
  if (result.status !== 0) throw new Error(`zellij ${args.join(' ')} failed (${result.status}): ${result.stderr || result.stdout}`);
  return result.stdout;
}

function createDisposableSession({ zellijBin, socketDir, session, cwd }) {
  fs.mkdirSync(socketDir, { recursive: true, mode: 0o700 });
  const env = transportEnvironment({ zellijBin, socketDir });
  transport(zellijBin, ['attach', '--create-background', session], env, cwd);
  return env;
}

function runDisposablePane({ zellijBin, socketDir, session, file, cwd }) {
  const env = transportEnvironment({ zellijBin, socketDir });
  transport(zellijBin, ['--session', session, 'run', '--', file], env, cwd);
}

function listDisposablePanes({ zellijBin, socketDir, session }) {
  const env = transportEnvironment({ zellijBin, socketDir });
  const output = transport(zellijBin, ['--session', session, 'action', 'list-panes', '--all', '--command', '--state', '--tab', '--json'], env);
  return JSON.parse(output).filter(pane => !pane.is_plugin && !pane.exited && !pane.is_suppressed);
}

// Zellij session servers ignore a plain SIGTERM sometimes, so teardown is
// term-then-kill with a short grace period, followed by the pane clients that
// the dead session would otherwise orphan. The Easy MCP server under test also
// carries the session identity in its environment, so it is excluded by name.
function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function sessionProcessIds({ socketDir, session }) {
  const marker = path.join(socketDir, 'contract_version_1', session);
  const ids = [];
  for (const entry of fs.readdirSync('/proc').filter(name => /^\d+$/.test(name))) {
    try {
      const commandLine = fs.readFileSync(`/proc/${entry}/cmdline`, 'utf8').replace(/\0/g, ' ');
      if (commandLine.includes('--server') && commandLine.includes(marker)) ids.push(Number(entry));
    } catch { /* The process may already be gone. */ }
  }
  return ids;
}

function killDisposableSession({ socketDir, session }) {
  const ids = sessionProcessIds({ socketDir, session });
  for (const pid of ids) { try { process.kill(pid, 'SIGTERM'); } catch { /* already gone */ } }
  sleepSync(1000);
  for (const pid of ids) { if (processAlive(pid)) { try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ } } }
  sleepSync(250);
  for (const entry of fs.readdirSync('/proc').filter(name => /^\d+$/.test(name))) {
    try {
      const commandLine = fs.readFileSync(`/proc/${entry}/cmdline`, 'utf8').replace(/\0/g, ' ');
      const environ = fs.readFileSync(`/proc/${entry}/environ`, 'utf8');
      if (commandLine.includes('server.js') || !environ.includes(`ZELLIJ_SESSION_NAME=${session}\0`)) continue;
      if (commandLine.includes('disposable-agent-harness')) continue;
      process.kill(Number(entry), 'SIGKILL');
    } catch { /* The process may already be gone. */ }
  }
}

function startServer(env) {
  const child = spawn(process.execPath, [path.join(REPO_ROOT, 'server.js'), '--no-tunnel'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  const errors = [];
  child.stderr.on('data', chunk => errors.push(String(chunk)));
  return new Promise((resolve, reject) => {
    let output = '';
    const timer = setTimeout(() => reject(new Error(`server start timeout: ${output}${errors.join('')}`)), 10000);
    child.stdout.on('data', chunk => {
      output += String(chunk);
      if (output.includes('Easy MCP server on')) { clearTimeout(timer); resolve(child); }
    });
    child.once('error', reject);
    child.once('exit', code => reject(new Error(`server exited early (${code}): ${output}${errors.join('')}`)));
  });
}

function stopServer(child) {
  if (!child || (child.exitCode != null || child.signalCode != null)) return Promise.resolve();
  child.kill('SIGTERM');
  return new Promise(resolve => {
    const done = () => { clearTimeout(grace); clearInterval(reaper); resolve(); };
    const hard = () => {
      // Graceful shutdown stalled: escalate so no disposable server can
      // outlive the test that created it and rewrite removed roots.
      try { child.kill('SIGKILL'); } catch {}
      reaper = setInterval(() => { if (child.exitCode != null || child.signalCode != null) done(); }, 50);
    };
    let reaper = null;
    const grace = setTimeout(hard, 5000);
    child.once('exit', done);
  });
}

function request(port, route, { method = 'GET', body = null, admin = null, token = null } = {}) {
  return new Promise((resolve, reject) => {
    const headers = {};
    if (body != null) headers['Content-Type'] = 'application/json';
    if (admin) headers['X-Easy-Mcp-Admin'] = admin;
    if (token) headers.Authorization = `Bearer ${token}`;
    const req = http.request({ hostname: '127.0.0.1', port, path: route, method, headers }, response => {
      let text = '';
      response.setEncoding('utf8');
      response.on('data', chunk => { text += chunk; });
      response.on('end', () => {
        try { resolve({ status: response.statusCode, body: JSON.parse(text) }); } catch { resolve({ status: response.statusCode, body: text }); }
      });
    });
    req.on('error', reject);
    if (body != null) req.end(JSON.stringify(body)); else req.end();
  });
}

function waitFor(check, timeout = 15000, label = 'condition') {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const poll = () => {
      let value;
      try { value = check(); } catch { value = null; }
      if (value) return resolve(value);
      if (Date.now() - started > timeout) return reject(new Error(`timed out waiting for ${label}`));
      setTimeout(poll, 50);
    };
    poll();
  });
}

async function waitForAsync(check, timeout = 15000, label = 'condition') {
  // Async controls poll the live control plane, so a rejected promise or a
  // transient shape must not end the wait early.
  const started = Date.now();
  for (;;) {
    let value = null;
    try { value = await check(); } catch { value = null; }
    if (value) return value;
    if (Date.now() - started > timeout) throw new Error(`timed out waiting for ${label}`);
    await new Promise(resolve => setTimeout(resolve, 100));
  }
}

function writeJson(file, value) {
  // Tests mutate a durable store the same way another process would, to prove
  // the server reconciles external writes instead of trusting its own cache.
  fs.writeFileSync(file, JSON.stringify(value));
}

function readConfig(home) {
  return JSON.parse(fs.readFileSync(path.join(home, '.easy-mcp', 'config.json'), 'utf8'));
}

function processAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

function detailFor(report, agentId) {
  return (report?.details || []).find(item => item.agent_id === agentId) || null;
}

module.exports = {
  REPO_ROOT,
  tempRoot,
  shortTempRoot,
  freePort,
  writeAgentExecutable,
  spawnAgentProcess,
  paneEntry,
  writePanes,
  writeZellijShim,
  setTransportMode,
  isolatedServerEnvironment,
  serverEnvironment,
  transportEnvironment,
  createDisposableSession,
  runDisposablePane,
  listDisposablePanes,
  killDisposableSession,
  startServer,
  stopServer,
  request,
  waitFor,
  waitForAsync,
  readConfig,
  writeJson,
  processAlive,
  detailFor
};
