'use strict';

// Read-only legacy task-result observer. This is intentionally separate from
// native agent credentials/events and remains disabled unless the server state
// explicitly enables this reviewed capability.
const crypto = require('crypto');
const path = require('path');
const { storageRoot, ensureDirectory, readJson, updateJson } = require('./persistent-store');
const { listTaskStatuses, MAX_TASKS } = require('./agent-tasks');
const { realpathOrAncestor } = require('./security');

const ROOT = path.join(storageRoot(), 'browser-completion-feed');
const CREDENTIALS_FILE = path.join(ROOT, 'credentials.json');
const EVENTS_FILE = path.join(ROOT, 'events.json');
const MAX_BYTES = 512 * 1024;
const MAX_EVENTS = 500;
const MAX_EMISSIONS = MAX_TASKS;
const MAX_CREDENTIALS = 100;
const MAX_LIMIT = 50;
const TOKEN_BYTES = 32;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const CONNECTION_SCHEMA = 'easy-mcp-browser-connection';

function now() { return new Date().toISOString(); }
function digest(value) { return crypto.createHash('sha256').update(String(value)).digest('hex'); }
function id(prefix) { return `${prefix}-${crypto.randomBytes(12).toString('hex')}`; }
function enabled(state) { return state?.browserCompletionFeedEnabled === true && Boolean(serverId(state)); }
function workspaceId(projectRoot) { return `workspace-${digest(realpathOrAncestor(projectRoot)).slice(0, 32)}`; }
function serverId(state) { return typeof state?.browserServerId === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(state.browserServerId.trim()) ? state.browserServerId.trim() : null; }
function read(file, fallback) { return readJson(file, MAX_BYTES, fallback); }
function bounded(value, max) { return typeof value === 'string' ? value.slice(0, max) : ''; }
function safeScope(scope, projectRoot, state) {
  const root = realpathOrAncestor(projectRoot);
  if (!scope || scope.server_id !== serverId(state) || scope.workspace_id !== workspaceId(root) || scope.project_root !== root) return null;
  if (!Array.isArray(scope.task_ids) || scope.task_ids.length < 1 || scope.task_ids.length > 100 || scope.task_ids.some(x => typeof x !== 'string' || !UUID_RE.test(x))) return null;
  if (scope.agent_ids !== undefined && scope.agent_ids !== null && (!Array.isArray(scope.agent_ids) || scope.agent_ids.length > 100 || scope.agent_ids.some(x => typeof x !== 'string' || !x.trim()))) return null;
  if (scope.task_ids.some((x, i, a) => a.indexOf(x) !== i)) return null;
  const bindings = scope.agent_bindings;
  if (bindings !== undefined && bindings !== null && (!Array.isArray(bindings) || bindings.length > 20 || bindings.some(binding => !binding || typeof binding !== 'object' || typeof binding.agent_id !== 'string' || !binding.agent_id.trim() || binding.agent_id.length > 200 || typeof binding.session_id !== 'string' || !binding.session_id.trim() || binding.session_id.length > 200 || typeof binding.pane_identity !== 'string' || !binding.pane_identity.trim() || binding.pane_identity.length > 512))) return null;
  if (bindings !== undefined && bindings !== null && bindings.length > 0) return null;
  return { server_id: scope.server_id, workspace_id: scope.workspace_id, project_root: root, task_ids: [...scope.task_ids], agent_ids: scope.agent_ids ? [...scope.agent_ids] : null, agent_bindings: bindings ? bindings.map(binding => ({ agent_id: binding.agent_id.trim(), session_id: binding.session_id.trim(), pane_identity: binding.pane_identity.trim() })) : null };
}
function credentialHash(token) { return digest(`browser-observer\0${token}`); }

function loopback(hostname) {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]' || hostname === '::1';
}

function verifiedTunnelOrigin(state) {
  if (typeof state?.publicUrl !== 'string' || !state.publicUrl.trim()) return null;
  try {
    const parsed = new URL(state.publicUrl);
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.search || parsed.hash || (parsed.pathname !== '/' && parsed.pathname !== '')) return null;
    return parsed.origin;
  } catch { return null; }
}

function connectionOrigin({ state, origin = '', originConfirmed = false } = {}) {
  const verified = verifiedTunnelOrigin(state);
  const requested = String(origin || '').trim();
  if (!requested) {
    if (!verified) throw new Error('browser_observer_origin_confirmation_required');
    return verified;
  }
  let parsed;
  try { parsed = new URL(requested); } catch { throw new Error('browser_observer_invalid_origin'); }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) throw new Error('browser_observer_invalid_origin');
  const hasPath = parsed.pathname !== '/' && parsed.pathname !== '';
  if (hasPath && originConfirmed !== true) throw new Error('browser_observer_origin_path_confirmation_required');
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && loopback(parsed.hostname))) throw new Error('browser_observer_origin_unsafe');
  const normalized = parsed.origin;
  if (normalized !== verified && originConfirmed !== true) throw new Error('browser_observer_origin_confirmation_required');
  return normalized;
}

