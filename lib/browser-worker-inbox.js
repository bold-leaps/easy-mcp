'use strict';

const crypto = require('crypto');
const path = require('path');
const { storageRoot, ensureDirectory, readJson, updateJson, withLock } = require('./persistent-store');
const { realpathOrAncestor } = require('./security');

const ROOT = path.join(storageRoot(), 'browser-worker-inbox');
const CREDENTIALS_FILE = path.join(ROOT, 'credentials.json');
const INBOX_FILE = path.join(ROOT, 'inbox.json');
const MAX_BYTES = 512 * 1024;
const MAX_PAYLOAD_BYTES = 16 * 1024;
const MAX_ITEMS = 256;
const MAX_WAKEUPS = 128;
const MAX_WAKEUP_SCOPES = 256;
function digest(value) { return crypto.createHash('sha256').update(String(value)).digest('hex'); }
function id(prefix) { return `${prefix}-${crypto.randomBytes(10).toString('hex')}`; }
function now() { return new Date().toISOString(); }
function enabled(state) { return state?.browserWorkerBridgeEnabled === true && typeof state?.browserServerId === 'string' && state.browserServerId.length > 0; }
function scopeOf({ state, projectRoot, workspaceId }) { return { server_id: state.browserServerId, workspace_id: workspaceId, project_root: realpathOrAncestor(projectRoot) }; }
function validScope(scope, expected) { return scope && expected && scope.server_id === expected.server_id && scope.workspace_id === expected.workspace_id && scope.project_root === expected.project_root; }
function tokenHash(token) { return digest(`browser-worker\0${token}`); }
function canonical(value) { if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`; if (value && typeof value === 'object') return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`; return JSON.stringify(value); }
function scopeLockFile(scope) { return path.join(ROOT, `scope-${digest(canonical(scope)).slice(0, 32)}.locktarget`); }
function withScopeLock(scope, fn) { ensureDirectory(ROOT); return withLock(scopeLockFile(scope), fn); }
function resultDigest(item) { return digest(canonical({ version: 2, scope: item.scope, assignment_id: item.assignment_id, task_id: item.task_id, attempt_id: item.attempt_id, worker_id: item.worker_id, target: item.target, result: item.result })); }
function wakeupScopeKey(scope) { return digest(canonical(scope)).slice(0, 40); }
function retainedEvents(current, scope) {
  return (Array.isArray(current?.wakeups) ? current.wakeups : []).filter(event => validScope(event?.scope, scope));
}
function retainedHighWater(current, scope) {
  const retained = retainedEvents(current, scope);
  for (let index = 0; index < retained.length; index += 1) {
    const cursor = retained[index]?.cursor;
    if (!Number.isSafeInteger(cursor) || cursor < 0 || (index > 0 && cursor <= retained[index - 1].cursor)) return { invalid: true, cursor: null };
  }
  return { invalid: false, cursor: retained.reduce((max, event) => Math.max(max, event.cursor), 0) };
}
function resolveHighWater(current, scope) {
  const key = wakeupScopeKey(scope);
  const rawHighWater = current?.wakeup_high_water;
  if (rawHighWater != null && (typeof rawHighWater !== 'object' || Array.isArray(rawHighWater))) return { key, cursor: null, counter_invalid: true };
  const highWater = rawHighWater || {};
  const retained = retainedHighWater(current, scope);
  if (retained.invalid) return { key, cursor: null, counter_invalid: true };
  if (Object.prototype.hasOwnProperty.call(highWater, key)) {
    const stored = highWater[key];
    if (Number.isSafeInteger(stored) && stored >= 0 && stored >= retained.cursor) return { key, cursor: stored, migrated: false };
    return { key, cursor: null, counter_invalid: true };
  }
  if (retained.cursor > 0) return { key, cursor: retained.cursor, migrated: true };
  const knownScope = read(CREDENTIALS_FILE, []).some(item => item && validScope(item.scope, scope)) || (Array.isArray(current?.items) && current.items.some(item => validScope(item?.scope, scope)));
  if (knownScope) return { key, cursor: null, migration_required: true };
  return { key, cursor: 0, migrated: true };
}
function read(file, fallback) { return readJson(file, MAX_BYTES, fallback); }
function assertPayload(payload) { if (!payload || typeof payload !== 'object' || Array.isArray(payload) || Buffer.byteLength(JSON.stringify(payload), 'utf8') > MAX_PAYLOAD_BYTES) throw new Error('browser_worker_payload_invalid'); }
function assertTarget(target) {
  if (!target || typeof target !== 'object' || Array.isArray(target) || typeof target.binding_id !== 'string' || !target.binding_id || target.binding_id.length > 200 || typeof target.conversation_key !== 'string' || !target.conversation_key || target.conversation_key.length > 400) throw new Error('browser_worker_target_invalid');
  return { binding_id: target.binding_id, conversation_key: target.conversation_key };
}
function assertAttempt(attemptId, required = false) { if (typeof attemptId !== 'string' || !attemptId || attemptId.length > 200) { if (required || attemptId != null) throw new Error('browser_worker_attempt_invalid'); return null; } return attemptId; }
function assertCursor(value) {
  const cursor = value == null ? 0 : typeof value === 'number' ? value : typeof value === 'string' && /^(?:0|[1-9][0-9]*)$/.test(value) ? Number(value) : NaN;
  if (!Number.isSafeInteger(cursor) || cursor < 0) throw new Error('browser_worker_cursor_invalid');
  return cursor;
}

