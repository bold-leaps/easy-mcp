'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile, execFileSync } = require('child_process');

const MAX_INSTRUCTION_BYTES = 100 * 1024;
const MAX_READ_LINES = 1000;
const INSTRUCTION_TTL_MS = 60 * 60 * 1000;
const ANSI_RE = /\x1b\[[0-?]*[ -/]*[@-~]/g;

function agentIdForPane(pane) {
  return `tab:${pane.tabId}/pane:${pane.id}`;
}

function normalizePane(raw) {
  if (!raw || raw.is_plugin || raw.exited || raw.is_suppressed || raw.is_selectable === false) return null;
  if (typeof raw.id !== 'number' || typeof raw.tab_id !== 'number') return null;
  const pane = {
    id: raw.id,
    tabId: raw.tab_id,
    paneRef: `terminal_${raw.id}`,
    tabName: String(raw.tab_name || `Tab ${raw.tab_id + 1}`),
    title: String(raw.title || '(untitled)'),
    command: raw.pane_command ? String(raw.pane_command) : '',
    cwd: raw.pane_cwd ? String(raw.pane_cwd) : '',
    focused: Boolean(raw.is_focused),
    exited: Boolean(raw.exited)
  };
  pane.agentId = agentIdForPane(pane);
  return pane;
}

function parsePanes(raw) {
  let list;
  try { list = JSON.parse(raw); } catch { return []; }
  if (!Array.isArray(list)) return [];
  return list.map(normalizePane).filter(Boolean);
}

function stripAnsi(text) {
  return String(text || '').replace(ANSI_RE, '');
}

function execFilePromise(file, args, options = {}) {
  return new Promise((resolve, reject) => {
    execFile(file, args, options, (error, stdout, stderr) => {
      if (error) {
        error.stdout = stdout;
        error.stderr = stderr;
        reject(error);
      } else {
        resolve({ stdout, stderr });
      }
    });
  });
}

function uniqueTabLabels(panes) {
  const counts = new Map();
  for (const pane of panes) counts.set(pane.tabName, (counts.get(pane.tabName) || 0) + 1);
  return panes.map(pane => ({
    ...pane,
    label: counts.get(pane.tabName) > 1 ? `${pane.tabName} (#${pane.tabId})` : pane.tabName
  }));
}

function createZellijController({ env = process.env, execSync = execFileSync, exec = execFilePromise, tempRoot = path.join(os.tmpdir(), 'easy-mcp-agent-instructions') } = {}) {
  const inZellij = Boolean(env.ZELLIJ);
  const paneCacheMs = 1000;
  let cachedPanes = [];
  let cachedAt = 0;
  let available = false;
  if (inZellij) {
    try {
      execSync('zellij', ['--version'], { env, stdio: ['ignore', 'pipe', 'pipe'], timeout: 1500 });
      available = true;
    } catch {}
  }

  function listPanes(force = false) {
    if (!available) return [];
    if (!force && Date.now() - cachedAt < paneCacheMs) return cachedPanes;
    try {
      const output = execSync('zellij', ['action', 'list-panes', '--all', '--command', '--state', '--tab', '--json'], {
        env,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 2000
      });
      cachedPanes = uniqueTabLabels(parsePanes(output));
      cachedAt = Date.now();
      return cachedPanes;
    } catch {
      cachedAt = Date.now();
      return cachedPanes;
    }
  }

  function snapshot(enabledAgents = []) {
    const panes = listPanes();
    const enabled = new Set(Array.isArray(enabledAgents) ? enabledAgents : []);
    return {
      available: available && panes.length >= 0,
      session: env.ZELLIJ_SESSION_NAME || null,
      panes: panes.map(pane => ({ ...pane, enabled: enabled.has(pane.agentId) }))
    };
  }

  function validEnabledAgents(enabledAgents) {
    const known = new Set(listPanes(true).map(pane => pane.agentId));
    return [...new Set(Array.isArray(enabledAgents) ? enabledAgents.filter(id => known.has(id)) : [])];
  }

  function findEnabled(agentId, enabledAgents) {
    if (!available) throw new Error('Zellij is not available in the Easy MCP server process');
    if (!Array.isArray(enabledAgents) || !enabledAgents.includes(agentId)) throw new Error(`Agent is not enabled: ${agentId}`);
    const pane = listPanes(true).find(item => item.agentId === agentId);
    if (!pane) throw new Error(`Agent pane is no longer available: ${agentId}`);
    return pane;
  }

  function cleanInstructionFiles() {
    try {
      const now = Date.now();
      for (const name of fs.readdirSync(tempRoot)) {
        const file = path.join(tempRoot, name);
        try {
          if (now - fs.statSync(file).mtimeMs > INSTRUCTION_TTL_MS) fs.unlinkSync(file);
        } catch {}
      }
    } catch {}
  }

  async function sendMessage(agentId, enabledAgents, text) {
    const pane = findEnabled(agentId, enabledAgents);
    const message = String(text || '');
    if (!message.trim()) throw new Error('text is required');
    if (Buffer.byteLength(message, 'utf8') > MAX_INSTRUCTION_BYTES) {
      throw new Error(`text is too large (limit ${MAX_INSTRUCTION_BYTES} bytes)`);
    }
    fs.mkdirSync(tempRoot, { recursive: true, mode: 0o700 });
    cleanInstructionFiles();
    const file = path.join(tempRoot, `instruction-${Date.now()}-${process.pid}-${Math.random().toString(16).slice(2)}.txt`);
    fs.writeFileSync(file, message, { encoding: 'utf8', mode: 0o600 });
    const instruction = `read instructions from ${file} now`;
    try {
      await exec('zellij', ['action', 'paste', '--pane-id', pane.paneRef, instruction], { env, timeout: 3000, windowsHide: true });
      await exec('zellij', ['action', 'write', '--pane-id', pane.paneRef, '13'], { env, timeout: 3000, windowsHide: true });
    } catch (error) {
      throw new Error(`Could not send instructions to ${pane.label}: ${error.message}`);
    }
    return { agentId, pane: pane.label, path: file, bytes: Buffer.byteLength(message, 'utf8') };
  }

  async function readTerminal(agentId, enabledAgents, lines) {
    const pane = findEnabled(agentId, enabledAgents);
    const count = Math.max(1, Math.min(MAX_READ_LINES, Number(lines) || 50));
    let output;
    try {
      ({ stdout: output } = await exec('zellij', ['action', 'dump-screen', '--full', '--pane-id', pane.paneRef], {
        env,
        timeout: 4000,
        windowsHide: true,
        maxBuffer: 2 * 1024 * 1024
      }));
    } catch (error) {
      throw new Error(`Could not read ${pane.label}: ${error.message}`);
    }
    const clean = stripAnsi(output).replace(/\r/g, '');
    const result = clean.split('\n');
    while (result.length && !result[result.length - 1]) result.pop();
    return { agentId, pane: pane.label, lines: result.slice(-count).join('\n') };
  }

  cleanInstructionFiles();

  return {
    available,
    listPanes,
    snapshot,
    validEnabledAgents,
    sendMessage,
    readTerminal,
    agentIdForPane,
    parsePanes,
    stripAnsi
  };
}

module.exports = {
  createZellijController,
  agentIdForPane,
  normalizePane,
  parsePanes,
  stripAnsi,
  MAX_READ_LINES,
  MAX_INSTRUCTION_BYTES
};
