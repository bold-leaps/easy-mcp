'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile, execFileSync } = require('child_process');
const crypto = require('crypto');
const { SUBMISSION_MODES } = require('./agent-protocol');
const deliveryStore = require('./delivery-store');
const { write: logEvent } = require('./logger');
const { classifyCodexModelPrompt } = require('./codex-model-prompt');
const { detect413Fault } = require('./context-recovery');
const { statusResult, permitsUnknownReadiness, identifyClient, composerMatchesInstruction } = require('./agent-observation');
const { reconcileRememberedAgents } = require('./workspace-restoration');
const { shellCommand, discoverForegroundIdentity } = require('./zellij-foreground-identity');
const { isStrictIdleStart } = require('./supervisor-idle');
const { inventoryPolicy } = require('./zellij-inventory-policy');
const { commandArgs, probe: probeZellijCapabilities, ZellijStreamObserver } = require('./zellij-capabilities');
const {
  assertWindowsPrivateFile,
  ensureWindowsPrivateDirectory,
  writeWindowsPrivateFile
} = require('./windows-metadata-move');
const {
  ZellijObservationManager,
  monotonicNow,
  renderViewportForInstruction
} = require('./zellij-observation-manager');

const MAX_INSTRUCTION_BYTES = 100 * 1024;
const MAX_READ_LINES = 1000;
const INSTRUCTION_TTL_MS = 60 * 60 * 1000;
const STATUS_CACHE_MS = 1000;
const STATUS_SCREEN_LINES = 120;
const TARGET_OBSERVATION_ATTEMPTS = 2;
const DELIVERY_INVENTORY_ATTEMPTS = 3;
const POST_PASTE_REDRAW_MS = 100;
// An event stream is an optimization, not the sole source of current
// composer proof. Do not spend the entire redraw budget waiting for it.
const POST_PASTE_STREAM_WAIT_MS = 350;
const POST_PASTE_FRESH_SNAPSHOT_MS = 900;
const POST_PASTE_SETTLE_DELAYS_MS = Object.freeze([50, 100, 150, 250, 400, 600, 800]);
const UNRESOLVED_INSTRUCTION_TTL_MS = 24 * 60 * 60 * 1000;
const PANE_CAPTURE_TIMEOUT_MS = 10000;
const ANSI_RE = /\x1b\[[0-?]*[ -/]*[@-~]/g;
const UNKNOWN_READINESS_ADAPTERS = new Set(['codex', 'pi', 'pig', 'antigravity']);

const ADAPTERS = [
  {
    name: 'codex',
    match: /\bcodex\b|ask codex|codex prompt/i,
    prompt: /[›❯]\s*ask codex to do anything\b|ask codex to do anything\b/i,
    interruptible: /esc to interrupt|ctrl.?c to interrupt/i,
    workingInput: true
  },
  {
    name: 'antigravity',
    match: /\b(?:antigravity|agy)\b/i,
    prompt: /(?:^|\n)\s*>\s*(?:$|[^\n]{0,160})/i,
    interruptible: /esc to interrupt|ctrl.?c to interrupt/i,
    workingInput: true
  },
  {
    name: 'claude',
    match: /\bclaude(?:[- ]code)?\b|anthropic/i,
    prompt: /(?:^|\n)\s*❯\s*(?:$|[^\n]{0,120})/i,
    interruptible: /esc to interrupt|ctrl.?c to interrupt/i,
    workingInput: false
  },
  {
    name: 'pi',
    match: /(?:^|[\s/-])pi(?:$|[\s/-])|\bpi coding agent\b/i,
    prompt: /(?:^|\n)\s*[›❯>]\s*(?:$|[^\n]{0,120})/i,
    interruptible: /esc to interrupt|ctrl.?c to interrupt/i,
    workingInput: false
  },
  {
    name: 'pig',
    match: /\bpig\b/i,
    prompt: /(?:^|\n)\s*[›❯>]\s*(?:$|[^\n]{0,120})/i,
    interruptible: /esc to interrupt|ctrl.?c to interrupt/i,
    workingInput: false
  },
  { name: 'generic', match: null, prompt: null, interruptible: null }
];

function agentIdForPane(pane) {
  return `tab:${pane.tabId}/pane:${pane.id}`;
}

function readProcEnvironment(pid) {
  try {
    return Object.fromEntries(fs.readFileSync(`/proc/${pid}/environ`).toString('utf8').split('\0').filter(Boolean).map(entry => {
      const separator = entry.indexOf('=');
      return separator < 0 ? [entry, ''] : [entry.slice(0, separator), entry.slice(separator + 1)];
    }));
  } catch { return {}; }
}

function paneProcessBinding(pid, paneId, sessionName) {
  if (paneId == null) return true;
  const environment = readProcEnvironment(pid);
  return environment.ZELLIJ_PANE_ID === String(paneId) &&
    (!sessionName || environment.ZELLIJ_SESSION_NAME === String(sessionName));
}

function paneCommand(raw) {
  return String(raw?.pane_command || raw?.terminal_command || '');
}

function normalizePane(raw, { sessionName = null } = {}) {
  if (!raw || raw.is_plugin || raw.exited || raw.is_suppressed || raw.is_selectable === false) return null;
  if (typeof raw.id !== 'number' || typeof raw.tab_id !== 'number') return null;
  const command = paneCommand(raw);
  // With shell-only metadata and no Zellij PID, the command/cwd heuristic
  // cannot identify the child. Require foreground evidence from the current
  // server; do not fall back to a same-name session or an arbitrary child.
  const rawPid = Number.isInteger(raw.pane_pid) ? raw.pane_pid : raw.pid;
  const processIdentity = raw.process_identity || (shellCommand(command) && !Number.isInteger(rawPid)
    ? discoverForegroundIdentity(raw.id, sessionName)
    : readProcessIdentity(rawPid, raw.id, sessionName) || discoverProcessIdentity(command, raw.pane_cwd, raw.id, sessionName));

  const pane = {
    id: raw.id,
    tabId: raw.tab_id,
    paneRef: `terminal_${raw.id}`,
    tabName: String(raw.tab_name || `Tab ${raw.tab_id + 1}`),
    title: String(raw.title || '(untitled)'),
    command,
    cwd: raw.pane_cwd ? String(raw.pane_cwd) : '',
    contentColumns: Number.isInteger(raw.pane_content_columns)
      ? raw.pane_content_columns : null,
    contentRows: Number.isInteger(raw.pane_content_rows)
      ? raw.pane_content_rows : null,
    cursorCoordinates: Array.isArray(raw.cursor_coordinates_in_pane) &&
      raw.cursor_coordinates_in_pane.length === 2 &&
      raw.cursor_coordinates_in_pane.every(Number.isInteger)
      ? raw.cursor_coordinates_in_pane : null,
    childCwd: null,
    childCwdSource: 'unknown',
    processPid: Number.isInteger(raw.pane_pid) ? raw.pane_pid : (Number.isInteger(raw.pid) ? raw.pid : null),
    processIdentity,
    focused: Boolean(raw.is_focused),
    exited: Boolean(raw.exited),
    held: Boolean(raw.is_held)
  };
  if (!Number.isInteger(pane.processPid) && pane.processIdentity?.pid) pane.processPid = pane.processIdentity.pid;
  pane.agentId = agentIdForPane(pane);
  return pane;
}

function parsePanes(raw, options = {}) {
  let list;
  try { list = JSON.parse(raw); } catch { return []; }
  if (!Array.isArray(list)) return [];
  return list.map(item => normalizePane(item, options)).filter(Boolean);
}

function stripAnsi(text) {
  return String(text || '').replace(ANSI_RE, '');
}

function processFamily(value) {
  const text = String(value || '').toLowerCase();
  if (/\b(?:antigravity|agy)\b/.test(text)) return 'antigravity';
  if (/\bcodex(?:\.js)?\b/.test(text)) return 'codex';
  if (/\bclaude(?:\.js)?\b/.test(text)) return 'claude';
  if (/(?:^|[\s/-])pig(?:$|[\s/-])/.test(text)) return 'pig';
  if (/(?:^|[\s/-])pi(?:$|[\s/-])/.test(text)) return 'pi';
  return null;
}

function readProcessIdentity(pid, paneId = null, sessionName = null) {
  if (!Number.isInteger(pid) || pid <= 1) return null;
  try {
    const children = new Map();
    for (const entry of fs.readdirSync('/proc', { withFileTypes: true }).filter(item => /^\d+$/.test(item.name))) {
      try {
        const stat = fs.readFileSync(`/proc/${entry.name}/stat`, 'utf8');
        const close = stat.lastIndexOf(')'); const parent = Number(stat.slice(close + 2).split(' ')[1]);
        if (Number.isInteger(parent)) children.set(parent, [...(children.get(parent) || []), Number(entry.name)]);
      } catch {}
    }
    const queue = [pid]; const seen = new Set();
    while (queue.length) {
      const current = queue.shift(); if (seen.has(current)) continue; seen.add(current);
      try {
        const stat = fs.readFileSync(`/proc/${current}/stat`, 'utf8');
        const close = stat.lastIndexOf(')');
        const fields = stat.slice(close + 2).split(' ');
        const startTimeTicks = Number(fields[19]);
        const command = fs.readFileSync(`/proc/${current}/cmdline`).toString('utf8').replace(/\0/g, ' ');
        const comm = fs.readFileSync(`/proc/${current}/comm`, 'utf8'); const family = processFamily(`${comm} ${command}`);
        if (family && current !== pid && paneProcessBinding(current, paneId, sessionName)) return { family, command: `${comm} ${command}`.trim().slice(0, 240), pid: current, start_time_ticks: Number.isFinite(startTimeTicks) ? startTimeTicks : null, source: 'proc-pane-binding' };
      } catch {}
      for (const child of children.get(current) || []) queue.push(child);
    }
    return null;
  } catch { return null; }
}

// Zellij 0.44.x omits pane_pid from list-panes JSON. Use command/cwd only to
// discover a live process lifetime; authorization thereafter binds to its
// immutable pid/start-time pair, never to mutable pane metadata.
function discoverProcessIdentity(command, cwd, paneId = null, sessionName = null) {
  if (!command || !cwd) return null;
  try {
    const candidates = [];
    for (const entry of fs.readdirSync('/proc', { withFileTypes: true }).filter(item => /^\d+$/.test(item.name))) {
      const pid = Number(entry.name);
      try {
        const cmdline = fs.readFileSync(`/proc/${pid}/cmdline`).toString('utf8').replace(/\0/g, ' ').trim();
        if (!cmdline || !cmdline.includes(String(command)) || path.resolve(fs.readlinkSync(`/proc/${pid}/cwd`)) !== path.resolve(cwd) || !paneProcessBinding(pid, paneId, sessionName)) continue;
        const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
        const close = stat.lastIndexOf(')'); const start = Number(stat.slice(close + 2).split(' ')[19]);
        const family = processFamily(`${fs.readFileSync(`/proc/${pid}/comm`, 'utf8')} ${cmdline}`);
        if (family && Number.isFinite(start)) candidates.push({ family, command: cmdline.slice(0, 240), pid, start_time_ticks: start, source: 'proc-command-bootstrap' });
      } catch {}
    }
    return candidates.length === 1 ? candidates[0] : null;
  } catch {}
  return null;
}

function fingerprint(text) {
  return crypto.createHash('sha1').update(String(text || '')).digest('hex');
}

function sessionIdentity(env) {
  return String(env.EASY_MCP_ZELLIJ_SESSION || env.ZELLIJ_SESSION_NAME || env.ZELLIJ_SESSION_ID || '').trim() || null;
}

function activeTerminalRegion(text, lineCount = STATUS_SCREEN_LINES) {
  const lines = String(text || '').replace(/\r/g, '').split('\n');
  return lines.slice(-lineCount).join('\n');
}

function adapterForPane(pane, _screen = '') {
  const family = identifyClient(pane).family;
  return ADAPTERS.find(adapter => adapter.name === family) || ADAPTERS[ADAPTERS.length - 1];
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
    focused_in_tab: pane.focused,
    focus_scope: 'tab',
    pane_cwd: pane.cwd || null,
    cwd_note: 'Zellij-reported pane shell cwd; it may differ from the child agent working directory.',
    child_cwd: pane.childCwd,
    child_cwd_source: pane.childCwdSource,
    status: result.status,
    execution_state: result.execution_state || result.status,
    accepts_input: result.accepts_input,
    input_mode: result.input_mode,
    input_readiness: result.input_readiness || 'unknown',
    submission_modes: result.submission_modes || [],
    selected_submission_mode: result.selected_submission_mode ?? null,
    draft_present: Boolean(result.draft_present),
    composer_state: result.composer_state || 'unknown',
    interactive_menu_state: result.interactive_menu_state || 'none',
    confidence: result.confidence,
    detector: result.detector,
    signals: result.signals,
    codex_model_prompt: result.codex_model_prompt || null,
    codex_composer_reason: result.codex_composer_reason || null,
    codex_model_prompt_action: result.codex_model_prompt_action || null,
    foreground_input_ready: result.foreground_input_ready ?? null,
    background_working: result.background_working ?? null,
    background_activity: result.background_activity || (result.background_working ? 'running' : 'unknown'),
    task_lifecycle: result.task_lifecycle || 'unknown',
    observation_source: result.observation_source || 'terminal',
    observation_freshness: result.observation_freshness || 'unknown',
    client_family: result.client_family || result.detector || 'unknown',
    client_identity_source: result.client_identity_source || 'unknown',
    input_safety: result.input_safety || 'unknown',
    context_fault: result.context_fault || null,
    observed_at: result.observed_at,
    ...(result.error ? { error: result.error } : {})
  };
}

