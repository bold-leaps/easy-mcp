#!/usr/bin/env node
/*
 * Easy MCP — Terminal User Interface (TUI)
 *
 * Provides a rich, interactive terminal dashboard to monitor and configure
 * the Easy MCP server without needing a web browser.
 *
 * Usage:
 *   node tui.js [project-folder] [--port 9494] [--token <token>] [--admin-secret <secret>]
 */
'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');
const { startManagedServer } = require('./lib/managed-server');
const crypto = require('node:crypto');
const { startTui } = require('./lib/tui');
const { loadDotEnv } = require('./lib/env');

loadDotEnv();

const args = process.argv.slice(2);
function argValue(name, fallback) {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
}

const projectArg = args.find(a => !a.startsWith('--') && ![argValue('--port', ''), argValue('--token', ''), argValue('--admin-secret', ''), argValue('--public-url', ''), argValue('--log-dir', ''), argValue('--log-verbosity', ''), argValue('--project', '')].includes(a));
const configuredProject = argValue('--project', projectArg || process.env.EASY_MCP_PROJECT || '');
const { configure: configureLogger, write: logEvent } = require('./lib/logger');
configureLogger({
  directory: argValue('--log-dir', process.env.EASY_MCP_LOG_DIR || path.join(process.cwd(), 'playground', 'logs')),
  verbosity: argValue('--log-verbosity', process.env.EASY_MCP_LOG_VERBOSITY || 'info')
});
logEvent('info', 'tui_started', { platform: process.platform });

function checkServer(port) {
  return new Promise((resolve) => {
    const req = http.get(`http://127.0.0.1:${port}/api/status`, { timeout: 1200, headers: { Accept: 'application/json' } }, (res) => {
      let raw = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { raw += chunk; });
      res.on('end', () => {
        let body = null;
        try { body = JSON.parse(raw); } catch {}
        if (res.statusCode >= 200 && res.statusCode < 300 && body?.status === 'online' && typeof body.project === 'string') {
          resolve({ ok: true, reason: 'healthy' });
        } else if (res.statusCode === 401 || res.statusCode === 403) {
          resolve({ ok: false, uncertain: true, reason: 'unauthorized_listener' });
        } else {
          resolve({ ok: false, uncertain: true, reason: 'wrong_or_incompatible_service' });
        }
      });
    });
    req.on('error', error => resolve({ ok: false, uncertain: error.code !== 'ECONNREFUSED', reason: error.code === 'ECONNREFUSED' ? 'refused' : 'probe_error' }));
    req.on('timeout', () => { req.destroy(); resolve({ ok: false, uncertain: true, reason: 'probe_timeout' }); });
  });
}

async function main() {
  const easyMcpHome = path.join(os.homedir(), '.easy-mcp');
  const serverMetaFile = path.join(easyMcpHome, 'server.json');

  let port = Number(process.env.EASY_MCP_PORT || argValue('--port', '0'));
  let token = argValue('--token', process.env.EASY_MCP_TOKEN || '');
  let adminSecret = argValue('--admin-secret', process.env.EASY_MCP_ADMIN_SECRET || '');

  if (!port) {
    try {
      const meta = JSON.parse(fs.readFileSync(serverMetaFile, 'utf8'));
      if (meta.port) port = meta.port;
      if (meta.adminSecret && !adminSecret) adminSecret = meta.adminSecret;
      if (meta.token && !token) token = meta.token;
    } catch {}
  }
  if (!port) port = 9494;

  let spawnedServer = null;
  const probe = await checkServer(port);
  const running = probe.ok;
  if (!running && !probe.uncertain && !args.includes('--no-auto-start')) {
    // Auto-start server in background
    const serverArgs = [path.join(__dirname, 'server.js'), '--port', String(port)];
    const publicUrl = argValue('--public-url', process.env.EASY_MCP_PUBLIC_URL || '');
    if (publicUrl) serverArgs.push('--public-url', publicUrl);
    const logDir = argValue('--log-dir', process.env.EASY_MCP_LOG_DIR || '');
    if (logDir) serverArgs.push('--log-dir', logDir);
    const logVerbosity = argValue('--log-verbosity', process.env.EASY_MCP_LOG_VERBOSITY || '');
    if (logVerbosity) serverArgs.push('--log-verbosity', logVerbosity);
    if (args.includes('--keep-tunnel') || process.env.EASY_MCP_KEEP_TUNNEL === '1') serverArgs.push('--keep-tunnel');
    const tunnelId = argValue('--tunnel-id', process.env.EASY_MCP_TUNNEL_ID || '');
    if (tunnelId) serverArgs.push('--tunnel-id', tunnelId);
    if (configuredProject) serverArgs.push('--project', configuredProject);
    if (args.includes('--read-only')) serverArgs.push('--read-only');
    if (args.includes('--enable-shell')) serverArgs.push('--enable-shell');
    if (args.includes('--dangerously-skip-jail')) serverArgs.push('--dangerously-skip-jail');

    const enableRestart = args.includes('--enable-self-restart') || process.env.EASY_MCP_ENABLE_SELF_RESTART === '1';
    if (enableRestart) {
      // The launcher must own stable credentials for both children.
      if (!token && publicUrl) {
        try {
          const endpoint = new URL(publicUrl);
          if (endpoint.pathname.startsWith('/mcp/')) token = decodeURIComponent(endpoint.pathname.slice('/mcp/'.length));
        } catch {}
      }
      if (!token) { try { token = fs.readFileSync(path.join(easyMcpHome, 'token'), 'utf8').trim(); } catch {} }
      if (!token) token = crypto.randomBytes(24).toString('hex');
      if (!adminSecret) adminSecret = crypto.randomBytes(32).toString('hex');
    }
    spawnedServer = startManagedServer({ args: serverArgs, enabled: enableRestart,
      env: {
        ...process.env,
        EASY_MCP_PORT: String(port),
        ...(enableRestart ? { EASY_MCP_TOKEN: token, EASY_MCP_ADMIN_SECRET: adminSecret } : {}),
        ...(projectArg ? { EASY_MCP_PROJECT: path.resolve(projectArg) } : {})
      },
      stdio: ['ignore', 'ignore', 'ignore']
    });

    // Wait for server to come up
    for (let i = 0; i < 30; i++) {
      await new Promise(r => setTimeout(r, 100));
      if ((await checkServer(port)).ok) break;
    }

    // Reload credentials written by server
    try {
      const meta = JSON.parse(fs.readFileSync(serverMetaFile, 'utf8'));
      if (meta.adminSecret) adminSecret = meta.adminSecret;
      if (meta.token) token = meta.token;
    } catch {}
  }

  const handle = startTui({
    port,
    adminSecret,
    token,
    onExit: () => {
      if (spawnedServer) {
        try { spawnedServer.stop(); } catch {}
      }
      process.exit(0);
    }
  });

  // If user provided a projectArg on CLI and server was already running, switch to it
  if (configuredProject && running) {
    setTimeout(() => {
      handle.client.setProject(path.resolve(configuredProject)).catch(() => {});
    }, 200);
  }
}

main().catch(err => {
  console.error('TUI failed to start:', err.message);
  process.exit(1);
});
