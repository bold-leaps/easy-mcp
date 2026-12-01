'use strict';

const crypto = require('crypto');
const { classifyCodexModelPrompt } = require('./codex-model-prompt');
const { detect413Fault } = require('./context-recovery');
const { write: logEvent } = require('./logger');

const STATUS_SCREEN_LINES = 120;
const UNKNOWN_READINESS_ADAPTERS = new Set(['codex', 'pi', 'pig', 'antigravity']);
const UNKNOWN_READINESS_BLOCKED_SIGNALS = new Set([
  'active_work_footer', 'progress_text', 'spinner_title', 'background_work_marker',
  'explicit_compaction_text', 'codex_model_selection_candidate', 'user_draft_present',
  'interactive_permission_menu'
]);

function fingerprint(text) {
  return crypto.createHash('sha1').update(String(text || '')).digest('hex');
}

function activeRegion(text) {
  const lines = String(text || '').replace(/\r/g, '').split('\n');
  return lines.slice(-STATUS_SCREEN_LINES).join('\n');
}

function identifyClient(pane) {
  // Identity is taken only from current pane metadata. Terminal transcript text
  // is deliberately excluded: reports can mention any client or model.
  const identity = `${pane.command || ''} ${pane.title || ''} ${pane.tabName || ''}`.toLowerCase();
  if (/\b(?:antigravity|agy)\b/.test(identity)) return { family: 'antigravity', identity: 'pane_metadata' };
  if (/\bcodex\b/.test(identity)) return { family: 'codex', identity: 'pane_metadata' };
  if (/\bclaude(?:[- ]code)?\b|\banthropic\b/.test(identity)) return { family: 'claude', identity: 'pane_metadata' };
  if (/(?:^|[\s/-])pig(?:$|[\s/-])/.test(identity)) return { family: 'pig', identity: 'pane_metadata' };
  if (/(?:^|[\s/-])pi(?:$|[\s/-])|\bpi coding agent\b/.test(identity)) return { family: 'pi', identity: 'pane_metadata' };
  return { family: 'generic', identity: 'unverified' };
}

function meaningfulLines(clean) {
  return clean.split('\n').map((line, index) => ({ line: line.trim(), index })).filter(item => item.line);
}

function currentTail(clean, count = 14) {
  return meaningfulLines(clean).slice(-count);
}

function structuralWorkEvidence(clean, family) {
  const tail = currentTail(clean);
  const lines = tail.map(item => item.line);
  // A bare word such as "Working..." is historical prose surprisingly often.
  // Require a current UI marker; interrupt instructions are checked separately.
  const exactWorking = /^(?:[•·⏺⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]\s*)(?:working|thinking|streaming|running|tool call|executing|planning|generating)(?:\s|\.\.\.|\(|:|$)/i;
  const interrupt = /^(?:esc|ctrl.?c) to interrupt$/i;
  const activeFooter = /^(?:[•·⏺]\s*)?(?:working|thinking|streaming|running)\b[^\n]{0,100}(?:\([^\n]*(?:esc|ctrl).{0,30}interrupt[^\n]*\)|esc to interrupt|ctrl.?c to interrupt)/i;
  const active = lines.some(line => exactWorking.test(line) || interrupt.test(line) || activeFooter.test(line));
  const progress = lines.some(line => exactWorking.test(line) || interrupt.test(line));
  const compact = lines.some(line => /^(?:[•·⏺]\s*)?(?:compacting context|compressing context|summarizing context)(?:\b|…|\.\.\.)/i.test(line));
  // Background activity is a distinct dimension and only counts when it is a
  // current footer marker adjacent to the current interface, not a report line.
  const background = lines.some(line => /^(?:waiting for )?background terminal(?:s)?(?:\s+running)?$|^\d+ background terminals? running$/i.test(line));
  return { active, progress, compact, background, family };
}

function piEditor(clean) {
  const lines = clean.split('\n');
  const usage = lines.map((line, index) => ({ line: line.trim(), index })).filter(({ line }) => /^(?:[^\n]*\s)?\d+(?:\.\d+)?%\/\d+(?:\.\d+)?[kKmMgG]?\s+\(auto\)\s+\([^()\n]{1,80}\)\s+[^\s•]{1,160}(?:\s+•\s+\S+)?\s*$/i.test(line) || /^[↑↓].*(?:\([^)]*\)|\b(?:qwen|claude|gpt|model)\b)/i.test(line));
  const activeUsage = usage.at(-1);
  if (!activeUsage || lines.slice(activeUsage.index + 1).some(line => line.trim())) return null;
  const footer = lines.map((line, index) => ({ line: line.trim(), index })).filter(({ line }) => /^(?:~\/|\/)[^\n]{1,160}\s+\([^\n)]{1,40}\)\s*$/.test(line)).at(-1);
  if (!footer || footer.index >= activeUsage.index) return null;
  const separators = lines.map((line, index) => ({ line, index })).filter(item => /^\s*─{8,}\s*$/.test(item.line) && item.index < footer.index);
  if (separators.length < 2 || footer.index - separators.at(-1).index > 3) return null;
  const first = separators.at(-2).index;
  const second = separators.at(-1).index;
  const editorLines = lines.slice(first + 1, second).map(line => line.trim()).filter(Boolean);
  return { draft: editorLines.length > 0, editorLines };
}

