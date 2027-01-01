'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { resolveInProject, relOf, realpathOrAncestor } = require('./security');
const { storageRoot, ensureDirectory, readJson, updateJson } = require('./persistent-store');
const agentEvents = require('./agent-events');
const { TaskAuthorityStore } = require('./task-authority-store');
const { reportingGuidance } = require('./issue-report-guidance');
const { MAX_INSTRUCTION_BYTES } = require('./zellij');

const ROOT = path.join(storageRoot(), 'tasks');
const REGISTRY_FILE = path.join(ROOT, 'registry.json');
const LEGACY_ROOT = path.resolve(process.env.EASY_MCP_LEGACY_TASK_ROOT || path.join(os.tmpdir(), 'easy-mcp-agent-tasks'));
const LEGACY_REGISTRY_FILE = path.join(LEGACY_ROOT, 'registry.json');
const MAX_TASKS = 100;
// A task whose contract never advanced (no acknowledgement, no result) holds a
// capacity slot forever because completion is never inferred from the pane.
// Sweep such records to a terminal state once they are older than this TTL so
// abandoned dispatches cannot wedge the store.
const STALE_TASK_MS = 24 * 60 * 60 * 1000;
const MAX_RESULT_BYTES = 100 * 1024;
const MAX_SUMMARY_BYTES = 20 * 1024;
const MAX_ERROR_BYTES = 10 * 1024;
const RETENTION_MS = 24 * 60 * 60 * 1000;
const ORDER = { submitted: 0, acknowledged: 1, running: 2, completed: 3, failed: 3, cancelled: 3 };
const TERMINAL = new Set(['completed', 'failed', 'cancelled']);
const RESULT_CONTRACT_VERSION = 2;
const tasks = new Map();
const storageDiagnostics = [];
const legacyTaskIds = new Set();

function ensureRoot() {
  ensureDirectory(ROOT);
}

function persist() {
  ensureRoot();
  const local = [...tasks.values()].map(task => ({ ...task, snapshots: task.snapshots.slice(-20) }));
  updateJson(REGISTRY_FILE, 512 * 1024, [], current => {
    const merged = new Map(Array.isArray(current) ? current.map(item => [item?.task_id, item]) : []);
    for (const task of local) {
      const previous = merged.get(task.task_id);
      if (previous && TERMINAL.has(previous.state) && !TERMINAL.has(task.state)) continue;
      if (previous && previous.accepted && !task.accepted) continue;
      // A supervisor and an independent reviewer may persist the same
      // terminal task from separate processes. Preserve review/authority
      // metadata observed by the other writer when this process has an older
      // in-memory copy; terminal-result monotonicity alone is insufficient.
      const mergedTask = { ...task };
      if (previous?.verification && !task.verification) mergedTask.verification = previous.verification;
      if (previous?.authority && !task.authority) mergedTask.authority = previous.authority;
      if (Array.isArray(previous?.agent_reports) && previous.agent_reports.length && (!Array.isArray(task.agent_reports) || task.agent_reports.length < previous.agent_reports.length)) mergedTask.agent_reports = previous.agent_reports;
      merged.set(task.task_id, mergedTask);
    }
    const records = [...merged.values()].filter(item => item && typeof item.task_id === 'string');
    if (records.length > MAX_TASKS) {
      const active = records.filter(item => !TERMINAL.has(item.state));
      const terminal = records.filter(item => TERMINAL.has(item.state)).sort((a, b) => Number(a.created_ms) - Number(b.created_ms));
      if (active.length > MAX_TASKS) throw new Error('Task storage is at capacity with active or uncertain tasks');
      return [...active, ...terminal.slice(-(MAX_TASKS - active.length))];
    }
    return records;
  });
}

function refreshRegistry() {
  try {
    const parsed = readJson(REGISTRY_FILE, 512 * 1024, []);
    if (!Array.isArray(parsed)) return;
    const nowMs = Date.now();
    for (const item of parsed) {
      const task = safeTaskRecord(item);
      if (!task) continue;
      if (!TERMINAL.has(task.state) && !task.accepted && nowMs - (task.created_ms || 0) > STALE_TASK_MS) {
        task.state = 'cancelled';
      }
      const previous = tasks.get(task.task_id);
      if (!previous || (TERMINAL.has(task.state) && !TERMINAL.has(previous.state)) || (task.accepted && !previous.accepted)) tasks.set(task.task_id, task);
      else if (task.verification && !previous.verification) tasks.set(task.task_id, { ...previous, verification: task.verification });
    }
  } catch (error) { storageDiagnostics.push(`registry refresh failed: ${error.message}`); }
}

function validIso(value) {
  return typeof value === 'string' && !Number.isNaN(Date.parse(value)) && value.length <= 80;
}

function serverTimestamp() {
  return new Date().toISOString();
}

function parseAgentTimestamp(value) {
  if (value === undefined) return { status: 'not_provided', raw: null, timestamp: null, precision: null };
  if (typeof value === 'number' && Number.isFinite(value)) {
    const milliseconds = Math.abs(value) < 100000000000 ? value * 1000 : value;
    const timestamp = new Date(milliseconds);
    if (!Number.isNaN(timestamp.getTime())) return { status: 'claimed_unverified', raw: value, timestamp: timestamp.toISOString(), precision: milliseconds === value ? 'milliseconds' : 'seconds' };
  }
  if (validIso(value)) return { status: 'claimed_unverified', raw: value, timestamp: new Date(value).toISOString(), precision: 'iso-8601' };
  return { status: 'invalid_claim', raw: typeof value === 'string' ? value.slice(0, 200) : value, timestamp: null, precision: null };
}

