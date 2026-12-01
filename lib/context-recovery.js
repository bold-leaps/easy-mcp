'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const MAX_RECORDS = 100;
const MAX_EVENTS = 32;
const MAX_ATTEMPTS_PER_SESSION = 2;
const MAX_HANDOVER_BYTES = 64 * 1024;
const MODES = ['off', 'suggest'];
const STAGES = ['detected', 'diagnosed', 'compact_requested', 'compacting', 'compact_succeeded', 'compact_failed', 'compact_unknown', 'handover_required', 'handover_requested', 'handover_ready', 'new_session_requested', 'new_session_confirmed', 'bootstrap_requested', 'bootstrap_acknowledged', 'recovered', 'cancelled'];
const TRANSITIONS = new Map([
  ['detected', ['diagnosed', 'cancelled']], ['diagnosed', ['compact_requested', 'handover_required', 'cancelled']],
  ['compact_requested', ['compacting', 'compact_failed', 'compact_unknown', 'cancelled']], ['compacting', ['compact_succeeded', 'compact_failed', 'compact_unknown', 'cancelled']],
  ['compact_succeeded', ['recovered', 'cancelled']], ['compact_failed', ['handover_required', 'cancelled']], ['compact_unknown', ['handover_required', 'cancelled']],
  ['handover_required', ['handover_requested', 'cancelled']], ['handover_requested', ['handover_ready', 'cancelled']], ['handover_ready', ['new_session_requested', 'cancelled']],
  ['new_session_requested', ['new_session_confirmed', 'cancelled']], ['new_session_confirmed', ['bootstrap_requested', 'cancelled']], ['bootstrap_requested', ['bootstrap_acknowledged', 'cancelled']],
  ['bootstrap_acknowledged', ['recovered', 'cancelled']], ['recovered', []], ['cancelled', []]
]);

