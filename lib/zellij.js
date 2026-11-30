'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile, execFileSync } = require('child_process');
const crypto = require('crypto');

const MAX_INSTRUCTION_BYTES = 100 * 1024;
const MAX_READ_LINES = 1000;
const INSTRUCTION_TTL_MS = 60 * 60 * 1000;
const STATUS_CACHE_MS = 1000;
const STATUS_SCREEN_LINES = 120;
const ANSI_RE = /\x1b\[[0-?]*[ -/]*[@-~]/g;

const ADAPTERS = [
  {
    name: 'codex',
    match: /\bcodex\b|ask codex|codex prompt/i,
    prompt: /[›❯]\s*ask codex to do anything\b|ask codex to do anything\b/i,
    interruptible: /esc to interrupt|ctrl.?c to interrupt/i
  },
  {
    name: 'claude',
    match: /\bclaude(?:[- ]code)?\b|anthropic/i,
    prompt: /(?:^|\n)\s*❯\s*(?:$|[^\n]{0,120})/i,
    interruptible: /esc to interrupt|ctrl.?c to interrupt/i
  },
  {
    name: 'pi',
    match: /(?:^|[\s/-])pi(?:$|[\s/-])|\bpi coding agent\b/i,
    prompt: /(?:^|\n)\s*[›❯>]\s*(?:$|[^\n]{0,120})/i,
    interruptible: /esc to interrupt|ctrl.?c to interrupt/i
  },
  {
    name: 'pig',
    match: /\bpig\b/i,
    prompt: /(?:^|\n)\s*[›❯>]\s*(?:$|[^\n]{0,120})/i,
    interruptible: /esc to interrupt|ctrl.?c to interrupt/i
  },
  { name: 'generic', match: null, prompt: null, interruptible: null }
];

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
    exited: Boolean(raw.exited),
    held: Boolean(raw.is_held)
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

function fingerprint(text) {
  return crypto.createHash('sha1').update(String(text || '')).digest('hex');
}

function adapterForPane(pane, screen = '') {
  const identity = `${pane.command} ${pane.title} ${pane.tabName} ${screen}`;
  return ADAPTERS.find(adapter => adapter.name !== 'generic' && adapter.match.test(identity)) || ADAPTERS[ADAPTERS.length - 1];
}

function statusResult(pane, screen, previous = null, now = Date.now()) {
  const clean = stripAnsi(screen).replace(/\r/g, '');
  const adapter = adapterForPane(pane, clean);
  const signals = [];
  const compacting = /compact(?:ing|ed)|context.{0,30}(?:compact|compress|summar)|summariz(?:ing|ed) context/i.test(clean);
  const prompt = adapter.prompt && adapter.prompt.test(clean);
  const interruptible = adapter.interruptible && adapter.interruptible.test(clean);
  const progress = /working|thinking|streaming|running|tool call|executing|planning|generating|esc to interrupt|ctrl.?c to interrupt/i.test(clean);
  const spinner = /[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/.test(pane.title);
  const changed = Boolean(previous && previous.fingerprint !== fingerprint(clean));
  const recentlyChanged = changed || Boolean(previous && now - previous.changedAt < 3000);
  let status = 'unknown';
  let confidence = 0.2;
  let acceptsInput = null;
  let inputMode = 'unknown';

  if (pane.exited || pane.held) {
    status = 'exited';
    confidence = 1;
    acceptsInput = false;
    inputMode = 'not_applicable';
    signals.push(pane.held ? 'pane_held' : 'pane_exited');
  } else if (compacting) {
    status = 'compacting_context';
    confidence = 0.95;
    acceptsInput = false;
    inputMode = 'busy';
    signals.push('explicit_compaction_text');
  } else if (prompt) {
    status = 'waiting_for_input';
    confidence = adapter.name === 'generic' ? 0.58 : 0.9;
    acceptsInput = true;
    inputMode = 'prompt';
    signals.push(`${adapter.name}_prompt_marker`);
  } else if (progress || spinner || recentlyChanged) {
    status = 'working';
    confidence = adapter.name === 'generic' ? 0.55 : 0.72;
    acceptsInput = interruptible ? true : null;
    inputMode = interruptible ? 'interruptible' : 'unknown';
    if (progress) signals.push('progress_text');
    if (spinner) signals.push('spinner_title');
    if (recentlyChanged) signals.push('recent_screen_change');
    if (interruptible) signals.push('interruptible_marker');
  } else if (previous && now - previous.observedAt >= 3000) {
    status = adapter.name === 'generic' ? 'unknown' : 'idle';
    confidence = adapter.name === 'generic' ? 0.25 : 0.45;
    signals.push('stable_screen');
  } else {
    signals.push('insufficient_evidence');
  }

  return {
    status,
    accepts_input: acceptsInput,
    input_mode: inputMode,
    confidence,
    detector: adapter.name,
    signals,
    observed_at: new Date(now).toISOString(),
    observedAt: now,
    fingerprint: fingerprint(clean),
    changedAt: recentlyChanged ? now : (previous?.changedAt || now)
  };
}

function publicStatus(pane, result) {
  return {
    agent_id: pane.agentId,
    name: pane.label,
    tab_name: pane.tabName,
    title: pane.title,
    command: pane.command || null,
    cwd: pane.cwd || null,
    focused: pane.focused,
    status: result.status,
    accepts_input: result.accepts_input,
    input_mode: result.input_mode,
    confidence: result.confidence,
    detector: result.detector,
    signals: result.signals,
    observed_at: result.observed_at,
    ...(result.error ? { error: result.error } : {})
  };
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
  const statusCache = new Map();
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

  async function statusForAgent(agentId, enabledAgents) {
    const pane = findEnabled(agentId, enabledAgents);
    const now = Date.now();
    const previous = statusCache.get(agentId);
    if (previous && now - previous.observedAt < STATUS_CACHE_MS) return publicStatus(pane, previous);
    let output;
    try {
      ({ stdout: output } = await exec('zellij', ['action', 'dump-screen', '--pane-id', pane.paneRef, '--full'], {
        env,
        timeout: 4000,
        windowsHide: true,
        maxBuffer: 2 * 1024 * 1024
      }));
    } catch (error) {
      return publicStatus(pane, {
        status: 'unavailable',
        accepts_input: null,
        input_mode: 'unknown',
        confidence: 0.95,
        detector: adapterForPane(pane).name,
        signals: ['screen_capture_failed'],
        observed_at: new Date(now).toISOString(),
        observedAt: now,
        error: error.message
      });
    }
    const clean = stripAnsi(output).replace(/\r/g, '');
    const lines = clean.split('\n');
    const screen = lines.slice(-STATUS_SCREEN_LINES).join('\n');
    const result = statusResult(pane, screen, previous, now);
    statusCache.set(agentId, result);
    return publicStatus(pane, result);
  }

  async function statusSnapshot(enabledAgents = [], agentId = null) {
    if (!available) return { available: false, agents: [] };
    if (agentId && (!Array.isArray(enabledAgents) || !enabledAgents.includes(agentId))) {
      throw new Error(`Agent is not enabled: ${agentId}`);
    }
    const ids = agentId ? [agentId] : [...new Set(Array.isArray(enabledAgents) ? enabledAgents : [])];
    const agents = await Promise.all(ids.map(id => statusForAgent(id, enabledAgents).catch(error => ({
      agent_id: id,
      status: 'unavailable',
      accepts_input: null,
      input_mode: 'unknown',
      confidence: 1,
      detector: 'generic',
      signals: ['status_failed'],
      observed_at: new Date().toISOString(),
      error: error.message
    }))));
    return { available: true, agents };
  }

  cleanInstructionFiles();

  return {
    available,
    listPanes,
    snapshot,
    validEnabledAgents,
    sendMessage,
    readTerminal,
    statusSnapshot,
    statusForAgent,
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
  adapterForPane,
  statusResult,
  stripAnsi,
  MAX_READ_LINES,
  MAX_INSTRUCTION_BYTES
};