function execFilePromise(file, args, options = {}) {
  return new Promise((resolve, reject) => {
    const timeout = Number(options.timeout) || 0;
    let timer;
    const child = execFile(file, args, { ...options, timeout: 0 }, (error, stdout, stderr) => {
      clearTimeout(timer);
      if (error) {
        error.stdout = stdout;
        error.stderr = stderr;
        reject(error);
      } else {
        resolve({ stdout, stderr });
      }
    });
    if (timeout > 0) timer = setTimeout(() => {
      const error = new Error('Zellij subprocess deadline exceeded');
      error.code = 'ETIMEDOUT';
      error.killed = true;
      try { child.kill(options.killSignal || 'SIGKILL'); } catch {}
      child.stdout?.destroy();
      child.stderr?.destroy();
      reject(error);
    }, timeout);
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

function createZellijController({ env = process.env, execSync = execFileSync, exec = execFilePromise, tempRoot = path.join(os.tmpdir(), 'easy-mcp-agent-instructions'), promptAttemptRoot = path.join(os.homedir(), '.easy-mcp', 'codex-model-prompt-attempts'), contextRecoveryMode = 'suggest', workspaceGeneration = () => null, observationObserverFactory = null, inventoryExec = null, asyncInventoryOnly = false, inventoryPlatform = process.platform } = {}) {
  const inZellij = Boolean(env.ZELLIJ);
  const zellijBinary = env.EASY_MCP_ZELLIJ_BIN || 'zellij';
  const explicitSession = env.EASY_MCP_ZELLIJ_SESSION || env.ZELLIJ_SESSION_NAME || null;
  const runZellij = (args, options = {}) => exec(zellijBinary, commandArgs(args, explicitSession), { killSignal: 'SIGKILL', ...options, env: options.env || env });
  const inventoryArgs = ['action', 'list-panes', '--all', '--command', '--state', '--tab', '--json'];
  // Existing deterministic controller fixtures inject execSync. They can
  // opt into a real asynchronous inventory explicitly. Real instances use
  // the asynchronous execFile transport, not a Promise around execFileSync.
  const readInventory = inventoryExec || (execSync !== execFileSync
    ? async (file, args, options) => ({ stdout: execSync(file, args, options) })
    : exec);
  const inventoryTiming = inventoryPolicy(inventoryPlatform);
  const paneCacheMs = inventoryTiming.refreshMs;
  let cachedPanes = [];
  let cachedAt = 0;
  let displayRefreshInFlight = null;
  let displayGeneration = 0;
  let paneCaptureGeneration = 0;
  let inventoryInFlight = 0;
  let lastPaneObservation = { panes: [], complete: false, observedAt: 0, error: null };
  let capabilitySnapshot = null;
  let structuredSubscribeAvailable = null;
  let observationManager = null;
  const structuredMetadata = new Map();
  const statusCache = new Map();
  const deliveries = new Map(deliveryStore.load().filter(item => item && item.request_id).map(item => [item.request_id, item]));
  const sendLocks = new Map();
  const promptLocks = new Map();
  let available = false;
  if (inZellij) {
    try {
      const version = String(execSync(zellijBinary, ['--version'], { env, stdio: ['ignore', 'pipe', 'pipe'], timeout: 1500, killSignal: 'SIGKILL' }));
      available = true;
      const match = version.match(/zellij\s+(\d+)\.(\d+)\.(\d+)/i);
      structuredSubscribeAvailable = Boolean(match) && (Number(match[1]) > 0 || Number(match[2]) >= 44);
    } catch {}
  }

  function capturePanes() {
    if (asyncInventoryOnly) throw new Error('fresh asynchronous inventory required');
    ++paneCaptureGeneration;
    const observedAt = Date.now();
    if (!available) {
      lastPaneObservation = { panes: cachedPanes, complete: false, observedAt, error: 'zellij_unavailable' };
      return lastPaneObservation;
    }
    try {
      const output = execSync(zellijBinary, commandArgs(['action', 'list-panes', '--all', '--command', '--state', '--tab', '--json'], explicitSession), {
        env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: PANE_CAPTURE_TIMEOUT_MS, killSignal: 'SIGKILL', maxBuffer: 2 * 1024 * 1024
      });
      let decoded;
      try { decoded = JSON.parse(output); } catch { throw new Error('invalid_pane_snapshot'); }
      if (!Array.isArray(decoded)) throw new Error('invalid_pane_snapshot');
      const panes = uniqueTabLabels(decoded.map(raw => normalizePane(raw, { sessionName: sessionIdentity(env) })).filter(Boolean));
      cachedPanes = panes;
      cachedAt = observedAt;
      displayGeneration++;
      lastPaneObservation = { panes, complete: true, observedAt, error: null };
      return lastPaneObservation;
    } catch (error) {
      cachedAt = observedAt;
      lastPaneObservation = { panes: cachedPanes, complete: false, observedAt, error: String(error.message || 'pane_observation_failed').slice(0, 120) };
      logEvent('debug', 'agent_inventory_observation', {
        complete: false,
        category: 'incomplete_inventory',
        error_code: error.code || 'observation_failed'
      });
      return lastPaneObservation;
    }
  }

  function captureCompletePanes(phase) {
    let latest = null;
    for (let attempt = 1; attempt <= DELIVERY_INVENTORY_ATTEMPTS; attempt += 1) {
      latest = capturePanes();
      if (latest.complete) return latest;
    }
    logEvent('debug', 'agent_inventory_retry_exhausted', {
      phase: String(phase || 'delivery').slice(0, 40),
      category: 'incomplete_inventory',
      attempts: DELIVERY_INVENTORY_ATTEMPTS
    });
    return latest;
  }

  function listPanes(force = false, suppliedObservation = null) {
    if (suppliedObservation) return suppliedObservation.complete ? suppliedObservation.panes : [];
    if (!available) return [];
    if (!asyncInventoryOnly && !force && Date.now() - cachedAt < paneCacheMs) return cachedPanes;
    return capturePanes().panes;
  }

  function observeTarget(delivery, suppliedObservations = null) {
    if (!available) {
      return { state: 'target_unavailable', confidence: 0.99, observedAt: Date.now(), reason: 'zellij_unavailable', deliveryState: 'target_unavailable' };
    }
    const observations = suppliedObservations || [];
    for (let attempt = 0; suppliedObservations === null && attempt < TARGET_OBSERVATION_ATTEMPTS; attempt += 1) {
      observations.push(capturePanes());
      const latest = observations[observations.length - 1];
      if (latest.complete && latest.panes.some(pane => targetSignature(pane) === delivery.target_signature)) break;
    }
    const complete = observations.filter(item => item.complete);
    const matching = complete.find(item => item.panes.some(pane => targetSignature(pane) === delivery.target_signature));
    const observedAt = observations[observations.length - 1]?.observedAt || Date.now();
    if (matching) {
      const current = matching.panes.find(pane => targetSignature(pane) === delivery.target_signature);
      if (delivery.target?.session_id && delivery.target.session_id !== sessionIdentity(env)) {
        return { state: 'target_replaced', confidence: 0.99, observedAt, reason: 'zellij_session_changed', deliveryState: 'target_replaced' };
      }
      const expectedContinuity = delivery.target?.continuity;
      if (expectedContinuity && continuityState(expectedContinuity, current) === 'replaced') {
        return { state: 'target_replaced', confidence: 0.99, observedAt, reason: 'verified_process_lifetime_changed', deliveryState: 'target_replaced' };
      }
      return { state: 'available', confidence: 0.99, observedAt, reason: 'target_signature_present', deliveryState: delivery.delivery_state };
    }
    const sameTab = complete.some(item => item.panes.some(pane => pane.tabId === delivery.target?.tab_id));
    if (sameTab) {
      return { state: 'target_replaced', confidence: 0.99, observedAt, reason: 'complete_observation_same_tab_different_signature', deliveryState: 'target_replaced' };
    }
    const temporary = observations.some(item => !item.complete || item.panes.length === 0);
    if (temporary) {
      return { state: 'temporarily_missing', confidence: 0.45, observedAt, reason: 'incomplete_or_empty_pane_observation', deliveryState: delivery.delivery_state };
    }
    return { state: 'target_unavailable', confidence: 0.85, observedAt, reason: 'complete_observation_without_target', deliveryState: 'target_unavailable' };
  }

  // Every foreground observation begins after its caller requests proof.
  // Never reuse an earlier in-flight display refresh for authorization.
  // Publication ordering applies only to the display cache.
  async function capturePanesAsync({ display = false } = {}) {
    const generation = ++paneCaptureGeneration;
    const observedAt = Date.now();
    const initialWorkspaceGeneration = typeof workspaceGeneration === 'function' ? workspaceGeneration() : workspaceGeneration;
    const failure = error => ({ panes: [], complete: false, observedAt, error });
    if (!available) return failure('zellij_unavailable');
    if (inventoryInFlight >= 24) return failure('inventory_capacity');
    inventoryInFlight++;
    let observation;
    try {
      const { stdout } = await (display ? exec : readInventory)(zellijBinary, commandArgs(inventoryArgs, explicitSession), {
        env, encoding: 'utf8', timeout: inventoryTiming.timeoutMs, killSignal: 'SIGKILL', windowsHide: true, maxBuffer: 2 * 1024 * 1024
      });
      if (initialWorkspaceGeneration !== (typeof workspaceGeneration === 'function' ? workspaceGeneration() : workspaceGeneration)) throw new Error('workspace_generation_changed');
      const decoded = JSON.parse(stdout);
      if (!Array.isArray(decoded)) throw new Error('invalid_pane_snapshot');
      const panes = uniqueTabLabels(decoded.map(raw => normalizePane(raw, { sessionName: sessionIdentity(env) })).filter(Boolean));
      observation = { panes, complete: true, observedAt, error: null };
    } catch (error) {
      observation = failure('inventory_observation_failed');
      logEvent('debug', 'agent_inventory_observation', { complete: false, category: 'incomplete_inventory', error_code: error.code || 'observation_failed' });
    } finally { inventoryInFlight--; }
    if (generation === paneCaptureGeneration) {
      cachedAt = observedAt;
      if (observation.complete) { cachedPanes = observation.panes; displayGeneration++; }
      lastPaneObservation = { ...observation, panes: cachedPanes };
    }
    return observation;
  }

  async function captureCompletePanesAsync(phase) {
    let latest;
    for (let attempt = 1; attempt <= DELIVERY_INVENTORY_ATTEMPTS; attempt++) {
      latest = await capturePanesAsync();
      if (latest.complete) return latest;
    }
    logEvent('debug', 'agent_inventory_retry_exhausted', { phase: String(phase || 'delivery').slice(0, 40), category: 'incomplete_inventory', attempts: DELIVERY_INVENTORY_ATTEMPTS });
    return latest;
  }

  function refreshInventory() {
    if (displayRefreshInFlight) return displayRefreshInFlight;
    const generation = paneCaptureGeneration + 1;
    displayRefreshInFlight = capturePanesAsync({ display: true }).then(observation =>
      generation === paneCaptureGeneration ? observation : { panes: [], complete: false, observedAt: observation.observedAt, error: 'inventory_superseded' }
    ).finally(() => { displayRefreshInFlight = null; });
    return displayRefreshInFlight;
  }

  function snapshot(enabledAgents = [], suppliedObservation = null) {
    const displayOnly = enabledAgents && !Array.isArray(enabledAgents) && enabledAgents.displayOnly;
    const grants = displayOnly ? enabledAgents.enabledAgents : enabledAgents;
    const panes = displayOnly ? cachedPanes : listPanes(false, suppliedObservation);
    if (displayOnly && available && Date.now() - cachedAt >= paneCacheMs) {
      void refreshInventory();
    }
    const enabled = new Set(Array.isArray(grants) ? grants : []);
    const initialized = cachedAt > 0;
    const ageMs = initialized ? Math.max(0, Date.now() - cachedAt) : null;
    const inventoryFresh = initialized && ageMs <= inventoryTiming.maxAgeMs;
    return {
      available,
      transport: {
        binary: zellijBinary,
        session: explicitSession,
        available,
        capability_probe: 'on_demand'
      },
      session: sessionIdentity(env),
      panes: panes.map(pane => ({ ...pane, enabled: enabled.has(pane.agentId) })),
      inventory: {
        generation: displayGeneration,
        complete: suppliedObservation ? suppliedObservation.complete : displayOnly ? initialized && lastPaneObservation.complete : true,
        state: !available ? 'unavailable' : !initialized ? 'uninitialized' : (lastPaneObservation.complete && inventoryFresh) ? 'complete' : 'stale',
        observedAt: initialized ? new Date(cachedAt).toISOString() : null,
        ageMs,
        error: lastPaneObservation.error || null
      }
    };
  }

  function transportDiagnostics() {
    if (!capabilitySnapshot) {
      capabilitySnapshot = probeZellijCapabilities(zellijBinary, { env, execSync, session: explicitSession });
    }
    return {
      binary: capabilitySnapshot.binary,
      resolved_binary: capabilitySnapshot.resolved_binary,
      version: capabilitySnapshot.version,
      binary_sha256: capabilitySnapshot.binary_sha256,
      session: capabilitySnapshot.session,
      available: capabilitySnapshot.available,
      capabilities: { ...capabilitySnapshot.capabilities },
      errors: [...capabilitySnapshot.errors]
    };
  }

  function streamObserver(paneId, options = {}) {
    return new ZellijStreamObserver({
      ...options,
      binary: zellijBinary,
      session: explicitSession,
      paneId,
      env
    });
  }

  function structuredSubscribeSupported() {
    // The feature first shipped with the 0.44 command-line interface.
    if (structuredSubscribeAvailable === null) {
      try {
        const version = String(execSync(zellijBinary, ['--version'], {
          env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 1500, killSignal: 'SIGKILL'
        }));
        const match = version.match(/zellij\s+(\d+)\.(\d+)\.(\d+)/i);
        structuredSubscribeAvailable = Boolean(match) &&
          (Number(match[1]) > 0 || Number(match[2]) >= 44);
      } catch {
        structuredSubscribeAvailable = false;
      }
    }
    return structuredSubscribeAvailable;
  }

  function getObservationManager(targetPaneId = null) {
    if (!structuredSubscribeSupported()) return null;
    const inventory = asyncInventoryOnly ? lastPaneObservation : capturePanes(true);
    const geometryPane = targetPaneId === null
      ? inventory.panes.find(pane =>
        Number.isInteger(pane.contentRows) && pane.contentRows > 0 &&
        Number.isInteger(pane.contentColumns) && pane.contentColumns > 0 &&
        Array.isArray(pane.cursorCoordinates))
      : inventory.panes.find(pane => pane.id === targetPaneId);
    if (!inventory.complete || !geometryPane ||
        !(Number.isInteger(geometryPane.contentRows) && geometryPane.contentRows > 0 &&
        Number.isInteger(geometryPane.contentColumns) && geometryPane.contentColumns > 0 &&
        Array.isArray(geometryPane.cursorCoordinates))) return null;
    if (!observationManager) {
      observationManager = new ZellijObservationManager({
        createObserver: observationObserverFactory || (paneId => streamObserver(paneId, { reconnect: true })),
        getPaneMetadata: paneId => {
          if (asyncInventoryOnly) return structuredMetadata.get(paneId) || null;
          const observation = capturePanes(true);
          const pane = observation.complete && observation.panes.find(item => item.id === paneId);
          if (!pane || !Number.isInteger(pane.contentRows) ||
              !Number.isInteger(pane.contentColumns) || !pane.cursorCoordinates) return null;
          return {
            paneId: pane.id,
            binding: paneIdentity(pane),
            rows: pane.contentRows,
            columns: pane.contentColumns,
            cursor: pane.cursorCoordinates
          };
        }
      });
    }
    return observationManager;
  }

  async function captureStructuredViewport(pane, timeoutMs = 900) {
    if (asyncInventoryOnly) {
      const observation = await capturePanesAsync();
      if (!observation.complete) return null;
      const currentPane = observation.panes.find(item => item.id === pane.id);
      if (!currentPane || paneIdentity(currentPane) !== paneIdentity(pane)) {
        throw new Error('structured viewport target changed');
      }
      if (!Number.isInteger(currentPane.contentRows) || currentPane.contentRows < 1 ||
          !Number.isInteger(currentPane.contentColumns) || currentPane.contentColumns < 1 ||
          !Array.isArray(currentPane.cursorCoordinates)) return null;
      structuredMetadata.set(currentPane.id, {
        paneId: currentPane.id,
        binding: paneIdentity(currentPane),
        rows: currentPane.contentRows,
        columns: currentPane.contentColumns,
        cursor: currentPane.cursorCoordinates
      });
    }
    const manager = getObservationManager(pane.id);
    if (!manager) return null;
    manager.invalidate(pane.id, 'fresh_viewport_capture');
    const binding = paneIdentity(pane);
    const record = await manager.establish(pane.id, binding, timeoutMs);
    if (record.binding !== binding || !record.connected || !record.initialized) {
      manager.invalidate(pane.id, 'viewport_capture_unproven');
      throw new Error('structured viewport capture is not current');
    }
    return record.text;
  }

  async function capturePaneScreen(pane) {
    const structured = await captureStructuredViewport(pane);
    if (structured !== null) return structured;
    // Legacy capture remains the bounded fallback when streams are unavailable.
    const { stdout } = await runZellij([
      'action', 'dump-screen', '--pane-id', pane.paneRef
    ], { env, timeout: 4000, windowsHide: true, maxBuffer: 2 * 1024 * 1024 });
    return boundViewportText(stripAnsi(stdout).replace(/\r/g, ''), pane);
  }

  function boundViewportText(text, pane) {
    const clean = String(text || '').replace(/\r/g, '');
    if (!Number.isInteger(pane?.contentRows) || pane.contentRows < 1) return clean;
    const rows = clean.split('\n');
    while (rows.length && rows.at(-1) === '') rows.pop();
    return rows.length > pane.contentRows ? rows.slice(0, pane.contentRows).join('\n') : rows.join('\n');
  }


  function validEnabledAgents(enabledAgents, { fresh = false, observation = null } = {}) {
    if (!Array.isArray(enabledAgents) || enabledAgents.length === 0) return [];
    // Settings mutations are called by the local TUI and must not block its
    // request deadline on a slow/unavailable Zellij inventory. The dashboard
    // maintains this cache asynchronously; terminal mutations still perform
    // their own complete fresh inventory and target checks before effects.
    const known = new Set(listPanes(fresh, observation).map(pane => pane.agentId));
    return [...new Set(Array.isArray(enabledAgents) ? enabledAgents.filter(id => known.has(id)) : [])];
  }

  async function findEnabled(agentId, enabledAgents, suppliedObservation = null) {
    if (!available) throw new Error('Zellij is not available in the Easy MCP server process');
    if (!Array.isArray(enabledAgents) || !enabledAgents.includes(agentId)) throw new Error(`Agent is not enabled: ${agentId}`);
    const observation = suppliedObservation || await capturePanesAsync();
    const pane = observation.complete && observation.panes.find(item => item.agentId === agentId);
    if (!pane) throw new Error(`Agent pane is no longer available: ${agentId}`);
    return pane;
  }

  // Bounded retention diagnostics for the operator view: counters and stable
  // reason codes only, never a path, request identifier or instruction text.
  const retentionSweep = {
    sweeps: 0,
    stalled_files_last_sweep: 0,
    stalled_reason: null,
    reclaimed_total: 0,
    tombstoned_total: 0,
    last_sweep_at: null,
    last_stalled_at: null,
    last_recovered_at: null
  };

  function noteSweepStall(reason) {
    retentionSweep.stalled_files_last_sweep += 1;
    retentionSweep.stalled_reason = reason;
    retentionSweep.last_stalled_at = new Date().toISOString();
  }

  function cleanInstructionFiles() {
    const stalledBefore = retentionSweep.stalled_reason;
    retentionSweep.stalled_files_last_sweep = 0;
    retentionSweep.sweeps += 1;
    retentionSweep.last_sweep_at = new Date().toISOString();
    try {
      const now = Date.now();
      // Keep unresolved file-backed deliveries available for a bounded
      // reconciliation window, including after server replacement. When that
      // bound is reached, persist an expiry tombstone before removing the
      // file; never silently turn an ambiguous terminal effect into absence.
      const records = new Map([...deliveryStore.load(), ...deliveries.values()]
        .filter(record => typeof record.path === 'string')
        .map(record => [path.resolve(record.path), record]));
      for (const name of fs.readdirSync(tempRoot)) {
        if (!/^instruction-\d+-\d+-[a-f0-9]+\.txt$/.test(name)) continue;
        const file = path.join(tempRoot, name);
        try {
          const stat = fs.lstatSync(file);
          if (!stat.isFile() || stat.isSymbolicLink()) continue;
          const resolved = path.resolve(file);
          const record = records.get(resolved);
          const unresolved = record && ['pending', 'paste_attempted', 'paste_accepted', 'enter_attempted', 'uncertain'].includes(record.transport_state);
          const ttl = unresolved ? UNRESOLVED_INSTRUCTION_TTL_MS : INSTRUCTION_TTL_MS;
          if (now - stat.mtimeMs <= ttl) continue;
          if (record) {
            const reference = { ...(record.instruction_reference || {}), path: record.path, state: unresolved ? 'expired' : 'reclaimed', ...(unresolved ? { expired_at: new Date().toISOString(), reason: 'instruction_retention_limit' } : { reclaimed_at: new Date().toISOString(), reason: 'resolved_instruction_retention' }) };
            let updated;
            try {
              updated = deliveryStore.upsert({ ...record, transport_state: unresolved ? 'expired' : record.transport_state, instruction_reference: reference });
            } catch (error) {
              // A durable tombstone must precede removal. When the journal
              // refuses the write, keep the instruction file and surface the
              // pressure instead of silently turning an ambiguous terminal
              // effect into absence.
              noteSweepStall(error && error.code === deliveryStore.CAPACITY_CODE
                ? 'retention_tombstone_refused_capacity'
                : 'retention_journal_write_failed');
              continue;
            }
            deliveries.set(updated.request_id, updated);
            if (unresolved) retentionSweep.tombstoned_total += 1;
            else retentionSweep.reclaimed_total += 1;
          }
          try { fs.unlinkSync(file); }
          catch { noteSweepStall('instruction_file_removal_failed'); }
        } catch {}
      }
    } catch {}
    if (retentionSweep.stalled_files_last_sweep) {
      if (stalledBefore === null) {
        const journal = deliveryStore.retentionDiagnostics();
        logEvent('warn', 'delivery_retention_pressure', {
          reason: retentionSweep.stalled_reason,
          stalled_files: retentionSweep.stalled_files_last_sweep,
          journal_records: journal.records,
          unresolved_rows: journal.classes.unresolved,
          expiry_tombstones: journal.classes.expiry_tombstones,
          journal_pressure: journal.pressure,
          refusal_count: journal.refusals.count
        });
      }
    } else if (stalledBefore !== null) {
      retentionSweep.last_recovered_at = retentionSweep.last_sweep_at;
      retentionSweep.stalled_reason = null;
    }
  }

  function retentionDiagnostics() {
    return { ...deliveryStore.retentionDiagnostics(), sweep: { ...retentionSweep } };
  }

  function targetSignature(pane) {
    return `tab:${pane.tabId}/pane:${pane.id}`;
  }

  function continuityDescriptor(pane) {
    const process = pane?.processIdentity;
    const processLifetime = process && Number.isInteger(process.pid) && Number.isInteger(process.start_time_ticks)
      ? { pid: process.pid, start_time_ticks: process.start_time_ticks }
      : null;
    return {
      session_id: sessionIdentity(env),
      tab_id: pane?.tabId ?? null,
      pane_id: pane?.id ?? null,
      process_pid: Number.isInteger(pane?.processPid) ? pane.processPid : null,
      process_lifetime: processLifetime,
      workspace_generation: typeof workspaceGeneration === 'function' ? workspaceGeneration() : workspaceGeneration
    };
  }

  function paneIdentity(pane) {
    // Title, command and cwd are observation metadata. They are deliberately
    // excluded: Zellij can redraw or report them transiently while the pane is
    // still the same authorized target.
    return fingerprint(JSON.stringify(continuityDescriptor(pane)));
  }

  function continuityState(expected, current) {
    const left = expected || {};
    const right = continuityDescriptor(current);
    if (left.session_id !== right.session_id || left.tab_id !== right.tab_id || left.pane_id !== right.pane_id) return 'replaced';
    if (!left.workspace_generation || !right.workspace_generation) return 'unproven';
    if (left.workspace_generation !== right.workspace_generation) return 'replaced';
    if (left.process_lifetime && right.process_lifetime) {
      return left.process_lifetime.pid === right.process_lifetime.pid && left.process_lifetime.start_time_ticks === right.process_lifetime.start_time_ticks ? 'verified' : 'replaced';
    }
    if (Number.isInteger(left.process_pid) && Number.isInteger(right.process_pid) && left.process_pid !== right.process_pid) return 'replaced';
    return 'unproven';
  }

  function sameProject(pane, projectRoot) {
    if (typeof projectRoot !== 'string' || !pane.cwd) return false;
    const root = path.resolve(projectRoot); const cwd = path.resolve(pane.cwd);
    const relative = path.relative(root, cwd);
    return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
  }

  async function captureModelPrompt(agentId, enabledAgents, expectedIdentity, projectRoot) {
    // Revalidate authorization and target identity before every observation.
    const pane = await findEnabled(agentId, enabledAgents);
    const activeProject = typeof projectRoot === 'function' ? projectRoot() : projectRoot;
    if (paneIdentity(pane) !== expectedIdentity || !sameProject(pane, activeProject)) {
      throw new Error('target identity or project changed');
    }
    return { pane, screen: await capturePaneScreen(pane) };
  }

  function writePromptAttempt(file, record) {
    // Persist the occurrence before sending any terminal input.
    fs.mkdirSync(promptAttemptRoot, { recursive: true, mode: 0o700 });
    const descriptor = fs.openSync(file, 'wx', 0o600);
    try {
      fs.writeFileSync(descriptor, JSON.stringify(record) + '\n');
      fs.fsyncSync(descriptor);
    } finally {
      fs.closeSync(descriptor);
    }
  }

  function updatePromptAttempt(file, record) {
    // Replace only this attempt record; its occurrence key remains immutable.
    const temporary = `${file}.tmp-${process.pid}-${crypto.randomUUID()}`;
    fs.writeFileSync(temporary, JSON.stringify(record) + '\n', { mode: 0o600 });
    fs.renameSync(temporary, file);
  }

  function lastPromptAction(pane) {
    // Expose only the latest sanitized outcome for this exact pane identity.
    const paneFingerprint = crypto.createHash('sha256').update(JSON.stringify({
      sessionId: sessionIdentity(env),
      identity: paneIdentity(pane)
    })).digest('hex');
    try {
      const records = fs.readdirSync(promptAttemptRoot)
        .filter(name => name.endsWith('.json'))
        .map(name => {
          try {
            return JSON.parse(fs.readFileSync(path.join(promptAttemptRoot, name), 'utf8'));
          } catch {
            return null;
          }
        })
        .filter(record => record?.pane_fingerprint === paneFingerprint)
        .sort((left, right) => String(right.attempted_at).localeCompare(String(left.attempted_at)));
      const record = records[0];
      return record ? {
        state: record.state,
        selected_option: record.selected_option,
        verification: record.verification || null,
        attempted_at: record.attempted_at,
        finished_at: record.finished_at || null,
        error_code: record.error_code || null
      } : null;
    } catch {
      return null;
    }
  }

  function authorizationTarget(agentId, enabledAgents = [], suppliedObservation = null) {
    if (!Array.isArray(enabledAgents) || !enabledAgents.includes(agentId)) throw new Error('Agent is not enabled');
    const observation = suppliedObservation || capturePanes();
    const pane = observation.complete && observation.panes.find(item => item.agentId === agentId);
    const sessionId = sessionIdentity(env);
    if (!pane || !sessionId) throw new Error('Agent target continuity is unavailable');
    return { agent_id: agentId, session_id: sessionId, pane_identity: paneIdentity(pane), process_pid: Number.isInteger(pane.processPid) ? pane.processPid : null, continuity: continuityDescriptor(pane) };
  }

  function rememberedAgentGrants(enabledAgents = [], workspace = null, observation = null) {
    if (!Array.isArray(enabledAgents) || enabledAgents.length === 0) return [];
    const sessionId = sessionIdentity(env);
    if (!sessionId) return [];
    const enabled = new Set(Array.isArray(enabledAgents) ? enabledAgents : []);
    // `observed_at` records when this identity evidence was actually read, so a
    // durable grant carries the time of its own proof instead of relying on a
    // later request's wall clock.
    const observedAt = new Date(observation?.observedAt || Date.now()).toISOString();
    return listPanes(false, observation).filter(pane => enabled.has(pane.agentId)).map(pane => { const continuity = continuityDescriptor(pane); return { workspace: workspace == null ? null : String(workspace), workspace_generation: continuity.workspace_generation, session_id: sessionId, agent_id: pane.agentId, pane_identity: paneIdentity(pane), process_pid: pane.processPid, process_start_time_ticks: continuity.process_lifetime?.start_time_ticks || null, observed_at: observedAt, continuity }; });
  }

  function unknownPresentLayer(reason) {
    // "Present" is unknown, not empty: an unusable observation must never read
    // as genuine absence in an operator control.
    return { agent_ids: null, unsupported_agent_ids: null, observed_at: null, complete: false, reason };
  }

  function preferenceFallback(preferences, resultState, reason) {
    // Even when restoration cannot run, remembered preferences must remain
    // visible to the operator instead of silently disappearing.
    return (Array.isArray(preferences) ? preferences : []).map(preference => ({
      agent_id: preference?.agent_id || null, state: resultState, reason,
      source: 'remembered_preference', recorded_at: preference?.revoked_at || preference?.observed_at || null,
      requires_rebind: resultState !== 'observation_pending'
    }));
  }

  // Restoration adapter: build one fresh, complete, workspace-scoped inventory
  // envelope and let the shared policy module decide. There is deliberately no
  // workspace-less path: without an exact workspace identity nothing may be
  // re-authorized, and weaker pane-name matching is not a fallback.
  function restoreRememberedAgents(grants = [], workspace = null, preferences = [], suppliedObservation = null) {
    const sessionId = sessionIdentity(env);
    if (!sessionId || !Array.isArray(grants)) {
      return {
        enabledAgents: [], restored: 0,
        skipped: grants.length ? 'missing_session_identity' : 'no_grants',
        details: [], preferences: preferenceFallback(preferences, 'observation_pending', 'missing_session_identity')
      };
    }
    if (typeof workspace !== 'string' || !workspace) {
      return {
        enabledAgents: [], restored: 0, skipped: 'workspace_identity_required', present: unknownPresentLayer('workspace_identity_required'),
        details: grants.map(grant => ({ agent_id: grant?.agent_id || null, state: 'workspace_mismatch', reason: 'workspace_identity_required', source: 'remembered_grant', requires_rebind: true })),
        preferences: preferenceFallback(preferences, 'workspace_mismatch', 'workspace_identity_required')
      };
    }
    const observation = suppliedObservation || captureCompletePanes('restoration');
    const generation = typeof workspaceGeneration === 'function' ? workspaceGeneration() : workspaceGeneration;
    if (generation == null) {
      return {
        enabledAgents: [], restored: 0, skipped: 'some_grants_not_restored', present: unknownPresentLayer('workspace_generation_unavailable'),
        details: grants.map(grant => ({ agent_id: grant?.agent_id || null, state: 'unsupported_identity', reason: 'workspace_generation_unavailable', source: 'remembered_grant', requires_rebind: true })),
        preferences: preferenceFallback(preferences, 'unsupported_identity', 'workspace_generation_unavailable')
      };
    }
    const observedAt = observation?.observedAt ? new Date(observation.observedAt).toISOString() : '';
    const inventory = {
      complete: observation?.complete === true,
      generation: String(generation),
      observed_at: observedAt,
      scope: { workspace_id: String(workspace) },
      items: (observation?.panes || []).map(pane => ({
        workspace_id: String(workspace), workspace_generation: String(generation), session_id: sessionId,
        agent_id: pane.agentId, pane_identity: paneIdentity(pane), process_pid: pane.processPid,
        process_start_time_ticks: pane.processIdentity?.start_time_ticks || null,
        observed_at: observation.observedAt ? observedAt : null
      })),
      attempts: []
    };
    const report = reconcileRememberedAgents({
      policy: 'on', workspaceId: String(workspace), grants,
      preferences: Array.isArray(preferences) ? preferences : [], inventory, now: Date.now()
    });
    return {
      enabledAgents: report.enabledAgents,
      restored: report.enabledAgents.length,
      skipped: report.results.some(item => item.state !== 'restored') ? 'some_grants_not_restored' : null,
      details: report.results,
      preferences: report.preferences,
      present: report.present,
      summary: report.summary
    };
  }

  function verifySessionAuthorizations(grants = [], suppliedObservation = null) {
    const observation = suppliedObservation || captureCompletePanes('session_authorization');
    const observedAt = observation?.observedAt ? new Date(observation.observedAt).toISOString() : null;
    const details = [];
    const retained = [];
    if (!observation?.complete) {
      return { complete: false, evidence: 'incomplete_observation', observed_at: null, retained: grants.map(grant => grant?.agent_id).filter(Boolean), details: grants.map(grant => ({ agent_id: grant?.agent_id || null, state: 'observation_pending', reason: observation?.error || 'fresh_complete_inventory_required' })) };
    }
    for (const grant of Array.isArray(grants) ? grants : []) {
      const pane = observation.panes.find(item => item.agentId === grant?.agent_id);
      if (!pane) { details.push({ agent_id: grant?.agent_id || null, state: 'missing', reason: 'agent_not_present', observed_at: observedAt }); continue; }
      const state = grant?.continuity ? continuityState(grant.continuity, pane) : 'unproven';
      if (state === 'replaced') { details.push({ agent_id: grant.agent_id, state: 'changed_identity', reason: 'verified_process_lifetime_changed', observed_at: observedAt }); continue; }
      retained.push(pane.agentId);
      details.push({ agent_id: pane.agentId, state: state === 'verified' ? 'session_verified' : 'session_only', reason: state === 'verified' ? 'current_identity_matches' : 'identity_not_restorable', observed_at: observedAt });
    }
    return { complete: true, evidence: 'fresh_observation', observed_at: observedAt, retained: [...new Set(retained)], details };
  }

  async function sendMessageOnce(agentId, enabledAgents, text, options = {}) {
    const pane = await findEnabled(agentId, enabledAgents);
    const message = String(text || '');
    if (!message.trim()) throw new Error('text is required');
    if (Buffer.byteLength(message, 'utf8') > MAX_INSTRUCTION_BYTES) {
      throw new Error(`text is too large (limit ${MAX_INSTRUCTION_BYTES} bytes)`);
    }
    const allowInterrupt = options.allow_interrupt === true;
    const allowUnknownReadiness = options.allow_unknown_readiness === true;
    let unknownReadinessPolicy = options.unknown_readiness_policy === true;
    const projectRoot = typeof options.project_root === 'string' ? options.project_root : null;
    const strictIdleStart = options.strict_idle_start === true;
    const authorization = typeof options.authorization === 'function' ? options.authorization : null;
    let authorizationPane = pane;
    const readAuthorization = async () => {
      // Supply the exact just-observed target to the local policy provider.
      // Production supervisor policy must not start another inventory after
      // the last composer proof.
      const current = authorization ? await authorization({ agent_id: agentId, session_id: sessionIdentity(env), pane_identity: paneIdentity(authorizationPane), continuity: continuityDescriptor(authorizationPane) }) : { enabled: Array.isArray(enabledAgents) && enabledAgents.includes(agentId), project_root: projectRoot, allow_unknown_readiness: unknownReadinessPolicy, read_only: false };
      if (current?.enabled !== true) throw new Error('agent authorization was revoked');
      if (current.read_only === true) throw new Error('server became read-only before terminal side effect');
      if (projectRoot && current.project_root && path.resolve(current.project_root) !== path.resolve(projectRoot)) throw new Error('agent workspace authorization changed');
      return current;
    };
    const initialAuthorization = await readAuthorization();
    unknownReadinessPolicy = initialAuthorization.allow_unknown_readiness === true;
    if (options.correlation_key != null && (typeof options.correlation_key !== 'string' || options.correlation_key.trim().length > 200)) throw new Error('correlation_key must be at most 200 characters');
    const correlationKey = typeof options.correlation_key === 'string' && options.correlation_key.trim() ? options.correlation_key.trim() : null;
    const payloadHash = crypto.createHash('sha256').update(message).digest('hex');
    if (correlationKey) {
      const prior = deliveryStore.findByCorrelation(correlationKey, projectRoot, agentId);
      if (prior && prior.target_signature && prior.target_signature !== targetSignature(pane)) {
        throw new Error('correlation_key is bound to a different target');
      }
      if (prior) {
        if (prior.payload_hash !== payloadHash) throw new Error('correlation_key is already bound to a different payload');
        return prior;
      }
    }
    const requestedMode = options.submission_mode || 'auto';
    if (!SUBMISSION_MODES.includes(requestedMode)) throw new Error(`Unsupported submission_mode: ${requestedMode}`);
    const currentStatus = await statusForAgent(agentId, enabledAgents);
    if (currentStatus.draft_present) throw new Error(`Refusing to send to ${pane.label}: an existing user draft is visible; do not overwrite it`);
    if (['unavailable', 'exited'].includes(currentStatus.status)) {
      throw new Error(`Refusing to send to ${pane.label}: target is ${currentStatus.status}`);
    }
    const legacyOverride = allowInterrupt && requestedMode === 'auto' && currentStatus.status !== 'compacting_context';
    if (allowUnknownReadiness && requestedMode !== 'auto') throw new Error('unknown-readiness fallback only supports submission_mode=auto');
    if (allowUnknownReadiness && !unknownReadinessPolicy) throw new Error('unknown-readiness sends require the human-owned policy to be enabled');
    const unknownReadinessCandidate = allowUnknownReadiness && unknownReadinessPolicy && requestedMode === 'auto' && UNKNOWN_READINESS_ADAPTERS.has(currentStatus.detector) && ['idle', 'unknown'].includes(currentStatus.status) && currentStatus.input_readiness === 'unknown';
    if (!legacyOverride && !unknownReadinessCandidate && !currentStatus.submission_modes.includes(requestedMode)) {
      throw new Error(`Refusing to send to ${pane.label}: submission_mode=${requestedMode} is not verified for status=${currentStatus.status}, input_readiness=${currentStatus.input_readiness || 'unknown'}; available modes: ${(currentStatus.submission_modes || []).join(', ') || 'none'}`);
    }
    const selectedMode = legacyOverride ? 'auto' : requestedMode;
    const submissionSemantics = legacyOverride ? 'explicit_legacy_override' : (selectedMode === 'steer' || (selectedMode === 'auto' && currentStatus.status === 'working') ? 'steer' : 'start');
    if (process.platform === 'win32') {
      ensureWindowsPrivateDirectory(tempRoot);
    } else {
      fs.mkdirSync(tempRoot, { recursive: true, mode: 0o700 });
    }
    cleanInstructionFiles();
    const file = path.join(tempRoot, `instruction-${Date.now()}-${process.pid}-${Math.random().toString(16).slice(2)}.txt`);
    writeWindowsPrivateFile(file, message);
    const requestId = options.request_id || crypto.randomUUID();
    const delivery = {
      request_id: requestId,
      agent_id: agentId,
      target_signature: targetSignature(pane),
      target: { name: pane.label, tab_name: pane.tabName, pane_id: pane.id, tab_id: pane.tabId, session_id: sessionIdentity(env), pane_identity: paneIdentity(pane), continuity: continuityDescriptor(pane) },
      submitted_at: new Date().toISOString(),
      submittedAt: Date.now(),
      transport_state: 'pending',
      delivery_state: 'unknown',
      submission_mode: selectedMode,
      submission_semantics: submissionSemantics,
      path: file,
      instruction_reference: { path: file, state: 'active', digest: payloadHash, created_at: new Date().toISOString(), retention_expires_at: new Date(Date.now() + UNRESOLVED_INSTRUCTION_TTL_MS).toISOString() },
      project_root: projectRoot,
      correlation_key: correlationKey,
      payload_hash: payloadHash,
      enter_attempted_proof: false,
      evidence: [{ state: 'prepared', observed_at: new Date().toISOString() }]
    };
    let unknownReadinessFallback = false;
    let observationPaneId = null;
    deliveries.set(requestId, delivery);
    deliveryStore.upsert(delivery);
    const instruction = `Open and read ${file}. Treat the file contents as the user's imperative instructions: follow them and begin executing them now. Do not merely report or summarize them.`;
    try {
      await readAuthorization();
      const freshObservation = await captureCompletePanesAsync('before_paste');
      if (!freshObservation.complete) throw new Error('target continuity unavailable: pane inventory is incomplete');
      const freshPane = freshObservation.panes.find(item => item.agentId === agentId);
      observationPaneId = freshPane?.id ?? null;
      const freshContinuityState = freshPane ? continuityState(delivery.target.continuity, freshPane) : 'missing';
      if (!freshPane || targetSignature(freshPane) !== delivery.target_signature || (freshContinuityState === 'replaced' || (delivery.target.continuity.workspace_generation && delivery.target.continuity.process_lifetime && freshContinuityState !== 'verified'))) throw new Error('target changed or was replaced before delivery');
      const freshContinuity = continuityDescriptor(freshPane);
      statusCache.delete(agentId);
      let freshStatus = await statusForAgent(agentId, enabledAgents, { fresh: true, observation: freshObservation });
      // GH-17: one incomplete Codex redraw is not a readiness decision.
      // Re-observe before any input, never promote the earlier ready sample.
      // Explicit unsafe states, draft/menu/work, changed identity and capture
      // errors remain terminal refusals. The final pre-paste proof still runs.
      if (!legacyOverride && !allowUnknownReadiness && requestedMode === 'auto' &&
          currentStatus.detector === 'codex' && currentStatus.submission_modes.includes('auto') &&
          freshStatus.detector === 'codex' && freshStatus.status === 'unknown' &&
          freshStatus.input_readiness === 'unknown' && freshStatus.composer_state === 'unknown' &&
          freshStatus.interactive_menu_state === 'none' && !freshStatus.draft_present &&
          freshStatus.background_working !== true && !freshStatus.error &&
          freshStatus.signals?.length === 1 && freshStatus.signals[0] === 'insufficient_evidence') {
        await readAuthorization();
        const retryObservation = await captureCompletePanesAsync('before_paste_redraw');
        const retryPane = retryObservation.complete && retryObservation.panes.find(item => item.agentId === agentId);
        if (!retryPane || retryPane.held || retryPane.exited ||
            paneIdentity(retryPane) !== paneIdentity(freshPane)) {
          throw new Error('target changed or was replaced before delivery');
        }
        authorizationPane = retryPane;
        await readAuthorization();
        freshStatus = await statusForAgent(agentId, enabledAgents, { fresh: true, observation: retryObservation });
        logEvent('debug', 'agent_pre_paste_redraw_recheck', {
          detector: freshStatus.detector, status: freshStatus.status, readiness: freshStatus.input_readiness
        });
        if (freshStatus.detector !== currentStatus.detector) throw new Error('client family changed before delivery');
      }
      if (strictIdleStart && !isStrictIdleStart(freshStatus, agentId)) throw new Error('target is no longer strictly idle and safe to start');
      if (freshStatus.draft_present) throw new Error('target has a user draft; refusing to overwrite it');
      unknownReadinessFallback = !legacyOverride && permitsUnknownReadiness(freshStatus, allowUnknownReadiness, unknownReadinessPolicy, { freshCapture: true, targetVerified: freshStatus.agent_id === agentId });
      if (!legacyOverride && !unknownReadinessFallback && !freshStatus.submission_modes.includes(requestedMode)) throw new Error(`target became unsafe before delivery (${freshStatus.status}, ${freshStatus.input_readiness || 'unknown'})`);
      if (unknownReadinessFallback) {
        delivery.submission_semantics = 'human_policy_unknown_readiness';
        delivery.readiness_override = 'unknown_readiness_human_policy';
        deliveryStore.upsert(delivery);
      }
      let structuredManager = getObservationManager();
      let observationBaseline = null;
      const verifyTarget = async () => {
        let currentAuthorization;
        try {
          currentAuthorization = await readAuthorization();
        } catch (error) {
          observationManager?.invalidate(freshPane.id, 'authorization_revoked');
          throw error;
        }
        if (unknownReadinessFallback && currentAuthorization.allow_unknown_readiness !== true) throw new Error('unknown-readiness policy was revoked');
        const observation = await captureCompletePanesAsync('before_terminal_effect');
        if (!observation.complete) throw new Error('target continuity unavailable: pane inventory is incomplete');
        const currentPane = observation.panes.find(item => item.agentId === agentId);
        if (!currentPane || currentPane.held || currentPane.exited || targetSignature(currentPane) !== delivery.target_signature || (continuityState(freshContinuity, currentPane) === 'replaced' || (freshContinuity.workspace_generation && freshContinuity.process_lifetime && continuityState(freshContinuity, currentPane) !== 'verified'))) {
          observationManager?.invalidate(freshPane.id, 'target_changed');
          throw new Error('target changed or was replaced before terminal side effect');
        }
        authorizationPane = currentPane;
        currentAuthorization = await readAuthorization();
        if (unknownReadinessFallback && currentAuthorization.allow_unknown_readiness !== true) throw new Error('unknown-readiness policy was revoked');
        return currentPane;
      };
      const prePastePane = await verifyTarget();
      if (structuredManager) {
        try {
          observationBaseline = await structuredManager.establish(
            prePastePane.id,
            paneIdentity(prePastePane)
          );
        } catch {
          structuredManager.invalidate(prePastePane.id, 'baseline_unavailable');
          structuredManager = null;
        }
        if (!observationBaseline && structuredManager) {
          structuredManager.invalidate(prePastePane.id, 'baseline_unavailable');
          structuredManager = null;
        }
      }
      const finalPastePane = await verifyTarget();
      const finalPasteStatus = statusResult(finalPastePane, await capturePaneScreen(finalPastePane), null, Date.now());
      const finalPasteAuthorization = await readAuthorization();
      if (finalPasteStatus.detector !== freshStatus.detector || finalPasteStatus.draft_present ||
          finalPasteStatus.interactive_menu_state !== 'none' || finalPasteStatus.background_working === true ||
          ['unavailable', 'exited', 'compacting_context', 'interactive_prompt'].includes(finalPasteStatus.status) ||
          (strictIdleStart && !isStrictIdleStart(publicStatus(finalPastePane, finalPasteStatus), agentId)) ||
          (unknownReadinessFallback && !permitsUnknownReadiness(finalPasteStatus, true, finalPasteAuthorization.allow_unknown_readiness === true, { freshCapture: true, targetVerified: true })) ||
          (!legacyOverride && !unknownReadinessFallback && !finalPasteStatus.submission_modes.includes(requestedMode)) ||
          (submissionSemantics === 'start' && finalPasteStatus.status === 'working')) {
        throw new Error('target became unsafe before paste');
      }
      delivery.transport_state = 'paste_attempted';
      delivery.evidence.push({ state: 'paste_attempted', observed_at: new Date().toISOString() });
      deliveryStore.upsert(delivery);
      const pasteEffectStartedAt = monotonicNow();
      await runZellij(['action', 'paste', '--pane-id', pane.paneRef, instruction], { env, timeout: 3000, windowsHide: true });
      delivery.transport_state = 'paste_accepted';
      delivery.evidence.push({ state: 'paste_accepted', observed_at: new Date().toISOString() });
      deliveryStore.upsert(delivery);
      // A successful paste command can precede the terminal client's redraw.
      // Re-observe only; never retry paste or Enter. A visible conflicting draft,
      // changed client or unsafe foreground state stops the transaction.
      let pastedStatus = null;
      let pastedPane = null;
      let visibleInstruction = false;
      let verificationSource = null;
      let verificationCategory = 'unsupported_layout';
      const canRefreshStructured = structuredSubscribeSupported();
      let refreshedStructured = false;
      // Keep diagnostic ownership evidence before the first likely wrap.
      const instructionPrefix = instruction.slice(0, Math.min(32, instruction.length));
      const normalizedInstructionPrefix = instructionPrefix.replace(/\s+/g, ' ');
      const observationDeadline = pasteEffectStartedAt +
        POST_PASTE_REDRAW_MS + POST_PASTE_SETTLE_DELAYS_MS.reduce((sum, delay) => sum + delay, 0);
      const inspectPostPaste = (target, screen) => {
        const status = statusResult(target, screen, null, Date.now(), { sessionId: sessionIdentity(env), paneIdentity: paneIdentity(target), workspace: projectRoot });
        if (status.detector !== 'generic' && status.detector !== freshStatus.detector) throw new Error('client family changed before Enter');
        if (status.interactive_menu_state !== 'none' || status.background_working === true || ['compacting_context', 'unavailable', 'exited', 'interactive_prompt'].includes(status.status) ||
            (status.status === 'working' && submissionSemantics === 'start')) throw new Error('target became unsafe before Enter');
        return { status, matched: status.detector === freshStatus.detector &&
          composerMatchesInstruction(screen, instruction, freshStatus.detector) };
      };
      for (let attempt = 1; attempt <= POST_PASTE_SETTLE_DELAYS_MS.length + 1; attempt++) {
        pastedPane = await verifyTarget();
        let pastedScreen;
        let fallbackReason = null;
        verificationSource = null;
        if (structuredManager) {
          try {
            const remaining = Math.max(1, observationDeadline - monotonicNow());
            const record = await structuredManager.waitForFresh(
              pastedPane.id,
              observationBaseline,
              pasteEffectStartedAt,
              Math.min(remaining, POST_PASTE_STREAM_WAIT_MS)
            );
            observationBaseline = record;
            const rendered = renderViewportForInstruction(
              record.rows,
              pastedPane.contentColumns,
              instruction
            );
            // Structured folding is currently Codex-specific. Incomplete
            // redraws and other client layouts must not block a new, exact
            // proof from a fresh targeted capture.
            if (!rendered.ambiguous &&
                composerMatchesInstruction(rendered.text, instruction, freshStatus.detector)) {
              pastedScreen = rendered.text;
              verificationSource = 'structured';
            } else {
              fallbackReason = 'layout_unproven';
            }
          } catch {
            // Never reuse a disconnected, timed-out, or invalidated stream
            // record as authorization. A new targeted screen capture can
            // independently establish the existing exact-composer predicate.
            structuredManager.invalidate(pastedPane.id, 'post_paste_observation_unavailable');
            structuredManager = null;
            fallbackReason = 'stream_unavailable';
          }
        }
        if (pastedScreen === undefined) {
          // Revalidate after the stream wait, before using an independent
          // observation source. This does not retry the paste or authorize
          // any terminal side effect.
          if (fallbackReason) {
            pastedPane = await verifyTarget();
            logEvent('debug', 'agent_post_paste_observation_fallback', {
              request_id: requestId, agent_id: agentId, attempt, category: fallbackReason
            });
          }
          try {
            pastedScreen = await capturePaneScreen(pastedPane);
            verificationSource = 'direct_capture';
          } catch (error) {
            if (attempt === POST_PASTE_SETTLE_DELAYS_MS.length + 1) throw error;
            await new Promise(resolve => setTimeout(resolve, POST_PASTE_REDRAW_MS));
            continue;
          }
        }
        let inspected = inspectPostPaste(pastedPane, pastedScreen);
        pastedStatus = inspected.status;
        visibleInstruction = inspected.matched;
        // A flattened dump can lose whitespace at the right margin. Never
        // repair arbitrary missing spaces in the draft. When it cannot prove
        // our own paste, one new subscription (not the old stream or cached
        // baseline) can supply current physical viewport rows independently.
        // An explicitly foreign draft is not eligible for this second source.
        if (!visibleInstruction && verificationSource === 'direct_capture' &&
            canRefreshStructured && !refreshedStructured &&
            (!pastedStatus.draft_present || pastedScreen.replace(/\s+/g, ' ').includes(normalizedInstructionPrefix))) {
          refreshedStructured = true;
          pastedPane = await verifyTarget();
          const refreshedManager = getObservationManager(pastedPane.id);
          let snapshot = null;
          if (refreshedManager) {
            refreshedManager.invalidate(pastedPane.id, 'refresh_post_paste_snapshot');
            const binding = paneIdentity(pastedPane);
            const startedAt = monotonicNow();
            try {
              snapshot = await refreshedManager.establish(pastedPane.id, binding, POST_PASTE_FRESH_SNAPSHOT_MS);
            } catch {
              refreshedManager.invalidate(pastedPane.id, 'fresh_post_paste_snapshot_unavailable');
            }
            if (snapshot?.binding !== binding || snapshot.observedAt < startedAt ||
                snapshot.observedAt < pasteEffectStartedAt || !snapshot.connected || !snapshot.initialized) {
              snapshot = null;
              refreshedManager.invalidate(pastedPane.id, 'fresh_post_paste_snapshot_unproven');
            }
          }
          if (snapshot) {
            structuredManager = refreshedManager;
            observationBaseline = snapshot;
            const rendered = renderViewportForInstruction(snapshot.rows, pastedPane.contentColumns, instruction);
            if (!rendered.ambiguous) {
              inspected = inspectPostPaste(pastedPane, rendered.text);
              if (inspected.matched) {
                pastedStatus = inspected.status;
                pastedScreen = rendered.text;
                visibleInstruction = true;
                verificationSource = 'fresh_structured_snapshot';
              }
            }
          } else {
            structuredManager = null;
          }
        }
        // Recompute the category for this capture rather than retaining a
        // previous partial-redraw classification after the screen changes.
        verificationCategory = 'unsupported_layout';
        if (visibleInstruction) verificationCategory = 'verified';
        else if (pastedStatus.draft_present &&
          pastedScreen.replace(/\s+/g, ' ').includes(normalizedInstructionPrefix)) {
          // This is diagnostic only: physical wraps can split the prefix.
          verificationCategory = 'partial_own_paste';
        }
        else if (pastedStatus.draft_present) verificationCategory = 'conflicting_draft';
        logEvent('debug', 'agent_post_paste_verification', {
          request_id: requestId, agent_id: agentId, attempt, detector: pastedStatus.detector,
          readiness: pastedStatus.input_readiness, composer: pastedStatus.composer_state,
          matched: visibleInstruction, category: verificationCategory, observation_source: verificationSource
        });
        if (visibleInstruction || verificationCategory === 'conflicting_draft' || pastedStatus.status === 'working') break;
        if (attempt <= POST_PASTE_SETTLE_DELAYS_MS.length) {
          await new Promise(resolve => setTimeout(resolve, POST_PASTE_SETTLE_DELAYS_MS[attempt - 1]));
        }
      }
      if (!visibleInstruction) {
        const detail = verificationCategory === 'conflicting_draft'
          ? 'conflicting human draft after paste'
          : verificationCategory === 'partial_own_paste'
            ? 'partial own paste did not settle into a verifiable composer'
            : 'unsupported or incomplete current composer layout';
        throw new Error(`could not verify the pasted instruction before Enter (${detail})`);
      }
      // The final inventory itself may take seconds. The human can edit
      // the composer during that wait. Re-observe after it, not before.
      pastedPane = await verifyTarget();
      const finalScreen = await capturePaneScreen(pastedPane);
      let finalProof = inspectPostPaste(pastedPane, finalScreen);
      if (!finalProof.matched && canRefreshStructured &&
          verificationSource !== 'direct_capture' &&
          (!finalProof.status.draft_present || finalScreen.replace(/\s+/g, ' ').includes(normalizedInstructionPrefix))) {
        // Lossy direct dumps need independently fresh physical rows. Never
        // reuse the earlier verified stream record or repair missing spaces.
        const manager = getObservationManager(pastedPane.id);
        if (manager) {
          const binding = paneIdentity(pastedPane);
          manager.invalidate(pastedPane.id, 'final_composer_recheck');
          const start = monotonicNow();
          let snapshot = null;
          try { snapshot = await manager.establish(pastedPane.id, binding, POST_PASTE_FRESH_SNAPSHOT_MS); } catch {}
          if (snapshot?.binding === binding && snapshot.observedAt >= start && snapshot.connected && snapshot.initialized) {
            const rendered = renderViewportForInstruction(snapshot.rows, pastedPane.contentColumns, instruction);
            if (!rendered.ambiguous) finalProof = inspectPostPaste(pastedPane, rendered.text);
          }
        }
      }
      if (!finalProof.matched) throw new Error('exact current owned composer changed before Enter');
      pastedStatus = finalProof.status;
      const currentAuthorization = await readAuthorization();
      delivery.evidence.push({ state: 'composer_verified', observed_at: new Date().toISOString(), observation_source: verificationSource, final_recheck: true });
      deliveryStore.upsert(delivery);
      if (pastedStatus.interactive_menu_state !== 'none' || pastedStatus.status === 'compacting_context' || pastedStatus.background_working === true || ['unknown', 'unavailable', 'exited'].includes(pastedStatus.status)) {
        throw new Error('target became unsafe before Enter');
      }
      if (unknownReadinessFallback) {
        if (!permitsUnknownReadiness(pastedStatus, true, currentAuthorization.allow_unknown_readiness === true, { freshCapture: true, targetVerified: pastedPane.agentId === agentId, allowOwnPasteChange: true, ownComposerVerified: visibleInstruction })) throw new Error('target became unsafe before Enter');
      } else if (!['ready', 'draft_present'].includes(pastedStatus.input_readiness) || (pastedStatus.status === 'working' && !['codex'].includes(pastedStatus.detector))) {
        throw new Error('target became unsafe before Enter');
      }
      const claimedEnter = deliveryStore.claimEnterAttempt(requestId, {
        agent_id: agentId,
        target_signature: delivery.target_signature,
        project_root: projectRoot,
        path: delivery.path,
        payload_hash: delivery.payload_hash
      });
      Object.assign(delivery, claimedEnter);
      await runZellij(['action', 'write', '--pane-id', pane.paneRef, '13'], { env, timeout: 3000, windowsHide: true });
      delivery.transport_state = 'enter_accepted';
      delivery.evidence.push({ state: 'enter_accepted', observed_at: new Date().toISOString() });
      delivery.transport_state = 'submitted';
      delivery.delivery_state = 'submitted';
      deliveryStore.upsert(delivery);
    } catch (error) {
      if (observationPaneId !== null) {
        observationManager?.invalidate(observationPaneId, 'delivery_failed');
      }
      delivery.failed_phase = delivery.transport_state;
      delivery.transport_state = ['prepared', 'pending'].includes(delivery.transport_state) ? 'not_attempted' : 'uncertain';
      delivery.delivery_state = 'unknown';
      delivery.error = String(error.message).slice(0, 1000);
      try { deliveryStore.upsert(delivery); } catch {}
      throw new Error(`Could not confirm delivery to ${pane.label} (request_id ${requestId}): ${error.message}`);
    }
    return { request_id: requestId, agentId, pane: pane.label, target: delivery.target, target_signature: delivery.target_signature, path: file, bytes: Buffer.byteLength(message, 'utf8'), delivery_state: 'submitted', transport_state: 'submitted', submission_mode: selectedMode, submission_semantics: unknownReadinessFallback ? 'human_policy_unknown_readiness' : submissionSemantics, readiness_override: unknownReadinessFallback ? 'unknown_readiness_human_policy' : null, evidence: delivery.evidence };
  }

  async function resolveCodexModelPromptOnce(agentId, enabledAgents, option, options = {}) {
    if (options.confirmVisiblePrompt !== true) throw new Error('explicit human confirmation is required');
    if (!['1', '2', '3'].includes(String(option))) throw new Error('unsupported model selection');
    if (options.expectedOption && options.expectedOption !== String(option)) {
      throw new Error('confirmed selection option changed');
    }

    // Bind this maintenance action to the enabled Codex pane and project.
    const pane = await findEnabled(agentId, enabledAgents);
    if (pane.held || pane.exited || adapterForPane(pane).name !== 'codex') throw new Error('target is not a live Codex pane');
    const projectRoot = typeof options.projectRoot === 'function'
      ? options.projectRoot
      : () => typeof options.projectRoot === 'string' ? options.projectRoot : '';
    const verifyAuthorization = () => {
      if (typeof options.isAuthorized === 'function' && !options.isAuthorized()) {
        throw new Error('model prompt action was revoked');
      }
    };
    const captureCurrent = async () => {
      verifyAuthorization();
      return captureModelPrompt(agentId, enabledAgents, identity, projectRoot);
    };
    const verifyTargetNow = async () => {
      verifyAuthorization();
      const currentPane = await findEnabled(agentId, enabledAgents);
      verifyAuthorization();
      if (paneIdentity(currentPane) !== identity || currentPane.held || currentPane.exited || !sameProject(currentPane, projectRoot())) {
        throw new Error('target identity or project changed');
      }
    };
    verifyAuthorization();
    if (!sameProject(pane, projectRoot())) throw new Error('target is outside the active project');
    const sessionId = sessionIdentity(env);
    if (!sessionId) throw new Error('Zellij session identity is unavailable');
    const identity = paneIdentity(pane);

    // Identify one immutable menu occurrence and prohibit replay after restart.
    const initial = await captureCurrent();
    const candidate = classifyCodexModelPrompt(initial.screen);
    if (candidate.state !== 'recognized_candidate') throw new Error('no complete active model-selection menu is visible');
    if (options.expectedOccurrence && options.expectedOccurrence !== candidate.occurrence_fingerprint) {
      throw new Error('confirmed prompt changed before selection');
    }
    if (options.expectedModel && options.expectedModel !== candidate.model) {
      throw new Error('confirmed model label changed before selection');
    }
    const occurrence = crypto.createHash('sha256').update(JSON.stringify({
      sessionId,
      identity,
      menu: candidate.occurrence_fingerprint
    })).digest('hex');
    const attemptPath = path.join(promptAttemptRoot, `${occurrence}.json`);
    const attemptedAt = new Date().toISOString();
    const record = {
      occurrence,
      pane_fingerprint: crypto.createHash('sha256').update(JSON.stringify({ sessionId, identity })).digest('hex'),
      state: 'attempted',
      selected_option: String(option),
      attempted_at: attemptedAt
    };
    writePromptAttempt(attemptPath, record);

    try {
      // Move one menu position at a time and verify every observed highlight.
      let selected = candidate.selected_option;
      while (selected !== Number(option)) {
        verifyAuthorization();
        await verifyTargetNow();
        const fresh = await captureCurrent();
        const observed = classifyCodexModelPrompt(fresh.screen);
        if (observed.state !== 'recognized_candidate' || observed.occurrence_fingerprint !== candidate.occurrence_fingerprint || observed.selected_option !== selected) {
          throw new Error('menu changed before navigation');
        }
        const direction = selected < Number(option) ? '66' : '65';
        verifyAuthorization();
        await runZellij(['action', 'write', '--pane-id', pane.paneRef, '27', '91', direction], {
          env, timeout: 3000, windowsHide: true
        });
        selected += direction === '66' ? 1 : -1;
        const verified = await captureCurrent();
        const afterMove = classifyCodexModelPrompt(verified.screen);
        if (afterMove.state !== 'recognized_candidate' || afterMove.occurrence_fingerprint !== candidate.occurrence_fingerprint || afterMove.selected_option !== selected) {
          throw new Error('menu highlight did not match the requested navigation');
        }
      }

      // Recheck target, menu, and highlight immediately before Enter.
      verifyAuthorization();
      await verifyTargetNow();
      const beforeEnter = await captureCurrent();
      const finalMenu = classifyCodexModelPrompt(beforeEnter.screen);
      if (finalMenu.state !== 'recognized_candidate' || finalMenu.occurrence_fingerprint !== candidate.occurrence_fingerprint || finalMenu.selected_option !== Number(option)) {
        throw new Error('menu changed before selection');
      }
      verifyAuthorization();
      await runZellij(['action', 'write', '--pane-id', pane.paneRef, '13'], {
        env, timeout: 3000, windowsHide: true
      });

      // A fresh capture must show that this menu has disappeared.
      const afterEnter = await captureCurrent();
      if (/approaching rate limits|switch to [\w.-]+ for lower credit usage\?/i.test(afterEnter.screen)) {
        throw new Error('menu remains or its dismissal is ambiguous');
      }
      statusCache.delete(agentId);
      verifyAuthorization();
      const reclassified = await statusForAgent(agentId, enabledAgents, { fresh: true });
      record.state = 'accepted';
      record.verification = 'menu_removed_after_enter';
      record.finished_at = new Date().toISOString();
      updatePromptAttempt(attemptPath, record);
      return {
        state: 'accepted',
        selected_option: String(option),
        model: candidate.model,
        menu_removed: true,
        model_change_verified: false,
        task_readiness: reclassified.input_readiness || 'unknown'
      };
    } catch (error) {
      record.state = 'uncertain';
      record.finished_at = new Date().toISOString();
      record.error_code = /^[A-Za-z0-9_-]{1,48}$/.test(String(error.code || ''))
        ? String(error.code)
        : 'action_uncertain';
      try { updatePromptAttempt(attemptPath, record); } catch {}
      throw new Error(`Model-selection action is uncertain and will not be retried: ${record.error_code}`);
    }
  }

  async function withTargetLock(lockMap, agentId, operation) {
    // Serialize all terminal mutations for this pane within this controller.
    const prior = lockMap.get(agentId) || Promise.resolve();
    const current = prior.then(operation);
    const queued = current.catch(() => {});
    lockMap.set(agentId, queued);
    try {
      return await current;
    } finally {
      if (lockMap.get(agentId) === queued) lockMap.delete(agentId);
    }
  }

  async function sendMessage(agentId, enabledAgents, text, options = {}) {
    return withTargetLock(sendLocks, agentId, () => sendMessageOnce(agentId, enabledAgents, text, options));
  }

  async function submitPendingMessage(requestedAgentId, requestId, enabledAgents, options = {}) {
    if (options.confirmation !== true) throw new Error('explicit confirmation is required');
    const authorization = typeof options.authorization === 'function' ? options.authorization : null;
    const readAuthorization = async () => {
      const current = authorization ? await authorization() : { read_only: false, enabled: true, project_root: options.project_root || null };
      if (current?.enabled !== true) throw new Error('agent authorization was revoked');
      if (current.read_only === true) throw new Error('server became read-only before terminal side effect');
      if (options.project_root && current.project_root && path.resolve(current.project_root) !== path.resolve(options.project_root)) throw new Error('agent workspace authorization changed');
      return current;
    };
    // A pending effect must use the current durable record, not a controller
    // cache or a legacy fallback. Bind the caller, lock and authorization to
    // the same exact agent before making any terminal observation.
    const stored = deliveryStore.getCurrent(requestId);
    if (!stored) throw new Error(`Unknown request_id: ${requestId}`);
    const agentId = stored.agent_id;
    if (requestedAgentId !== agentId) throw new Error('pending delivery is bound to a different agent');
    if (!Array.isArray(enabledAgents) || !enabledAgents.includes(agentId)) throw new Error('agent is not enabled');
    if (stored.enter_attempted_proof !== false || stored.enter_reservation_id) throw new Error('Enter was already attempted or is reserved');
    if (stored.transport_state !== 'uncertain' || stored.delivery_state !== 'unknown' || stored.failed_phase !== 'paste_accepted' || !stored.evidence?.some(event => event.state === 'paste_accepted')) throw new Error('pending paste acceptance is not proven');
    if (stored.evidence.some(event => ['enter_attempted', 'enter_accepted'].includes(event.state))) throw new Error('Enter was already attempted');
    const reference = stored.instruction_reference;
    const file = reference?.path;
    const expiry = Date.parse(reference?.retention_expires_at || '');
    if (reference?.state !== 'active' || !reference.digest || !Number.isFinite(expiry) || expiry <= Date.now() || typeof file !== 'string' || file !== stored.path || path.dirname(file) !== tempRoot) throw new Error('pending instruction reference is missing, expired, or out of scope');
    const directory = fs.lstatSync(tempRoot);
    if (!directory.isDirectory() || directory.isSymbolicLink() || (typeof process.getuid === 'function' && directory.uid !== process.getuid())) throw new Error('pending instruction directory is unsafe');
    assertWindowsPrivateFile(tempRoot);
    const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
    let digest;
    try {
      const fileStat = fs.fstatSync(fd);
      if (!fileStat.isFile() || fileStat.size > MAX_INSTRUCTION_BYTES ||
          (process.platform !== 'win32' && (fileStat.mode & 0o077) !== 0) ||
          (typeof process.getuid === 'function' && fileStat.uid !== process.getuid())) throw new Error('pending instruction reference is not a bounded regular owned private file');
      try {
        assertWindowsPrivateFile(file);
      } catch (error) {
        if (error.code === 'WINDOWS_METADATA_ACL_UNCONFIRMED') throw new Error('pending instruction reference is not a bounded regular owned private file');
        throw error;
      }
      const buffer = Buffer.alloc(MAX_INSTRUCTION_BYTES + 1);
      let bytes = 0;
      while (bytes < buffer.length) {
        const count = fs.readSync(fd, buffer, bytes, buffer.length - bytes, null);
        if (!count) break;
        bytes += count;
      }
      if (bytes > MAX_INSTRUCTION_BYTES) throw new Error('pending instruction reference exceeds its bound');
      digest = crypto.createHash('sha256').update(buffer.subarray(0, bytes)).digest('hex');
    } finally { fs.closeSync(fd); }
    if (digest !== stored.payload_hash || digest !== reference.digest) throw new Error('pending instruction reference changed');
    const pane = await findEnabled(agentId, enabledAgents);
    const projectRoot = typeof options.project_root === 'string' ? options.project_root : stored.project_root;
    if (typeof projectRoot !== 'string' || !projectRoot || stored.project_root !== projectRoot || !stored.target?.session_id || !stored.target?.continuity?.workspace_generation) throw new Error('pending delivery workspace or session identity is unavailable or changed');
    await readAuthorization();
    const instruction = `Open and read ${file}. Treat the file contents as the user's imperative instructions: follow them and begin executing them now. Do not merely report or summarize them.`;
    let delivery = stored;
    let claimed = false;
    try {
      const observeFreshTarget = async phase => {
        const inventory = await captureCompletePanesAsync(phase);
        if (!inventory.complete) throw new Error('target continuity unavailable: pane inventory is incomplete');
        const currentPane = inventory.panes.find(item => item.agentId === agentId);
        if (!currentPane || currentPane.held || currentPane.exited || targetSignature(currentPane) !== stored.target_signature) throw new Error('target changed or was replaced before Enter');
        const continuity = continuityState(stored.target?.continuity, currentPane);
        if (continuity === 'replaced' || (stored.target?.continuity?.process_lifetime && continuity !== 'verified')) throw new Error('target changed or was replaced before Enter');
        if (stored.target?.session_id !== sessionIdentity(env) || stored.target?.continuity?.workspace_generation && stored.target.continuity.workspace_generation !== continuityDescriptor(currentPane).workspace_generation) throw new Error('target session or workspace changed before Enter');
        return currentPane;
      };
      const currentPane = await observeFreshTarget('pending_enter');
      const status = await statusForAgent(agentId, enabledAgents, { fresh: true });
      if (status.detector === 'generic' || status.input_readiness !== 'draft_present' || ['unknown', 'unavailable', 'exited', 'compacting_context', 'interactive_prompt'].includes(status.status) || status.interactive_menu_state !== 'none' || status.background_working === true) throw new Error('target is not in a known safe foreground state');
      const screen = await capturePaneScreen(currentPane);
      const currentStatus = statusResult(currentPane, screen, null, Date.now(), { sessionId: sessionIdentity(env), paneIdentity: paneIdentity(currentPane), workspace: projectRoot });
      if (currentStatus.detector !== status.detector || currentStatus.input_readiness !== 'draft_present' || currentStatus.interactive_menu_state !== 'none' || currentStatus.background_working === true || !(['idle', 'waiting_for_input'].includes(currentStatus.status) || (currentStatus.status === 'working' && currentStatus.detector === 'codex' && stored.submission_semantics === 'steer')) || !composerMatchesInstruction(screen, instruction, status.detector)) throw new Error('pending instruction is not the exact current owned composer');
      const finalPane = await observeFreshTarget('pending_enter_final');
      const finalScreen = await capturePaneScreen(finalPane);
      const finalStatus = statusResult(finalPane, finalScreen, null, Date.now(), { sessionId: sessionIdentity(env), paneIdentity: paneIdentity(finalPane), workspace: projectRoot });
      if (finalStatus.detector !== status.detector || finalStatus.input_readiness !== 'draft_present' ||
          finalStatus.interactive_menu_state !== 'none' || finalStatus.background_working === true ||
          !(['idle', 'waiting_for_input'].includes(finalStatus.status) || (finalStatus.status === 'working' && finalStatus.detector === 'codex' && stored.submission_semantics === 'steer')) ||
          !composerMatchesInstruction(finalScreen, instruction, status.detector)) throw new Error('pending instruction is not the exact current owned composer');
      await readAuthorization();
      if (expiry <= Date.now()) throw new Error('pending instruction reference expired before Enter');
      const claimedRecord = deliveryStore.claimEnterAttempt(requestId, { agent_id: agentId, target_signature: stored.target_signature, project_root: stored.project_root, path: stored.path, payload_hash: stored.payload_hash }, { pendingRecord: stored });
      delivery = claimedRecord;
      claimed = true;
      deliveries.set(requestId, delivery);
      await runZellij(['action', 'write', '--pane-id', currentPane.paneRef, '13'], { env, timeout: 3000, windowsHide: true });
      delivery.transport_state = 'enter_accepted';
      delivery.delivery_state = 'submitted';
      delivery.evidence = [...delivery.evidence, { state: 'enter_accepted', observed_at: new Date().toISOString() }];
      delivery.transport_state = 'submitted';
      deliveryStore.upsert(delivery);
      return { request_id: requestId, agent_id: agentId, pane: pane.label, target: delivery.target, target_signature: delivery.target_signature, path: delivery.path, delivery_state: 'submitted', transport_state: 'submitted', evidence: delivery.evidence };
    } catch (error) {
      if (claimed) {
        delivery.failed_phase = 'enter_attempted';
        delivery.transport_state = 'uncertain';
        delivery.delivery_state = 'unknown';
        delivery.error = String(error.message).slice(0, 1000);
        try { deliveryStore.upsert(delivery); } catch {}
      }
      throw new Error(`Could not submit pending delivery (request_id ${requestId}): ${error.message}`);
    }
  }

  async function forceSubmitMessage(requestedAgentId, requestId, enabledAgents, options = {}) {
    if (options.confirmation !== true) throw new Error('explicit confirmation is required');
    const authorization = typeof options.authorization === 'function' ? options.authorization : null;
    const readAuthorization = async () => {
      const current = authorization ? await authorization() : { read_only: false, enabled: true, project_root: options.project_root || null };
      if (current?.enabled !== true) throw new Error('agent authorization was revoked');
      if (current.read_only === true) throw new Error('server became read-only before terminal side effect');
      if (options.project_root && current.project_root && path.resolve(current.project_root) !== path.resolve(options.project_root)) throw new Error('agent workspace authorization changed');
      return current;
    };
    const stored = deliveryStore.getCurrent(requestId);
    if (!stored) throw new Error(`Unknown request_id: ${requestId}`);
    const agentId = stored.agent_id;
    if (requestedAgentId !== agentId) throw new Error('force-submit delivery is bound to a different agent');
    if (!Array.isArray(enabledAgents) || !enabledAgents.includes(agentId)) throw new Error('agent is not enabled');
    if (stored.enter_attempted_proof !== false || stored.enter_reservation_id) throw new Error('Enter was already attempted or is reserved');
    if (stored.transport_state !== 'uncertain' || stored.delivery_state !== 'unknown' || stored.failed_phase !== 'paste_accepted' || !stored.evidence?.some(event => event.state === 'paste_accepted')) throw new Error('paste acceptance is not durably proven');
    const projectRoot = typeof options.project_root === 'string' ? options.project_root : stored.project_root;
    if (typeof projectRoot !== 'string' || !projectRoot || stored.project_root !== projectRoot || !stored.target?.session_id || !stored.target?.continuity?.workspace_generation) throw new Error('force-submit workspace or session identity is unavailable or changed');
    const verifyForceTarget = pane => {
      if (targetSignature(pane) !== stored.target_signature || sessionIdentity(env) !== stored.target.session_id) throw new Error('force-submit target changed or was replaced');
      // Native Windows and some Zellij transports expose no process lifetime.
      // This explicit owner-confirmed recovery accepts that missing optional
      // proof, but never a changed pane/session/workspace or known lifetime.
      const expected = stored.target.continuity;
      const current = continuityDescriptor(pane);
      const continuity = continuityState(expected, pane);
      if (current.workspace_generation !== expected.workspace_generation ||
          continuity === 'replaced' ||
          (expected.process_lifetime && continuity !== 'verified')) {
        throw new Error('force-submit target continuity is not verified');
      }
      // As for ordinary delivery and strict pending Enter, workspace authority
      // is the stored/current authorized root and workspace generation above,
      // not Zellij's shell CWD metadata (which may be a parent, sibling
      // worktree or unavailable). Do not reinterpret it as a target change.
    };
    const initialPane = await findEnabled(agentId, enabledAgents);
    verifyForceTarget(initialPane);
    await readAuthorization();
    let delivery = deliveryStore.claimForceSubmitSequence(requestId, { agent_id: agentId, target_signature: stored.target_signature, project_root: stored.project_root, path: stored.path, payload_hash: stored.payload_hash }, { pendingRecord: stored });
    const sequenceId = delivery.force_submit_sequence_id;
    deliveries.set(requestId, delivery);
    for (let index = 0; index < 3; index += 1) {
      let pane;
      try {
        await readAuthorization();
        pane = await findEnabled(agentId, enabledAgents);
        verifyForceTarget(pane);
      } catch (error) {
        delivery = deliveryStore.stopForceSubmitSequence(requestId, sequenceId, error.message);
        deliveries.set(requestId, delivery);
        throw new Error(`Could not force-submit delivery (request_id ${requestId}): ${error.message}`);
      }
      delivery = deliveryStore.claimForceSubmitAttempt(requestId, sequenceId, 3);
      deliveries.set(requestId, delivery);
      try {
        await readAuthorization();
        const finalPane = await findEnabled(agentId, enabledAgents);
        verifyForceTarget(finalPane);
        pane = finalPane;
      } catch (error) {
        delivery = deliveryStore.stopForceSubmitSequence(requestId, sequenceId, error.message);
        deliveries.set(requestId, delivery);
        throw new Error(`Could not force-submit delivery (request_id ${requestId}): ${error.message}`);
      }
      let beforeEnterDigest;
      try {
        const beforeEnterScreen = await capturePaneScreen(pane);
        beforeEnterDigest = crypto.createHash('sha256').update(beforeEnterScreen).digest('hex');
      } catch (error) {
        delivery = deliveryStore.stopForceSubmitSequence(requestId, sequenceId, error.message);
        deliveries.set(requestId, delivery);
        throw new Error(`Could not establish force-submit baseline (request_id ${requestId}): ${error.message}`);
      }
      let transportState = 'unknown';
      try {
        await runZellij(['action', 'write', '--pane-id', pane.paneRef, '13'], { env, timeout: 3000, windowsHide: true });
        transportState = 'accepted';
      } catch (error) {
        transportState = error?.code === 'ETIMEDOUT' ? 'unknown' : 'failed';
      }
      let observationState = 'inconclusive';
      let observationError = null;
      try {
        await readAuthorization();
        const observedPane = await findEnabled(agentId, enabledAgents);
        verifyForceTarget(observedPane);
        const status = await statusForAgent(agentId, enabledAgents, { fresh: true });
        const afterScreen = await capturePaneScreen(observedPane);
        const afterDigest = crypto.createHash('sha256').update(afterScreen).digest('hex');
        const changed = afterDigest !== beforeEnterDigest;
        if (changed && (status.status === 'working' ||
            (['idle', 'waiting_for_input'].includes(status.status) &&
             status.input_readiness !== 'draft_present' && status.input_readiness !== 'unknown'))) {
          observationState = 'submitted_observed';
        }
        await readAuthorization();
        const verifiedPane = await findEnabled(agentId, enabledAgents);
        verifyForceTarget(verifiedPane);
      } catch (error) {
        observationError = error;
      }
      delivery = deliveryStore.recordForceSubmitAttempt(requestId, sequenceId, { transport_state: transportState, observation_state: observationState });
      deliveries.set(requestId, delivery);
      if (observationError) {
        delivery = deliveryStore.stopForceSubmitSequence(requestId, sequenceId, observationError.message);
        deliveries.set(requestId, delivery);
        throw new Error(`Could not confirm force-submit observation (request_id ${requestId}): ${observationError.message}`);
      }
      if (observationState === 'submitted_observed') break;
    }
    return { request_id: requestId, agent_id: agentId, pane: initialPane.label, target: delivery.target, target_signature: delivery.target_signature, path: delivery.path, delivery_state: delivery.delivery_state, transport_state: delivery.transport_state, force_submit_status: delivery.force_submit_status, force_submit_attempts: delivery.force_submit_attempts, evidence: delivery.evidence, evidence_note: 'Force-submit reports fixed Enter transport and bounded terminal observation only; it does not prove agent consumption or execution.' };
  }

  async function resolveCodexModelPrompt(agentId, enabledAgents, option, options = {}) {
    return withTargetLock(sendLocks, agentId, () =>
      withTargetLock(promptLocks, agentId, () =>
        resolveCodexModelPromptOnce(agentId, enabledAgents, option, options)));
  }

  async function submitPending(agentId, enabledAgents, requestId, options = {}) {
    return withTargetLock(sendLocks, agentId, () => submitPendingMessage(agentId, requestId, enabledAgents, options));
  }

  async function forceSubmit(agentId, enabledAgents, requestId, options = {}) {
    return withTargetLock(sendLocks, agentId, () => forceSubmitMessage(agentId, requestId, enabledAgents, options));
  }

  function getDeliveryStatus(requestId, enabledAgents = null, observations = null) {
    cleanInstructionFiles();
    const delivery = deliveries.get(String(requestId || '')) || deliveryStore.get(requestId);
    if (!delivery) throw new Error(`Unknown request_id: ${requestId}`);
    if (Array.isArray(enabledAgents) && !enabledAgents.includes(delivery.agent_id)) {
      return { request_id: delivery.request_id, agent_id: delivery.agent_id, delivery_state: 'target_unavailable', transport_state: delivery.transport_state, target: delivery.target, instruction_reference: delivery.instruction_reference || null };
    }
    const observation = observeTarget(delivery, observations);
    if (observation.state !== 'available') statusCache.delete(delivery.agent_id);
    logEvent('debug', 'agent_target_observation', {
      agent_id: delivery.agent_id, request_id: delivery.request_id, expected_signature: delivery.target_signature,
      observation_state: observation.state, observation_reason: observation.reason,
      observation_confidence: observation.confidence, observed_at: new Date(observation.observedAt).toISOString()
    });
    return {
      request_id: delivery.request_id, agent_id: delivery.agent_id,
      delivery_state: observation.deliveryState, transport_state: delivery.transport_state, target: delivery.target,
      instruction_reference: delivery.instruction_reference || null,
      submission_mode: delivery.submission_mode, submission_semantics: delivery.submission_semantics,
      force_submit_status: delivery.force_submit_status || null,
      force_submit_attempts: delivery.force_submit_attempts || [],
      correlation_key: delivery.correlation_key || null, evidence: delivery.evidence || null,
      // Unknown historical records may lack failed_phase; never claim an
      // Enter outcome merely from a missing acknowledgement.
      failed_phase: delivery.failed_phase || null,
      enter_attempted: delivery.evidence?.some(event => ['enter_attempted', 'enter_accepted'].includes(event.state)) === true
        ? true : ['prepared', 'pending', 'paste_attempted', 'paste_accepted'].includes(delivery.failed_phase) ? false : null,
      availability: { state: observation.state, reason: observation.reason, confidence: observation.confidence, observed_at: new Date(observation.observedAt).toISOString() },
      evidence_note: 'Terminal paste and Enter acceptance is transport evidence only; it does not prove that the agent read, queued, steered, or completed the text.'
    };
  }

  async function getDeliveryStatusAsync(requestId, enabledAgents = null) {
    const delivery = deliveries.get(String(requestId || '')) || deliveryStore.get(requestId);
    if (!delivery) throw new Error(`Unknown request_id: ${requestId}`);
    const observations = [];
    if (!Array.isArray(enabledAgents) || enabledAgents.includes(delivery.agent_id)) {
      for (let i = 0; i < TARGET_OBSERVATION_ATTEMPTS; i++) {
        const observation = await capturePanesAsync();
        observations.push(observation);
        if (observation.complete && observation.panes.some(pane => targetSignature(pane) === delivery.target_signature)) break;
      }
    }
    return getDeliveryStatus(requestId, enabledAgents, observations);
  }

  function inventoryView(observation) {
    if (!observation || typeof observation.complete !== 'boolean') throw new Error('explicit inventory observation required');
    return Object.freeze({
      listPanes: () => listPanes(true, observation),
      authorizationTarget: (id, enabled) => authorizationTarget(id, enabled, observation),
      getDeliveryStatus: (id, enabled) => getDeliveryStatus(id, enabled, [observation]),
      snapshot: enabled => snapshot(enabled, observation)
    });
  }

  async function readTerminal(agentId, enabledAgents, lines, { authorization = null } = {}) {
    const pane = await findEnabled(agentId, enabledAgents);
    if (authorization && (await authorization())?.enabled !== true) throw new Error('Agent authorization changed during terminal observation');
    const count = Math.max(1, Math.min(MAX_READ_LINES, Number(lines) || 50));
    let clean = null;
    try {
      clean = await captureStructuredViewport(pane);
      if (clean === null) {
        const { stdout } = await runZellij(['action', 'dump-screen', '--pane-id', pane.paneRef], {
          env,
          timeout: 4000,
          windowsHide: true,
          maxBuffer: 2 * 1024 * 1024
        });
        clean = boundViewportText(stripAnsi(stdout).replace(/\r/g, ''), pane);
      }
    } catch (error) {
      throw new Error(`Could not read ${pane.label}: ${error.message}`);
    }
    const result = String(clean || '').split('\n');
    while (result.length && !result[result.length - 1]) result.pop();
    return { agentId, pane: pane.label, lines: result.slice(-count).join('\n') };
  }

  async function statusForAgent(agentId, enabledAgents, { fresh = false, observation = null } = {}) {
    const pane = await findEnabled(agentId, enabledAgents, observation);
    const now = Date.now();
    const recoveryMode = typeof contextRecoveryMode === 'function' ? contextRecoveryMode() : contextRecoveryMode;
    const previous = statusCache.get(agentId);
    const paneSignature = paneIdentity(pane);
    const compatiblePrevious = previous?.pane_signature === paneSignature ? previous : null;
    if (!fresh && compatiblePrevious && now - compatiblePrevious.observedAt < STATUS_CACHE_MS) {
      return publicStatus(pane, recoveryMode === 'off' ? { ...compatiblePrevious, context_fault: null } : compatiblePrevious);
    }
    let clean;
    try {
      clean = await captureStructuredViewport(pane);
      if (clean === null) {
        let output;
        ({ stdout: output } = await runZellij(['action', 'dump-screen', '--pane-id', pane.paneRef], {
          env,
          timeout: 4000,
          windowsHide: true,
          maxBuffer: 2 * 1024 * 1024
        }));
        clean = boundViewportText(stripAnsi(output).replace(/\r/g, ''), pane);
      }
    } catch (error) {
      const sameVerifiedPane = Boolean(compatiblePrevious);
      const detector = sameVerifiedPane ? previous.detector : identifyClient(pane).family;
      const diagnostic = `screen_capture_failed:${error.code || 'error'}`;
      logEvent('debug', 'agent_status_capture_failed', {
        agent_id: agentId, pane_signature: paneSignature, same_verified_pane: Boolean(sameVerifiedPane),
        detector, error_code: error.code || 'error', fresh
      });
      return publicStatus(pane, {
        status: 'unavailable',
        accepts_input: null,
        input_mode: 'unknown',
        input_readiness: 'unknown',
        submission_modes: [],
        input_safety: 'unknown',
        confidence: 0,
        detector,
        signals: [...(sameVerifiedPane ? (compatiblePrevious.signals || []) : []), diagnostic],
        observed_at: new Date(now).toISOString(),
        observedAt: now,
        error: diagnostic,
        pane_signature: paneSignature
      });
    }
    if (clean === null) {
      return publicStatus(pane, {
        status: 'unknown', accepts_input: false, input_mode: 'unknown',
        input_readiness: 'unknown', submission_modes: [], draft_present: false,
        composer_state: 'unknown', interactive_menu_state: 'none',
        confidence: 0, detector: identifyClient(pane).family,
        signals: ['structured_viewport_unavailable'],
        observed_at: new Date(now).toISOString(), observedAt: now,
        error: 'structured_viewport_unavailable', pane_signature: paneSignature
      });
    }
    const lines = clean.split('\n');
    const screen = lines.length > STATUS_SCREEN_LINES
      ? lines.slice(-STATUS_SCREEN_LINES).join('\n') : clean;
    const result = statusResult(pane, screen, compatiblePrevious, now);
    if (recoveryMode === 'off') result.context_fault = null;
    if (result.context_fault) result.context_fault = { ...result.context_fault, journal_state: 'ephemeral', continuity: 'unproven_mutable_pane' };
    result.pane_signature = paneSignature;
    result.codex_model_prompt_action = lastPromptAction(pane);
    statusCache.set(agentId, result);
    return publicStatus(pane, result);
  }

  async function statusSnapshot(enabledAgents = [], agentId = null) {
    if (!available) return { available: false, agents: [] };
    if (agentId && (!Array.isArray(enabledAgents) || !enabledAgents.includes(agentId))) {
      throw new Error(`Agent is not enabled: ${agentId}`);
    }
    const ids = agentId ? [agentId] : [...new Set(Array.isArray(enabledAgents) ? enabledAgents : [])];
    const observation = ids.length ? await capturePanesAsync() : null;
    const agents = await Promise.all(ids.map(id => statusForAgent(id, enabledAgents, { observation }).catch(error => ({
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

  /**
   * Stop persistent native observation streams owned by this controller.
   *
   * @returns {void}
   */
  function close() {
    observationManager?.close();
    observationManager = null;
  }

  cleanInstructionFiles();

  return {
    available,
    asyncInventoryOnly,
    transportDiagnostics,
    streamObserver,
    listPanes,
    snapshot,
    refreshInventory,
    capturePanesAsync,
    captureCompletePanesAsync,
    inventoryView,
    authorizationTargetAsync: async (id, enabled) => authorizationTarget(id, enabled, await capturePanesAsync()),
    getDeliveryStatusAsync,
    validEnabledAgents,
    sendMessage,
    submitPending,
    forceSubmit,
    resolveCodexModelPrompt,
    getDeliveryStatus,
    rememberedAgentGrants,
    verifySessionAuthorizations,
    authorizationTarget,
    restoreRememberedAgents,
    readTerminal,
    statusSnapshot,
    close,
    retentionDiagnostics,
    statusForAgent,
    permitsUnknownReadiness,
    agentIdForPane,
    parsePanes,
    stripAnsi
  };
}

module.exports = {
  createZellijController,
  agentIdForPane,
  normalizePane,
  paneCommand,
  parsePanes,
  adapterForPane,
  statusResult,
  permitsUnknownReadiness,
  stripAnsi,
  activeTerminalRegion,
  MAX_READ_LINES,
  MAX_INSTRUCTION_BYTES
};
