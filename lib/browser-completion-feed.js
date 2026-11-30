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
const MAX_EMISSIONS = 1000;
const MAX_LIMIT = 50;
const TOKEN_BYTES = 32;

function now() { return new Date().toISOString(); }
function digest(value) { return crypto.createHash('sha256').update(String(value)).digest('hex'); }
function id(prefix) { return `${prefix}-${crypto.randomBytes(12).toString('hex')}`; }
function enabled(state) { return state?.browserCompletionFeedEnabled === true && Boolean(serverId(state)); }
function workspaceId(projectRoot) { return `workspace-${digest(realpathOrAncestor(projectRoot)).slice(0, 32)}`; }
function serverId(state) { return typeof state?.browserServerId === 'string' && state.browserServerId.trim() ? state.browserServerId : null; }
function read(file, fallback) { return readJson(file, MAX_BYTES, fallback); }
function bounded(value, max) { return typeof value === 'string' ? value.slice(0, max) : ''; }
function safeScope(scope, projectRoot, state) {
  const root = realpathOrAncestor(projectRoot);
  if (!scope || scope.server_id !== serverId(state) || scope.workspace_id !== workspaceId(root) || scope.project_root !== root) return null;
  if (!Array.isArray(scope.task_ids) || scope.task_ids.length < 1 || scope.task_ids.length > 100 || scope.task_ids.some(x => typeof x !== 'string' || !/^[0-9a-f-]{36}$/i.test(x))) return null;
  if (scope.agent_ids !== undefined && scope.agent_ids !== null && (!Array.isArray(scope.agent_ids) || scope.agent_ids.length > 100 || scope.agent_ids.some(x => typeof x !== 'string' || !x.trim()))) return null;
  if (scope.task_ids.some((x, i, a) => a.indexOf(x) !== i)) return null;
  return { server_id: scope.server_id, workspace_id: scope.workspace_id, project_root: root, task_ids: [...scope.task_ids], agent_ids: scope.agent_ids ? [...scope.agent_ids] : null };
}
function credentialHash(token) { return digest(`browser-observer\0${token}`); }

function provision({ state, projectRoot, scope }) {
  if (!enabled(state)) throw new Error('browser_completion_feed_unavailable');
  const root = realpathOrAncestor(projectRoot);
  const normalized = safeScope(scope, root, state);
  if (!normalized) throw new Error('browser_observer_scope_mismatch');
  const token = crypto.randomBytes(TOKEN_BYTES).toString('base64url');
  const record = { subscription_id: id('subscription'), token_hash: credentialHash(token), scope: normalized, created_at: now(), revoked_at: null };
  ensureDirectory(ROOT);
  updateJson(CREDENTIALS_FILE, MAX_BYTES, [], current => [...(Array.isArray(current) ? current : []), record].slice(-100));
  return { subscription_id: record.subscription_id, observer_token: token, server_id: normalized.server_id, workspace_id: normalized.workspace_id, scope: normalized, protocol_version: 1 };
}

function revoke({ state, subscriptionId }) {
  if (!enabled(state)) throw new Error('browser_completion_feed_unavailable');
  if (typeof subscriptionId !== 'string' || !/^subscription-[0-9a-f]{24}$/.test(subscriptionId)) throw new Error('browser_observer_invalid_subscription');
  let changed = false;
  updateJson(CREDENTIALS_FILE, MAX_BYTES, [], current => (Array.isArray(current) ? current : []).map(item => item.subscription_id === subscriptionId ? (changed = true, { ...item, revoked_at: now() }) : item));
  return { subscription_id: subscriptionId, revoked: changed };
}

function authenticate(token, state) {
  if (!enabled(state) || typeof token !== 'string' || !token) return null;
  const record = read(CREDENTIALS_FILE, []).find(item => item.token_hash === credentialHash(token) && !item.revoked_at);
  return record ? { role: 'browser_observer', subscription_id: record.subscription_id, scope: record.scope } : null;
}

function completionRevision(status) {
  const result = status.result || null;
  return digest(JSON.stringify({ state: status.state, result_contract_version: status.result_contract_version, result_state: result?.state || null, summary: result?.summary || '', error: result?.error || null, artifacts: result?.artifacts || [] }));
}

