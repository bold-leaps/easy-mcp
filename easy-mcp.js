#!/usr/bin/env node
/*
 * Easy MCP — launcher
 *
 * Starts the MCP server, opens a Cloudflare quick tunnel, and opens the
 * web dashboard in your browser or a terminal UI (TUI).
 *
 * Usage:
 *   node easy-mcp.js [project-folder] [--project DIR] [--port 9494] [--public-url URL] [--log-dir DIR] [--log-verbosity LEVEL] [--funnel] [--no-tunnel] [--no-open]
 *                    [--tui] [--read-only] [--enable-shell] [--token <token>]
 *                    [--keep-tunnel] [--tunnel-id ID] [--cloudflare-protocol PROTOCOL] [--dangerously-skip-jail]
 *                    [--list-tunnels] [--terminate-tunnel ID] [--terminate-all-tunnels]
 */
'use strict';

const { startManagedServer } = require('./lib/managed-server');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { waitForLocalServer } = require('./lib/launcher-readiness');
const { loadDotEnv } = require('./lib/env');
const { configure: configureLogger, write: logEvent } = require('./lib/logger');

loadDotEnv();

const {
  checkForUpdate,
  openBrowser,
  findFreePort,
  killOldInstances
} = require('./lib/launcher');
const { startTui } = require('./lib/tui');
const { listTunnels, findTunnel, terminateTunnel, terminateAllTunnels } = require('./lib/tunnel-registry');



let VERSION = '0.0.0';
try {
  VERSION = JSON.parse(fs.readFileSync(path.join(__dirname, 'package.json'), 'utf8')).version || VERSION;
} catch {}

const args = process.argv.slice(2);
function argValue(name, fallback) {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
}

const LOG_DIR = argValue('--log-dir', process.env.EASY_MCP_LOG_DIR || path.join(process.cwd(), 'playground', 'logs'));
const LOG_VERBOSITY = argValue('--log-verbosity', process.env.EASY_MCP_LOG_VERBOSITY || 'info');
if (args[0] === 'doctor' || args.includes('--doctor')) {
  require('./lib/doctor').main(args).catch(() => { console.error('Doctor failed: invalid options or local environment'); process.exitCode = 1; });
  return;
}

configureLogger({ directory: LOG_DIR, verbosity: LOG_VERBOSITY });

if (args.includes('--list-tunnels')) {
  console.log(JSON.stringify(listTunnels(), null, 2));
  process.exit(0);
}
if (args.includes('--terminate-all-tunnels')) {
  console.log(JSON.stringify(terminateAllTunnels(), null, 2));
  process.exit(0);
}
if (args.includes('--terminate-tunnel')) {
  console.log(JSON.stringify(terminateTunnel(argValue('--terminate-tunnel', '')), null, 2));
  process.exit(0);
}

let PORT = Number(argValue('--port', '9494'));

function loadToken() {
  let endpointToken = '';
  try {
    const configured = new URL(argValue('--public-url', process.env.EASY_MCP_PUBLIC_URL || ''));
    if (configured.pathname.startsWith('/mcp/')) endpointToken = decodeURIComponent(configured.pathname.slice('/mcp/'.length));
  } catch {}
  const fromArg = argValue('--token', process.env.EASY_MCP_TOKEN || endpointToken);
  if (fromArg) return fromArg;
  const tokenFile = path.join(os.homedir(), '.easy-mcp', 'token');
  if (!args.includes('--rotate-token')) {
    try {
      const saved = fs.readFileSync(tokenFile, 'utf8').trim();
      if (/^[0-9a-f]{32,}$/.test(saved)) return saved;
    } catch {}
  }
  const fresh = crypto.randomBytes(24).toString('hex');
  try {
    fs.mkdirSync(path.dirname(tokenFile), { recursive: true });
    fs.writeFileSync(tokenFile, fresh + '\n', { mode: 0o600 });
  } catch {}
  return fresh;
}

