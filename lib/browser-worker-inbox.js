'use strict';

const crypto = require('crypto');
const path = require('path');
const { storageRoot, ensureDirectory, readJson, updateJson } = require('./persistent-store');
const { realpathOrAncestor } = require('./security');

const ROOT = path.join(storageRoot(), 'browser-worker-inbox');
const CREDENTIALS_FILE = path.join(ROOT, 'credentials.json');
const INBOX_FILE = path.join(ROOT, 'inbox.json');
const MAX_BYTES = 512 * 1024;
const MAX_PAYLOAD_BYTES = 16 * 1024;
const MAX_ITEMS = 256;
function digest(value) { return crypto.createHash('sha256').update(String(value)).digest('hex'); }
function id(prefix) { return `${prefix}-${crypto.randomBytes(10).toString('hex')}`; }
function now() { return new Date().toISOString(); }
function enabled(state) { return state?.browserWorkerBridgeEnabled === true && typeof state?.browserServerId === 'string' && state.browserServerId.length > 0; }
function scopeOf({ state, projectRoot, workspaceId }) { return { server_id: state.browserServerId, workspace_id: workspaceId, project_root: realpathOrAncestor(projectRoot) }; }
function validScope(scope, expected) { return scope && expected && scope.server_id === expected.server_id && scope.workspace_id === expected.workspace_id && scope.project_root === expected.project_root; }
function tokenHash(token) { return digest(`browser-worker\0${token}`); }
function read(file, fallback) { return readJson(file, MAX_BYTES, fallback); }
function assertPayload(payload) { if (!payload || typeof payload !== 'object' || Array.isArray(payload) || Buffer.byteLength(JSON.stringify(payload), 'utf8') > MAX_PAYLOAD_BYTES) throw new Error('browser_worker_payload_invalid'); }
function assertTarget(target) {
  if (!target || typeof target !== 'object' || Array.isArray(target) || typeof target.binding_id !== 'string' || !target.binding_id || target.binding_id.length > 200 || typeof target.conversation_key !== 'string' || !target.conversation_key || target.conversation_key.length > 400) throw new Error('browser_worker_target_invalid');
  return { binding_id: target.binding_id, conversation_key: target.conversation_key };
}

function provision({ state, projectRoot, workspaceId, workerId }) {
  if (!enabled(state)) throw new Error('browser_worker_bridge_unavailable');
  if (typeof workerId !== 'string' || !workerId || workerId.length > 200) throw new Error('browser_worker_identity_invalid');
  const scope = scopeOf({ state, projectRoot, workspaceId }); const token = crypto.randomBytes(32).toString('base64url');
  ensureDirectory(ROOT);
  updateJson(CREDENTIALS_FILE, MAX_BYTES, [], current => [...(Array.isArray(current) ? current : []), { worker_id: workerId, token_hash: tokenHash(token), scope, created_at: now(), revoked_at: null }]);
  return { protocol_version: 1, worker_id: workerId, scope, worker_token: token };
}
function authenticate(token, state) {
  if (!enabled(state) || typeof token !== 'string' || !token) return null;
  return read(CREDENTIALS_FILE, []).find(item => item && item.token_hash === tokenHash(token) && !item.revoked_at) || null;
}
function publish({ state, projectRoot, workspaceId, assignmentId = id('assignment'), taskId, workerId, target, payload }) {
  if (!enabled(state)) throw new Error('browser_worker_bridge_unavailable');
  if (typeof taskId !== 'string' || !taskId || taskId.length > 200) throw new Error('browser_worker_task_invalid');
  assertPayload(payload); const immutableTarget = assertTarget(target); const scope = scopeOf({ state, projectRoot, workspaceId });
  const item = { assignment_id: assignmentId, task_id: taskId, worker_id: workerId, scope, target: immutableTarget, role_intent: 'worker', revision: 1, state: 'queued', payload: { ...payload }, created_at: now(), updated_at: now(), acknowledgement: null, result: null };
  updateJson(INBOX_FILE, MAX_BYTES, { items: [] }, current => { const items = Array.isArray(current?.items) ? current.items : []; if (items.length >= MAX_ITEMS) throw new Error('browser_worker_inbox_capacity'); if (items.some(existing => existing.assignment_id === assignmentId)) throw new Error('browser_worker_assignment_exists'); return { version: 1, items: [...items, item] }; });
  return { assignment_id: assignmentId, task_id: taskId, worker_id: workerId, scope, target: immutableTarget, role_intent: 'worker', revision: 1, state: 'queued' };
}
function ownItem(principal, item) { return validScope(item.scope, principal.scope) && item.worker_id === principal.worker_id; }
function inbox({ principal }) { if (!principal) throw new Error('browser_worker_unauthorized'); return read(INBOX_FILE, { items: [] }).items.filter(item => ownItem(principal, item)).map(item => ({ protocol_version: 1, kind: 'task_assignment', assignment_id: item.assignment_id, task_id: item.task_id, worker_id: item.worker_id, scope: item.scope, target: item.target, role_intent: item.role_intent, revision: item.revision, state: item.state, payload: item.payload })); }
function update({ principal, assignmentId, revision, kind, outcome = null, summary = null }) {
  if (!principal) throw new Error('browser_worker_unauthorized');
  let response;
  updateJson(INBOX_FILE, MAX_BYTES, { items: [] }, current => {
    const items = Array.isArray(current?.items) ? current.items : []; const item = items.find(candidate => candidate.assignment_id === assignmentId);
    if (!item || !ownItem(principal, item)) throw new Error('browser_worker_assignment_not_found');
    if (revision !== item.revision) throw new Error('browser_worker_revision_conflict');
    if (kind === 'ack') { if (item.state !== 'queued') throw new Error('browser_worker_state_conflict'); item.state = 'acknowledged'; item.acknowledgement = { observed_at: now() }; }
    else { if (!['completed', 'failed', 'cancelled'].includes(outcome) || !['acknowledged', 'running'].includes(item.state)) throw new Error('browser_worker_result_invalid'); item.state = outcome; item.result = { outcome, summary: typeof summary === 'string' ? summary.slice(0, 2000) : '' }; }
    item.revision += 1; item.updated_at = now(); response = { assignment_id: item.assignment_id, target: item.target, state: item.state, revision: item.revision, acknowledgement: item.acknowledgement, result: item.result };
    return { version: 1, items };
  });
  return response;
}

module.exports = { ROOT, CREDENTIALS_FILE, INBOX_FILE, enabled, provision, authenticate, publish, inbox, update };
