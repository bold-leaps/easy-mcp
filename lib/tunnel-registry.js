'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const registryFile = path.join(os.homedir(), '.easy-mcp', 'quick-tunnels.json');

function readRegistry() {
  try {
    const value = JSON.parse(fs.readFileSync(registryFile, 'utf8'));
    return Array.isArray(value) ? value : [];
  } catch { return []; }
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
  return command.includes('cloudflared') && command.includes('tunnel') && command.includes('--url');
}

function listTunnels({ prune = true } = {}) {
  const entries = readRegistry();
  const live = entries.filter(isLiveTunnel);
  if (prune && live.length !== entries.length) {
    try { writeRegistry(live); } catch {}
  }
  return live.map(entry => ({ ...entry }));
}

function registerTunnel({ pid, port, url = '', project = '', startedAt = new Date().toISOString() }) {
  const entries = listTunnels();
  const entry = { id: crypto.randomUUID(), pid, port, url, project, startedAt, kind: 'cloudflare-quick' };
  writeRegistry([...entries, entry]);
  return entry;
}

function updateTunnel(id, patch) {
  const entries = readRegistry();
  const index = entries.findIndex(entry => entry.id === id);
  if (index < 0) return null;
  entries[index] = { ...entries[index], ...patch };
  writeRegistry(entries);
  return entries[index];
}

function findTunnel({ id, url, project } = {}) {
  const entries = listTunnels();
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
  if (!entry) return { found: false, terminated: false, id };
  let terminated = false;
  if (isLiveTunnel(entry)) {
    try { process.kill(entry.pid, 'SIGTERM'); terminated = true; } catch {}
  }
  writeRegistry(entries.filter(item => item.id !== entry.id));
  return { found: true, terminated, id: entry.id, url: entry.url || null };
}

function terminateAllTunnels() {
  const entries = listTunnels();
  const results = entries.map(entry => terminateTunnel(entry.id));
  return { count: results.length, results };
}

module.exports = { registryFile, listTunnels, registerTunnel, updateTunnel, findTunnel, terminateTunnel, terminateAllTunnels };