function inspectTimestampClaims(task, value, observedAt = serverTimestamp()) {
  const source = value && value.timestamps && typeof value.timestamps === 'object' && !Array.isArray(value.timestamps) ? value.timestamps : {};
  const claims = {};
  const diagnostics = [];
  const parsed = {};
  for (const state of Object.keys(ORDER)) {
    const claim = parseAgentTimestamp(source[state]);
    claims[state] = claim;
    if (claim.status === 'invalid_claim') diagnostics.push({ state, code: 'invalid_timestamp_claim', raw: claim.raw });
    if (claim.timestamp) {
      const time = Date.parse(claim.timestamp);
      if (time < task.created_ms) diagnostics.push({ state, code: 'timestamp_before_submission', raw: claim.raw, normalized: claim.timestamp });
      if (time > Date.now() + 5 * 60 * 1000) diagnostics.push({ state, code: 'future_timestamp_claim', raw: claim.raw, normalized: claim.timestamp });
      parsed[state] = time;
    }
  }
  const ordered = Object.entries(parsed).sort(([a], [b]) => ORDER[a] - ORDER[b]);
  for (let i = 1; i < ordered.length; i += 1) if (ordered[i - 1][1] > ordered[i][1]) diagnostics.push({ state: ordered[i][0], code: 'timestamp_order_claim', raw: source[ordered[i][0]] });
  const current = claims[value.state] || { status: 'not_provided', raw: null, timestamp: null, precision: null };
  return {
    observed_at: observedAt,
    event_time: current.timestamp,
    event_time_status: current.status === 'invalid_claim' ? 'invalid_claim' : (current.timestamp ? 'claimed_unverified' : 'unknown'),
    precision: current.precision,
    claims,
    diagnostics
  };
}

function safeTaskRecord(value) {
  if (!value || typeof value !== 'object' || typeof value.task_id !== 'string' || !/^[0-9a-f-]{36}$/i.test(value.task_id)) return null;
  if (typeof value.agent_id !== 'string' || typeof value.result_path !== 'string' || (typeof value.project_root !== 'string' && !(value.legacy_orphan === true && value.project_root === null))) return null;
  const newResultPath = path.join(ROOT, `${value.task_id}.json`);
  const oldResultPath = path.join(LEGACY_ROOT, `${value.task_id}.json`);
  const resultPath = path.resolve(value.result_path);
  const boundLegacyPath = resultPath === oldResultPath;
  if (resultPath !== newResultPath && !boundLegacyPath && value.legacy_orphan !== true) return null;
  if (!Number.isFinite(value.created_ms)) return null;
  const accepted = value.accepted && typeof value.accepted === 'object' && value.accepted.task_id === value.task_id && Object.prototype.hasOwnProperty.call(ORDER, value.accepted.state)
    ? value.accepted
    : null;
  const state = accepted && Object.prototype.hasOwnProperty.call(ORDER, value.state) ? value.state : 'submitted';
  return {
    task_id: value.task_id,
    request_id: typeof value.request_id === 'string' ? value.request_id : null,
    agent_id: value.agent_id,
    correlation_key: typeof value.correlation_key === 'string' ? value.correlation_key : null,
    payload_hash: typeof value.payload_hash === 'string' ? value.payload_hash : null,
    target_signature: normalizeTargetSignature(value.target_signature),
    target: value.target && typeof value.target === 'object' ? value.target : null,
    project_root: value.legacy_orphan === true ? null : realpathOrAncestor(value.project_root),
    result_path: value.result_path,
    created_ms: value.created_ms,
    server_submitted_at: validIso(value.server_submitted_at) ? value.server_submitted_at : new Date(value.created_ms).toISOString(),
    state,
    accepted,
    snapshots: Array.isArray(value.snapshots) ? value.snapshots.slice(-20) : [],
    lifecycle_observations: Array.isArray(value.lifecycle_observations) ? value.lifecycle_observations.slice(-20) : [],
    timestamp_diagnostics: Array.isArray(value.timestamp_diagnostics) ? value.timestamp_diagnostics.slice(-20) : [],
    timestamp_corrections: Array.isArray(value.timestamp_corrections) ? value.timestamp_corrections.slice(-20) : [],
    agent_reports: Array.isArray(value.agent_reports) ? value.agent_reports.slice(-20) : [],
    authority: value.authority && value.authority.enabled === true && value.authority.scope
      ? { enabled: true, scope: value.authority.scope, file: path.join(ROOT, 'authority', `${value.task_id}.json`), revision: Number.isSafeInteger(value.authority.revision) ? value.authority.revision : 0 }
      : null,
    verification: value.verification && typeof value.verification === 'object' ? value.verification : null,
    legacy_external: value.legacy_external === true,
    legacy_orphan: value.legacy_orphan === true,
    legacy_result_present: value.legacy_result_present === true,
    legacy_result_path: boundLegacyPath,
    delivery: value.delivery && typeof value.delivery === 'object' ? value.delivery : null
    ,authority_pending: value.authority_pending && typeof value.authority_pending === 'object' ? value.authority_pending : null
  };
}

function normalizeTargetSignature(value) {
  if (typeof value !== 'string') return null;
  const match = value.match(/^(?:tab:)?(\d+)\/(?:pane:)?(\d+)$/);
  return match ? `tab:${match[1]}/pane:${match[2]}` : value;
}

