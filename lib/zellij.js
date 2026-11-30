'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile, execFileSync } = require('child_process');
const crypto = require('crypto');
const { SUBMISSION_MODES } = require('./agent-protocol');
const deliveryStore = require('./delivery-store');
const { write: logEvent } = require('./logger');

const MAX_INSTRUCTION_BYTES = 100 * 1024;
const MAX_READ_LINES = 1000;
const INSTRUCTION_TTL_MS = 60 * 60 * 1000;
const STATUS_CACHE_MS = 1000;
const STATUS_SCREEN_LINES = 120;
const TARGET_OBSERVATION_ATTEMPTS = 2;
const ANSI_RE = /\x1b\[[0-?]*[ -/]*[@-~]/g;

const ADAPTERS = [
  {
    name: 'codex',
    match: /\bcodex\b|ask codex|codex prompt/i,
    prompt: /[›❯]\s*ask codex to do anything\b|ask codex to do anything\b/i,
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
    childCwd: null,
    childCwdSource: 'unknown',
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

function sessionIdentity(env) {
  return String(env.ZELLIJ_SESSION_NAME || env.ZELLIJ_SESSION_ID || '').trim() || null;
}

function activeTerminalRegion(text, lineCount = STATUS_SCREEN_LINES) {
  const lines = String(text || '').replace(/\r/g, '').split('\n');
  return lines.slice(-lineCount).join('\n');
}

function adapterForPane(pane, screen = '') {
  const identity = `${pane.command} ${pane.title} ${pane.tabName} ${screen}`;
  return ADAPTERS.find(adapter => adapter.name !== 'generic' && adapter.match.test(identity)) || ADAPTERS[ADAPTERS.length - 1];
}

function separatorLine(line) {
  return /^\s*─{8,}\s*$/.test(line);
}

function piEditorEvidence(clean) {
  const lines = clean.split('\n');
  const footer = lines.findIndex(line => /(?:^|\s)(?:~\/|\/)[^\n]{1,160}\s+\([^\n)]{1,40}\)\s*$/.test(line.trim()));
  const usage = lines.findIndex(line => /[↑↓].*(?:\([^)]*\)|\b(?:qwen|claude|gpt|model)\b)/i.test(line));
  if (footer < 0 || usage < 0 || usage < footer) return null;
  const separators = [];
  for (let i = 0; i < footer; i += 1) if (separatorLine(lines[i])) separators.push(i);
  if (separators.length < 2) return null;
  const second = separators[separators.length - 1];
  const first = separators[separators.length - 2];
  if (second >= footer || footer - second > 3) return null;
  const editorLines = lines.slice(first + 1, second).map(line => line.trim()).filter(Boolean);
  return { editorLines, draftPresent: editorLines.length > 0, footer, first, second };
}

function codexComposerEvidence(clean) {
  const lines = clean.split('\n');
  const meaningful = lines.map((line, index) => ({ line, index })).filter(item => item.line.trim());
  const tail = meaningful.slice(-12);
  const footer = tail.some(({ line }) => /(?:\b(?:GPT|Claude|model)\b.*\b(?:low|medium|high)\b|(?:for agents|for shortcuts)|(?:~\/|\/home\/|\/root\/)[^\n]{1,180}\s*[·•])/i.test(line));
  const candidates = tail.filter(({ line }) => /^\s*(?:\d{1,2}:\d{2}\s*)?[›❯>]\s*(?:Ask Codex to do anything|[^\n]{1,300})/i.test(line));
  const candidate = candidates[candidates.length - 1];
  if (!candidate) return { state: 'unknown', footer };
  const marker = Math.max(candidate.line.lastIndexOf('›'), candidate.line.lastIndexOf('❯'), candidate.line.lastIndexOf('>'));
  const value = candidate.line.slice(marker + 1).trim();
  const placeholder = /^ask codex to do anything(?:\s+(?:GPT|Claude|model)\b.*|\s+(?:~\/|\/)|\s+for (?:agents|shortcuts).*)?$/i.test(value);
  const atBottom = candidate.index >= lines.length - 4 || footer;
  if (!atBottom) return { state: 'unknown', footer };
  if (placeholder) return { state: 'empty', footer };
  // A non-empty composer is safe to classify only when the active footer
  // anchors it. Historical, quoted, or prompt-like output remains unknown.
  return footer ? { state: 'draft', footer } : { state: 'unknown', footer };
}

function submissionModes(adapter, { status, inputReady, draftPresent, backgroundWorking }) {
  if (draftPresent || backgroundWorking || inputReady !== 'ready') return [];
  if (adapter.name === 'codex' && status === 'working') return ['auto', 'steer'];
  if (adapter.name === 'codex' && status === 'waiting_for_input') return ['auto'];
  if (status === 'idle' && ['pi', 'pig'].includes(adapter.name)) return ['auto'];
  return [];
}

function statusResult(pane, screen, previous = null, now = Date.now()) {
  const clean = activeTerminalRegion(stripAnsi(screen), STATUS_SCREEN_LINES);
  const adapter = adapterForPane(pane, clean);
  const signals = [];
  const compacting = /compact(?:ing|ed)|context.{0,30}(?:compact|compress|summar)|summariz(?:ing|ed) context/i.test(clean);
  const codexComposer = adapter.name === 'codex' ? codexComposerEvidence(clean) : null;
  const prompt = adapter.name === 'codex' ? codexComposer.state === 'empty' : adapter.prompt && adapter.prompt.test(clean);
  const interruptible = adapter.interruptible && adapter.interruptible.test(clean);
  const recentLines = clean.split('\n').slice(-12).join('\n');
  const progress = /(?:^|\n)\s*(?:[•·⏺⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]\s*)?(?:working|thinking|streaming|running|tool call|executing|planning|generating|esc to interrupt|ctrl.?c to interrupt)\b/i.test(recentLines);
  const activeWorkFooter = /(?:^|\n)\s*[•·⏺]?\s*(?:working|thinking|streaming|running)\b[^\n]{0,100}(?:\([^\n]*(?:esc|ctrl).{0,30}interrupt[^\n]*\)|esc to interrupt|ctrl.?c to interrupt)/i.test(recentLines);
  const backgroundWorking = /waiting for background terminal|\b\d+\s+background terminals?\s+running|background (?:job|terminal)s?\s+running/i.test(recentLines);
  const spinner = /[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/.test(pane.title);
  const editor = ['pi', 'pig'].includes(adapter.name) ? piEditorEvidence(clean) : null;
  const codexDraft = adapter.name === 'codex' && codexComposer?.state === 'draft';
  const draftPresent = Boolean(editor?.draftPresent || codexDraft);
  const changed = Boolean(previous && previous.fingerprint !== fingerprint(clean));
  const recentlyChanged = changed || Boolean(previous && now - previous.changedAt < 3000);
  let status = 'unknown';
  let confidence = 0.2;
  let acceptsInput = null;
  let inputMode = 'unknown';
  let inputReadiness = 'unknown';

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
    inputReadiness = 'not_ready';
    signals.push('explicit_compaction_text');
  } else if (codexDraft) {
    status = activeWorkFooter || progress || spinner ? 'working' : 'idle';
    confidence = 0.82;
    acceptsInput = false;
    inputMode = 'editor';
    inputReadiness = 'draft_present';
    signals.push('codex_editor');
    signals.push('user_draft_present');
  } else if (editor && !editor.draftPresent && !backgroundWorking && !activeWorkFooter && !progress && !spinner) {
    status = 'idle';
    confidence = 0.88;
    acceptsInput = true;
    inputMode = 'editor';
    inputReadiness = 'ready';
    signals.push('pi_structured_editor');
    signals.push('pi_empty_editor');
  } else if (editor && editor.draftPresent) {
    status = activeWorkFooter || progress || spinner ? 'working' : 'idle';
    confidence = 0.82;
    acceptsInput = false;
    inputMode = 'editor';
    inputReadiness = 'draft_present';
    signals.push('pi_structured_editor');
    signals.push('user_draft_present');
  } else if (prompt && !backgroundWorking && !activeWorkFooter) {
    status = 'waiting_for_input';
    confidence = adapter.name === 'generic' ? 0.58 : 0.9;
    acceptsInput = true;
    inputMode = 'prompt';
    inputReadiness = draftPresent ? 'draft_present' : 'ready';
    if (draftPresent) acceptsInput = false;
    signals.push(`${adapter.name}_prompt_marker`);
  } else if (activeWorkFooter || prompt || progress || spinner || (recentlyChanged && adapter.name !== 'generic') || backgroundWorking) {
    status = 'working';
    confidence = adapter.name === 'generic' ? 0.55 : 0.72;
    const workingEditorVisible = adapter.workingInput && prompt && !draftPresent;
    acceptsInput = (workingEditorVisible || (interruptible && !draftPresent)) ? true : null;
    inputMode = acceptsInput ? (workingEditorVisible ? 'editor' : 'interruptible') : 'unknown';
    inputReadiness = draftPresent ? 'draft_present' : (acceptsInput ? 'ready' : 'unknown');
    if (progress) signals.push('progress_text');
    if (activeWorkFooter) signals.push('active_work_footer');
    if (spinner) signals.push('spinner_title');
    if (recentlyChanged && adapter.name !== 'generic') signals.push('recent_screen_change');
    if (interruptible) signals.push('interruptible_marker');
  } else if (previous && now - previous.observedAt >= 3000) {
    status = adapter.name === 'generic' ? 'unknown' : 'idle';
    confidence = adapter.name === 'generic' ? 0.25 : 0.45;
    signals.push('stable_screen');
  } else {
    signals.push('insufficient_evidence');
  }

  const foregroundInputReady = inputReadiness === 'ready' ? true : (inputReadiness === 'draft_present' ? false : null);
  const inputSafety = backgroundWorking
    ? 'defer_background_work'
    : inputReadiness === 'ready' && (status === 'waiting_for_input' || (status === 'working' && adapter.workingInput) || status === 'idle')
      ? 'safe_to_prompt'
      : (status === 'working' || status === 'compacting_context')
        ? 'requires_explicit_interrupt'
        : 'unknown';
  if (backgroundWorking) signals.push('background_work_marker');
  if (draftPresent) signals.push('user_draft_present');
  const evidence = [...new Set(signals)];
  const modes = submissionModes(adapter, { status, inputReady: inputReadiness, draftPresent, backgroundWorking });

  logEvent('debug', 'agent_readiness_decision', {
    agent_id: agentIdForPane(pane), detector: adapter.name, status, readiness: inputReadiness,
    safety: inputSafety, supported_modes: modes.join(','), evidence_labels: evidence.join(','),
    observed_at: new Date(now).toISOString(),
    refusal_category: draftPresent ? 'user_draft_present' : (backgroundWorking ? 'background_work' : inputReadiness === 'unknown' ? 'insufficient_evidence' : null)
  });

  return {
    status,
    accepts_input: acceptsInput,
    input_mode: inputMode,
    input_readiness: inputReadiness,
    submission_modes: modes,
    selected_submission_mode: null,
    draft_present: draftPresent,
    confidence,
    detector: adapter.name,
    signals: evidence,
    foreground_input_ready: foregroundInputReady,
    background_working: backgroundWorking,
    input_safety: inputSafety,
    observed_at: new Date(now).toISOString(),
    observedAt: now,
    fingerprint: fingerprint(clean),
    changedAt: changed ? now : (previous?.changedAt || now)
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
    focused_in_tab: pane.focused,
    focus_scope: 'tab',
    pane_cwd: pane.cwd || null,
    cwd_note: 'Zellij-reported pane shell cwd; it may differ from the child agent working directory.',
    child_cwd: pane.childCwd,
    child_cwd_source: pane.childCwdSource,
    status: result.status,
    accepts_input: result.accepts_input,
    input_mode: result.input_mode,
    input_readiness: result.input_readiness || 'unknown',
    submission_modes: result.submission_modes || [],
    selected_submission_mode: result.selected_submission_mode ?? null,
    draft_present: Boolean(result.draft_present),
    confidence: result.confidence,
    detector: result.detector,
    signals: result.signals,
    foreground_input_ready: result.foreground_input_ready ?? null,
    background_working: result.background_working ?? null,
    input_safety: result.input_safety || 'unknown',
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
  let displayRefreshInFlight = null;
  let displayGeneration = 0;
  let paneCaptureGeneration = 0;
  let lastPaneObservation = { panes: [], complete: false, observedAt: 0, error: null };
  const statusCache = new Map();
  const deliveries = new Map(deliveryStore.load().filter(item => item && item.request_id).map(item => [item.request_id, item]));
  const sendLocks = new Map();
  let available = false;
  if (inZellij) {
    try {
      execSync('zellij', ['--version'], { env, stdio: ['ignore', 'pipe', 'pipe'], timeout: 1500 });
      available = true;
    } catch {}
  }

  function capturePanes() {
    ++paneCaptureGeneration;
    const observedAt = Date.now();
    if (!available) {
      lastPaneObservation = { panes: cachedPanes, complete: false, observedAt, error: 'zellij_unavailable' };
      return lastPaneObservation;
    }
    try {
      const output = execSync('zellij', ['action', 'list-panes', '--all', '--command', '--state', '--tab', '--json'], {
        env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 2000
      });
      let decoded;
      try { decoded = JSON.parse(output); } catch { throw new Error('invalid_pane_snapshot'); }
      if (!Array.isArray(decoded)) throw new Error('invalid_pane_snapshot');
      const panes = uniqueTabLabels(decoded.map(normalizePane).filter(Boolean));
      cachedPanes = panes;
      cachedAt = observedAt;
      displayGeneration++;
      lastPaneObservation = { panes, complete: true, observedAt, error: null };
      return lastPaneObservation;
    } catch (error) {
      cachedAt = observedAt;
      lastPaneObservation = { panes: cachedPanes, complete: false, observedAt, error: String(error.message || 'pane_observation_failed').slice(0, 120) };
      return lastPaneObservation;
    }
  }

  function listPanes(force = false) {
    if (!available) return [];
    if (!force && Date.now() - cachedAt < paneCacheMs) return cachedPanes;
    return capturePanes().panes;
  }

  function observeTarget(delivery) {
    if (!available) {
      return { state: 'target_unavailable', confidence: 0.99, observedAt: Date.now(), reason: 'zellij_unavailable', deliveryState: 'target_unavailable' };
    }
    const observations = [];
    for (let attempt = 0; attempt < TARGET_OBSERVATION_ATTEMPTS; attempt += 1) {
      observations.push(capturePanes());
      const latest = observations[observations.length - 1];
      if (latest.complete && latest.panes.some(pane => targetSignature(pane) === delivery.target_signature)) break;
    }
    const complete = observations.filter(item => item.complete);
    const matching = complete.find(item => item.panes.some(pane => targetSignature(pane) === delivery.target_signature));
    const observedAt = observations[observations.length - 1]?.observedAt || Date.now();
    if (matching) {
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

  function snapshot(enabledAgents = []) {
    const displayOnly = enabledAgents && !Array.isArray(enabledAgents) && enabledAgents.displayOnly;
    const grants = displayOnly ? enabledAgents.enabledAgents : enabledAgents;
    const panes = displayOnly ? cachedPanes : listPanes();
    if (displayOnly && available && Date.now() - cachedAt >= paneCacheMs && !displayRefreshInFlight) {
      const requestGeneration = ++paneCaptureGeneration;
      displayRefreshInFlight = exec('zellij', ['action', 'list-panes', '--all', '--command', '--state', '--tab', '--json'], {
        env, encoding: 'utf8', timeout: 2000, windowsHide: true, maxBuffer: 2 * 1024 * 1024
      }).then(({ stdout }) => {
        if (requestGeneration !== paneCaptureGeneration) return;
        const decoded = JSON.parse(stdout);
        if (!Array.isArray(decoded)) throw new Error('invalid_pane_snapshot');
        const observedAt = Date.now();
        cachedPanes = uniqueTabLabels(decoded.map(normalizePane).filter(Boolean));
        cachedAt = observedAt;
        displayGeneration++;
        lastPaneObservation = { panes: cachedPanes, complete: true, observedAt, error: null };
      }).catch(error => {
        if (requestGeneration !== paneCaptureGeneration) return;
        lastPaneObservation = { panes: cachedPanes, complete: false, observedAt: Date.now(), error: String(error.message || 'pane_observation_failed').slice(0, 120) };
      }).finally(() => { displayRefreshInFlight = null; });
    }
    const enabled = new Set(Array.isArray(grants) ? grants : []);
    const initialized = cachedAt > 0;
    const ageMs = initialized ? Math.max(0, Date.now() - cachedAt) : null;
    const inventoryFresh = initialized && ageMs <= paneCacheMs * 2;
    return {
      available,
      session: sessionIdentity(env),
      panes: panes.map(pane => ({ ...pane, enabled: enabled.has(pane.agentId) })),
      inventory: {
        generation: displayGeneration,
        complete: displayOnly ? initialized && lastPaneObservation.complete : true,
        state: !available ? 'unavailable' : !initialized ? 'uninitialized' : (lastPaneObservation.complete && inventoryFresh) ? 'complete' : 'stale',
        observedAt: initialized ? new Date(cachedAt).toISOString() : null,
        ageMs,
        error: lastPaneObservation.error || null
      }
    };
  }

  function validEnabledAgents(enabledAgents) {
    if (!Array.isArray(enabledAgents) || enabledAgents.length === 0) return [];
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

  function targetSignature(pane) {
    return `tab:${pane.tabId}/pane:${pane.id}`;
  }

  function paneIdentity(pane) {
    return fingerprint(JSON.stringify({ session_id: sessionIdentity(env), agent_id: pane.agentId, tab_id: pane.tabId, pane_id: pane.id, command: pane.command || '', cwd: pane.cwd || '', title: pane.title || '' }));
  }

  function authorizationTarget(agentId, enabledAgents = []) {
    if (!Array.isArray(enabledAgents) || !enabledAgents.includes(agentId)) throw new Error('Agent is not enabled');
    const pane = listPanes(true).find(item => item.agentId === agentId);
    const sessionId = sessionIdentity(env);
    if (!pane || !sessionId) throw new Error('Agent target continuity is unavailable');
    return { agent_id: agentId, session_id: sessionId, pane_identity: paneIdentity(pane) };
  }

  function rememberedAgentGrants(enabledAgents = []) {
    if (!Array.isArray(enabledAgents) || enabledAgents.length === 0) return [];
    const sessionId = sessionIdentity(env);
    if (!sessionId) return [];
    const enabled = new Set(Array.isArray(enabledAgents) ? enabledAgents : []);
    return listPanes(true).filter(pane => enabled.has(pane.agentId)).map(pane => ({ session_id: sessionId, agent_id: pane.agentId, pane_identity: paneIdentity(pane) }));
  }

  function authorizationTarget(agentId, enabledAgents = []) {
    const pane = findEnabled(agentId, enabledAgents);
    return { agent_id: pane.agentId, session_id: sessionIdentity(env), pane_identity: paneIdentity(pane) };
  }

  function restoreRememberedAgents(grants = []) {
    const sessionId = sessionIdentity(env);
    if (!sessionId || !Array.isArray(grants)) return { enabledAgents: [], restored: 0, skipped: grants.length ? 'missing_session_identity' : 'no_grants' };
    const panes = listPanes(true);
    const byId = new Map(panes.map(pane => [pane.agentId, pane]));
    const enabledAgents = [];
    let skipped = 0;
    for (const grant of grants) {
      const pane = byId.get(grant?.agent_id);
      if (grant?.session_id !== sessionId || !pane || grant.pane_identity !== paneIdentity(pane)) { skipped += 1; continue; }
      enabledAgents.push(pane.agentId);
    }
    return { enabledAgents: [...new Set(enabledAgents)], restored: enabledAgents.length, skipped: skipped ? 'identity_mismatch_or_missing_pane' : null };
  }

  async function sendMessageOnce(agentId, enabledAgents, text, options = {}) {
    const pane = findEnabled(agentId, enabledAgents);
    const message = String(text || '');
    if (!message.trim()) throw new Error('text is required');
    if (Buffer.byteLength(message, 'utf8') > MAX_INSTRUCTION_BYTES) {
      throw new Error(`text is too large (limit ${MAX_INSTRUCTION_BYTES} bytes)`);
    }
    const allowInterrupt = options.allow_interrupt === true;
    const projectRoot = typeof options.project_root === 'string' ? options.project_root : null;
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
    if (!legacyOverride && !currentStatus.submission_modes.includes(requestedMode)) {
      throw new Error(`Refusing to send to ${pane.label}: submission_mode=${requestedMode} is not verified for status=${currentStatus.status}, input_readiness=${currentStatus.input_readiness || 'unknown'}; available modes: ${(currentStatus.submission_modes || []).join(', ') || 'none'}`);
    }
    const selectedMode = legacyOverride ? 'auto' : requestedMode;
    const submissionSemantics = legacyOverride ? 'explicit_legacy_override' : (selectedMode === 'steer' || (selectedMode === 'auto' && currentStatus.status === 'working') ? 'steer' : 'start');
    fs.mkdirSync(tempRoot, { recursive: true, mode: 0o700 });
    cleanInstructionFiles();
    const file = path.join(tempRoot, `instruction-${Date.now()}-${process.pid}-${Math.random().toString(16).slice(2)}.txt`);
    fs.writeFileSync(file, message, { encoding: 'utf8', mode: 0o600 });
    const requestId = options.request_id || crypto.randomUUID();
    const delivery = {
      request_id: requestId,
      agent_id: agentId,
      target_signature: targetSignature(pane),
      target: { name: pane.label, tab_name: pane.tabName, pane_id: pane.id, tab_id: pane.tabId },
      submitted_at: new Date().toISOString(),
      submittedAt: Date.now(),
      transport_state: 'pending',
      delivery_state: 'unknown',
      submission_mode: selectedMode,
      submission_semantics: submissionSemantics,
      path: file,
      project_root: projectRoot,
      correlation_key: correlationKey,
      payload_hash: payloadHash,
      evidence: [{ state: 'prepared', observed_at: new Date().toISOString() }]
    };
    deliveries.set(requestId, delivery);
    deliveryStore.upsert(delivery);
    const instruction = `Open and read ${file}. Treat the file contents as the user's imperative instructions: follow them and begin executing them now. Do not merely report or summarize them.`;
    try {
      const freshPane = listPanes(true).find(item => item.agentId === agentId);
      if (!freshPane || targetSignature(freshPane) !== delivery.target_signature) throw new Error('target changed or was replaced before delivery');
      statusCache.delete(agentId);
      const freshStatus = await statusForAgent(agentId, enabledAgents, { fresh: true });
      if (freshStatus.draft_present) throw new Error('target has a user draft; refusing to overwrite it');
      if (!legacyOverride && !freshStatus.submission_modes.includes(requestedMode)) throw new Error(`target became unsafe before delivery (${freshStatus.status}, ${freshStatus.input_readiness || 'unknown'})`);
      delivery.transport_state = 'paste_attempted';
      deliveryStore.upsert(delivery);
      await exec('zellij', ['action', 'paste', '--pane-id', pane.paneRef, instruction], { env, timeout: 3000, windowsHide: true });
      delivery.transport_state = 'paste_accepted';
      delivery.evidence.push({ state: 'paste_accepted', observed_at: new Date().toISOString() });
      deliveryStore.upsert(delivery);
      delivery.transport_state = 'enter_attempted';
      deliveryStore.upsert(delivery);
      await exec('zellij', ['action', 'write', '--pane-id', pane.paneRef, '13'], { env, timeout: 3000, windowsHide: true });
      delivery.transport_state = 'enter_accepted';
      delivery.evidence.push({ state: 'enter_accepted', observed_at: new Date().toISOString() });
      delivery.transport_state = 'submitted';
      delivery.delivery_state = 'submitted';
      deliveryStore.upsert(delivery);
    } catch (error) {
      delivery.transport_state = delivery.transport_state === 'prepared' ? 'not_attempted' : 'uncertain';
      delivery.delivery_state = 'unknown';
      delivery.error = String(error.message).slice(0, 1000);
      try { deliveryStore.upsert(delivery); } catch {}
      throw new Error(`Could not confirm delivery to ${pane.label} (request_id ${requestId}): ${error.message}`);
    }
    return { request_id: requestId, agentId, pane: pane.label, target: delivery.target, target_signature: delivery.target_signature, path: file, bytes: Buffer.byteLength(message, 'utf8'), delivery_state: 'submitted', transport_state: 'submitted', submission_mode: selectedMode, submission_semantics: submissionSemantics };
  }

  async function sendMessage(agentId, enabledAgents, text, options = {}) {
    const prior = sendLocks.get(agentId) || Promise.resolve();
    const current = prior.then(() => sendMessageOnce(agentId, enabledAgents, text, options));
    const queued = current.catch(() => {});
    sendLocks.set(agentId, queued);
    try { return await current; } finally { if (sendLocks.get(agentId) === queued) sendLocks.delete(agentId); }
  }

  function getDeliveryStatus(requestId, enabledAgents = null) {
    cleanInstructionFiles();
    const delivery = deliveries.get(String(requestId || '')) || deliveryStore.get(requestId);
    if (!delivery) throw new Error(`Unknown request_id: ${requestId}`);
    if (Array.isArray(enabledAgents) && !enabledAgents.includes(delivery.agent_id)) {
      return { request_id: delivery.request_id, agent_id: delivery.agent_id, delivery_state: 'target_unavailable', transport_state: delivery.transport_state, target: delivery.target };
    }
    const observation = observeTarget(delivery);
    if (observation.state !== 'available') statusCache.delete(delivery.agent_id);
    logEvent('debug', 'agent_target_observation', {
      agent_id: delivery.agent_id, request_id: delivery.request_id, expected_signature: delivery.target_signature,
      observation_state: observation.state, observation_reason: observation.reason,
      observation_confidence: observation.confidence, observed_at: new Date(observation.observedAt).toISOString()
    });
    return {
      request_id: delivery.request_id, agent_id: delivery.agent_id,
      delivery_state: observation.deliveryState, transport_state: delivery.transport_state, target: delivery.target,
      submission_mode: delivery.submission_mode, submission_semantics: delivery.submission_semantics,
      correlation_key: delivery.correlation_key || null, evidence: delivery.evidence || null,
      availability: { state: observation.state, reason: observation.reason, confidence: observation.confidence, observed_at: new Date(observation.observedAt).toISOString() },
      evidence_note: 'Terminal paste and Enter acceptance is transport evidence only; it does not prove that the agent read, queued, steered, or completed the text.'
    };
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

  async function statusForAgent(agentId, enabledAgents, { fresh = false } = {}) {
    const pane = findEnabled(agentId, enabledAgents);
    const now = Date.now();
    const previous = statusCache.get(agentId);
    const paneSignature = paneIdentity(pane);
    const compatiblePrevious = previous?.pane_signature === paneSignature ? previous : null;
    if (!fresh && compatiblePrevious && now - compatiblePrevious.observedAt < STATUS_CACHE_MS) return publicStatus(pane, compatiblePrevious);
    let output;
    try {
      ({ stdout: output } = await exec('zellij', ['action', 'dump-screen', '--pane-id', pane.paneRef], {
        env,
        timeout: 4000,
        windowsHide: true,
        maxBuffer: 2 * 1024 * 1024
      }));
    } catch (error) {
      const sameVerifiedPane = Boolean(compatiblePrevious);
      const detector = sameVerifiedPane ? previous.detector : adapterForPane(pane).name;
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
    const clean = stripAnsi(output).replace(/\r/g, '');
    const lines = clean.split('\n');
    const screen = lines.slice(-STATUS_SCREEN_LINES).join('\n');
    const result = statusResult(pane, screen, compatiblePrevious, now);
    result.pane_signature = paneSignature;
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
    getDeliveryStatus,
    rememberedAgentGrants,
    authorizationTarget,
    restoreRememberedAgents,
    readTerminal,
    statusSnapshot,
    statusForAgent,
    authorizationTarget,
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
  activeTerminalRegion,
  MAX_READ_LINES,
  MAX_INSTRUCTION_BYTES
};
