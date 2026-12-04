'use strict';

const fs = require('node:fs');
const path = require('node:path');
const SHELLS = new Set(['sh', 'bash', 'dash', 'zsh', 'fish', 'ksh']);
const FAMILIES = new Map([['codex', 'codex'], ['agy', 'antigravity'], ['antigravity', 'antigravity'], ['pig', 'pig'], ['pi', 'pi'], ['claude', 'claude']]);

function shellCommand(command) {
  return typeof command === 'string' && SHELLS.has(path.basename(command.trim()).replace(/^-/, ''));
}

function readStat(pid) {
  try {
    const raw = fs.readFileSync('/proc/' + pid + '/stat', 'utf8');
    const fields = raw.slice(raw.lastIndexOf(')') + 2).trim().split(/\s+/);
    const [state, parent, group, session, tty, foreground] = fields;
    const values = { pid, state, parent: Number(parent), group: Number(group), session: Number(session),
      tty: Number(tty), foreground: Number(foreground), start: Number(fields[19]) };
    return Object.values(values).slice(2).every(Number.isSafeInteger) && values.start > 0 ? values : null;
  } catch { return null; }
}

function executable(pid) {
  try { return path.basename(fs.readlinkSync('/proc/' + pid + '/exe')); } catch { return null; }
}

function bound(pid, paneId, sessionName) {
  try {
    // Do not return or log process environment contents.
    const entries = fs.readFileSync('/proc/' + pid + '/environ').toString('utf8').split('\0');
    return entries.includes('ZELLIJ_PANE_ID=' + paneId) && entries.includes('ZELLIJ_SESSION_NAME=' + sessionName);
  } catch { return false; }
}

function serverAncestor(read, exe, self) {
  const seen = new Set();
  for (let pid = self; pid > 1 && !seen.has(pid);) {
    seen.add(pid);
    const stat = read(pid);
    if (!stat || stat.pid !== pid) return null;
    if (exe(pid) === 'zellij') return stat;
    pid = stat.parent;
  }
  return null;
}

function alive(stat) { return stat && !['Z', 'X', 'x', 'T', 't'].includes(stat.state); }

function same(a, b) {
  return a && b && ['pid', 'parent', 'group', 'session', 'tty', 'foreground', 'start'].every(key => a[key] === b[key]);
}

// Resolve only a foreground process-group leader under the *current* server's
// direct terminal root. Do not equate an inherited pane variable with proof
// of current membership: old servers can have the same session/pane names.
function resolveForeground({ read, exe, binding, pids, self, sessionName, localSession, paneId }) {
  if (!sessionName || sessionName !== localSession || !Number.isSafeInteger(paneId) || paneId < 0) return null;
  const server = serverAncestor(read, exe, self);
  if (!alive(server)) return null;
  const snapshot = new Map();
  for (const pid of pids) {
    const stat = read(pid);
    if (stat && stat.pid === pid) snapshot.set(pid, stat);
  }
  const roots = [...snapshot.values()].filter(stat =>
    alive(stat) && stat.parent === server.pid && stat.tty !== 0 &&
    stat.session === stat.pid && stat.foreground > 0 &&
    SHELLS.has(exe(stat.pid)) && binding(stat.pid, paneId, sessionName));
  if (roots.length !== 1) return null;
  const root = roots[0];
  const candidate = snapshot.get(root.foreground);
  if (!alive(candidate) || candidate.pid !== candidate.group || candidate.group !== candidate.foreground ||
      candidate.tty !== root.tty || candidate.session !== root.session || candidate.pid === root.pid) return null;
  const family = FAMILIES.get(exe(candidate.pid));
  if (!family || !binding(candidate.pid, paneId, sessionName)) return null;
  const chain = [];
  const seen = new Set();
  for (let current = candidate; current && current.pid !== root.pid; current = snapshot.get(current.parent)) {
    if (seen.has(current.pid) || !alive(current) || current.tty !== root.tty || current.session !== root.session) return null;
    seen.add(current.pid); chain.push(current);
  }
  if (!chain.length || chain.at(-1).parent !== root.pid) return null;
  // Recheck identity, foreground membership, parent chain and binding after
  // sampling; a process switch during observation is not a grant.
  if (!same(server, read(server.pid)) || exe(server.pid) !== 'zellij' ||
      !same(root, read(root.pid)) || !binding(root.pid, paneId, sessionName) ||
      !chain.every(stat => { const current = read(stat.pid); return alive(current) && same(stat, current); }) ||
      !binding(candidate.pid, paneId, sessionName) || FAMILIES.get(exe(candidate.pid)) !== family) return null;
  return { family, command: exe(candidate.pid), pid: candidate.pid, start_time_ticks: candidate.start,
    source: 'proc-current-server-foreground' };
}

function discoverForegroundIdentity(paneId, sessionName) {
  try {
    const pids = fs.readdirSync('/proc').filter(name => /^\d+$/.test(name)).map(Number);
    return resolveForeground({ read: readStat, exe: executable, binding: bound, pids, self: process.pid,
      sessionName, localSession: process.env.ZELLIJ_SESSION_NAME, paneId });
  } catch { return null; }
}

module.exports = { shellCommand, resolveForeground, discoverForegroundIdentity };