function antigravityInterface(clean) {
  const lines = clean.split('\n');
  const footer = lines.map((line, index) => ({ line: line.trim(), index })).filter(({ line }) => /^\?\s+for shortcuts\b.*\s·\s+(?:low|medium|high)\s*$/i.test(line)).at(-1);
  if (!footer || lines.slice(footer.index + 1).some(line => line.trim())) return null;
  const permissionIndex = lines.slice(Math.max(0, footer.index - 8), footer.index).findIndex(line => /^>\s+[^\n]*mode:.*\(shift\+tab to cycle\)$/i.test(line.trim()));
  const composer = lines.slice(Math.max(0, footer.index - 8), footer.index).map(line => line.trim()).filter(line => /^>/.test(line) && !/^>\s+[^\n]*mode:/i.test(line));
  const value = composer.at(-1)?.replace(/^>\s?/, '') || '';
  const menu = lines.slice(Math.max(0, footer.index - 12), footer.index)
    .some(line => /^(?:allow once|always allow|reject|approve|accept|deny)\b/i.test(line.trim()))
    ? 'permission' : 'none';
  return { footer: footer.line, permissionMode: permissionIndex >= 0, composerState: value ? 'draft' : 'empty', menu };
}

function codexComposer(clean) {
  const modelPrompt = classifyCodexModelPrompt(clean);
  if (modelPrompt?.state === 'recognized_candidate') return { composerState: 'unknown', menu: 'model_selection', modelPrompt };
  const tail = currentTail(clean, 12);
  const footer = tail.some(({ line }) => /(?:\b(?:GPT|Claude|model)\b.*\b(?:low|medium|high)\b|(?:for agents|for shortcuts)|(?:~\/|\/home\/|\/root\/)[^\n]{1,180}\s*[·•])/i.test(line));
  const candidates = tail.filter(({ line }) => /^\s*(?:\d{1,2}:\d{2}\s*)?[›❯>]\s*(?:Ask Codex to do anything|[^\n]{1,300})/i.test(line));
  const candidate = candidates.at(-1);
  if (!candidate) {
    const flattenedIndex = tail.findIndex(({ line }) => /^Worked for \d{1,3}m \d{1,2}s\s+•\s+\d{1,2}:\d{2}/i.test(line));
    if (flattenedIndex >= 0) {
      const flattened = tail.slice(flattenedIndex).map(({ line }) => line).join(' ');
      const markerCount = (flattened.match(/[›❯]/g) || []).length;
      const hasEmpty = markerCount === 1 && /Worked for \d{1,3}m \d{1,2}s\s+•\s+\d{1,2}:\d{2}.*›\s*Ask Codex to do anything\s+(?:GPT|Claude|[A-Za-z0-9._/-]+)\s+(?:low|medium|high).*\?\s+for shortcuts.*f2\s+to\s+view\s*$/i.test(flattened);
      const prefix = tail.slice(0, flattenedIndex).map(({ line }) => line).join('\n');
      const priorWork = /^(?:[•·⏺⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]\s+)?(?:working|thinking|streaming|running)\b|(?:esc|ctrl.?c) to interrupt/i.test(prefix);
      const trailingWork = tail.slice(flattenedIndex + 1).some(({ line }) => /^(?:[•·⏺⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]\s+)?(?:working|thinking|streaming|running)\b|(?:esc|ctrl.?c) to interrupt/i.test(line));
      const suspicious = /previous instruction marker|\bunknown notification\b|unknown›|\bworking\b/i.test(flattened) || /(?:previous instruction marker|assistant said|quoted)/i.test(prefix);
      const trailingGarbage = tail.slice(flattenedIndex + 1).some(({ line }) => !/^(?:✓\s+New session started|─{8,}|(?:~\/|\/)[^\n]{1,160}\s+\([^\n)]{1,40}\)\s*$|\d+(?:\.\d+)?%\/\d+(?:\.\d+)?[kKmMgG]?\s+\(auto\)|(?:[↑↓].*\(auto\))|[A-Za-z0-9._/-]{1,80}\s+(?:low|medium|high)\s+·)/i.test(line));
      if (hasEmpty && !priorWork && !trailingWork && !trailingGarbage && !suspicious) return { composerState: 'empty', menu: 'none', flattened: true };
      if (hasEmpty && (priorWork || trailingWork)) return { composerState: 'unknown', menu: 'none', flattened: true, historicalWork: true, reason: 'completion_context' };
      if (flattenedIndex >= 0) return { composerState: 'unknown', menu: 'none', flattened: true, reason: 'completion_context' };
    }
    const completionMention = tail.some(({ line }) => /Worked for \d{1,3}m \d{1,2}s\s+•/i.test(line));
    return { composerState: 'unknown', menu: 'none', reason: completionMention ? 'completion_context' : 'no_candidate' };
  }
  const value = candidate.line.slice(Math.max(candidate.line.lastIndexOf('›'), candidate.line.lastIndexOf('❯'), candidate.line.lastIndexOf('>')) + 1).trim();
  if (/^ask codex to do anything(?:\s|$)/i.test(value)) return { composerState: 'empty', menu: 'none' };
  if (!footer) return { composerState: 'unknown', menu: 'none' };
  return { composerState: 'draft', menu: 'none' };
}