function loadRegistry() {
  const sources = [REGISTRY_FILE, LEGACY_REGISTRY_FILE];
  let migrated = false;
  for (const file of sources) try {
    const parsed = readJson(file, 512 * 1024, []);
    if (!Array.isArray(parsed)) { storageDiagnostics.push(`registry is not an array: ${file}`); continue; }
    for (const item of parsed.slice(-MAX_TASKS)) {
      const task = safeTaskRecord(item);
      if (!task) continue;
      if (!tasks.has(task.task_id)) {
        tasks.set(task.task_id, task);
        if (file === LEGACY_REGISTRY_FILE) { legacyTaskIds.add(task.task_id); migrated = true; }
      }
    }
  } catch (error) { storageDiagnostics.push(`registry read failed for ${file}: ${error.message}`); }
  if (migrated) {
    try { persist(); } catch (error) { storageDiagnostics.push(`legacy registry migration failed: ${error.message}`); }
  }
}

function removeResult(task) {
  try {
    const root = task.legacy_result_path ? realpathOrAncestor(LEGACY_ROOT) : realpathOrAncestor(ROOT);
    const resolved = path.resolve(task.result_path);
    const rel = path.relative(root, resolved);
    if (rel.startsWith('..') || path.isAbsolute(rel)) return;
    const stat = fs.lstatSync(resolved);
    if (stat.isFile() && !stat.isSymbolicLink()) fs.unlinkSync(resolved);
  } catch {}
}

function prune() {
  const cutoff = Date.now() - RETENTION_MS;
  let changed = false;
  for (const [id, task] of tasks) {
    if (task.created_ms < cutoff) {
      tasks.delete(id);
      removeResult(task);
      changed = true;
    }
  }
  while (tasks.size > MAX_TASKS) {
    const candidate = [...tasks.values()].find(item => TERMINAL.has(item.state));
    if (!candidate) break;
    const id = candidate.task_id;
    const task = tasks.get(id);
    tasks.delete(id);
    if (task) removeResult(task);
    changed = true;
  }
  if (changed) persist();
}

function ensureCapacity() {
  prune();
  if (tasks.size >= MAX_TASKS && ![...tasks.values()].some(task => TERMINAL.has(task.state))) {
    throw new Error('Task storage is at capacity with active or uncertain tasks; refusing new work before side effects');
  }
  try { persist(); } catch (error) { throw new Error(`Task storage is unavailable; refusing new work: ${error.message}`); }
}

function resultFile(task) {
  try {
    const root = task.legacy_result_path ? realpathOrAncestor(LEGACY_ROOT) : realpathOrAncestor(ROOT);
    const resolved = path.resolve(task.result_path);
    const rel = path.relative(root, resolved);
    if (rel.startsWith('..') || path.isAbsolute(rel)) return null;
    const stat = fs.lstatSync(resolved);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_RESULT_BYTES) return null;
    return resolved;
  } catch { return null; }
}

function validateArtifacts(items, projectRoot) {
  if (!Array.isArray(items)) return [];
  const artifacts = [];
  for (const item of items.slice(0, 50)) {
    if (typeof item !== 'string' || item.length > 1000) continue;
    try {
      const abs = resolveInProject(item, projectRoot, false);
      const stat = fs.lstatSync(abs);
      if (stat.isSymbolicLink()) continue;
      artifacts.push(relOf(abs, projectRoot));
    } catch {}
  }
  return artifacts;
}

function resultValidationDiagnostic(task, value) {
  if (!value || typeof value !== 'object' || value.task_id !== task.task_id) return 'malformed_result';
  const version = value.result_contract_version == null ? 1 : value.result_contract_version;
  if (!Number.isInteger(version) || ![1, RESULT_CONTRACT_VERSION].includes(version)) return 'unsupported_result_contract';
  if (typeof value.state !== 'string' || !Object.prototype.hasOwnProperty.call(ORDER, value.state)) return 'invalid_state';
  return null;
}

function validateResultDetailed(task, value, { discardArtifacts = false } = {}) {
  const diagnostic = resultValidationDiagnostic(task, value);
  if (diagnostic) return { result: null, diagnostic };
  const observedAt = serverTimestamp();
  const timestampObservation = inspectTimestampClaims(task, value, observedAt);
  const timestamps = {};
  for (const [state, claim] of Object.entries(timestampObservation.claims)) if (claim.timestamp) timestamps[state] = claim.timestamp;
  const priorTimestamps = task.accepted?.timestamps && typeof task.accepted.timestamps === 'object' ? task.accepted.timestamps : {};
  const result = {
    task_id: task.task_id,
    result_contract_version: Number.isInteger(value.result_contract_version) ? value.result_contract_version : 1,
    state: value.state,
    summary: typeof value.summary === 'string' ? value.summary.slice(0, MAX_SUMMARY_BYTES) : '',
    error: typeof value.error === 'string' ? value.error.slice(0, MAX_ERROR_BYTES) : null,
    timestamps: { ...priorTimestamps, [value.state]: timestamps[value.state] },
    artifacts: discardArtifacts ? [] : validateArtifacts(value.artifacts, task.project_root),
    authority_binding: value.authority_binding && typeof value.authority_binding === 'object' ? value.authority_binding : null,
    server_observed_at: observedAt,
    timestamp_observation: timestampObservation
  };
  if (!timestamps[value.state]) delete result.timestamps[value.state];
  return { result, diagnostic: timestampObservation.diagnostics.length ? 'invalid_timestamp_claim' : null, timestampObservation };
}

