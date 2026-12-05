'use strict';

const { execFile } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

// Read-only diagnostics. Never print environment contents, credentials,
// pane metadata, subprocess stderr, or authenticated endpoint URLs.
function probe(binary, args, env) {
  return new Promise(resolve => {
    execFile(binary, args, { env, timeout: 2000, killSignal: 'SIGKILL', maxBuffer: 1024 * 1024 },
      (error, stdout) => resolve(error ? { ok: false, code: error.killed ? 'timeout' : error.code === 'ENOENT' ? 'missing_binary' : 'failed' } : { ok: true, stdout }));
  });
}
function localHealth(port, credential) {
  return new Promise(resolve => {
    const payload = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {
      protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'easy-mcp-doctor', version: '1' } } });
    const req = http.request({ hostname: '127.0.0.1', port, path: '/mcp', method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'Content-Length': Buffer.byteLength(payload),
        ...(credential ? { Authorization: 'Bearer ' + credential } : {}) } }, res => {
      let body = '';
      res.on('data', chunk => { body += chunk; if (body.length > 65536) req.destroy(); });
      res.on('end', () => {
        let initialized = false;
        try { const json = JSON.parse(body); initialized = json.id === 1 && json.result?.serverInfo?.name === 'Easy MCP'; } catch {}
        resolve({ status: res.statusCode, initialized });
      });
      res.on('error', () => resolve({ status: null, reason: 'response_failed' }));
    });
    const timer = setTimeout(() => req.destroy(new Error('timeout')), 2500);
    req.on('close', () => clearTimeout(timer));
    req.on('error', error => resolve({ status: null, reason: error.code === 'ECONNREFUSED' ? 'not_listening' : 'unresponsive' }));
    req.end(payload);
  });
}
async function inspect({ env = process.env, home = os.homedir(), port = Number(env.EASY_MCP_PORT || 9494), run = probe, health = localHealth } = {}) {
  const checks = [];
  const add = (name, state, detail, fix) => checks.push({ name, state, detail, ...(fix && state !== 'ok' ? { fix } : {}) });
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid doctor port');
  add('node', Number(process.versions.node.split('.')[0]) >= 18 ? 'ok' : 'error', 'Node ' + process.versions.node, 'Use Node.js 18 or newer.');
  const binary = env.EASY_MCP_ZELLIJ_BIN || 'zellij';
  const session = env.EASY_MCP_ZELLIJ_SESSION || env.ZELLIJ_SESSION_NAME;
  const version = await run(binary, ['--version'], env);
  add('zellij_binary', version.ok ? 'ok' : 'warning', version.ok ? 'Executable responds' : version.code, 'Install or repair Zellij if terminal agents are needed.');
  if (env.ZELLIJ && session && version.ok) {
    const inventory = ['action', 'list-panes', '--all', '--command', '--state', '--tab', '--json'];
    const explicit = await run(binary, ['--session', session, ...inventory], env);
    let valid = false;
    try { valid = explicit.ok && Array.isArray(JSON.parse(explicit.stdout)); } catch {}
    add('zellij_inventory', valid ? 'ok' : 'error', valid ? 'Explicit session inventory responds' : explicit.code || 'invalid_inventory',
      'Check the current Zellij session; use explicit session binding or temporarily launch without Zellij integration.');
    if (!env.EASY_MCP_ZELLIJ_SESSION) add('zellij_binding', 'warning', 'No explicit override; current session name will be used automatically.',
      'For older releases launch with EASY_MCP_ZELLIJ_SESSION="$ZELLIJ_SESSION_NAME".');
  } else add('zellij_inventory', 'warning', 'No verified current Zellij session', 'Run inside the intended Zellij session if agents are needed.');
  let meta = null;
  try { const file = path.join(home, '.easy-mcp', 'server.json'); if (fs.statSync(file).size <= 65536) meta = JSON.parse(fs.readFileSync(file, 'utf8')); } catch {}
  const response = await health(port, meta?.port === port && typeof meta.token === 'string' ? meta.token : null);
  add('local_http', response.status === 200 && response.initialized ? 'ok' : response.status === 401 ? 'warning' : 'error',
    response.status ? 'HTTP ' + response.status + (response.initialized ? ' MCP initialized' : ' (initialization not verified)') : response.reason,
    response.status === 401 ? 'Check the active server metadata and credential; do not paste credentials into reports.' : 'Check the launcher output, port ownership and Zellij inventory; do not kill an unidentified listener.');
  const bundled = path.join(home, '.easy-mcp', 'bin', process.platform === 'win32' ? 'cloudflared.exe' : 'cloudflared');
  const cf = await run(fs.existsSync(bundled) ? bundled : 'cloudflared', ['--version'], env);
  add('cloudflared', cf.ok ? 'ok' : 'warning', cf.ok ? 'Executable responds' : cf.code, 'Install or repair cloudflared only if using a quick tunnel.');
  // Registry evidence is local process evidence only, not public reachability.
  let registry = null;
  try {
    const file = path.join(home, '.easy-mcp', 'quick-tunnels.json');
    if (fs.statSync(file).size <= 1048576) registry = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {}
  if (Array.isArray(registry)) {
    const entries = registry.filter(e => e?.port === port && e.kind === 'cloudflare-quick');
    const live = entries.filter(e => {
      if (!Number.isSafeInteger(e.pid) || e.pid < 2) return false;
      try {
        process.kill(e.pid, 0);
        if (process.platform !== 'linux') return false;
        const cmd = fs.readFileSync('/proc/' + e.pid + '/cmdline', 'utf8').split('\0');
        return cmd.some(arg => path.basename(arg) === 'tunnel-supervisor.js');
      } catch { return false; }
    });
    if (entries.length) add('kept_tunnel', live.length === 1 ? 'ok' : 'warning',
      live.length + ' matching live supervisor(s); public reachability not tested',
      'Check the retained tunnel in the launcher; do not terminate or recreate a tunnel blindly.');
  }
  return { port, checks, ok: !checks.some(c => c.state === 'error') };
}
async function main(args) {
  const index = args.indexOf('--port');
  const result = await inspect({ ...(index >= 0 ? { port: Number(args[index + 1]) } : {}) });
  if (args.includes('--json')) console.log(JSON.stringify(result, null, 2));
  else for (const c of result.checks) {
    console.log(c.state.toUpperCase() + ' ' + c.name + ': ' + c.detail);
    if (c.state !== 'ok' && c.fix) console.log('  Suggested fix: ' + c.fix);
  }
  process.exitCode = result.ok ? 0 : 1;
}
module.exports = { inspect, main };