// Family adapters are intentionally small and composable.  They interpret
// only their own current-interface anchors; reconciliation below owns the
// cross-family state dimensions and delivery safety policy.
const OBSERVATION_ADAPTERS = Object.freeze({
  codex: Object.freeze({ family: 'codex', composer: codexComposer }),
  pi: Object.freeze({ family: 'pi', editor: piEditor }),
  pig: Object.freeze({ family: 'pig', editor: piEditor }),
  antigravity: Object.freeze({ family: 'antigravity', interface: antigravityInterface }),
  claude: Object.freeze({ family: 'claude' }),
  generic: Object.freeze({ family: 'generic' })
});

function submissionModes(family, executionState, inputReadiness, composerState, background) {
  if (background || composerState === 'draft' || inputReadiness !== 'ready') return [];
  if (family === 'codex' && executionState === 'working') return ['auto', 'steer'];
  if (family === 'codex' && ['idle', 'waiting_for_input'].includes(executionState)) return ['auto'];
  if (['pi', 'pig', 'antigravity'].includes(family) && executionState === 'idle') return ['auto'];
  return [];
}

function statusResult(pane, screen, _previous = null, now = Date.now(), observationOptions = {}) {
  const clean = activeRegion(screen);
  const client = identifyClient(pane);
  const adapter = OBSERVATION_ADAPTERS[client.family] || OBSERVATION_ADAPTERS.generic;
  const signals = [];
  const rawWork = structuralWorkEvidence(clean, client.family);
  const editor = adapter.editor ? adapter.editor(clean) : null;
  const agy = adapter.interface ? adapter.interface(clean) : null;
  const codex = adapter.composer ? adapter.composer(clean) : null;
  const titleSpinner = /[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/.test(String(pane.title || ''));
  const work = codex?.historicalWork ? { ...rawWork, active: false, progress: false, compact: false } : { ...rawWork, active: rawWork.active || titleSpinner, progress: rawWork.progress || titleSpinner };
  if (titleSpinner) signals.push('spinner_title');
  const menu = codex?.menu && codex.menu !== 'none' ? codex.menu : (agy?.menu && agy.menu !== 'none' ? agy.menu : null);
  const composerState = editor ? (editor.draft ? 'draft' : 'empty') : agy?.composerState || codex?.composerState || 'unknown';
  const draft = composerState === 'draft';
  let executionState = 'unknown';
  let inputReadiness = 'unknown';
  let acceptsInput = null;
  let inputMode = 'unknown';
  let confidence = client.family === 'generic' ? 0.2 : 0.55;

  if (pane.exited || pane.held) {
    executionState = 'exited'; inputReadiness = 'not_ready'; acceptsInput = false; inputMode = 'not_applicable'; confidence = 1; signals.push(pane.held ? 'pane_held' : 'pane_exited');
  } else if (menu) {
    executionState = 'interactive_prompt'; inputReadiness = 'interactive_prompt'; acceptsInput = false; inputMode = 'interactive_prompt'; confidence = 0.9; signals.push(menu === 'model_selection' ? 'codex_model_selection_candidate' : 'interactive_permission_menu');
  } else if (work.compact) {
    executionState = 'compacting_context'; inputReadiness = 'not_ready'; acceptsInput = false; inputMode = 'busy'; confidence = 0.95; signals.push('explicit_compaction_text');
  } else if (work.active) {
    executionState = 'working'; confidence = client.family === 'generic' ? 0.55 : 0.9; signals.push('active_work_footer');
    if (work.progress) signals.push('progress_text');
    if (draft) { inputReadiness = 'draft_present'; inputMode = 'editor'; acceptsInput = false; signals.push('user_draft_present'); }
    else if (codex?.flattened && (composerState === 'unknown' || titleSpinner)) { inputReadiness = 'unknown'; inputMode = 'unknown'; acceptsInput = null; signals.push('contradictory_current_ui'); }
    else if (['codex', 'antigravity'].includes(client.family) && composerState === 'empty') { inputReadiness = 'ready'; inputMode = 'editor'; acceptsInput = true; }
    else if (['codex', 'antigravity'].includes(client.family) && work.progress) { inputReadiness = 'ready'; inputMode = 'interruptible'; acceptsInput = true; }
  } else if (editor && !draft) {
    executionState = 'idle'; inputReadiness = 'ready'; acceptsInput = true; inputMode = 'editor'; confidence = 0.9; signals.push('structured_editor', 'empty_editor');
  } else if (agy && !draft) {
    executionState = 'idle'; inputReadiness = 'ready'; acceptsInput = true; inputMode = agy.permissionMode ? 'editor' : 'prompt'; confidence = 0.9; signals.push('antigravity_footer', 'empty_composer'); if (agy.permissionMode) signals.push('permission_mode');
  } else if (codex && composerState === 'empty') {
    executionState = 'waiting_for_input'; inputReadiness = 'ready'; acceptsInput = true; inputMode = 'prompt'; confidence = 0.9; signals.push('codex_prompt_marker');
  } else if (composerState === 'draft') {
    executionState = 'idle'; inputReadiness = 'draft_present'; acceptsInput = false; inputMode = 'editor'; confidence = 0.82; signals.push('user_draft_present');
  } else {
    signals.push('insufficient_evidence');
  }

  const backgroundActivity = work.background ? 'running' : 'none';
  if (work.background) signals.push('background_work_marker');
  const foregroundReady = inputReadiness === 'ready' ? true : inputReadiness === 'draft_present' ? false : null;
  const inputSafety = work.background ? 'defer_background_work' : inputReadiness === 'ready' ? 'safe_to_prompt' : executionState === 'working' || executionState === 'compacting_context' ? 'requires_explicit_interrupt' : 'unknown';
  const modes = submissionModes(client.family, executionState, inputReadiness, composerState, work.background);
  const evidence = [...new Set(signals)];
  const observed = new Date(now).toISOString();
  const contextFault = detect413Fault({
    screen: clean,
    adapter: client.family,
    editorEvidence: editor ? { ...editor, draftPresent: editor.draft } : null,
    activityEvidence: { activeWork: work.active, progress: work.progress, spinner: titleSpinner, compacting: work.compact, backgroundWorking: work.background },
    agentId: `tab:${pane.tabId}/pane:${pane.id}`,
    sessionId: observationOptions.sessionId || null,
    paneIdentity: observationOptions.paneIdentity || null,
    workspace: observationOptions.workspace || null,
    contextRecoveryMode: 'suggest',
    now
  });
  const result = {
    status: executionState,
    execution_state: executionState,
    accepts_input: acceptsInput,
    input_mode: inputMode,
    input_readiness: inputReadiness,
    submission_modes: modes,
    selected_submission_mode: null,
    draft_present: draft,
    composer_state: composerState,
    interactive_menu_state: menu || 'none',
    background_activity: backgroundActivity,
    background_working: work.background,
    task_lifecycle: 'unknown',
    observation_source: 'terminal_structured_adapter',
    observation_freshness: 'fresh_capture',
    confidence,
    detector: client.family,
    client_family: client.family,
    client_identity_source: client.identity,
    signals: evidence,
    codex_model_prompt: codex?.modelPrompt || null,
    codex_composer_reason: codex?.reason || null,
    foreground_input_ready: foregroundReady,
    input_safety: inputSafety,
    context_fault: contextFault,
    observed_at: observed,
    observedAt: now,
    fingerprint: fingerprint(clean)
  };
  logEvent('debug', 'agent_readiness_decision', {
    agent_id: `tab:${pane.tabId}/pane:${pane.id}`, detector: client.family,
    status: result.status, readiness: result.input_readiness, safety: result.input_safety,
    supported_modes: result.submission_modes.join(','), evidence_labels: result.signals.join(','),
    observed_at: observed,
    refusal_category: result.draft_present ? 'user_draft_present' : (result.background_working ? 'background_work' : result.input_readiness === 'unknown' ? 'insufficient_evidence' : null)
  });
  return result;
}

function permitsUnknownReadiness(status, requested, policy, { freshCapture = false, targetVerified = false } = {}) {
  if (requested !== true || policy !== true || !freshCapture || !targetVerified || !status) return false;
  if (!UNKNOWN_READINESS_ADAPTERS.has(status.detector) || !['idle', 'unknown'].includes(status.status)) return false;
  if (status.input_readiness !== 'unknown' || status.error || status.draft_present || status.background_working) return false;
  if (status.accepts_input === false || status.foreground_input_ready === false) return false;
  if (status.codex_model_prompt?.state === 'recognized_candidate' || status.interactive_menu_state !== 'none') return false;
  return !(status.signals || []).some(signal => UNKNOWN_READINESS_BLOCKED_SIGNALS.has(signal));
}

module.exports = { statusResult, permitsUnknownReadiness, identifyClient, fingerprint, OBSERVATION_ADAPTERS };