function provision({ state, projectRoot, workspaceId, workerId }) { const scope = scopeOf({ state, projectRoot, workspaceId }); return withScopeLock(scope, () => provisionLocked({ state, projectRoot, workspaceId, workerId })); }
function provisionLocked({ state, projectRoot, workspaceId, workerId }) {
  if (!enabled(state)) throw new Error('browser_worker_bridge_unavailable');
  if (typeof workerId !== 'string' || !workerId || workerId.length > 200) throw new Error('browser_worker_identity_invalid');
  const scope = scopeOf({ state, projectRoot, workspaceId }); const token = crypto.randomBytes(32).toString('base64url');
  ensureDirectory(ROOT);
  const key = wakeupScopeKey(scope);
  updateJson(INBOX_FILE, MAX_BYTES, { version: 1, items: [], wakeups: [], wakeup_high_water: {} }, current => {
    const rawHighWater = current?.wakeup_high_water;
    if (rawHighWater != null && (typeof rawHighWater !== 'object' || Array.isArray(rawHighWater))) throw new Error('browser_worker_wakeup_counter_invalid');
    const highWater = rawHighWater || {};
    let cursor = highWater[key];
    if (Object.prototype.hasOwnProperty.call(highWater, key)) {
      if (!Number.isSafeInteger(cursor) || cursor < 0) throw new Error('browser_worker_wakeup_counter_invalid');
      const retained = retainedHighWater(current, scope);
      if (retained.invalid || cursor < retained.cursor) throw new Error('browser_worker_wakeup_counter_invalid');
    } else {
      const retained = retainedHighWater(current, scope);
      if (retained.invalid) throw new Error('browser_worker_wakeup_counter_invalid');
      if (retained.cursor > 0) cursor = retained.cursor;
      else if (read(CREDENTIALS_FILE, []).some(item => item && validScope(item.scope, scope)) || (Array.isArray(current?.items) && current.items.some(item => validScope(item?.scope, scope)))) throw new Error('browser_worker_wakeup_migration_required');
      else cursor = 0;
      if (Object.keys(highWater).length >= MAX_WAKEUP_SCOPES) throw new Error('browser_worker_wakeup_scope_capacity');
    }
    return { version: 1, items: Array.isArray(current?.items) ? current.items : [], wakeups: Array.isArray(current?.wakeups) ? current.wakeups : [], wakeup_high_water: { ...highWater, [key]: cursor } };
  });
  updateJson(CREDENTIALS_FILE, MAX_BYTES, [], current => [...(Array.isArray(current) ? current : []), { worker_id: workerId, token_hash: tokenHash(token), scope, created_at: now(), revoked_at: null }]);
  return { protocol_version: 1, worker_id: workerId, scope, worker_token: token };
}
function authenticate(token, state, { projectRoot = null, workspaceId = null } = {}) {
  if (!enabled(state) || typeof token !== 'string' || !token) return null;
  const expected = projectRoot == null || workspaceId == null ? null : scopeOf({ state, projectRoot, workspaceId });
  return read(CREDENTIALS_FILE, []).find(item => item && item.token_hash === tokenHash(token) && !item.revoked_at && item.scope?.server_id === state.browserServerId && (!expected || validScope(item.scope, expected))) || null;
}
function revoke({ state, projectRoot, workspaceId, workerId }) { const scope = scopeOf({ state, projectRoot, workspaceId }); return withScopeLock(scope, () => revokeLocked({ state, projectRoot, workspaceId, workerId })); }
function revokeLocked({ state, projectRoot, workspaceId, workerId }) {
  if (!enabled(state) || typeof workerId !== 'string' || !workerId) throw new Error('browser_worker_identity_invalid');
  const expected = scopeOf({ state, projectRoot, workspaceId });
  let revoked = false;
  updateJson(CREDENTIALS_FILE, MAX_BYTES, [], current => (Array.isArray(current) ? current : []).map(item => {
    if (item?.worker_id !== workerId || !validScope(item.scope, expected) || item.revoked_at) return item;
    revoked = true; return { ...item, revoked_at: now() };
  }));
  return { worker_id: workerId, revoked };
}
function publish({ state, projectRoot, workspaceId, assignmentId = id('assignment'), taskId, attemptId = null, workerId, target, payload }) { const scope = scopeOf({ state, projectRoot, workspaceId }); return withScopeLock(scope, () => publishLocked({ state, projectRoot, workspaceId, assignmentId, taskId, attemptId, workerId, target, payload })); }
function publishLocked({ state, projectRoot, workspaceId, assignmentId = id('assignment'), taskId, attemptId = null, workerId, target, payload }) {
  if (!enabled(state)) throw new Error('browser_worker_bridge_unavailable');
  if (typeof taskId !== 'string' || !taskId || taskId.length > 200) throw new Error('browser_worker_task_invalid');
  assertPayload(payload); const immutableTarget = assertTarget(target); const scope = scopeOf({ state, projectRoot, workspaceId }); const immutableAttempt = assertAttempt(attemptId, true);
  if (typeof workerId !== 'string' || !/^[A-Za-z0-9._:-]{1,200}$/.test(workerId)) throw new Error('browser_worker_identity_invalid');
  const credential = read(CREDENTIALS_FILE, []).find(item => item?.worker_id === workerId && !item.revoked_at && validScope(item.scope, scope));
  if (!credential) throw new Error('browser_worker_credential_unavailable');
  const item = { assignment_id: assignmentId, task_id: taskId, attempt_id: immutableAttempt, worker_id: workerId, scope, target: immutableTarget, role_intent: 'worker', revision: 1, state: 'queued', payload: { ...payload }, created_at: now(), updated_at: now(), acknowledgement: null, result: null };
  updateJson(INBOX_FILE, MAX_BYTES, { items: [], wakeups: [], wakeup_high_water: {} }, current => { const items = Array.isArray(current?.items) ? current.items : []; if (items.length >= MAX_ITEMS) throw new Error('browser_worker_inbox_capacity'); if (items.some(existing => validScope(existing.scope, scope) && existing.assignment_id === assignmentId)) throw new Error('browser_worker_assignment_exists'); if (items.some(existing => validScope(existing.scope, scope) && existing.task_id === taskId && existing.attempt_id === immutableAttempt)) throw new Error('browser_worker_attempt_exists'); return { version: 1, items: [...items, item], wakeups: Array.isArray(current?.wakeups) ? current.wakeups : [], wakeup_high_water: current?.wakeup_high_water && typeof current.wakeup_high_water === 'object' ? current.wakeup_high_water : {} }; });
  return { assignment_id: assignmentId, task_id: taskId, attempt_id: immutableAttempt, worker_id: workerId, scope, target: immutableTarget, role_intent: 'worker', revision: 1, state: 'queued' };
}
function ownItem(principal, item) { return validScope(item.scope, principal.scope) && item.worker_id === principal.worker_id; }
function publicItem(item) { return { protocol_version: 1, kind: 'task_assignment', assignment_id: item.assignment_id, task_id: item.task_id, attempt_id: item.attempt_id || null, worker_id: item.worker_id, scope: item.scope, target: item.target, role_intent: item.role_intent, revision: item.revision, state: item.state, payload: item.payload, result: item.result, review: item.review || null }; }
function inbox({ principal }) { if (!principal) throw new Error('browser_worker_unauthorized'); return read(INBOX_FILE, { items: [] }).items.filter(item => ownItem(principal, item)).map(publicItem); }
function review({ state, projectRoot, workspaceId, assignmentId, attemptId, target, outcome, evidence }) { const scope = scopeOf({ state, projectRoot, workspaceId }); return withScopeLock(scope, () => reviewLocked({ state, projectRoot, workspaceId, assignmentId, attemptId, target, outcome, evidence })); }
function reviewLocked({ state, projectRoot, workspaceId, assignmentId, attemptId, target, outcome, evidence }) {
  if (!enabled(state)) throw new Error('browser_worker_bridge_unavailable');
  const expected = scopeOf({ state, projectRoot, workspaceId });
  if (!['verified', 'rejected'].includes(outcome) || typeof evidence !== 'string' || !evidence.trim() || evidence.length > 10000) throw new Error('browser_worker_review_invalid');
  assertAttempt(attemptId, true); const immutableTarget = assertTarget(target); let result;
  updateJson(INBOX_FILE, MAX_BYTES, { items: [], wakeups: [] }, current => {
    const items = Array.isArray(current?.items) ? current.items : []; const item = items.find(candidate => validScope(candidate.scope, expected) && candidate.assignment_id === assignmentId);
    if (!item || !validScope(item.scope, expected) || item.attempt_id !== attemptId || JSON.stringify(item.target) !== JSON.stringify(immutableTarget)) throw new Error('browser_worker_assignment_not_found');
    if (!['completed', 'failed', 'cancelled'].includes(item.state) || !item.result) throw new Error('browser_worker_review_state_invalid');
    if (item.review) {
      if (item.review.result_digest !== resultDigest(item)) throw new Error('browser_worker_review_legacy_or_invalid');
      throw new Error('browser_worker_review_state_invalid');
    }
    item.review = { outcome, evidence: evidence.trim(), result_digest: resultDigest(item), observed_at: now() };
    item.updated_at = now(); result = { assignment_id: item.assignment_id, task_id: item.task_id, attempt_id: item.attempt_id, target: item.target, state: item.state, result: item.result, review: item.review };
    return { version: 1, items, wakeups: Array.isArray(current?.wakeups) ? current.wakeups : [], wakeup_high_water: current?.wakeup_high_water && typeof current.wakeup_high_water === 'object' ? current.wakeup_high_water : {} };
  });
  return result;
}
function continueAssignment(args) { const scope = scopeOf(args); return withScopeLock(scope, () => continueAssignmentLocked(args)); }
function continueAssignmentLocked({ state, projectRoot, workspaceId, parentAssignmentId, parentAttemptId, parentTarget, assignmentId = id('assignment'), taskId, attemptId, workerId, target, payload }) {
  const expected = scopeOf({ state, projectRoot, workspaceId }); const current = read(INBOX_FILE, { items: [], wakeups: [] }); const parent = (Array.isArray(current.items) ? current.items : []).find(item => validScope(item.scope, expected) && item.assignment_id === parentAssignmentId);
  if (!parent || !validScope(parent.scope, expected) || parent.attempt_id !== parentAttemptId || JSON.stringify(parent.target) !== JSON.stringify(assertTarget(parentTarget)) || parent.review?.outcome !== 'verified') throw new Error('browser_worker_continuation_not_authorized');
  if (parent.review.result_digest !== resultDigest(parent)) throw new Error('browser_worker_review_legacy_or_invalid');
  if ((workerId && workerId !== parent.worker_id) || (target && JSON.stringify(assertTarget(target)) !== JSON.stringify(parent.target))) throw new Error('browser_worker_continuation_target_conflict');
  if (parent.continuation) throw new Error('browser_worker_continuation_exists');
  if (typeof taskId !== 'string' || !taskId || taskId.length > 200) throw new Error('browser_worker_task_invalid');
  const immutableAttempt = assertAttempt(attemptId, true); assertPayload(payload); const immutableTarget = assertTarget(parent.target);
  const credential = read(CREDENTIALS_FILE, []).find(item => item?.worker_id === parent.worker_id && !item.revoked_at && validScope(item.scope, expected));
  if (!credential) throw new Error('browser_worker_credential_unavailable');
  const child = { assignment_id: assignmentId, task_id: taskId, attempt_id: immutableAttempt, worker_id: parent.worker_id, scope: expected, target: immutableTarget, role_intent: 'worker', revision: 1, state: 'queued', payload: { ...payload }, created_at: now(), updated_at: now(), acknowledgement: null, result: null };
  updateJson(INBOX_FILE, MAX_BYTES, { items: [], wakeups: [] }, stateValue => {
    const items = Array.isArray(stateValue?.items) ? stateValue.items : []; const currentParent = items.find(item => validScope(item.scope, expected) && item.assignment_id === parentAssignmentId);
    if (!currentParent || currentParent.continuation) throw new Error('browser_worker_continuation_exists');
    if (items.length >= MAX_ITEMS) throw new Error('browser_worker_inbox_capacity');
    if (items.some(item => validScope(item.scope, expected) && item.assignment_id === assignmentId) || items.some(item => validScope(item.scope, expected) && item.task_id === taskId && item.attempt_id === immutableAttempt)) throw new Error('browser_worker_attempt_exists');
    currentParent.continuation = { assignment_id: assignmentId, task_id: taskId, attempt_id: immutableAttempt, target: immutableTarget, created_at: child.created_at };
    currentParent.updated_at = now();
    return { version: 1, items: [...items, child], wakeups: Array.isArray(stateValue?.wakeups) ? stateValue.wakeups : [], wakeup_high_water: stateValue?.wakeup_high_water && typeof stateValue.wakeup_high_water === 'object' ? stateValue.wakeup_high_water : {} };
  });
  return { assignment_id: child.assignment_id, task_id: child.task_id, attempt_id: child.attempt_id, worker_id: child.worker_id, scope: child.scope, target: child.target, role_intent: child.role_intent, revision: child.revision, state: child.state };
}
function update(args) { const { state = null, projectRoot = null, workspaceId = null } = args; if (state && projectRoot != null && workspaceId != null) return withScopeLock(scopeOf({ state, projectRoot, workspaceId }), () => updateLocked(args)); return updateLocked(args); }
function updateLocked({ principal, state = null, projectRoot = null, workspaceId = null, token = null, assignmentId, revision, kind, attemptId, target, outcome = null, summary = null, result = null }) {
  if (!principal) throw new Error('browser_worker_unauthorized');
  if (!state || projectRoot == null || workspaceId == null || typeof token !== 'string' || !token) throw new Error('browser_worker_fresh_auth_required');
  const expectedScope = state && projectRoot != null && workspaceId != null ? scopeOf({ state, projectRoot, workspaceId }) : principal.scope;
  let response;
  updateJson(INBOX_FILE, MAX_BYTES, { items: [], wakeups: [] }, current => {
    const freshPrincipal = authenticate(token, state, { projectRoot, workspaceId });
    if (!freshPrincipal) throw new Error('browser_worker_unauthorized');
    const priorWakeups = Array.isArray(current?.wakeups) ? current.wakeups : [];
    const highWater = resolveHighWater(current, expectedScope);
    if (highWater.migration_required) throw new Error('browser_worker_wakeup_migration_required');
    if (highWater.counter_invalid) throw new Error('browser_worker_wakeup_counter_invalid');
    const items = Array.isArray(current?.items) ? current.items : []; const item = items.find(candidate => validScope(candidate.scope, expectedScope) && candidate.assignment_id === assignmentId);
    if (!item || !validScope(item.scope, expectedScope) || !ownItem(freshPrincipal, item)) throw new Error('browser_worker_assignment_not_found');
    if (revision !== item.revision) throw new Error('browser_worker_revision_conflict');
    if (assertAttempt(attemptId, true) !== item.attempt_id || JSON.stringify(assertTarget(target)) !== JSON.stringify(item.target)) throw new Error('browser_worker_binding_conflict');
    if (kind === 'ack') { if (item.state !== 'queued') throw new Error('browser_worker_state_conflict'); item.state = 'acknowledged'; item.acknowledgement = { observed_at: now() }; }
    else if (kind === 'result') {
      if (!['completed', 'failed', 'cancelled'].includes(outcome) || !['acknowledged', 'running'].includes(item.state)) throw new Error('browser_worker_result_invalid');
      assertPayload(result == null ? {} : result); item.state = outcome; item.result = { outcome, summary: typeof summary === 'string' ? summary.slice(0, 2000) : '', payload: result == null ? null : { ...result }, observed_at: now() };
    } else throw new Error('browser_worker_update_kind_invalid');
    item.revision += 1; item.updated_at = now();
    response = { assignment_id: item.assignment_id, task_id: item.task_id, attempt_id: item.attempt_id || null, target: item.target, state: item.state, revision: item.revision, acknowledgement: item.acknowledgement, result: item.result };
    if (kind === 'result') {
      if (highWater.cursor >= Number.MAX_SAFE_INTEGER) throw new Error('browser_worker_wakeup_cursor_exhausted');
      const nextCursor = highWater.cursor + 1;
      response.wakeup = { protocol_version: 1, kind: 'supervisor_wakeup', event_id: id('wakeup'), cursor: nextCursor, revision: item.revision, scope: item.scope, role_intent: 'supervisor', assignment_id: item.assignment_id, task_id: item.task_id, attempt_id: item.attempt_id, target: item.target, payload: { outcome: item.result.outcome, result_ref: { task_id: item.task_id, attempt_id: item.attempt_id, assignment_id: item.assignment_id }, result_digest: resultDigest(item) }, observed_at: item.result.observed_at };
      response._wakeups = [...priorWakeups, response.wakeup].slice(-MAX_WAKEUPS);
    }
    return { version: 1, items, wakeups: response._wakeups || priorWakeups, wakeup_high_water: { ...(current?.wakeup_high_water && typeof current.wakeup_high_water === 'object' ? current.wakeup_high_water : {}), [highWater.key]: kind === 'result' ? response.wakeup.cursor : highWater.cursor } };
  });
  if (response?._wakeups) delete response._wakeups;
  return response;
}

