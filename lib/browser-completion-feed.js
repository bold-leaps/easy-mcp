'use strict';

// Read-only legacy task-result observer. This is intentionally separate from
// native agent credentials/events and remains disabled unless the server state
// explicitly enables this reviewed capability.
const crypto = require('crypto');
const path = require('path');
const { storageRoot, ensureDirectory, readJson, updateJson } = require('./persistent-store');
const { listTaskStatuses } = require('./agent-tasks');
const { realpathOrAncestor } = require('./security');

const ROOT = path.join(storageRoot(), 'browser-completion-feed');
const CREDENTIALS_FILE = path.join(ROOT, 'credentials.json');
const EVENTS_FILE = path.join(ROOT, 'events.json');
const MAX_BYTES = 512 * 1024;
const MAX_EVENTS = 500;
const MAX_LIMIT = 50;
const TOKEN_BYTES = 32;

function now() { return new Date().toISOString(); }
function digest(value) { return crypto.createHash('sha256').update(String(value)).digest('hex'); }
function id(prefix) { return `${prefix}-${crypto.randomBytes(12).toString('hex')}`; }
function enabled(state) { return state?.browserCompletionFeedEnabled === true; }
function workspaceId(projectRoot) { return `workspace-${digest(realpathOrAncestor(projectRoot)).slice(0, 32)}`; }
function serverId(state) { return typeof state?.browserServerId === 'string' && state.browserServerId.trim() ? state.browserServerId : null; }
function read(file, fallback) { return readJson(file, MAX_BYTES, fallback); }
function bounded(value, max) { return typeof value === 'string' ? value.slice(0, max) : ''; }
function safeScope(scope, projectRoot, state) {
  const root = realpathOrAncestor(projectRoot);
  if (!scope || scope.server_id !== serverId(state) || scope.workspace_id !== workspaceId(root) || scope.project_root !== root) return null;
  return { server_id: scope.server_id, workspace_id: scope.workspace_id, project_root: root, task_ids: Array.isArray(scope.task_ids) ? [...new Set(scope.task_ids.filter(x => typeof x === 'string'))].slice(0, 100) : null, agent_ids: Array.isArray(scope.agent_ids) ? [...new Set(scope.agent_ids.filter(x => typeof x === 'string'))].slice(0, 100) : null };
}
function credentialHash(token) { return digest(`browser-observer\0${token}`); }

function provision({ state, projectRoot, scope }) {
  if (!enabled(state)) throw new Error('browser_completion_feed_unavailable');
  const root = realpathOrAncestor(projectRoot);
  const normalized = safeScope({ ...scope, server_id: scope?.server_id || serverId(state), workspace_id: scope?.workspace_id || workspaceId(root), project_root: scope?.project_root || root }, root, state);
  if (!normalized) throw new Error('browser_observer_scope_mismatch');
  const token = crypto.randomBytes(TOKEN_BYTES).toString('base64url');
  const record = { subscription_id: id('subscription'), token_hash: credentialHash(token), scope: normalized, created_at: now(), revoked_at: null };
  ensureDirectory(ROOT);
  updateJson(CREDENTIALS_FILE, MAX_BYTES, [], current => [...(Array.isArray(current) ? current : []), record].slice(-100));
  return { subscription_id: record.subscription_id, observer_token: token, server_id: normalized.server_id, workspace_id: normalized.workspace_id, scope: normalized, protocol_version: 1 };
}

function revoke({ state, subscriptionId }) {
  if (!enabled(state)) throw new Error('browser_completion_feed_unavailable');
  let changed = false;
  updateJson(CREDENTIALS_FILE, MAX_BYTES, [], current => (Array.isArray(current) ? current : []).map(item => item.subscription_id === subscriptionId ? (changed = true, { ...item, revoked_at: now() }) : item));
  return { subscription_id: subscriptionId, revoked: changed };
}

function authenticate(token, state) {
  if (!enabled(state) || typeof token !== 'string' || !token) return null;
  const record = read(CREDENTIALS_FILE, []).find(item => item.token_hash === credentialHash(token) && !item.revoked_at);
  return record ? { role: 'browser_observer', subscription_id: record.subscription_id, scope: record.scope } : null;
}

function revision(status) {
  const result = status.result || null;
  return digest(JSON.stringify({ state: status.state, result_contract_version: status.result_contract_version, evidence: status.evidence, lifecycle: status.lifecycle_observations?.at(-1) || null, corrections: status.timestamp_corrections?.length || 0, verification: status.supervisor_verification?.outcome || null, result_state: result?.state || null }));
}

function reconcile(state, projectRoot) {
  const statuses = listTaskStatuses(projectRoot);
  let created = [];
  ensureDirectory(ROOT);
  updateJson(EVENTS_FILE, MAX_BYTES, { next_cursor: 1, events: [] }, current => {
    const store = current && Array.isArray(current.events) ? current : { next_cursor: 1, events: [] };
    const known = new Set(store.events.map(event => `${event.task_id}:${event.revision}`));
    const events = [...store.events];
    for (const status of statuses) {
      if (!['completed', 'failed', 'cancelled'].includes(status.state) || !status.result_available || !status.result) continue;
      const key = `${status.task_id}:${revision(status)}`;
      if (known.has(key)) continue;
      const event = { event_id: id('completion'), cursor: store.next_cursor++, subscription_scope: { server_id: serverId(state), workspace_id: workspaceId(projectRoot), project_root: realpathOrAncestor(projectRoot) }, task_id: status.task_id, agent_id: bounded(status.agent_id, 200), outcome: status.state, server_observed_at: now(), verification_status: status.supervisor_verification?.outcome === 'verified' ? 'verified' : 'unverified', revision: revision(status) };
      events.push(event); known.add(key); created.push(event);
    }
    return { next_cursor: store.next_cursor, events: events.slice(-MAX_EVENTS) };
  });
  return created;
}

function poll({ state, principal, projectRoot, afterCursor = 0, limit = 50 }) {
  if (!enabled(state)) throw new Error('browser_completion_feed_unavailable');
  if (!principal?.scope) throw new Error('browser_observer_unauthorized');
  const scope = safeScope(principal.scope, projectRoot, state);
  if (!scope) throw new Error('browser_observer_scope_mismatch');
  reconcile(state, projectRoot);
  const store = read(EVENTS_FILE, { next_cursor: 1, events: [] });
  const events = store.events.filter(event => event.subscription_scope.server_id === scope.server_id && event.subscription_scope.workspace_id === scope.workspace_id && event.subscription_scope.project_root === scope.project_root && (!scope.task_ids || scope.task_ids.includes(event.task_id)) && (!scope.agent_ids || scope.agent_ids.includes(event.agent_id)));
  const first = events[0]?.cursor ?? null;
  const cursor = Number.isInteger(Number(afterCursor)) && Number(afterCursor) >= 0 ? Number(afterCursor) : 0;
  const replayGap = cursor > 0 && first !== null && cursor < first - 1;
  const selected = events.filter(event => event.cursor > cursor).slice(0, Math.min(MAX_LIMIT, Math.max(1, Number(limit) || MAX_LIMIT)));
  return { protocol_version: 1, server_id: scope.server_id, workspace_id: scope.workspace_id, subscription_id: principal.subscription_id, events: selected, next_cursor: selected.at(-1)?.cursor || cursor, replay_gap: replayGap, first_cursor: first, server_time: now(), catalog_revision: 'browser-completion-feed-v1' };
}

module.exports = { provision, revoke, authenticate, poll, workspaceId, ROOT, CREDENTIALS_FILE, EVENTS_FILE };