function cleanAnsi(value) { return String(value || '').replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').replace(/\r/g, ''); }
function bounded(value, max = 256) { return String(value == null ? '' : value).slice(0, max); }
function safeId(value) { return /^[A-Za-z0-9._:/-]{1,240}$/.test(String(value || '')) ? String(value) : null; }
function nowIso(now) { return new Date(now || Date.now()).toISOString(); }
function digest(value) { return crypto.createHash('sha256').update(String(value || '')).digest('hex'); }

function sanitizedFault({ adapter, agentId, taskId = null, sessionId = null, paneIdentity = null, workspace = null, immutableContinuity = false, diagnosis, observationState = 'detected', confidence, now, evidence }) {
  const session = safeId(sessionId); const pane = safeId(paneIdentity); const agent = safeId(agentId); const project = safeId(workspace);
  const authoritative = Boolean(immutableContinuity && session && pane && project && agent);
  const identity = [project || 'unknown-workspace', session || 'unknown-session', pane || 'unknown-pane', agent || 'unknown-agent', diagnosis, evidence].join('|');
  return {
    fault_id: `fault-${digest(identity).slice(0, 32)}`, observation_state: observationState, category: 'request_too_large', http_status: 413,
    source: 'terminal_evidence', diagnosis, observed_at: nowIso(now), adapter,
    workspace: authoritative ? project : null, session_id: authoritative ? session : null, session_identity_state: authoritative ? 'verified' : 'unknown', pane_identity: authoritative ? pane : null, agent_id: agent,
    active_task_id: safeId(taskId), task_identity_state: safeId(taskId) ? 'bound' : 'unknown', scope: authoritative ? 'authoritative_scoped' : 'ephemeral_observation',
    confidence, retryability: 'unknown', context_exhausted: null,
    recovery_actions: observationState === 'detected' ? ['verify proxy/request-body limits manually', 'preserve the current task and session', 'review native client recovery commands before any action'] : [],
    last_known_state: observationState === 'detected' ? 'request_failed' : 'ambiguous', evidence
  };
}

function activeEditorError(lines, editorEvidence) {
  const separator = index => /^\s*─{8,}\s*$/.test(lines[index]);
  const separatorIndices = lines.map((line, index) => separator(index) ? index : -1).filter(index => index >= 0);
  const firstSeparator = Number.isInteger(editorEvidence?.first) ? editorEvidence.first : (separatorIndices.length >= 2 ? separatorIndices[separatorIndices.length - 2] : -1);
  const signature = /^\s*Error:\s*413\s+(?:Request\s+Entity\s+Too\s+Large\b|<html\b)/i;
  const candidates = [];
  for (let i = 0; i < lines.length; i += 1) if (signature.test(lines[i])) candidates.push(i);
  if (!candidates.length) return null;
  const activeCandidates = candidates.filter(index => firstSeparator >= 0 && index < firstSeparator && firstSeparator - index <= 12);
  if (!activeCandidates.length) return { ambiguous: true };
  const index = activeCandidates[activeCandidates.length - 1]; const block = lines.slice(index, firstSeparator).join('\n');
  const hasHtml = /<title>\s*413\s+Request\s+Entity\s+Too\s+Large\s*<\/title>/i.test(block) && /\bnginx(?:\/|\b)/i.test(block);
  if (!hasHtml) return { ambiguous: true };
  if (/(?:history|historical|quoted|tool output|assistant said|user said|previous output|documentation|old scrollback|stale viewport)/i.test(block)) return { ambiguous: true };
  return { diagnosis: 'proxy_or_request_body_limit', evidence: 'active_nginx_413_html' };
}

function detect413Fault({ screen, adapter, editorEvidence = null, activityEvidence = null, agentId, taskId = null, sessionId = null, paneIdentity = null, workspace = null, immutableContinuity = false, contextRecoveryMode = 'suggest', now = Date.now() } = {}) {
  if (contextRecoveryMode === 'off' || !['pi', 'pig'].includes(adapter)) return null;
  const clean = cleanAnsi(screen); const lines = clean.split('\n');
  const found = activeEditorError(lines, editorEvidence);
  if (!found) return null;
  if (found.ambiguous || activityEvidence?.activeWork || activityEvidence?.progress || activityEvidence?.spinner || activityEvidence?.compacting || activityEvidence?.backgroundWorking || !editorEvidence || editorEvidence.draftPresent !== false || /(?:old scrollback|stale viewport|select a model|choose an option|assistant said|quoted|tool output|previous output)/i.test(clean)) return sanitizedFault({ adapter, agentId, taskId, sessionId, paneIdentity, workspace, immutableContinuity, diagnosis: 'unknown_413', observationState: 'unknown', confidence: 0.2, now, evidence: 'ambiguous_active_413' });
  return sanitizedFault({ adapter, agentId, taskId, sessionId, paneIdentity, workspace, immutableContinuity, diagnosis: found.diagnosis, confidence: 0.92, now, evidence: found.evidence });
}

function defaultStoreDir() { return path.join(process.env.EASY_MCP_CONTEXT_RECOVERY_DIR || path.join(os.homedir(), '.easy-mcp'), 'context-recovery'); }
function assertSafeFile(file) { try { if (fs.lstatSync(file).isSymbolicLink()) throw new Error('journal_symlink_rejected'); } catch (error) { if (error.code !== 'ENOENT') throw error; } }
function atomicWrite(file, value) {
  assertSafeFile(file); fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const directory = fs.lstatSync(path.dirname(file));
  if (!directory.isDirectory() || directory.isSymbolicLink()) throw new Error('journal_directory_invalid');
  const temp = `${file}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(value, null, 2), { encoding: 'utf8', mode: 0o600 }); fs.renameSync(temp, file); try { fs.chmodSync(file, 0o600); } catch {}
}
function createStore({ dir = defaultStoreDir(), clock = () => Date.now() } = {}) {
  const file = path.join(dir, 'journal.json');
  function read() {
    try { assertSafeFile(file); const parsed = JSON.parse(fs.readFileSync(file, 'utf8')); if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.records)) throw new Error('journal_schema_invalid'); return { ...parsed, journal_state: 'healthy', error_code: null }; }
    catch (error) { if (error.code === 'ENOENT') return { version: 1, records: [], journal_state: 'missing', error_code: null }; return { version: 1, records: [], journal_state: 'corrupt', error_code: error.message === 'journal_symlink_rejected' ? error.message : 'journal_unreadable' }; }
  }
  function write(data) { if (data.records.length > MAX_RECORDS) throw new Error('journal_record_cap'); atomicWrite(file, { version: 1, records: data.records }); }
  function list() { return read().records; }
  function health() { const data = read(); return { state: data.journal_state, error_code: data.error_code || null }; }
  function begin({ fault, idempotencyKey, workspace, sessionId, agentId, paneIdentity, taskId = null, mode = 'suggest' } = {}) {
    if (!fault || fault.observation_state !== 'detected') throw new Error('detected_fault_required'); if (mode !== 'suggest') throw new Error('automatic_context_recovery_unavailable');
    const scope = { workspace: safeId(workspace), session_id: safeId(sessionId), agent_id: safeId(agentId), pane_identity: safeId(paneIdentity) };
    if (!scope.workspace || !scope.session_id || !scope.agent_id || !scope.pane_identity) throw new Error('verified_scope_required');
    const data = read(); if (data.journal_state === 'corrupt') throw new Error('journal_corrupt'); const key = bounded(idempotencyKey, 240); if (!key) throw new Error('idempotency_key_required');
    const existing = data.records.find(record => record.scope?.workspace === scope.workspace && record.scope?.session_id === scope.session_id && record.scope?.agent_id === scope.agent_id && record.scope?.pane_identity === scope.pane_identity && record.idempotency_key === key); if (existing) return existing;
    const active = data.records.filter(record => record.scope?.workspace === scope.workspace && record.scope?.session_id === scope.session_id && record.scope?.agent_id === scope.agent_id && !['recovered', 'cancelled'].includes(record.stage)); if (active.length >= MAX_ATTEMPTS_PER_SESSION) throw new Error('recovery_attempt_cap');
    const cleanFault = sanitizedFault({ adapter: fault.adapter, agentId: scope.agent_id, taskId, sessionId: scope.session_id, paneIdentity: scope.pane_identity, workspace: scope.workspace, diagnosis: fault.diagnosis, confidence: fault.confidence, now: clock(), evidence: fault.evidence }); const timestamp = nowIso(clock());
    const record = { recovery_id: `recovery-${digest([scope.workspace, scope.session_id, scope.agent_id, scope.pane_identity, key].join('|')).slice(0, 32)}`, idempotency_key: key, scope, task_id: safeId(taskId), fault: cleanFault, mode: 'suggest', stage: 'detected', attempts: active.length + 1, attempts_allowed: MAX_ATTEMPTS_PER_SESSION, observation_only: true, revision: 0, created_at: timestamp, updated_at: timestamp, events: [{ type: 'detected', at: timestamp }], action_receipts: [], handover: null };
    data.records.push(record); write(data); return record;
  }
  function get(recoveryId) { return read().records.find(record => record.recovery_id === recoveryId) || null; }
  function transition(recoveryId, stage, details = {}) { if (!STAGES.includes(stage)) throw new Error('invalid_recovery_stage'); const data = read(); if (data.journal_state === 'corrupt') throw new Error('journal_corrupt'); const record = data.records.find(item => item.recovery_id === recoveryId); if (!record) throw new Error('recovery_not_found'); if (details.expected_revision != null && details.expected_revision !== (record.revision || 0)) throw new Error('recovery_revision_conflict'); if (!(TRANSITIONS.get(record.stage) || []).includes(stage)) throw new Error(`invalid_recovery_transition:${record.stage}->${stage}`); record.stage = stage; record.revision = (record.revision || 0) + 1; record.updated_at = nowIso(clock()); record.events = [...(record.events || []), { type: stage, at: record.updated_at, note: bounded(details.note || '', 240) }].slice(-MAX_EVENTS); write(data); return record; }
  function recordAction(recoveryId, action = {}) {
    const data = read(); if (data.journal_state === 'corrupt') throw new Error('journal_corrupt');
    const record = data.records.find(item => item.recovery_id === recoveryId); if (!record) throw new Error('recovery_not_found');
    const actionId = safeId(action.action_id); const kind = safeId(action.kind); const state = safeId(action.state);
    if (!actionId || !kind || !state) throw new Error('recovery_action_identity_required');
    const receipt = { action_id: actionId, kind, state, idempotency_key: safeId(action.idempotency_key), requested_at: nowIso(clock()), receipt: bounded(action.receipt, 240), evidence: bounded(action.evidence, 240) };
    const prior = (record.action_receipts || []).find(item => item.action_id === actionId);
    if (prior) {
      prior.state = state; prior.receipt = receipt.receipt || prior.receipt; prior.evidence = receipt.evidence || prior.evidence; prior.updated_at = receipt.requested_at;
      record.updated_at = receipt.requested_at; record.revision = (record.revision || 0) + 1; write(data); return record;
    }
    record.action_receipts = [...(record.action_receipts || []), receipt].slice(-MAX_EVENTS);
    record.updated_at = receipt.requested_at; record.revision = (record.revision || 0) + 1;
    record.events = [...(record.events || []), { type: `action:${kind}:${state}`, at: receipt.requested_at, note: bounded(action.evidence || '', 240) }].slice(-MAX_EVENTS);
    write(data); return record;
  }
  function reserveAction(recoveryId, action = {}) {
    const data = read(); if (data.journal_state === 'corrupt') throw new Error('journal_corrupt');
    const record = data.records.find(item => item.recovery_id === recoveryId); if (!record) throw new Error('recovery_not_found');
    const actionId = safeId(action.action_id); const kind = safeId(action.kind); const key = safeId(action.idempotency_key);
    if (!actionId || !kind || !key) throw new Error('recovery_action_identity_required');
    if (action.expected_revision != null && action.expected_revision !== (record.revision || 0)) throw new Error('recovery_action_revision_conflict');
    const prior = (record.action_receipts || []).find(item => item.action_id === actionId || (item.kind === kind && item.idempotency_key === key));
    if (prior) return { record, action: prior, idempotent: true };
    if (action.transition_stage) {
      if (!STAGES.includes(action.transition_stage)) throw new Error('invalid_recovery_stage');
      if (!(TRANSITIONS.get(record.stage) || []).includes(action.transition_stage)) throw new Error(`invalid_recovery_transition:${record.stage}->${action.transition_stage}`);
      record.stage = action.transition_stage;
    }
    const target = action.target && typeof action.target === 'object' ? JSON.parse(JSON.stringify(action.target)) : null;
    const capability = action.capability && typeof action.capability === 'object' ? JSON.parse(JSON.stringify(action.capability)) : null;
    const reservedAt = nowIso(clock());
    const receipt = { action_id: actionId, kind, state: 'prepared', idempotency_key: key, requested_at: reservedAt, target, capability, receipt: null, evidence: bounded(action.evidence, 240) };
    record.action_receipts = [...(record.action_receipts || []), receipt].slice(-MAX_EVENTS);
    record.revision = (record.revision || 0) + 1; record.updated_at = reservedAt;
    record.events = [...(record.events || []), ...(action.transition_stage ? [{ type: action.transition_stage, at: reservedAt, note: 'atomic_action_reservation' }] : []), { type: `action:${kind}:prepared`, at: reservedAt, note: bounded(action.evidence, 240) }].slice(-MAX_EVENTS);
    write(data); return { record, action: receipt, idempotent: false };
  }
  function completeAction(recoveryId, actionId, result = {}, expectedRevision = null) {
    const data = read(); if (data.journal_state === 'corrupt') throw new Error('journal_corrupt');
    const record = data.records.find(item => item.recovery_id === recoveryId); if (!record) throw new Error('recovery_not_found');
    if (expectedRevision != null && expectedRevision !== (record.revision || 0)) throw new Error('recovery_action_revision_conflict');
    const receipt = (record.action_receipts || []).find(item => item.action_id === actionId); if (!receipt) throw new Error('recovery_action_not_reserved');
    if (receipt.state !== 'prepared') return { record, action: receipt, idempotent: true };
    const state = safeId(result.state); if (!['acknowledged', 'uncertain', 'failed'].includes(state)) throw new Error('recovery_action_outcome_invalid');
    if (state === 'acknowledged' && (!result.receipt || typeof result.receipt !== 'string' || result.receipt.length > 240)) throw new Error('recovery_action_receipt_required');
    receipt.state = state; receipt.receipt = bounded(result.receipt, 240); receipt.evidence = bounded(result.evidence, 240); receipt.completed_at = nowIso(clock());
    record.revision = (record.revision || 0) + 1; record.updated_at = receipt.completed_at;
    record.events = [...(record.events || []), { type: `action:${receipt.kind}:${state}`, at: record.updated_at, note: bounded(result.evidence, 240) }].slice(-MAX_EVENTS);
    write(data); return { record, action: receipt, idempotent: false };
  }
  function updateSessionBinding(recoveryId, binding, expectedRevision = null) {
    const data = read(); if (data.journal_state === 'corrupt') throw new Error('journal_corrupt');
    const record = data.records.find(item => item.recovery_id === recoveryId); if (!record) throw new Error('recovery_not_found');
    if (expectedRevision != null && expectedRevision !== (record.revision || 0)) throw new Error('recovery_revision_conflict');
    if (!binding || typeof binding.session_id !== 'string' || typeof binding.agent_id !== 'string' || typeof binding.pane_identity !== 'string') throw new Error('session_binding_required');
    if (binding.agent_id !== record.scope.agent_id || binding.pane_identity !== record.scope.pane_identity || binding.session_id === record.scope.session_id) throw new Error('session_binding_mismatch');
    record.session_binding = { session_id: binding.session_id, agent_id: binding.agent_id, pane_identity: binding.pane_identity, workspace: binding.workspace || record.scope.workspace };
    record.revision = (record.revision || 0) + 1; record.updated_at = nowIso(clock());
    record.events = [...(record.events || []), { type: 'session_binding_updated', at: record.updated_at, note: 'new_session_receipt_verified' }].slice(-MAX_EVENTS);
    write(data); return record;
  }
  function saveHandover(recoveryId, handover) {
    const data = read(); if (data.journal_state === 'corrupt') throw new Error('journal_corrupt');
    const record = data.records.find(item => item.recovery_id === recoveryId); if (!record) throw new Error('recovery_not_found');
    const serialized = JSON.stringify(handover || {}); if (Buffer.byteLength(serialized, 'utf8') > MAX_HANDOVER_BYTES) throw new Error('handover_too_large');
    if (!handover || handover.recovery_id !== recoveryId || !handover.sha256) throw new Error('handover_binding_required');
    record.handover = JSON.parse(serialized); record.updated_at = nowIso(clock()); write(data); return record;
  }
  function cancel(recoveryId) { return transition(recoveryId, 'cancelled', { note: 'human_cancelled' }); }
  function observeRestart(recoveryId) { const record = get(recoveryId); if (!record) throw new Error('recovery_not_found'); return { recovery_id: record.recovery_id, stage: record.stage, restart_observation: 'observation_only', action_taken: false }; }
  return { file, begin, get, transition, recordAction, reserveAction, completeAction, updateSessionBinding, saveHandover, cancel, observeRestart, list, health };
}

function createFixtureHandover({ recoveryId, taskId, sessionId, summary, nextAction, sourceBinding = null, compactionActionId = null } = {}) { const payload = { version: 1, recovery_id: safeId(recoveryId), task_id: safeId(taskId), session_id: safeId(sessionId), source_binding: sourceBinding && typeof sourceBinding === 'object' ? JSON.parse(JSON.stringify(sourceBinding)) : null, compaction_action_id: safeId(compactionActionId), summary: bounded(summary, 4000), next_action: bounded(nextAction, 1000), generated_for: 'fixture_only' }; const text = JSON.stringify(payload); if (Buffer.byteLength(text) > MAX_HANDOVER_BYTES) throw new Error('handover_too_large'); return { ...payload, sha256: digest(text) }; }

module.exports = { MODES, STAGES, MAX_HANDOVER_BYTES, detect413Fault, createStore, createFixtureHandover };