function reconcile(state, projectRoot, scope) {
  const statuses = listTaskStatuses(projectRoot, scope.task_ids);
  let created = [];
  ensureDirectory(ROOT);
  updateJson(EVENTS_FILE, MAX_BYTES, { next_cursor: 1, events: [] }, current => {
    const store = current && Array.isArray(current.events) && Array.isArray(current.emissions) ? current : { next_cursor: 1, retained_from_cursor: 1, events: [], emissions: [] };
    const authority = new Map(store.emissions.map(item => [item.task_id, item]));
    const events = [...store.events];
    for (const status of statuses) {
      if (!['completed', 'failed', 'cancelled'].includes(status.state) || !status.result_available || !status.result) continue;
      const terminalRevision = completionRevision(status);
      const verification = status.supervisor_verification?.outcome === 'verified' ? 'verified' : 'unverified';
      const prior = authority.get(status.task_id);
      let kind = null;
      if (!prior) kind = 'completion';
      else if (prior.terminal_revision !== terminalRevision) kind = 'correction';
      else if (prior.verification_status !== verification) kind = 'verification_update';
      if (kind) {
        const event = { event_id: id('completion'), cursor: store.next_cursor++, subscription_scope: { server_id: serverId(state), workspace_id: workspaceId(projectRoot), project_root: realpathOrAncestor(projectRoot) }, task_id: status.task_id, agent_id: bounded(status.agent_id, 200), outcome: status.state, event_kind: kind, server_observed_at: now(), verification_status: verification, revision: kind === 'verification_update' ? prior.terminal_revision : terminalRevision };
        events.push(event); created.push(event);
        authority.set(status.task_id, { task_id: status.task_id, terminal_revision: terminalRevision, verification_status: verification, last_cursor: event.cursor });
      }
    }
    const retained = events.slice(-MAX_EVENTS);
    const emissions = [...authority.values()].slice(-MAX_EMISSIONS);
    return { next_cursor: store.next_cursor, retained_from_cursor: retained[0]?.cursor || store.next_cursor, events: retained, emissions };
  });
  return created;
}

function poll({ state, principal, projectRoot, afterCursor = 0, limit = 50 }) {
  if (!enabled(state)) throw new Error('browser_completion_feed_unavailable');
  if (!principal?.scope) throw new Error('browser_observer_unauthorized');
  const scope = safeScope(principal.scope, projectRoot, state);
  if (!scope) throw new Error('browser_observer_scope_mismatch');
  reconcile(state, projectRoot, scope);
  const store = read(EVENTS_FILE, { next_cursor: 1, retained_from_cursor: 1, events: [], emissions: [] });
  const events = store.events.filter(event => event.subscription_scope.server_id === scope.server_id && event.subscription_scope.workspace_id === scope.workspace_id && event.subscription_scope.project_root === scope.project_root && (!scope.task_ids || scope.task_ids.includes(event.task_id)) && (!scope.agent_ids || scope.agent_ids.includes(event.agent_id)));
  if (!Number.isInteger(Number(afterCursor)) || Number(afterCursor) < 0) throw new Error('browser_observer_invalid_cursor');
  const cursor = Number(afterCursor);
  if (cursor > store.next_cursor - 1) throw new Error('browser_observer_cursor_ahead');
  const replayGap = cursor < store.retained_from_cursor - 1;
  const selected = events.filter(event => event.cursor > cursor).slice(0, Math.min(MAX_LIMIT, Math.max(1, Number(limit) || MAX_LIMIT)));
  const publicEvents = selected.map(event => ({ event_id: event.event_id, cursor: event.cursor, task_id: event.task_id, agent_id: event.agent_id, outcome: event.outcome, event_kind: event.event_kind, server_observed_at: event.server_observed_at, verification_status: event.verification_status, revision: event.revision }));
  return { protocol_version: 1, server_id: scope.server_id, workspace_id: scope.workspace_id, subscription_id: principal.subscription_id, events: publicEvents, next_cursor: store.next_cursor - 1, replay_gap: replayGap, first_cursor: events[0]?.cursor ?? null, server_time: now(), catalog_revision: 'browser-completion-feed-v1' };
}

module.exports = { provision, revoke, authenticate, poll, workspaceId, ROOT, CREDENTIALS_FILE, EVENTS_FILE };