const TOKEN = loadToken();
const ADMIN_SECRET = process.env.EASY_MCP_ADMIN_SECRET || crypto.randomBytes(32).toString('hex');
const NO_TUNNEL = args.includes('--no-tunnel');
const TUNNEL_ID = argValue('--tunnel-id', process.env.EASY_MCP_TUNNEL_ID || '');
const KEEP_TUNNEL = args.includes('--keep-tunnel') || process.env.EASY_MCP_KEEP_TUNNEL === '1' || Boolean(TUNNEL_ID);
const CLOUDFLARED_PROTOCOL = argValue('--cloudflare-protocol', process.env.EASY_MCP_CLOUDFLARED_PROTOCOL || 'http2');
const PUBLIC_URL = argValue('--public-url', process.env.EASY_MCP_PUBLIC_URL || '').replace(/\/+$/, '');
const TUNNEL_MODE = NO_TUNNEL ? 'none' : args.includes('--funnel') ? 'funnel' : args.includes('--cloudflare') ? 'cloudflare' : '';
// Keeping a quick tunnel is an explicit request to run Cloudflare mode. Do
// not let an older dashboard selection of "none" silently override it on the
// next invocation.
const EFFECTIVE_TUNNEL_MODE = TUNNEL_MODE || (KEEP_TUNNEL ? 'cloudflare' : '');
const USE_TUI = args.includes('--tui');
const ENABLE_RESTART = args.includes('--enable-self-restart') || process.env.EASY_MCP_ENABLE_SELF_RESTART === '1';
const NO_OPEN = args.includes('--no-open') || USE_TUI;
const projectArg = args.find(a => !a.startsWith('--') && ![argValue('--port', ''), argValue('--token', ''), argValue('--public-url', ''), argValue('--log-dir', ''), argValue('--log-verbosity', ''), argValue('--project', '')].includes(a));
const SKIP_JAIL = args.includes('--dangerously-skip-jail');
const projectDir = path.resolve(argValue('--project', projectArg || process.env.EASY_MCP_PROJECT || (SKIP_JAIL ? path.parse(process.cwd()).root : process.cwd())));