function provisionConnection({ state, projectRoot, scope, origin = '', originConfirmed = false, validateTarget = null }) {
  const connection = connectionOrigin({ state, origin, originConfirmed });
  const provisioned = provision({ state, projectRoot, scope, validateTarget });
  return {
    schema: CONNECTION_SCHEMA,
    version: 1,
    origin: connection,
    server_id: provisioned.server_id,
    workspace_id: provisioned.workspace_id,
    subscription_id: provisioned.subscription_id,
    observer_token: provisioned.observer_token
  };
}

function provision({ state, projectRoot, scope, validateTarget = null }) {
  if (!enabled(state)) throw new Error('browser_completion_feed_unavailable');
  const root = realpathOrAncestor(projectRoot);
  const normalized = safeScope(scope, root, state);
  if (!normalized) throw new Error('browser_observer_scope_mismatch');
  if (normalized.task_ids.length) {
    const available = new Set(listTaskStatuses(root, normalized.task_ids).map(item => item.task_id));
    if (available.size !== normalized.task_ids.length) throw new Error('browser_observer_task_not_found');
  }
  if (normalized.agent_bindings) {
    if (typeof validateTarget !== 'function') throw new Error('browser_observer_target_validation_unavailable');
    for (const binding of normalized.agent_bindings) {
      const current = validateTarget(binding);
      if (!current || current.agent_id !== binding.agent_id || current.session_id !== binding.session_id || current.pane_identity !== binding.pane_identity) throw new Error('browser_observer_target_mismatch');
    }
  }
  const token = crypto.randomBytes(TOKEN_BYTES).toString('base64url');
  const record = { subscription_id: id('subscription'), token_hash: credentialHash(token), scope: normalized, created_at: now(), revoked_at: null };
  ensureDirectory(ROOT);
  updateJson(CREDENTIALS_FILE, MAX_BYTES, [], current => {
    const records = Array.isArray(current) ? current : [];
    const active = records.filter(item => !item.revoked_at);
    if (active.length >= MAX_CREDENTIALS) throw new Error('browser_observer_capacity');
    return [...records, record];
  });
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
  const statuses = listTaskStatuses(projectRoot, scope.task_ids.length ? scope.task_ids : null, scope.agent_bindings);
  let created = [];
  ensureDirectory(ROOT);
  updateJson(EVENTS_FILE, MAX_BYTES, { next_cursor: 1, retained_from_cursor: 1, events: [], emissions: [] }, current => {
    if (!current || typeof current !== 'object' || !Array.isArray(current.events) || !Array.isArray(current.emissions) || !Number.isInteger(current.next_cursor) || current.next_cursor < 1 || !Number.isInteger(current.retained_from_cursor) || current.retained_from_cursor < 1) throw new Error('browser_completion_feed_store_invalid');
    const store = current;
    if (store.events.some(event => !event || typeof event !== 'object' || !Number.isInteger(event.cursor) || event.cursor < 1 || typeof event.task_id !== 'string' || !UUID_RE.test(event.task_id) || !event.subscription_scope || typeof event.subscription_scope !== 'object') || store.emissions.some(item => !item || typeof item !== 'object' || typeof item.task_id !== 'string' || !UUID_RE.test(item.task_id) || !item.identity || typeof item.identity !== 'object')) throw new Error('browser_completion_feed_store_invalid');
    const identity = { server_id: serverId(state), workspace_id: workspaceId(projectRoot), project_root: realpathOrAncestor(projectRoot) };
    const identityKey = JSON.stringify(identity);
    if (store.emissions.some(item => !item.identity)) throw new Error('browser_completion_feed_identity_unknown');
    if (store.emissions.length > MAX_EMISSIONS) throw new Error('browser_completion_feed_capacity');
    const allAuthority = new Map(store.emissions.map(item => [`${JSON.stringify(item.identity)}\0${item.task_id}`, item]));
    const authority = new Map(store.emissions.filter(item => JSON.stringify(item.identity) === identityKey).map(item => [item.task_id, item]));
    const events = [...store.events];
    for (const status of statuses) {
      if (!['completed', 'failed', 'cancelled'].includes(status.state) || !status.result_available || !status.result) continue;
      const terminalRevision = completionRevision(status);
      const verification = status.supervisor_verification?.outcome === 'verified' ? 'verified' : 'unverified';
      const foreign = store.emissions.find(item => item.task_id === status.task_id && item.identity?.project_root === identity.project_root && (item.identity.server_id !== identity.server_id || item.identity.workspace_id !== identity.workspace_id));
      if (foreign) throw new Error('browser_completion_feed_identity_changed');
      const prior = authority.get(status.task_id);
      let kind = null;
      if (!prior) kind = 'completion';
      else if (prior.terminal_revision !== terminalRevision) kind = 'correction';
      else if (prior.verification_status !== verification) kind = 'verification_update';
      if (kind) {
        if (!prior && allAuthority.size >= MAX_EMISSIONS) throw new Error('browser_completion_feed_capacity');
        const event = { event_id: id('completion'), cursor: store.next_cursor++, subscription_scope: identity, task_id: status.task_id, agent_id: bounded(status.agent_id, 200), target_identity: status.target && typeof status.target === 'object' ? { agent_id: bounded(status.agent_id, 200), session_id: bounded(status.target.session_id, 200), pane_identity: bounded(status.target.pane_identity, 512) } : null, outcome: status.state, event_kind: kind, server_observed_at: now(), verification_status: verification, revision: kind === 'verification_update' ? prior.terminal_revision : terminalRevision };
        events.push(event); created.push(event);
        const emission = { task_id: status.task_id, identity, terminal_revision: terminalRevision, verification_status: verification, last_cursor: event.cursor };
        authority.set(status.task_id, emission);
        allAuthority.set(`${identityKey}\0${status.task_id}`, emission);
      }
    }
    const retained = events.slice(-MAX_EVENTS);
    const emissions = [...allAuthority.values()];
    return { next_cursor: store.next_cursor, retained_from_cursor: retained[0]?.cursor || store.next_cursor, events: retained, emissions };
  });
  return created;
}

