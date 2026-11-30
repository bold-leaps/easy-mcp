'use strict';

const fs = require('fs');
const path = require('path');
const https = require('https');
const { spawn, spawnSync } = require('child_process');
const { easyMcpHome, saveConfig } = require('./config');
const { registerTunnel, updateTunnel, terminateTunnel } = require('./tunnel-registry');
const { write: logEvent } = require('./logger');

let tunnelProc = null;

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
  state.tunnelError = '';
  if (state.publicUrl) {
    state.tunnelMode = 'custom';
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
  const onData = (d) => {
    const str = String(d);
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
  tunnelProc.on('exit', () => {
    tunnelProc = null;
    if (!state.publicUrl) {
      state.tunnelError = lastErr || 'Cloudflare tunnel failed to start (no internet route?)';
    }
  });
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
