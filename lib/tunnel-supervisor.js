#!/usr/bin/env node
'use strict';

// Owns a kept cloudflared process after the Easy MCP server exits. Keeping the
// supervisor as the registered PID means an eventual cloudflared failure is
// observed with its exit code, signal, and final diagnostic output.
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const easyMcpHome = path.join(os.homedir(), '.easy-mcp');
const { updateTunnelByPid } = require('./tunnel-registry');
const { configure, write: logEvent } = require('./logger');

function argValue(name, fallback = '') {
  const args = process.argv.slice(2);
  const index = args.indexOf(name);
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
}

const port = Number(argValue('--port', process.env.EASY_MCP_PORT || '9494'));
const protocol = ['auto', 'quic', 'http2'].includes(String(argValue('--protocol', process.env.EASY_MCP_CLOUDFLARED_PROTOCOL || 'http2')).toLowerCase())
  ? String(argValue('--protocol', process.env.EASY_MCP_CLOUDFLARED_PROTOCOL || 'http2')).toLowerCase()
  : 'http2';
const logDir = process.env.EASY_MCP_LOG_DIR || path.join(process.cwd(), 'playground', 'logs');
const verbosity = process.env.EASY_MCP_LOG_VERBOSITY || 'info';
configure({ directory: logDir, verbosity });

const bin = path.join(easyMcpHome, 'bin', process.platform === 'win32' ? 'cloudflared.exe' : 'cloudflared');
let child = null;
let stopping = false;
let restartTimer = null;
let lastOutput = [];

function remember(line) {
  lastOutput.push(line.slice(0, 500));
  if (lastOutput.length > 12) lastOutput.shift();
}

function handleOutput(data, stream) {
  for (const raw of String(data).split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    remember(line);
    logEvent('debug', 'tunnel_supervisor_output', { stream, line });
    const match = line.match(/https:\/\/(?!api\.)[a-z0-9-]+\.trycloudflare\.com/i);
    if (match) {
      updateTunnelByPid(process.pid, { url: match[0] });
      logEvent('info', 'tunnel_supervisor_url_discovered', { pid: process.pid, url_host: new URL(match[0]).host });
    }
  }
}

function startChild() {
  if (stopping) return;
  lastOutput = [];
  child = spawn(bin, ['tunnel', '--protocol', protocol, '--url', `http://127.0.0.1:${port}`], {
    stdio: ['ignore', 'pipe', 'pipe']
  });
  logEvent('info', 'tunnel_supervisor_child_started', { supervisor_pid: process.pid, pid: child.pid, port, protocol });
  child.stdout.on('data', data => handleOutput(data, 'stdout'));
  child.stderr.on('data', data => handleOutput(data, 'stderr'));
  child.on('error', error => logEvent('error', 'tunnel_supervisor_child_error', { pid: child?.pid || null, error: error.message }));
  child.on('exit', (code, signal) => {
    const exitedPid = child?.pid || null;
    child = null;
    logEvent(stopping ? 'info' : 'error', 'tunnel_supervisor_child_exited', {
      supervisor_pid: process.pid,
      pid: exitedPid,
      exit_code: code,
      signal: signal || null,
      restarting: !stopping,
      last_output: lastOutput
    });
    if (!stopping) {
      restartTimer = setTimeout(() => { restartTimer = null; startChild(); }, 2000);
      restartTimer.unref?.();
    } else {
      process.exit(code == null ? 0 : code);
    }
  });
}

function shutdown(signal) {
  if (stopping) return;
  stopping = true;
  if (restartTimer) clearTimeout(restartTimer);
  logEvent('info', 'tunnel_supervisor_stopping', { signal, pid: process.pid, child_pid: child?.pid || null });
  if (child) {
    try { child.kill('SIGTERM'); } catch {}
    setTimeout(() => process.exit(0), 1500).unref();
  } else {
    process.exit(0);
  }
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('uncaughtException', error => {
  logEvent('error', 'tunnel_supervisor_uncaught_exception', { error: error.stack || error.message });
  shutdown('uncaughtException');
});

logEvent('info', 'tunnel_supervisor_started', { pid: process.pid, port, protocol, bin });
startChild();
