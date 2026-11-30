'use strict';

const fs = require('fs');
const path = require('path');
const https = require('https');
const { spawn, spawnSync } = require('child_process');
const { easyMcpHome, saveConfig } = require('./config');
const { registerTunnel, updateTunnel, terminateTunnel, findTunnel } = require('./tunnel-registry');
const { write: logEvent } = require('./logger');

let tunnelProc = null;
let monitorTimer = null;
let recoveryTimer = null;
let tunnelGeneration = 0;

function clearTunnelWatch() {
  tunnelGeneration += 1;
  if (monitorTimer) clearInterval(monitorTimer);
  if (recoveryTimer) clearTimeout(recoveryTimer);
  monitorTimer = null;
  recoveryTimer = null;
}

function scheduleRecovery(state, port, token, reason) {
  if (!state.keepTunnel || state.tunnelMode === 'none' || recoveryTimer) return;
  const generation = tunnelGeneration;
  logEvent('warn', 'tunnel_recovery_scheduled', { reason, tunnel_id: state.tunnelId, delay_ms: 2000 });
  recoveryTimer = setTimeout(async () => {
    recoveryTimer = null;
    if (!state.keepTunnel || generation !== tunnelGeneration) return;
    const oldTunnelId = state.tunnelId;
    state.publicUrl = '';
    state.publicMcpUrl = '';
    state.tunnelId = null;
    state.tunnelError = reason;
    logEvent('warn', 'tunnel_recovery_started', { reason, old_tunnel_id: oldTunnelId });
    try {
      await startTunnel('cloudflare', port, token, state);
      logEvent('info', 'tunnel_recovery_completed', { tunnel_id: state.tunnelId, port });
    } catch (error) {
      state.tunnelError = error.message;
      logEvent('error', 'tunnel_recovery_failed', { reason: error.code || error.message });
      scheduleRecovery(state, port, token, error.code || 'restart_failed');
    }
  }, 2000);
  recoveryTimer.unref?.();
}

function watchKeptTunnel(state, port, token) {
  if (!state.keepTunnel || !state.tunnelId) return;
  if (monitorTimer) clearInterval(monitorTimer);
  const generation = tunnelGeneration;
  monitorTimer = setInterval(() => {
    if (generation !== tunnelGeneration || !state.keepTunnel || !state.tunnelId) return;
    const live = findTunnel({ id: state.tunnelId });
    if (!live) {
      logEvent('error', 'tunnel_watch_detected_dead', { tunnel_id: state.tunnelId, port });
      scheduleRecovery(state, port, token, 'kept_tunnel_process_exited');
    }
  }, 5000);
  monitorTimer.unref?.();
}

function cloudflaredPath() {
  return path.join(easyMcpHome, 'bin', process.platform === 'win32' ? 'cloudflared.exe' : 'cloudflared');
}

function ensureCloudflared() {
  const bin = cloudflaredPath();
  if (fs.existsSync(bin)) return Promise.resolve(bin);
  const base = 'https://github.com/cloudflare/cloudflared/releases/latest/download/';
  const name = process.platform === 'win32' ? 'cloudflared-windows-amd64.exe'
    : process.platform === 'darwin' ? (process.arch === 'arm64' ? 'cloudflared-darwin-arm64.tgz' : 'cloudflared-darwin-amd64.tgz')
    : (process.arch === 'arm64' ? 'cloudflared-linux-arm64' : 'cloudflared-linux-amd64');
  fs.mkdirSync(path.dirname(bin), { recursive: true });
  const tmp = bin + '.tmp';
  return new Promise((resolve, reject) => {
    const get = (url) => https.get(url, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) return get(res.headers.location);
      if (res.statusCode !== 200) return reject(new Error('cloudflared download failed: HTTP ' + res.statusCode));
      const out = fs.createWriteStream(tmp);
      res.pipe(out);
      out.on('finish', () => {
        try {
          if (name.endsWith('.tgz')) {
            // macOS builds ship as a tarball containing the cloudflared binary.
            const dir = path.dirname(bin);
            const r = spawnSync('tar', ['-xzf', tmp, '-C', dir], { stdio: 'ignore' });
            if (r.status !== 0) return reject(new Error('cloudflared extract failed'));
            const extracted = path.join(dir, 'cloudflared');
            if (extracted !== bin && fs.existsSync(extracted)) fs.renameSync(extracted, bin);
            try { fs.unlinkSync(tmp); } catch {}
          } else {
            fs.renameSync(tmp, bin);
          }
          if (process.platform !== 'win32') fs.chmodSync(bin, 0o755);
          resolve(bin);
        } catch (e) { reject(e); }
      });
      out.on('error', reject);
    }).on('error', reject);
    get(base + name);
  });
}

function stopTunnel(state, { force = false } = {}) {
  clearTunnelWatch();
  if (tunnelProc && state.keepTunnel && !force) {
    logEvent('info', 'tunnel_detached_for_reuse', { tunnel_id: state.tunnelId, pid: tunnelProc.pid, keep_tunnel: true });
    try { tunnelProc.unref(); } catch {}
    tunnelProc = null;
    return;
  }
  if (force && state.tunnelId) {
    logEvent('info', 'tunnel_force_termination_requested', { tunnel_id: state.tunnelId });
    try { terminateTunnel(state.tunnelId); } catch {}
  }
  if (tunnelProc) {
    try { tunnelProc.kill(); } catch {}
    tunnelProc = null;
  }
  // Note: Funnel is left ON in tailscaled when switching away — turning it off
  // requires the Tailscale owner's session, and it proxies the same port anyway.
  state.publicUrl = '';
  state.publicMcpUrl = '';
  state.tunnelId = null;
}