function validateResult(task, value, options = {}) {
  return validateResultDetailed(task, value, options).result;
}

function acceptResult(task, result, evidence = 'agent_result_file') {
  const currentOrder = ORDER[task.state];
  const nextOrder = ORDER[result.state];
  if (TERMINAL.has(task.state)) return task.accepted;
  if (nextOrder < currentOrder) return task.accepted;
  if (nextOrder === currentOrder && task.accepted) return task.accepted;
  task.state = result.state;
  task.accepted = result;
  const observation = result.timestamp_observation || { observed_at: serverTimestamp(), event_time: null, event_time_status: 'unknown', diagnostics: [] };
  task.lifecycle_observations = [...(task.lifecycle_observations || []), { state: result.state, observed_at: observation.observed_at, event_time: observation.event_time, event_time_status: observation.event_time_status, source: evidence }].slice(-20);
  if (observation.diagnostics?.length) task.timestamp_diagnostics = [...(task.timestamp_diagnostics || []), { observed_at: observation.observed_at, state: result.state, diagnostics: observation.diagnostics }].slice(-20);
  task.snapshots.push({ state: result.state, observed_at: new Date().toISOString(), evidence });
  persist();
  return result;
}

function checkAccess(task, projectRoot, enabledAgents, zellij, { allowUnavailable = false } = {}) {
  if (task.legacy_orphan) throw new Error('Legacy task provenance is unknown; explicit authorized migration is required before accessing its result');
  const currentRoot = realpathOrAncestor(projectRoot);
  if (currentRoot !== task.project_root) throw new Error('Task belongs to a different project root and is not accessible after project switch');
  if (!task.legacy_external && Array.isArray(enabledAgents) && !enabledAgents.includes(task.agent_id) && !TERMINAL.has(task.state) && !allowUnavailable) throw new Error('Task target is no longer enabled');
  if (zellij && typeof zellij.listPanes === 'function' && task.target_signature) {
    const pane = zellij.listPanes(true).find(item => item.agentId === task.agent_id);
    if (!pane) {
      if (!TERMINAL.has(task.state) && !allowUnavailable) throw new Error('Task target is no longer available');
    } else if (`tab:${pane.tabId}/pane:${pane.id}` !== task.target_signature && !TERMINAL.has(task.state) && !allowUnavailable) throw new Error('Task target was replaced');
  }
}

function readObserved(task) {
  let stat;
  try { stat = fs.lstatSync(task.result_path); } catch { return { result: null, evidence: 'result_not_written', exists: false }; }
  if (!stat.isFile() || stat.isSymbolicLink()) return { result: null, evidence: 'unsafe_result_file', exists: true };
  if (stat.size > MAX_RESULT_BYTES) return { result: null, evidence: 'oversized_result_file', exists: true };
  const file = resultFile(task);
  if (!file) return { result: null, evidence: 'unsafe_result_file', exists: true };
  try {
    const checked = validateResultDetailed(task, JSON.parse(fs.readFileSync(file, 'utf8')));
    return { result: checked.result, evidence: checked.diagnostic || 'agent_result_file', exists: true };
  } catch { return { result: null, evidence: 'malformed_result_json', exists: true }; }
}