async function main() {
  const configuredUrl = args.includes('--cloudflare') ? '' : PUBLIC_URL;
  const knownTunnels = KEEP_TUNNEL ? listTunnels() : [];
  const projectTunnels = knownTunnels.filter(tunnel => tunnel.project && tunnel.project === projectDir);
  const urlHost = value => { try { return new URL(value).host; } catch { return ''; } };
  logEvent('debug', 'tunnel_selection_started', {
    keep_tunnel: KEEP_TUNNEL,
    requested_tunnel_id: Boolean(TUNNEL_ID),
    effective_tunnel_mode: EFFECTIVE_TUNNEL_MODE || 'persisted',
    configured_url_host: urlHost(configuredUrl),
    project: projectDir,
    known_tunnel_count: knownTunnels.length,
    project_tunnel_count: projectTunnels.length
  });
  const reusableTunnel = KEEP_TUNNEL
    ? (findTunnel({ id: TUNNEL_ID || undefined, url: TUNNEL_ID ? undefined : configuredUrl || undefined }) || (!TUNNEL_ID && projectTunnels.length === 1 ? projectTunnels[0] : (!TUNNEL_ID && !projectTunnels.length && knownTunnels.length === 1 ? knownTunnels[0] : null)))
    : null;
  if (KEEP_TUNNEL && TUNNEL_ID && !reusableTunnel) {
    logEvent('warn', 'tunnel_reuse_miss_requested_id', { project: projectDir });
    console.warn(`Warning: requested quick tunnel ${TUNNEL_ID} is no longer available; creating a new quick tunnel.`);
  }
  if (KEEP_TUNNEL && !TUNNEL_ID && projectTunnels.length > 1 && !reusableTunnel) {
    logEvent('warn', 'tunnel_reuse_ambiguous', { project: projectDir, project_tunnel_count: projectTunnels.length });
    console.warn(`Warning: multiple kept quick tunnels belong to ${projectDir}; use --tunnel-id ID to select one. Creating a new quick tunnel.`);
  }
  if (reusableTunnel) logEvent('info', 'tunnel_reused', { tunnel_id: reusableTunnel.id, pid: reusableTunnel.pid, port: reusableTunnel.port, project: reusableTunnel.project, url_host: urlHost(reusableTunnel.url) });
  else if (KEEP_TUNNEL) logEvent('warn', 'tunnel_reuse_unavailable_creating_new', { project: projectDir, known_tunnel_count: knownTunnels.length, project_tunnel_count: projectTunnels.length });
  const requestedUrl = reusableTunnel ? reusableTunnel.url : (KEEP_TUNNEL ? '' : configuredUrl);
  if (reusableTunnel) PORT = reusableTunnel.port;
  // A managed launcher never takes ownership by killing unrelated old
  // listeners. The owner stops the previous launcher once at bootstrap.
  if (!ENABLE_RESTART) killOldInstances(PORT, { preserveTunnelPids: reusableTunnel ? [reusableTunnel.pid] : [] });
  await new Promise(r => setTimeout(r, 400));
  if (!reusableTunnel) PORT = await findFreePort(PORT);
  if (!fs.existsSync(projectDir)) {
    console.error(`Project folder does not exist: ${projectDir}`);
    process.exit(1);
  }

  const serverArgs = [path.join(__dirname, 'server.js')];
  if (args.includes('--read-only')) serverArgs.push('--read-only');
  if (args.includes('--enable-shell')) serverArgs.push('--enable-shell');
  if (args.includes('--disable-shell')) serverArgs.push('--disable-shell');
  if (SKIP_JAIL) serverArgs.push('--dangerously-skip-jail');
  let stopping = false;
  let startupComplete = false;
  const managedServer = startManagedServer({ args: serverArgs, enabled: ENABLE_RESTART,
    env: {
      ...process.env,
      EASY_MCP_PORT: String(PORT),
      EASY_MCP_TOKEN: TOKEN,
      EASY_MCP_ADMIN_SECRET: ADMIN_SECRET,
      EASY_MCP_PROJECT: projectDir,
      EASY_MCP_PUBLIC_URL: reusableTunnel ? reusableTunnel.url : requestedUrl,
      EASY_MCP_KEEP_TUNNEL: KEEP_TUNNEL ? '1' : '0',
      EASY_MCP_TUNNEL_ID: reusableTunnel ? reusableTunnel.id : TUNNEL_ID,
      EASY_MCP_CLOUDFLARED_PROTOCOL: CLOUDFLARED_PROTOCOL,
      ...(LOG_DIR ? { EASY_MCP_LOG_DIR: LOG_DIR } : {}),
      ...(LOG_VERBOSITY ? { EASY_MCP_LOG_VERBOSITY: LOG_VERBOSITY } : {}),
      ...(EFFECTIVE_TUNNEL_MODE ? { EASY_MCP_TUNNEL: EFFECTIVE_TUNNEL_MODE } : {})
    },
    stdio: USE_TUI ? ['ignore', 'ignore', 'pipe'] : ['ignore', 'pipe', 'pipe'],
    onChild: child => {
      if (!USE_TUI) child.stdout?.on('data', d => process.stdout.write(d));
      child.stderr?.on('data', d => process.stderr.write(d));
    },
    onExit: (code, signal) => {
      if (!startupComplete) return;
      if (!stopping) process.exit(code ?? (signal ? 1 : 0));
    }
  });

  const stop = () => {
    if (stopping) return;
    stopping = true;
    managedServer.stop();
    setTimeout(() => process.exit(0), 1500).unref();
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);

  try {
    await waitForLocalServer(PORT, TOKEN, ADMIN_SECRET, managedServer.child);
    startupComplete = true;
  } catch (error) {
    stop();
    throw error;
  }

  if (USE_TUI) {
    // Launch TUI only after this launcher's child proves its identity.
    startTui({ port: PORT, token: TOKEN, adminSecret: ADMIN_SECRET, onExit: stop });
  } else {
    const localDashboard = `http://127.0.0.1:${PORT}/?token=${TOKEN}`;
    console.log(`Easy MCP v${VERSION}`);
    console.log(`Project:   ${projectDir}`);
    if (!args.includes('--no-update-check')) checkForUpdate(VERSION);
    if (SKIP_JAIL) console.log('WARNING: --dangerously-skip-jail is ON. The AI can read, write and run commands anywhere on this machine.');
    console.log(`Dashboard: ${localDashboard}`);

    if (!NO_OPEN) setTimeout(() => openBrowser(localDashboard), 800);
    console.log('Press Ctrl+C to stop.');
  }
}

main().catch(err => { console.error(err.message); process.exit(1); });