async function startTunnel(mode, port, token, state) {
  clearTunnelWatch();
  state.tunnelError = '';
  if (state.publicUrl) {
    state.tunnelMode = 'custom';
    watchKeptTunnel(state, port, token);
    console.log(`MCP link:  ${state.publicMcpUrl || `${state.publicUrl}/mcp/${token}`}`);
    return;
  }
  if (mode === 'none') {
    state.tunnelMode = 'none';
    return;
  }
  if (mode === 'funnel') {
    try { spawnSync('tailscale', ['funnel', '--bg', String(port)], { stdio: 'ignore', timeout: 20000 }); } catch {}
    let dnsName = '';
    try {
      const st = spawnSync('tailscale', ['status', '--json'], { encoding: 'utf8', timeout: 15000 });
      dnsName = JSON.parse(st.stdout || '{}').Self?.DNSName?.replace(/\.$/, '') || '';
    } catch {}
    dnsName = dnsName || process.env.EASY_MCP_FUNNEL_HOST || '';
    if (!dnsName) {
      state.tunnelError = 'Tailscale not found or not signed in. Install: https://tailscale.com/download';
      state.tunnelMode = 'funnel';
      return;
    }
    state.tunnelMode = 'funnel';
    state.publicUrl = 'https://' + dnsName;
    console.log(`MCP link:  ${state.publicUrl}/mcp/${token}`);
    return;
  }

  // cloudflare
  state.tunnelMode = 'cloudflare';
  const bin = await ensureCloudflared();
  tunnelProc = spawn(bin, ['tunnel', '--url', `http://127.0.0.1:${port}`], { stdio: ['ignore', 'pipe', 'pipe'], detached: Boolean(state.keepTunnel) });
  logEvent('info', 'tunnel_process_started', { pid: tunnelProc.pid, port, keep_tunnel: Boolean(state.keepTunnel), project: state.projectRoot });
  const tunnelEntry = state.keepTunnel ? registerTunnel({ pid: tunnelProc.pid, port, project: state.projectRoot }) : null;
  if (tunnelEntry) state.tunnelId = tunnelEntry.id;
  let lastErr = '';
  const processGeneration = tunnelGeneration;
  const onData = (d) => {
    const str = String(d);
    for (const line of str.split('\n').map(value => value.trim()).filter(Boolean)) {
      if (/error|failed|err|connected|quick tunnel/i.test(line)) logEvent('debug', 'tunnel_process_output', { line: line.slice(0, 300) });
    }
    if (str.includes('429')) {
      lastErr = 'Cloudflare quick tunnel rate-limited (HTTP 429)';
    } else if (!lastErr && (str.toLowerCase().includes('failed') || str.toLowerCase().includes('error'))) {
      const match = str.split('\n').find(l => l.includes('failed') || l.includes('error') || l.includes('ERR'));
      if (match) lastErr = match.trim();
    }
    const m = str.match(/https:\/\/(?!api\.)[a-z0-9-]+\.trycloudflare\.com/);
    if (m && !state.publicUrl) {
      state.publicUrl = m[0];
      logEvent('info', 'tunnel_url_discovered', { pid: tunnelProc.pid, url_host: new URL(state.publicUrl).host, tunnel_id: tunnelEntry?.id || null });
      if (tunnelEntry) updateTunnel(tunnelEntry.id, { url: state.publicUrl });
      console.log(`MCP link:  ${state.publicUrl}/mcp/${token}`);
    }
  };
  tunnelProc.stdout.on('data', onData);
  tunnelProc.stderr.on('data', onData);
  if (state.keepTunnel) tunnelProc.unref();
  const spawnedProcess = tunnelProc;
  tunnelProc.on('exit', (code, signal) => {
    const exitedPid = spawnedProcess.pid;
    tunnelProc = null;
    logEvent('error', 'tunnel_process_exited', { pid: exitedPid, tunnel_id: tunnelEntry?.id || null, exit_code: code, signal: signal || null, reason: lastErr || 'process_exit' });
    if (!state.publicUrl) {
      state.tunnelError = lastErr || 'Cloudflare tunnel failed to start (no internet route?)';
    }
    if (state.keepTunnel && processGeneration === tunnelGeneration) scheduleRecovery(state, port, token, lastErr || 'kept_tunnel_process_exited');
  });
  watchKeptTunnel(state, port, token);
}

async function setTunnel(mode, port, token, state) {
  if (!['cloudflare', 'funnel', 'none'].includes(mode)) throw new Error('Unknown tunnel mode: ' + mode);
  stopTunnel(state, { force: true });
  saveConfig({ tunnel: mode });
  await startTunnel(mode, port, token, state);
}

module.exports = {
  cloudflaredPath,
  ensureCloudflared,
  startTunnel,
  stopTunnel,
  setTunnel
};