function publishAuthorityResult(task, result) {
  const output = {
    result_contract_version: RESULT_CONTRACT_VERSION,
    task_id: task.task_id,
    state: result.state,
    summary: String(result.summary || '').slice(0, MAX_SUMMARY_BYTES),
    error: result.error == null ? undefined : String(result.error).slice(0, MAX_ERROR_BYTES),
    artifacts: Array.isArray(result.artifacts) ? result.artifacts.slice(0, 50) : [],
    authority_binding: result.authority_binding
  };
  try {
    const existing = JSON.parse(fs.readFileSync(task.result_path, 'utf8'));
    if (existing && JSON.stringify(existing) !== JSON.stringify(output)) throw new Error('terminal result file conflicts with the durable authority payload');
    if (existing) return;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const temporary = `${task.result_path}.authority-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
  fs.writeFileSync(temporary, JSON.stringify(output), { encoding: 'utf8', mode: 0o600 });
  try {
    fs.linkSync(temporary, task.result_path);
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    const raced = JSON.parse(fs.readFileSync(task.result_path, 'utf8'));
    if (JSON.stringify(raced) !== JSON.stringify(output)) throw new Error('terminal result file conflicts with a concurrent immutable publication');
  } finally { try { fs.unlinkSync(temporary); } catch {} }
}

function reconcileAuthorityResult(task, result) {
  if (!task.authority?.enabled || !result || !TERMINAL.has(result.state)) return null;
  const store = new TaskAuthorityStore({ scope: task.authority.scope, file: task.authority.file });
  const current = store.read(task.task_id);
  if (!result.authority_binding || JSON.stringify(result.authority_binding) !== JSON.stringify(current.binding)) throw new Error('terminal result file lacks the exact authorized binding');
  const canonical = { state: result.state, summary: result.summary || '', error: result.error == null ? null : result.error, artifacts: Array.isArray(result.artifacts) ? result.artifacts : [], authority_binding: current.binding };
  if (TERMINAL.has(current.state)) {
    if (current.state !== result.state || JSON.stringify(current.result) !== JSON.stringify(canonical)) throw new Error('terminal authority conflicts with result-file evidence');
    task.authority.revision = current.revision;
    return { state: current, idempotent: true };
  }
  const next = store.reconcile(task.task_id, {
    task_id: task.task_id,
    scope: current.scope,
    expected_revision: current.revision,
    binding: current.binding,
    state: result.state,
    result: canonical
  });
  task.authority.revision = next.state.revision;
  return next;
}

// Older servers kept task metadata only in memory. If such a server delivered
// a task and the agent left a valid result file before restart, recover the
// result as legacy evidence. Identity and artifact scope are intentionally
// unknown; never invent an agent, pane, request, or artifact provenance.
function migrateOrphanResult(taskId, projectRoot) {
  const id = String(taskId || '');
  if (!/^[0-9a-f-]{36}$/i.test(id)) return null;
  const resultPath = path.join(ROOT, `${id}.json`);
  let stat;
  try {
    stat = fs.lstatSync(resultPath);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_RESULT_BYTES) return null;
  } catch { return null; }
  let value;
  try { value = JSON.parse(fs.readFileSync(resultPath, 'utf8')); } catch { return null; }
  const task = {
    task_id: id,
    request_id: null,
    agent_id: 'legacy-unknown',
    target_signature: null,
    target: null,
    project_root: null,
    result_path: resultPath,
    created_ms: stat.mtimeMs,
    state: 'unknown',
    accepted: null,
    snapshots: [],
    verification: null,
    legacy_external: true,
    legacy_orphan: true,
    legacy_result_present: true
  };
  if (!value || value.task_id !== id || typeof value.state !== 'string') return null;
  task.snapshots.push({ state: 'unknown', observed_at: new Date().toISOString(), evidence: 'legacy_result_file_found_without_trustworthy_provenance' });
  tasks.set(id, task);
  persist();
  return task;
}

async function createTask({ zellij, agentId, enabledAgents, text, allowInterrupt, allowUnknownReadiness = false, unknownReadinessPolicy = false, submissionMode = 'auto', projectRoot, correlationKey = null, authorization = null, strictIdleStart = false, authorityScope = null, authorityBinding = null }) {
  refreshRegistry();
  const message = String(text || '');
  if (!message.trim()) throw new Error('text is required');
  if (Buffer.byteLength(message, 'utf8') > MAX_INSTRUCTION_BYTES) throw new Error('text is too large (limit 100 KiB)');
  if (correlationKey != null && (typeof correlationKey !== 'string' || correlationKey.trim().length > 200)) throw new Error('correlation_key must be at most 200 characters');
  checkAccess({ project_root: realpathOrAncestor(projectRoot), agent_id: agentId }, projectRoot, enabledAgents, zellij);
  ensureCapacity();
  ensureRoot();
  const project = realpathOrAncestor(projectRoot);
  const payloadHash = crypto.createHash('sha256').update(message).digest('hex');
  if (typeof correlationKey === 'string' && correlationKey.trim()) {
    const prior = [...tasks.values()].find(item => item.correlation_key === correlationKey.trim() && item.project_root === project && item.agent_id === agentId);
    if (prior) {
      if (prior.payload_hash !== payloadHash) throw new Error('correlation_key is already bound to a different task payload');
      if (prior.target_signature && typeof zellij?.listPanes === 'function') {
        const observation = zellij.capturePanesAsync ? await zellij.capturePanesAsync() : null;
        const current = zellij.listPanes(true, observation).find(item => item.agentId === agentId);
        const currentSignature = current ? `tab:${current.tabId}/pane:${current.id}` : null;
        if (currentSignature && currentSignature !== prior.target_signature) throw new Error('correlation_key is bound to a different target');
      }
      return { task_id: prior.task_id, request_id: prior.request_id, agent_id: prior.agent_id, correlation_key: prior.correlation_key, result_path: prior.result_path, state: prior.state, submission_mode: prior.delivery?.submission_mode || submissionMode, submission_semantics: prior.delivery?.submission_semantics || 'unknown', idempotent_replay: true };
    }
  }
  const taskId = crypto.randomUUID();
  const requestId = crypto.randomUUID();
  const submittedAt = serverTimestamp();
  const createdMs = Date.parse(submittedAt);
  const resultPath = path.join(ROOT, `${taskId}.json`);
  const contract = `This is a structured Easy MCP task. Task ID: ${taskId}. The server submission time is ${submittedAt}; this is server-owned transport metadata, not an agent event time. First acknowledge by atomically writing JSON to ${resultPath} with {"result_contract_version":2,"task_id":"${taskId}","state":"acknowledged","summary":"..."}. For every lifecycle timestamp you claim, use the actual current UTC clock from new Date().toISOString(); never guess, backdate, copy the server submission time, or invent a timestamp. You may omit timestamps when the actual event time is unknown; the server will record when it observed the result and will not silently repair a missing or invalid claim. Then execute the user's imperative instructions. While working, replace it with state running. Finish with state completed, failed, or cancelled, a concise untrusted summary, optional error, timestamps only when genuinely known, and an artifacts array containing only project-relative paths. Do not claim supervisor verification; only the supervisor can verify artifacts. The result JSON must be written atomically and must not contain secrets.\n\nEasy MCP reporting guidance:\n${reportingGuidance()}\n\nUser task:\n${message}`;
  if (Buffer.byteLength(contract, 'utf8') > MAX_INSTRUCTION_BYTES) {
    throw new Error('Complete task instruction (including the server contract and reporting guidance) exceeds the 100 KiB terminal transport limit; shorten the task text.');
  }
  const task = {
    task_id: taskId,
    request_id: requestId,
    agent_id: agentId,
    correlation_key: typeof correlationKey === 'string' ? correlationKey.trim().slice(0, 200) : null,
    payload_hash: payloadHash,
    target_signature: null,
    target: null,
    project_root: project,
    result_path: resultPath,
    created_ms: createdMs,
    server_submitted_at: submittedAt,
    state: 'submitted',
    accepted: null,
    snapshots: [{ state: 'submitted', observed_at: new Date().toISOString(), evidence: 'task_prepared_before_transport' }],
    lifecycle_observations: [{ state: 'submitted', observed_at: new Date().toISOString(), event_time: null, event_time_status: 'server_submission', source: 'server_prepared' }],
    timestamp_diagnostics: [],
    timestamp_corrections: [],
    verification: null,
    delivery: { request_id: requestId, state: 'prepared', transport_state: 'not_started', correlation_key: correlationKey || null, prepared_at: new Date().toISOString() },
    authority_pending: authorityScope && authorityBinding ? { scope: authorityScope, binding: authorityBinding } : null
  };
  tasks.set(taskId, task);
  // Persist task identity and authorization scope before terminal side effects.
  persist();
  let delivery;
  try {
    delivery = await zellij.sendMessage(agentId, enabledAgents, contract, { allow_interrupt: allowInterrupt === true, allow_unknown_readiness: allowUnknownReadiness === true, unknown_readiness_policy: unknownReadinessPolicy === true, submission_mode: submissionMode, request_id: requestId, correlation_key: correlationKey, project_root: project, authorization, strict_idle_start: strictIdleStart === true });
    task.request_id = delivery.request_id;
    task.target_signature = delivery.target_signature || (delivery.target ? `tab:${delivery.target.tab_id}/pane:${delivery.target.pane_id}` : null);
    task.target = delivery.target || null;
    task.delivery = { ...delivery, state: delivery.delivery_state || 'submitted', transport_state: delivery.transport_state || 'submitted' };
    task.snapshots.push({ state: 'submitted', observed_at: new Date().toISOString(), evidence: 'paste_and_enter_accepted' });
    persist();
  } catch (error) {
    task.delivery = { ...task.delivery, state: 'unknown', transport_state: 'unknown', error: String(error.message).slice(0, 1000), observed_at: new Date().toISOString() };
    task.snapshots.push({ state: 'submitted', observed_at: new Date().toISOString(), evidence: 'ambiguous_transport_failure' });
    persist();
    throw error;
  }
  return { task_id: taskId, request_id: delivery.request_id, agent_id: agentId, correlation_key: task.correlation_key, result_path: resultPath, server_submitted_at: submittedAt, state: 'submitted', submission_mode: delivery.submission_mode || submissionMode, submission_semantics: delivery.submission_semantics || 'unknown' };
}

function getTask(taskId, projectRoot, enabledAgents = null, zellij = null, options = {}) {
  refreshRegistry();
  prune();
  const task = tasks.get(String(taskId || '')) || migrateOrphanResult(taskId, projectRoot);
  if (!task) throw new Error(`Unknown task_id: ${taskId}`);
  if (task.legacy_orphan) {
    return { task_id: task.task_id, request_id: null, agent_id: 'legacy-unknown', target: null, project_root: null, state: 'unknown', result_available: false, submitted_at: null, evidence: 'legacy_result_present_without_trustworthy_provenance', limitations: ['Original project, agent, pane, request, and artifact scope are unknown; result content is withheld.'], snapshots: task.snapshots.slice(-20), result: null, supervisor_verification: null };
  }
  checkAccess(task, projectRoot, enabledAgents, zellij, options);
  const observed = readObserved(task);
  if (observed.result) {
    if (task.authority?.enabled && TERMINAL.has(observed.result.state)) reconcileAuthorityResult(task, observed.result);
    acceptResult(task, observed.result, observed.evidence);
  }
  const evidence = observed.result ? observed.evidence : (task.accepted ? `last_accepted_snapshot_after_${observed.evidence}` : observed.evidence);
  const reportedState = task.accepted ? task.state : (observed.exists ? 'unknown' : task.state);
  let delivery = task.delivery || null;
  if (delivery && task.request_id && zellij?.getDeliveryStatus) {
    try { delivery = { ...delivery, ...zellij.getDeliveryStatus(task.request_id, enabledAgents) }; } catch (error) { delivery = { ...delivery, state: 'unknown', transport_state: 'unknown', observation_error: error.message }; }
  }
  const availability = { state: task.target_signature ? 'requires_fresh_observation' : 'unknown', observed_at: new Date().toISOString(), reason: 'agent_status_not_embedded_in_task_registry' };
  const readiness = { state: 'unknown', observed_at: new Date().toISOString(), reason: 'call agent_status for current readiness' };
  let agentReports = [];
  try { agentReports = agentEvents.list({ role: 'supervisor' }, { project_root: task.project_root, task_id: task.task_id, include_summary: true }).events; } catch {}
  const limitations = ['Terminal observation and result-file presence cannot prove that the agent understood or executed the instruction; no automatic resend is performed.'];
  if (!delivery) limitations.push('No trustworthy historical delivery record was available after restart; transport state is unknown and no delivery is fabricated or replayed.');
  return { task_id: task.task_id, request_id: task.request_id, agent_id: task.agent_id, correlation_key: task.correlation_key, payload_hash: task.payload_hash, target: task.target, target_signature: task.target_signature, project_root: task.project_root, state: reportedState, result_contract_version: task.accepted?.result_contract_version || RESULT_CONTRACT_VERSION, server_submitted_at: task.server_submitted_at, result_available: Boolean(task.accepted), submitted_at: task.server_submitted_at, evidence, snapshots: task.snapshots.slice(-20), lifecycle_observations: (task.lifecycle_observations || []).slice(-20), timestamp_diagnostics: (task.timestamp_diagnostics || []).slice(-20), timestamp_corrections: (task.timestamp_corrections || []).slice(-20), agent_reports: [...(task.agent_reports || []), ...agentReports].slice(-40), result: task.accepted, supervisor_verification: task.verification, delivery, instruction_consumption: { state: task.accepted ? 'observed_result_file' : 'unknown', observed_at: serverTimestamp(), atime_is_not_acknowledgement: true }, agent_state: task.accepted ? task.state : 'unknown', availability, readiness, limitations };
}

function correctTaskResult(taskId, projectRoot, enabledAgents = null, zellij = null) {
  refreshRegistry();
  const task = tasks.get(String(taskId || ''));
  if (!task) throw new Error(`Unknown task_id: ${taskId}`);
  if (!Array.isArray(enabledAgents) || !enabledAgents.includes(task.agent_id)) throw new Error('Only the enabled original task agent may submit a lifecycle correction');
  checkAccess(task, projectRoot, enabledAgents, zellij, { allowUnavailable: true });
  const observed = readObserved(task);
  if (!observed.result) throw new Error(`Task ${taskId} has no correctable result: ${observed.evidence}`);
  if (task.accepted && observed.result.state !== task.state) throw new Error('Lifecycle correction cannot change an accepted task state');
  const observedAt = observed.result.server_observed_at || serverTimestamp();
  if (task.accepted) {
    task.timestamp_corrections = [...(task.timestamp_corrections || []), { observed_at: observedAt, state: task.state, original: task.accepted.timestamp_observation || null, corrected: observed.result.timestamp_observation || null }].slice(-20);
    task.accepted = observed.result;
    task.lifecycle_observations = [...(task.lifecycle_observations || []), { state: task.state, observed_at: observedAt, event_time: observed.result.timestamp_observation?.event_time || null, event_time_status: observed.result.timestamp_observation?.event_time_status || 'unknown', source: 'agent_result_correction' }].slice(-20);
    persist();
  } else {
    acceptResult(task, observed.result, 'agent_result_correction');
  }
  return getTask(taskId, projectRoot, enabledAgents, zellij, { allowUnavailable: true });
}

function getTaskResult(taskId, projectRoot, enabledAgents = null, zellij = null) {
  const status = getTask(taskId, projectRoot, enabledAgents, zellij);
  if (!status.result) throw new Error(`Task ${taskId} has no valid agent result yet; current state is ${status.state}`);
  if (!TERMINAL.has(status.result.state)) throw new Error(`Task ${taskId} is not terminal; current state is ${status.result.state}`);
  return status;
}

function listTaskStatuses(projectRoot, taskIds = null, agentBindings = null) {
  refreshRegistry();
  prune();
  const root = realpathOrAncestor(projectRoot);
  const selected = Array.isArray(taskIds) ? new Set(taskIds) : null;
  const bindings = Array.isArray(agentBindings) ? agentBindings : null;
  return [...tasks.values()]
    .filter(task => {
      if (task.legacy_orphan || task.project_root !== root) return false;
      if (selected) return selected.has(task.task_id);
      if (!bindings) return true;
      return bindings.some(binding => task.agent_id === binding.agent_id && task.target && task.target.session_id === binding.session_id && task.target.pane_identity === binding.pane_identity);
    })
    .map(task => getTask(task.task_id, root, null, null, { allowUnavailable: true }));
}

function recordAgentReport(taskId, projectRoot, principal, report) {
  refreshRegistry();
  const task = tasks.get(taskId);
  if (!task) throw new Error('Unknown task for agent report');
  if (realpathOrAncestor(projectRoot) !== task.project_root || principal?.project_root !== task.project_root || principal?.agent_id !== task.agent_id) throw new Error('Agent report is outside the task authorization scope');
  const outcome = report.outcome;
  if (!task.authority?.enabled && task.authority_pending) {
    const expected = task.authority_pending.binding;
    if (principal?.terminal_authority !== true || principal.agent_instance_id !== expected.agent_instance_id || principal.session_id !== expected.session_id || principal.session_generation !== expected.session_generation || principal.agent_id !== expected.agent_id) throw new Error('STALE_BINDING: authenticated report does not match the assigned terminal instance and session');
    initializeTaskAuthority(task.task_id, projectRoot, task.authority_pending.scope, { ...expected, principal_id: principal.principal_id });
    task.authority_pending = null;
  }
  if (task.authority?.enabled === true) {
    if (principal?.terminal_authority !== true) throw new Error('Agent terminal reporting is unavailable without the explicit authority grant');
    if (!Number.isSafeInteger(principal.session_generation) || principal.session_generation < 1) throw new Error('Agent terminal reporting requires session_generation');
    const store = new TaskAuthorityStore({ scope: task.authority.scope, file: task.authority.file });
    const binding = { principal_id: principal.principal_id || principal.token_id || 'agent-principal', agent_instance_id: principal.agent_instance_id, session_id: principal.session_id, session_generation: principal.session_generation, agent_id: principal.agent_id };
    const current = store.read(task.task_id);
    if (JSON.stringify(current.binding) !== JSON.stringify(binding)) throw new Error('STALE_BINDING: agent report binding is stale or no longer authorized');
    const terminalPayload = { state: outcome, summary: String(report.summary || '').slice(0, MAX_SUMMARY_BYTES), error: report.error == null ? null : String(report.error).slice(0, MAX_ERROR_BYTES), artifacts: Array.isArray(report.artifacts) ? report.artifacts.slice(0, 50) : [], authority_binding: current.binding };
    const payloadHash = crypto.createHash('sha256').update(JSON.stringify(terminalPayload)).digest('hex');
    const priorReport = (task.agent_reports || []).find(item => item.authority === true && item.payload_hash === payloadHash);
    if (priorReport) return { ...priorReport, duplicate: true };
    const authorityResult = store.reconcile(task.task_id, { task_id: task.task_id, scope: current.scope, expected_revision: current.revision, binding, state: outcome, result: terminalPayload });
    task.authority.revision = authorityResult.state.revision;
    task.state = authorityResult.state.state;
    task.agent_reports = task.agent_reports || [];
    const savedAuthority = { report_id: crypto.randomUUID(), outcome, run_id: report.run_id || null, summary: terminalPayload.summary, error: terminalPayload.error, artifacts: terminalPayload.artifacts, authority_binding: current.binding, payload_hash: payloadHash, agent_instance_id: principal.agent_instance_id, session_id: principal.session_id, session_generation: principal.session_generation, received_at: new Date().toISOString(), authority: true };
    task.agent_reports = [...task.agent_reports, savedAuthority].slice(-20);
    if (TERMINAL.has(outcome)) {
      publishAuthorityResult(task, terminalPayload);
      task.accepted = { result_contract_version: RESULT_CONTRACT_VERSION, task_id: task.task_id, state: outcome, summary: String(report.summary || '').slice(0, MAX_SUMMARY_BYTES), artifacts: Array.isArray(report.artifacts) ? report.artifacts.slice(0, 50) : [], supervisor_verification: null };
    }
    persist();
    return authorityResult.idempotent ? { ...savedAuthority, duplicate: true } : savedAuthority;
  }
  if (task.accepted && TERMINAL.has(task.accepted.state) && task.accepted.state !== outcome) throw new Error('Agent report conflicts with the accepted result-file terminal state');
  const digest = crypto.createHash('sha256').update(JSON.stringify({ outcome, summary: report.summary || '', run_id: report.run_id || null })).digest('hex');
  const existing = (task.agent_reports || []).find(item => item.payload_hash === digest);
  if (existing) return { ...existing, duplicate: true };
  const terminal = (task.agent_reports || []).find(item => ['completed', 'failed', 'cancelled'].includes(item.outcome));
  if (terminal && terminal.outcome !== outcome) throw new Error('Conflicting terminal agent report requires supervisor resolution');
  const saved = { report_id: crypto.randomUUID(), outcome, run_id: report.run_id || null, summary: String(report.summary || '').slice(0, MAX_SUMMARY_BYTES), display_evidence: String(report.display_evidence || '').slice(0, MAX_SUMMARY_BYTES), payload_hash: digest, agent_instance_id: principal.agent_instance_id, session_id: principal.session_id, received_at: new Date().toISOString() };
  task.agent_reports = [...(task.agent_reports || []), saved].slice(-20);
  persist();
  return saved;
}

function initializeTaskAuthority(taskId, projectRoot, scope, principalBinding) {
  refreshRegistry();
  const task = tasks.get(String(taskId || ''));
  if (!task) throw new Error('Unknown task for terminal authority');
  if (realpathOrAncestor(projectRoot) !== task.project_root) throw new Error('Task authority is outside the task project scope');
  const file = path.join(ROOT, 'authority', `${task.task_id}.json`);
  const store = new TaskAuthorityStore({ scope, file });
  const created = store.create({ task_id: task.task_id, binding: principalBinding });
  task.authority = { enabled: true, scope, file, revision: created.state.revision };
  persist();
  return { task_id: task.task_id, enabled: true, revision: created.state.revision, idempotent: created.idempotent };
}

function verifyTask(taskId, projectRoot, enabledAgents, zellij, { outcome, evidence, scope, criteria_revision } = {}) {
  const status = getTask(taskId, projectRoot, enabledAgents, zellij);
  if (!TERMINAL.has(status.state)) throw new Error(`Task ${taskId} cannot be verified before an explicit terminal agent result`);
  if (!['verified', 'rejected'].includes(outcome)) throw new Error('outcome must be verified or rejected');
  if (typeof evidence !== 'string' || !evidence.trim() || evidence.length > 10000) throw new Error('verification evidence is required and limited to 10000 characters');
  if (criteria_revision != null && (!Number.isSafeInteger(criteria_revision) || criteria_revision < 0)) throw new Error('criteria_revision must be a non-negative safe integer');
  const task = tasks.get(taskId);
  task.verification = { task_id: task.task_id, outcome, evidence: evidence.slice(0, 10000), scope: typeof scope === 'string' ? scope.slice(0, 2000) : null, ...(criteria_revision == null ? {} : { criteria_revision }), verified_at: new Date().toISOString(), verifier: 'easy-mcp-supervisor', project_root: task.project_root, target_signature: task.target_signature };
  task.snapshots.push({ state: task.state, observed_at: new Date().toISOString(), evidence: `supervisor_${outcome}` });
  persist();
  return { task_id: task.task_id, verification: task.verification };
}

loadRegistry();
prune();

module.exports = { createTask, getTask, getTaskResult, listTaskStatuses, recordAgentReport, initializeTaskAuthority, correctTaskResult, verifyTask, getStorageDiagnostics: () => storageDiagnostics.slice(), ROOT, REGISTRY_FILE, MAX_TASKS };