function wakeups({ state, projectRoot, workspaceId, afterCursor = 0, limit = 50 }) {
  if (!enabled(state)) throw new Error('browser_worker_bridge_unavailable');
  const cursor = assertCursor(afterCursor); const boundedLimit = Math.min(100, Math.max(1, Number(limit) || 50)); const expected = scopeOf({ state, projectRoot, workspaceId }); const current = read(INBOX_FILE, { items: [], wakeups: [] }); const highWater = resolveHighWater(current, expected);
  if (highWater.migration_required || highWater.counter_invalid) return { protocol_version: 1, server_id: expected.server_id, workspace_id: expected.workspace_id, first_cursor: null, next_cursor: null, latest_cursor: null, replay_gap: true, migration_required: highWater.migration_required === true, counter_invalid: highWater.counter_invalid === true, cursor_ahead: false, events: [] };
  const retained = (Array.isArray(current.wakeups) ? current.wakeups : []).filter(event => event?.scope && validScope(event.scope, expected));
  const firstCursor = retained.length ? retained[0].cursor : null; const latestCursor = highWater.cursor;
  const replayGap = cursor < latestCursor && (firstCursor === null || cursor < firstCursor - 1);
  const events = retained.filter(event => event.cursor > cursor).slice(0, boundedLimit);
  return { protocol_version: 1, server_id: expected.server_id, workspace_id: expected.workspace_id, first_cursor: firstCursor, next_cursor: events.length ? events[events.length - 1].cursor : latestCursor, latest_cursor: latestCursor, replay_gap: replayGap, migration_required: false, cursor_ahead: cursor > latestCursor, events };
}

module.exports = { ROOT, CREDENTIALS_FILE, INBOX_FILE, MAX_WAKEUPS, enabled, provision, authenticate, revoke, publish, inbox, review, continueAssignment, update, wakeups };
