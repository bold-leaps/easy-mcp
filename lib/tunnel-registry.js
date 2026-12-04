'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { write: logEvent } = require('./logger');

const registryFile = path.join(os.homedir(), '.easy-mcp', 'quick-tunnels.json');

function readRegistry() {
  try {
    const value = JSON.parse(fs.readFileSync(registryFile, 'utf8'));
    return Array.isArray(value) ? value : [];
  } catch (error) {
    logEvent('debug', 'tunnel_registry_read_failed', { reason: error.code || 'invalid_registry' });
    return [];
  }
}

function writeRegistry(entries) {
  fs.mkdirSync(path.dirname(registryFile), { recursive: true, mode: 0o700 });
  const tmp = `${registryFile}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(entries, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, registryFile);
}

function processCommand(pid) {
  try { return fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').replace(/\0/g, ' '); } catch { return ''; }
}

function isLiveTunnel(entry) {
  if (!entry || !Number.isInteger(entry.pid) || entry.pid <= 0) return false;
  try { process.kill(entry.pid, 0); } catch { return false; }
  if (process.platform !== 'linux') return true;
  const command = processCommand(entry.pid);
  return (command.includes('cloudflared') && command.includes('tunnel') && command.includes('--url'))
    || command.includes('tunnel-supervisor.js');
}

function listTunnels({ prune = true } = {}) {
  const entries = readRegistry();
  const live = entries.filter(isLiveTunnel);
  logEvent('debug', 'tunnel_registry_scanned', { entries: entries.length, live: live.length, stale: entries.length - live.length, prune });
  if (prune && live.length !== entries.length) {
    try {
      writeRegistry(live);
      logEvent('info', 'tunnel_registry_pruned', { removed: entries.length - live.length, remaining: live.length });
    } catch (error) {
      logEvent('warn', 'tunnel_registry_prune_failed', { reason: error.code || 'write_failed' });
    }
  }
  return live.map(entry => ({ ...entry }));
}

function registerTunnel({ pid, port, url = '', project = '', startedAt = new Date().toISOString() }) {
  const entries = listTunnels();
  const entry = { id: crypto.randomUUID(), pid, port, url, project, startedAt, kind: 'cloudflare-quick' };
  writeRegistry([...entries, entry]);
  logEvent('info', 'tunnel_registered', { tunnel_id: entry.id, pid, port, project });
  return entry;
}

function updateTunnel(id, patch) {
  const entries = readRegistry();
  const index = entries.findIndex(entry => entry.id === id);
  if (index < 0) return null;
  entries[index] = { ...entries[index], ...patch };
  writeRegistry(entries);
  logEvent('info', 'tunnel_registry_updated', { tunnel_id: id, has_url: Boolean(patch.url) });
  return entries[index];
}

function updateTunnelByPid(pid, patch) {
  const entries = readRegistry();
  const index = entries.findIndex(entry => String(entry.pid) === String(pid));
  if (index < 0) return null;
  entries[index] = { ...entries[index], ...patch };
  writeRegistry(entries);
  logEvent('info', 'tunnel_registry_updated', { tunnel_id: entries[index].id, has_url: Boolean(patch.url), pid });
  return entries[index];
}

function findTunnel({ id, url, project, prune = true } = {}) {
  const entries = listTunnels({ prune });
  if (id) return entries.find(entry => entry.id === id || String(entry.pid) === String(id)) || null;
  if (url) {
    try {
      const wanted = new URL(url).host;
      return entries.find(entry => { try { return new URL(entry.url).host === wanted; } catch { return false; } }) || null;
    } catch { return null; }
  }
  if (project) return entries.find(entry => entry.project === project) || null;
  return null;
}

function terminateTunnel(id) {
  const entries = readRegistry();
  const entry = entries.find(item => item.id === id || String(item.pid) === String(id));
  if (!entry) {
    logEvent('debug', 'tunnel_terminate_miss', { requested_id: String(id || '') });
    return { found: false, terminated: false, id };
  }
  let terminated = false;
  if (isLiveTunnel(entry)) {
    try { process.kill(entry.pid, 'SIGTERM'); terminated = true; } catch {}
  }
  writeRegistry(entries.filter(item => item.id !== entry.id));
  logEvent('info', 'tunnel_terminated', { tunnel_id: entry.id, terminated, pid: entry.pid });
  return { found: true, terminated, id: entry.id, url: entry.url || null };
}

function terminateAllTunnels() {
  const entries = listTunnels();
  const results = entries.map(entry => terminateTunnel(entry.id));
  return { count: results.length, results };
}

module.exports = { registryFile, listTunnels, registerTunnel, updateTunnel, updateTunnelByPid, findTunnel, terminateTunnel, terminateAllTunnels };
