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
 *                    [--dangerously-skip-jail]  (no folder jail: whole machine)
 */
'use strict';

const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { loadDotEnv } = require('./lib/env');

loadDotEnv();

const {
  checkForUpdate,
  openBrowser,
  findFreePort,
  killOldInstances
} = require('./lib/launcher');
const { startTui } = require('./lib/tui');

let VERSION = '0.0.0';
try {
  VERSION = JSON.parse(fs.readFileSync(path.join(__dirname, 'package.json'), 'utf8')).version || VERSION;
} catch {}

const args = process.argv.slice(2);
function argValue(name, fallback) {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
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
const NO_TUNNEL = args.includes('--no-tunnel');
const PUBLIC_URL = argValue('--public-url', process.env.EASY_MCP_PUBLIC_URL || '').replace(/\/+$/, '');
const LOG_DIR = argValue('--log-dir', process.env.EASY_MCP_LOG_DIR || '');
const LOG_VERBOSITY = argValue('--log-verbosity', process.env.EASY_MCP_LOG_VERBOSITY || '');
const TUNNEL_MODE = NO_TUNNEL ? 'none' : args.includes('--funnel') ? 'funnel' : args.includes('--cloudflare') ? 'cloudflare' : '';
const USE_TUI = args.includes('--tui');
const NO_OPEN = args.includes('--no-open') || USE_TUI;
const projectArg = args.find(a => !a.startsWith('--') && ![argValue('--port', ''), argValue('--token', ''), argValue('--public-url', ''), argValue('--log-dir', ''), argValue('--log-verbosity', ''), argValue('--project', '')].includes(a));
const SKIP_JAIL = args.includes('--dangerously-skip-jail');
const projectDir = path.resolve(argValue('--project', projectArg || process.env.EASY_MCP_PROJECT || (SKIP_JAIL ? path.parse(process.cwd()).root : process.cwd())));

async function main() {
  killOldInstances(PORT);
  await new Promise(r => setTimeout(r, 400));
  PORT = await findFreePort(PORT);
  if (!fs.existsSync(projectDir)) {
    console.error(`Project folder does not exist: ${projectDir}`);
    process.exit(1);
  }

  const serverArgs = [path.join(__dirname, 'server.js')];
  if (args.includes('--read-only')) serverArgs.push('--read-only');
  if (args.includes('--enable-shell')) serverArgs.push('--enable-shell');
  if (args.includes('--disable-shell')) serverArgs.push('--disable-shell');
  if (SKIP_JAIL) serverArgs.push('--dangerously-skip-jail');
  const server = spawn(process.execPath, serverArgs, {
    env: {
      ...process.env,
      EASY_MCP_PORT: String(PORT),
      EASY_MCP_TOKEN: TOKEN,
      EASY_MCP_PROJECT: projectDir,
      ...(PUBLIC_URL ? { EASY_MCP_PUBLIC_URL: PUBLIC_URL } : {}),
      ...(LOG_DIR ? { EASY_MCP_LOG_DIR: LOG_DIR } : {}),
      ...(LOG_VERBOSITY ? { EASY_MCP_LOG_VERBOSITY: LOG_VERBOSITY } : {}),
      ...(TUNNEL_MODE ? { EASY_MCP_TUNNEL: TUNNEL_MODE } : {})
    },
    stdio: USE_TUI ? ['ignore', 'ignore', 'pipe'] : ['ignore', 'pipe', 'pipe']
  });

  if (!USE_TUI) {
    server.stdout.on('data', d => process.stdout.write(d));
  }
  server.stderr.on('data', d => {
    if (!USE_TUI) process.stderr.write(d);
  });

  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    try { server.kill('SIGTERM'); } catch {}
    setTimeout(() => process.exit(0), 1500).unref();
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  server.on('exit', (code) => { if (!stopping) process.exit(code ?? 0); });

  if (USE_TUI) {
    // Launch TUI in the active terminal
    setTimeout(() => {
      startTui({ port: PORT, token: TOKEN, onExit: stop });
    }, 500);
  } else {
    const localDashboard = `http://127.0.0.1:${PORT}/?token=${TOKEN}`;
    console.log(`Easy MCP v${VERSION}`);
    console.log(`Project:   ${projectDir}`);
    checkForUpdate(VERSION);
    if (SKIP_JAIL) console.log('WARNING: --dangerously-skip-jail is ON. The AI can read, write and run commands anywhere on this machine.');
    console.log(`Dashboard: ${localDashboard}`);

    if (!NO_OPEN) setTimeout(() => openBrowser(localDashboard), 800);
    console.log('Press Ctrl+C to stop.');
  }
}

main().catch(err => { console.error(err.message); process.exit(1); });