function listSubscriptions({ state = null, projectRoot = null } = {}) {
  const expected = state && projectRoot ? { server_id: serverId(state), workspace_id: workspaceId(projectRoot), project_root: realpathOrAncestor(projectRoot) } : null;
  return read(CREDENTIALS_FILE, []).filter(item => {
    if (!item || typeof item.subscription_id !== 'string') return false;
    if (!expected) return true;
    return item.scope?.server_id === expected.server_id && item.scope?.workspace_id === expected.workspace_id && item.scope?.project_root === expected.project_root;
  }).map(item => ({ subscription_id: item.subscription_id, scope: item.scope, created_at: item.created_at, revoked_at: item.revoked_at || null, state: item.revoked_at ? 'revoked' : 'active' }));
}

function poll({ state, principal, projectRoot, afterCursor = 0, limit = 50 }) {
  if (!enabled(state)) throw new Error('browser_completion_feed_unavailable');
  if (!principal?.scope) throw new Error('browser_observer_unauthorized');
  const scope = safeScope(principal.scope, projectRoot, state);
  if (!scope) throw new Error('browser_observer_scope_mismatch');
  const cursor = Number(afterCursor);
  const pageLimit = Number(limit);
  if (!Number.isInteger(cursor) || cursor < 0) throw new Error('browser_observer_invalid_cursor');
  if (!Number.isInteger(pageLimit) || pageLimit < 1 || pageLimit > MAX_LIMIT) throw new Error('browser_observer_invalid_limit');
  reconcile(state, projectRoot, scope);
  const store = read(EVENTS_FILE, { next_cursor: 1, retained_from_cursor: 1, events: [], emissions: [] });
  if (!store || !Array.isArray(store.events) || !Array.isArray(store.emissions)) throw new Error('browser_completion_feed_store_invalid');
  const events = store.events.filter(event => event.subscription_scope.server_id === scope.server_id && event.subscription_scope.workspace_id === scope.workspace_id && event.subscription_scope.project_root === scope.project_root && (scope.task_ids.length ? scope.task_ids.includes(event.task_id) : scope.agent_bindings?.some(binding => event.target_identity && event.target_identity.agent_id === binding.agent_id && event.target_identity.session_id === binding.session_id && event.target_identity.pane_identity === binding.pane_identity)) && (!scope.agent_ids || scope.agent_ids.includes(event.agent_id)));
  if (cursor > store.next_cursor - 1) throw new Error('browser_observer_cursor_ahead');
  const replayGap = cursor < store.retained_from_cursor - 1;
  const matching = events.filter(event => event.cursor > cursor);
  const selected = matching.slice(0, pageLimit);
  const nextCursor = matching.length > selected.length ? selected[selected.length - 1].cursor : store.next_cursor - 1;
  const publicEvents = selected.map(event => ({ protocol_version: 1, event_id: event.event_id, cursor: event.cursor, task_id: event.task_id, agent_id: event.agent_id, outcome: event.outcome, event_kind: event.event_kind, server_observed_at: event.server_observed_at, verification_status: event.verification_status, revision: event.revision }));
  return { protocol_version: 1, server_id: scope.server_id, workspace_id: scope.workspace_id, subscription_id: principal.subscription_id, events: publicEvents, next_cursor: nextCursor, replay_gap: replayGap, first_cursor: events[0]?.cursor ?? null, server_time: now(), catalog_revision: 'browser-completion-feed-v1' };
}

module.exports = { provision, provisionConnection, connectionOrigin, verifiedTunnelOrigin, revoke, authenticate, poll, listSubscriptions, workspaceId, ROOT, CREDENTIALS_FILE, EVENTS_FILE };
