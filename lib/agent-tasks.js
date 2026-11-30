'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { resolveInProject, relOf, realpathOrAncestor } = require('./security');

const ROOT = path.join(os.tmpdir(), 'easy-mcp-agent-tasks');
const REGISTRY_FILE = path.join(ROOT, 'registry.json');
const MAX_TASKS = 100;
const MAX_RESULT_BYTES = 100 * 1024;
const MAX_SUMMARY_BYTES = 20 * 1024;
const MAX_ERROR_BYTES = 10 * 1024;
const RETENTION_MS = 24 * 60 * 60 * 1000;
const ORDER = { submitted: 0, acknowledged: 1, running: 2, completed: 3, failed: 3, cancelled: 3 };
const TERMINAL = new Set(['completed', 'failed', 'cancelled']);
const tasks = new Map();

function ensureRoot() {
  fs.mkdirSync(ROOT, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(ROOT, 0o700); } catch {}
}

function atomicJson(file, value) {
  ensureRoot();
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  const fd = fs.openSync(tmp, 'w', 0o600);
  try {
    fs.writeFileSync(fd, JSON.stringify(value, null, 2));
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try { fs.chmodSync(tmp, 0o600); } catch {}
  fs.renameSync(tmp, file);
  try {
    const dirfd = fs.openSync(ROOT, 'r');
    try { fs.fsyncSync(dirfd); } finally { fs.closeSync(dirfd); }
  } catch {}
}

function persist() {
  try { atomicJson(REGISTRY_FILE, [...tasks.values()].map(task => ({ ...task, snapshots: task.snapshots.slice(-20) }))); } catch {}
}

function validIso(value) {
  return typeof value === 'string' && !Number.isNaN(Date.parse(value)) && value.length <= 80;
}

function safeTaskRecord(value) {
  if (!value || typeof value !== 'object' || typeof value.task_id !== 'string' || !/^[0-9a-f-]{36}$/i.test(value.task_id)) return null;
  if (typeof value.agent_id !== 'string' || typeof value.result_path !== 'string' || typeof value.project_root !== 'string') return null;
  if (!Number.isFinite(value.created_ms)) return null;
  const accepted = value.accepted && typeof value.accepted === 'object' && value.accepted.task_id === value.task_id && Object.prototype.hasOwnProperty.call(ORDER, value.accepted.state)
    ? value.accepted
    : null;
  const state = accepted && Object.prototype.hasOwnProperty.call(ORDER, value.state) ? value.state : 'submitted';
  return {
    task_id: value.task_id,
    request_id: typeof value.request_id === 'string' ? value.request_id : null,
    agent_id: value.agent_id,
    target_signature: typeof value.target_signature === 'string' ? value.target_signature : null,
    target: value.target && typeof value.target === 'object' ? value.target : null,
    project_root: realpathOrAncestor(value.project_root),
    result_path: value.result_path,
    created_ms: value.created_ms,
    state,
    accepted,
    snapshots: Array.isArray(value.snapshots) ? value.snapshots.slice(-20) : [],
    verification: value.verification && typeof value.verification === 'object' ? value.verification : null,
    legacy_external: value.legacy_external === true
  };
}

function loadRegistry() {
  try {
    const stat = fs.statSync(REGISTRY_FILE);
    if (!stat.isFile() || stat.size > 512 * 1024) return;
    const parsed = JSON.parse(fs.readFileSync(REGISTRY_FILE, 'utf8'));
    if (!Array.isArray(parsed)) return;
    for (const item of parsed.slice(-MAX_TASKS)) {
      const task = safeTaskRecord(item);
      if (task) tasks.set(task.task_id, task);
    }
  } catch (error) {
    // A torn/corrupt registry must not prevent a fresh server from starting.
    // Keep the evidence private and bounded so recovery is non-destructive.
    try {
      if (fs.existsSync(REGISTRY_FILE)) fs.renameSync(REGISTRY_FILE, `${REGISTRY_FILE}.corrupt-${Date.now()}`);
    } catch {}
  }
}

function removeResult(task) {
  try {
    const root = realpathOrAncestor(ROOT);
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
    const id = tasks.keys().next().value;
    const task = tasks.get(id);
    tasks.delete(id);
    if (task) removeResult(task);
    changed = true;
  }
  if (changed) persist();
}

function resultFile(task) {
  try {
    const root = realpathOrAncestor(ROOT);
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

function validateResult(task, value, { discardArtifacts = false } = {}) {
  if (!value || value.task_id !== task.task_id || typeof value.state !== 'string' || !Object.prototype.hasOwnProperty.call(ORDER, value.state)) return null;
  const timestamps = value.timestamps && typeof value.timestamps === 'object' ? value.timestamps : {};
  for (const [key, timestamp] of Object.entries(timestamps)) {
    if (Object.prototype.hasOwnProperty.call(ORDER, key) && (!validIso(timestamp) || Date.parse(timestamp) > Date.now() + 5 * 60 * 1000)) return null;
  }
  if (!validIso(timestamps[value.state])) return null;
  const orderedTimestamps = Object.entries(timestamps)
    .filter(([key, timestamp]) => Object.prototype.hasOwnProperty.call(ORDER, key) && validIso(timestamp))
    .sort(([a], [b]) => ORDER[a] - ORDER[b]);
  for (let i = 1; i < orderedTimestamps.length; i += 1) {
    if (Date.parse(orderedTimestamps[i - 1][1]) > Date.parse(orderedTimestamps[i][1])) return null;
  }
  const result = {
    task_id: task.task_id,
    state: value.state,
    summary: typeof value.summary === 'string' ? value.summary.slice(0, MAX_SUMMARY_BYTES) : '',
    error: typeof value.error === 'string' ? value.error.slice(0, MAX_ERROR_BYTES) : null,
    timestamps: { [value.state]: timestamps[value.state] },
    artifacts: discardArtifacts ? [] : validateArtifacts(value.artifacts, task.project_root)
  };
  for (const [key, timestamp] of Object.entries(timestamps)) if (validIso(timestamp) && Object.prototype.hasOwnProperty.call(ORDER, key)) result.timestamps[key] = timestamp;
  return result;
}

function acceptResult(task, result, evidence = 'agent_result_file') {
  const currentOrder = ORDER[task.state];
  const nextOrder = ORDER[result.state];
  if (TERMINAL.has(task.state)) return task.accepted;
  if (nextOrder < currentOrder) return task.accepted;
  if (nextOrder === currentOrder && task.accepted) return task.accepted;
  task.state = result.state;
  task.accepted = result;
  task.snapshots.push({ state: result.state, observed_at: new Date().toISOString(), evidence });
  persist();
  return result;
}

function checkAccess(task, projectRoot, enabledAgents, zellij) {
  const currentRoot = realpathOrAncestor(projectRoot);
  if (currentRoot !== task.project_root) throw new Error('Task belongs to a different project root and is not accessible after project switch');
  if (!task.legacy_external && Array.isArray(enabledAgents) && !enabledAgents.includes(task.agent_id)) throw new Error('Task target is no longer enabled');
  if (zellij && typeof zellij.listPanes === 'function' && task.target_signature) {
    const pane = zellij.listPanes(true).find(item => item.agentId === task.agent_id);
    if (!pane) throw new Error('Task target is no longer available');
    if (`tab:${pane.tabId}/pane:${pane.id}` !== task.target_signature) throw new Error('Task target was replaced');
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
    const result = validateResult(task, JSON.parse(fs.readFileSync(file, 'utf8')));
    return { result, evidence: result ? 'agent_result_file' : 'malformed_result_file', exists: true };
  } catch { return { result: null, evidence: 'malformed_result_file', exists: true }; }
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
  const project = realpathOrAncestor(projectRoot);
  const task = {
    task_id: id,
    request_id: null,
    agent_id: 'legacy-unknown',
    target_signature: null,
    target: null,
    project_root: project,
    result_path: resultPath,
    created_ms: stat.mtimeMs,
    state: 'submitted',
    accepted: null,
    snapshots: [],
    verification: null,
    legacy_external: true
  };
  const result = validateResult(task, value, { discardArtifacts: true });
  if (!result) return null;
  result.legacy_scope = 'unverified';
  task.state = result.state;
  task.accepted = result;
  task.snapshots.push({ state: result.state, observed_at: new Date().toISOString(), evidence: 'legacy_result_file_migrated_scope_unverified' });
  tasks.set(id, task);
  persist();
  return task;
}

async function createTask({ zellij, agentId, enabledAgents, text, allowInterrupt, submissionMode = 'auto', projectRoot }) {
  const message = String(text || '');
  if (!message.trim()) throw new Error('text is required');
  if (Buffer.byteLength(message) > 100 * 1024) throw new Error('text is too large (limit 100 KiB)');
  checkAccess({ project_root: realpathOrAncestor(projectRoot), agent_id: agentId }, projectRoot, enabledAgents, zellij);
  prune();
  ensureRoot();
  const taskId = crypto.randomUUID();
  const resultPath = path.join(ROOT, `${taskId}.json`);
  const project = realpathOrAncestor(projectRoot);
  const contract = `This is a structured Easy MCP task. Task ID: ${taskId}. First acknowledge by atomically writing JSON to ${resultPath} with {"task_id":"${taskId}","state":"acknowledged","summary":"...","timestamps":{"acknowledged":"<ISO-8601>"}}. Then execute the user's imperative instructions. While working, replace it with state running. Finish with state completed, failed, or cancelled, a concise untrusted summary, optional error, timestamps, and an artifacts array containing only project-relative paths. Do not claim supervisor verification; only the supervisor can verify artifacts. The result JSON must be written atomically and must not contain secrets.\n\nUser task:\n${message}`;
  const delivery = await zellij.sendMessage(agentId, enabledAgents, contract, { allow_interrupt: allowInterrupt === true, submission_mode: submissionMode });
  const task = {
    task_id: taskId,
    request_id: delivery.request_id,
    agent_id: agentId,
    target_signature: delivery.target_signature || (delivery.target ? `tab:${delivery.target.tab_id}/pane:${delivery.target.pane_id}` : null),
    target: delivery.target || null,
    project_root: project,
    result_path: resultPath,
    created_ms: Date.now(),
    state: 'submitted',
    accepted: null,
    snapshots: [{ state: 'submitted', observed_at: new Date().toISOString(), evidence: 'transport_submitted' }],
    verification: null
  };
  tasks.set(taskId, task);
  persist();
  return { task_id: taskId, request_id: delivery.request_id, agent_id: agentId, result_path: resultPath, state: 'submitted', submission_mode: delivery.submission_mode || submissionMode, submission_semantics: delivery.submission_semantics || 'unknown' };
}

function getTask(taskId, projectRoot, enabledAgents = null, zellij = null) {
  prune();
  const task = tasks.get(String(taskId || '')) || migrateOrphanResult(taskId, projectRoot);
  if (!task) throw new Error(`Unknown task_id: ${taskId}`);
  checkAccess(task, projectRoot, enabledAgents, zellij);
  const observed = readObserved(task);
  if (observed.result) acceptResult(task, observed.result);
  const evidence = observed.result ? observed.evidence : (task.accepted ? `last_accepted_snapshot_after_${observed.evidence}` : observed.evidence);
  const reportedState = task.accepted ? task.state : (observed.exists ? 'unknown' : task.state);
  return { task_id: task.task_id, request_id: task.request_id, agent_id: task.agent_id, target: task.target, project_root: task.project_root, state: reportedState, result_available: Boolean(task.accepted), submitted_at: new Date(task.created_ms).toISOString(), evidence, snapshots: task.snapshots.slice(-20), result: task.accepted, supervisor_verification: task.verification };
}

function getTaskResult(taskId, projectRoot, enabledAgents = null, zellij = null) {
  const status = getTask(taskId, projectRoot, enabledAgents, zellij);
  if (!status.result) throw new Error(`Task ${taskId} has no valid agent result yet; current state is ${status.state}`);
  if (!TERMINAL.has(status.result.state)) throw new Error(`Task ${taskId} is not terminal; current state is ${status.result.state}`);
  return status;
}

function verifyTask(taskId, projectRoot, enabledAgents, zellij, { outcome, evidence, scope } = {}) {
  const status = getTask(taskId, projectRoot, enabledAgents, zellij);
  if (!TERMINAL.has(status.state)) throw new Error(`Task ${taskId} cannot be verified before an explicit terminal agent result`);
  if (!['verified', 'rejected'].includes(outcome)) throw new Error('outcome must be verified or rejected');
  if (typeof evidence !== 'string' || !evidence.trim() || evidence.length > 10000) throw new Error('verification evidence is required and limited to 10000 characters');
  const task = tasks.get(taskId);
  task.verification = { outcome, evidence: evidence.slice(0, 10000), scope: typeof scope === 'string' ? scope.slice(0, 2000) : null, verified_at: new Date().toISOString(), verifier: 'easy-mcp-supervisor', project_root: task.project_root, target_signature: task.target_signature };
  task.snapshots.push({ state: task.state, observed_at: new Date().toISOString(), evidence: `supervisor_${outcome}` });
  persist();
  return { task_id: task.task_id, verification: task.verification };
}

loadRegistry();
prune();

module.exports = { createTask, getTask, getTaskResult, verifyTask, ROOT, REGISTRY_FILE };
