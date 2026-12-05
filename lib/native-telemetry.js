'use strict';

const crypto = require('crypto');
const { MAX_RETAINED_BYTES, assertRetentionLimits, resetRetention, retainEvent } = require('./native-telemetry-retention');
const { readJson, writeJson } = require('./persistent-store');
const path = require('path');
const fs = require('fs');

const PROTOCOL_VERSION = 'native-telemetry-v1';
const HEARTBEAT_TTL_MS = 30_000;
const MAX_EVENTS = 200;
const MAX_EVENT_BYTES = 4096;
const MAX_PAIRINGS = 100;
const MAX_SESSIONS = 100;
const MAX_DURABLE_STATE_BYTES = 4 * 1024 * 1024;
const MAX_AUDIT_RECORDS = 512;
const ALLOWED_FIELDS = new Set(['execution', 'settlement', 'readiness', 'draft', 'session_state', 'source']);
const STATES = new Set(['unknown', 'working', 'settled', 'closed', 'ready', 'not_ready']);
const SOURCES = new Set(['codex-hook', 'pig-extension']);
const FAMILIES = new Set(['codex', 'pig']);
const EVENT_TYPES = new Map([
  ['codex', new Set(['codex.SessionStart', 'codex.UserPromptSubmit', 'codex.PreToolUse', 'codex.PostToolUse', 'codex.Stop', 'codex.SessionEnd'])],
  ['pig', new Set(['pig.session_start', 'pig.session_info_changed', 'pig.session_shutdown', 'pig.turn_start', 'pig.turn_end', 'pig.agent_end', 'pig.agent_settled'])]
]);

function iso(clock) { return new Date(clock()).toISOString(); }
function id() { return crypto.randomUUID(); }
function hash(value) { return crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex'); }
function bounded(value, max = 120) { return typeof value === 'string' ? value.slice(0, max) : null; }
function family(value) { return FAMILIES.has(value) ? value : null; }
function canonicalProjectRoot(value) {
  if (typeof value !== 'string' || !value) return null;
  const absolute = path.resolve(value);
  try { return fs.realpathSync(absolute); } catch { return absolute; }
}
function pruneExpired(store, now) {
  for (const [code, pairing] of store.pairings) if (pairing.used || pairing.expiresAt <= now) store.pairings.delete(code);
  for (const [token, session] of store.sessions) if (session.revoked || now - session.lastSeen > store.heartbeatTtlMs * 2) store.sessions.delete(token);
}

function sanitizeFields(input = {}) {
  const fields = {};
  for (const key of ALLOWED_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(input, key)) continue;
    if (key === 'source') {
      if (!SOURCES.has(input.source)) throw new Error('telemetry source is not allowed');
      fields.source = input.source;
    }
    else if (key === 'draft') fields.draft = input.draft === true ? true : input.draft === false ? false : null;
    else if (STATES.has(input[key])) fields[key] = input[key];
  }
  return fields;
}

function sanitizeEvent(input = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('telemetry event must be an object');
  const eventType = bounded(input.event_type, 80);
  if (!eventType) throw new Error('event_type is required');
  const sequence = Number(input.sequence);
  if (!Number.isInteger(sequence) || sequence < 1) throw new Error('sequence must be a positive integer');
  const fields = sanitizeFields(input.fields);
  return {
    event_type: eventType,
    agent_id: bounded(input.agent_id, 80),
    instance_id: bounded(input.instance_id),
    session_id: bounded(input.session_id),
    epoch: input.epoch == null ? null : Number(input.epoch),
    sequence,
    fields,
    idempotency_key: bounded(input.idempotency_key, 200),
    client_event_time: bounded(input.client_event_time, 80)
  };
}

class NativeTelemetryServer {
  constructor({ clock = () => Date.now(), heartbeatTtlMs = HEARTBEAT_TTL_MS, fieldTtlMs = heartbeatTtlMs, maxEvents = MAX_EVENTS, maxRetainedBytes = MAX_RETAINED_BYTES, file = null } = {}) {
    assertRetentionLimits(maxEvents, maxRetainedBytes);
    this.clock = clock;
    this.heartbeatTtlMs = heartbeatTtlMs;
    this.fieldTtlMs = fieldTtlMs;
    this.maxEvents = maxEvents;
    this.maxRetainedBytes = maxRetainedBytes;
    this.pairings = new Map();
    this.sessions = new Map();
    this.file = file ? path.resolve(file) : null;
    this.audit = [];
    this.serverEpoch = 1;
    if (this.file) this._loadDurableState();
  }

  _audit(type, details = {}) {
    this.audit.push({ type, at: iso(this.clock), ...Object.fromEntries(Object.entries(details).filter(([, value]) => value != null)) });
    if (this.audit.length > MAX_AUDIT_RECORDS) this.audit.splice(0, this.audit.length - MAX_AUDIT_RECORDS);
  }

  _durableState() {
    return {
      schema_version: 1,
      server_epoch: this.serverEpoch,
      pairings: [...this.pairings.values()].map(item => ({ ...item })),
      sessions: [...this.sessions.values()].map(item => ({ ...item, events: item.events.slice(-this.maxEvents) })),
      audit: this.audit.slice(-MAX_AUDIT_RECORDS)
    };
  }

  _persist() {
    if (this.file) writeJson(this.file, this._durableState(), MAX_DURABLE_STATE_BYTES);
  }

  _loadDurableState() {
    const stored = readJson(this.file, MAX_DURABLE_STATE_BYTES, null);
    if (stored == null) return;
    if (!stored || stored.schema_version !== 1 || !Number.isSafeInteger(stored.server_epoch) || stored.server_epoch < 1 || !Array.isArray(stored.pairings) || !Array.isArray(stored.sessions) || !Array.isArray(stored.audit)) throw new Error('native telemetry durable state is invalid');
    this.serverEpoch = stored.server_epoch + 1;
    this.audit = stored.audit.slice(-MAX_AUDIT_RECORDS);
    for (const pairing of stored.pairings.slice(-MAX_PAIRINGS)) {
      if (pairing && typeof pairing.pairingCode === 'string' && typeof pairing.pairingId === 'string' && typeof pairing.projectRoot === 'string') this.pairings.set(pairing.pairingCode, { ...pairing, revoked: true, restart_reconciled: true });
    }
    for (const session of stored.sessions.slice(-MAX_SESSIONS)) {
      if (session && typeof session.token === 'string' && typeof session.projectRoot === 'string' && Array.isArray(session.events)) this.sessions.set(session.token, { ...session, revoked: true, restart_reconciled: true });
    }
    this._audit('server_restart_reconciliation', { server_epoch: this.serverEpoch, pairings: this.pairings.size, sessions: this.sessions.size, action: 'explicit_repair_required' });
    this._persist();
  }

  createPairing({ projectRoot, clientFamily, workspaceGeneration = null, scopes = {} } = {}) {
    projectRoot = canonicalProjectRoot(projectRoot);
    if (!projectRoot) throw new Error('projectRoot is required');
    if (!family(clientFamily)) throw new Error('client family is required');
    pruneExpired(this, this.clock());
    if (this.pairings.size >= MAX_PAIRINGS) throw new Error('pairing capacity reached');
    const pairingCode = id();
    const pairingId = id();
    const agentId = scopes.agent_id == null ? null : bounded(scopes.agent_id, 80);
    const bindingTarget = scopes.binding_target && typeof scopes.binding_target === 'object' ? JSON.parse(JSON.stringify(scopes.binding_target)) : null;
    if (agentId && (!bindingTarget || !Number.isInteger(bindingTarget.process_pid) || bindingTarget.process_pid <= 0)) throw new Error('verified binding target is required');
    this.pairings.set(pairingCode, { pairingCode, pairingId, projectRoot, workspaceGeneration, clientFamily: family(clientFamily), scopes: { telemetry: true }, agentId, bindingTarget, expiresAt: this.clock() + 15 * 60 * 1000, used: false, revoked: false });
    this._audit('pairing_created', { pairing_id: pairingId, project_root: projectRoot, workspace_generation: workspaceGeneration, client_family: family(clientFamily) });
    this._persist();
    return { pairing_id: pairingId, pairing_code: pairingCode, role: 'telemetry', project_root: projectRoot, expires_at: new Date(this.clock() + 15 * 60 * 1000).toISOString(), manual_configuration: true };
  }

  register({ pairingCode, projectRoot, workspaceGeneration = null, clientFamily, clientVersion, agentId, clientSessionId, bindingTarget } = {}) {
    pruneExpired(this, this.clock());
    const pairing = this.pairings.get(pairingCode);
    if (!pairing || pairing.used || pairing.expiresAt <= this.clock()) throw new Error('pairing is invalid, expired, or already used');
    projectRoot = canonicalProjectRoot(projectRoot);
    if (pairing.revoked) throw new Error('pairing is revoked');
    if (pairing.workspaceGeneration != null && pairing.workspaceGeneration !== workspaceGeneration) throw new Error('pairing workspace generation is stale');
    if (pairing.projectRoot !== projectRoot) throw new Error('pairing scope does not match project');
    if (pairing.clientFamily !== family(clientFamily)) throw new Error('pairing client family does not match');
    if (pairing.agentId && pairing.agentId !== bounded(agentId, 80)) throw new Error('pairing agent binding does not match');
    if (pairing.agentId && (!bindingTarget || hash(bindingTarget) !== hash(pairing.bindingTarget))) throw new Error('pairing agent binding is stale');
    const sessionId = bounded(clientSessionId, 160);
    if (!sessionId) throw new Error('client session id is required');
    if (this.sessions.size >= MAX_SESSIONS) throw new Error('session capacity reached');
    pairing.used = true;
    const instanceId = id();
    const session = { instanceId, sessionId, epoch: 1, projectRoot, workspaceGeneration, clientFamily: bounded(clientFamily) || pairing.clientFamily, clientVersion: bounded(clientVersion), binding: pairing.agentId ? { state: 'verified', agent_id: pairing.agentId, target: pairing.bindingTarget } : { state: 'unbound', agent_id: null }, lastSeen: this.clock(), nextSequence: 1, cursor: 0, events: [], revoked: false, token: id() };
    this.sessions.set(session.token, session);
    resetRetention(session);
    this._audit('session_registered', { pairing_id: pairing.pairingId, instance_id: instanceId, session_id: sessionId, project_root: projectRoot, workspace_generation: workspaceGeneration });
    this._persist();
    return { token: session.token, instance_id: instanceId, session_id: sessionId, epoch: session.epoch, protocol_version: PROTOCOL_VERSION, role: 'telemetry', project_root: projectRoot, binding: session.binding };
  }

  _session(token, { allowExpired = false } = {}) {
    const session = this.sessions.get(token);
    if (!session || session.revoked) throw new Error('telemetry credential is invalid or revoked');
    if (!allowExpired && this.clock() - session.lastSeen > this.heartbeatTtlMs) throw new Error('telemetry session heartbeat expired');
    return session;
  }

  revokePairing({ pairingCode, pairingId, projectRoot } = {}) {
    const scope = canonicalProjectRoot(projectRoot);
    const byCode = pairingCode ? [...this.pairings.values()].find(item => item.pairingCode === pairingCode) : null;
    const byId = pairingId ? [...this.pairings.values()].find(item => item.pairingId === pairingId) : null;
    const pairing = pairingCode && pairingId ? (byCode && byCode === byId ? byCode : null) : byCode || byId;
    if (!pairing || pairing.projectRoot !== scope) throw new Error('pairing is invalid or outside project scope');
    pairing.revoked = true;
    this._audit('pairing_revoked', { pairing_id: pairing.pairingId, project_root: scope });
    this._persist();
    return { revoked: true, pairing_id: pairing.pairingId };
  }

  invalidateProject(projectRoot) {
    const scope = canonicalProjectRoot(projectRoot);
    let invalidated = 0;
    for (const pairing of this.pairings.values()) if (pairing.projectRoot === scope) { pairing.revoked = true; invalidated++; }
    for (const session of this.sessions.values()) if (session.projectRoot === scope && !session.revoked) { session.revoked = true; invalidated++; }
    if (invalidated) { this._audit('project_invalidated', { project_root: scope, count: invalidated }); this._persist(); }
    return invalidated;
  }

  invalidateAgent(agentId) {
    let invalidated = 0;
    for (const pairing of this.pairings.values()) if (pairing.agentId === agentId) { pairing.revoked = true; invalidated++; }
    for (const session of this.sessions.values()) if (session.binding?.agent_id === agentId && !session.revoked) { session.revoked = true; invalidated++; }
    if (invalidated) { this._audit('agent_invalidated', { agent_id: agentId, count: invalidated }); this._persist(); }
    return invalidated;
  }

  assertProject(token, projectRoot, workspaceGeneration = null) {
    const session = this._session(token, { allowExpired: true });
    if (session.projectRoot !== canonicalProjectRoot(projectRoot) || (workspaceGeneration != null && session.workspaceGeneration !== workspaceGeneration)) throw new Error('telemetry credential project scope mismatch');
    return session;
  }

  assertLiveBinding(token, bindingForAgent) {
    const session = this._session(token);
    if (session.binding?.state !== 'verified') return session;
    let current = null;
    try { current = bindingForAgent?.(session.binding.agent_id); } catch { current = null; }
    if (!current || hash(current) !== hash(session.binding.target)) {
      session.revoked = true;
      throw new Error('telemetry agent binding is stale');
    }
    return session;
  }

  async assertLiveBindingAsync(token, bindingForAgent) {
    const session = this._session(token);
    if (session.binding?.state !== 'verified') return session;
    const expected = hash(session.binding.target);
    let current = null;
    try { current = await bindingForAgent?.(session.binding.agent_id); } catch {}
    const latest = this._session(token);
    if (latest !== session || hash(latest.binding.target) !== expected ||
        !current || hash(current) !== expected) {
      session.revoked = true;
      throw new Error('telemetry agent binding is stale');
    }
    return session;
  }

  heartbeat(token, sequence) {
    const session = this._session(token);
    if (!Number.isInteger(sequence) || sequence < 1 || sequence < session.nextSequence - 1) throw new Error('heartbeat sequence regressed');
    session.lastSeen = this.clock();
    this._persist();
    return { accepted: true, server_received_at: iso(this.clock), instance_id: session.instanceId, session_id: session.sessionId, epoch: session.epoch };
  }

  reconnect(token, previousSessionId, sessionId) {
    const session = this._session(token);
    if (typeof sessionId !== 'string' || !sessionId) throw new Error('session_id is required');
    if (previousSessionId !== session.sessionId) throw new Error('previous session id does not match credential');
    if (sessionId === session.sessionId) throw new Error('session id has not changed');
    session.sessionId = bounded(sessionId);
    session.epoch += 1;
    session.nextSequence = 1;
    session.cursor = 0;
    resetRetention(session);
    session.lastSeen = this.clock();
    this._audit('session_reconnected', { instance_id: session.instanceId, session_id: session.sessionId, epoch: session.epoch, project_root: session.projectRoot, workspace_generation: session.workspaceGeneration });
    this._persist();
    return { instance_id: session.instanceId, session_id: session.sessionId, epoch: session.epoch };
  }

  revoke(token) {
    const session = this.sessions.get(token);
    if (!session) throw new Error('telemetry credential is invalid');
    session.revoked = true;
    this._audit('session_revoked', { instance_id: session.instanceId, project_root: session.projectRoot, workspace_generation: session.workspaceGeneration });
    this._persist();
    return { revoked: true };
  }

  append(token, input) {
    const session = this._session(token);
    const event = sanitizeEvent(input);
    if (input.protocol_version !== PROTOCOL_VERSION) throw new Error('protocol_version is invalid');
    if (!EVENT_TYPES.get(session.clientFamily)?.has(event.event_type)) throw new Error('event type is not allowed for client family');
    if (event.fields.readiness && event.fields.readiness !== 'unknown' && !(session.clientFamily === 'pig' && ['pig.agent_end', 'pig.agent_settled'].includes(event.event_type))) throw new Error('readiness evidence is not valid for this lifecycle event');
    if (Buffer.byteLength(JSON.stringify(event)) > MAX_EVENT_BYTES) throw new Error('telemetry event exceeds capacity');
    if (event.instance_id !== session.instanceId) throw new Error('instance_id does not match credential');
    if (event.session_id !== session.sessionId) throw new Error('session_id does not match credential');
    if (event.epoch !== session.epoch) throw new Error('epoch does not match credential');
    const expectedSource = session.clientFamily === 'codex' ? 'codex-hook' : 'pig-extension';
    if (event.fields.source !== expectedSource) throw new Error('telemetry source does not match client family');
    if (session.binding?.state === 'verified' && event.agent_id !== session.binding.agent_id) throw new Error('agent_id does not match binding');
    const duplicate = event.idempotency_key && session.events.find(item => item.idempotency_key === event.idempotency_key);
    if (duplicate) {
      if (duplicate.payload_hash !== hash(event)) throw new Error('idempotency key conflicts with an existing event');
      return { ...duplicate, duplicate: true };
    }
    if (event.sequence !== session.nextSequence) {
      const prior = session.events.find(item => item.sequence === event.sequence);
      if (prior && prior.payload_hash === hash(event)) return { ...prior, duplicate: true };
      throw new Error('event sequence must increase monotonically');
    }
    const receivedAt = iso(this.clock);
    const freshness = {};
    for (const field of Object.keys(event.fields)) freshness[field] = { source: event.fields.source || 'unknown', event_type: event.event_type, received_at: receivedAt, expires_at: new Date(this.clock() + this.fieldTtlMs).toISOString() };
    const stored = { ...event, event_id: id(), cursor: session.cursor + 1, protocol_version: PROTOCOL_VERSION, instance_id: session.instanceId, session_id: session.sessionId, epoch: session.epoch, received_at: receivedAt, freshness, payload_hash: hash(event) };
    retainEvent(session, stored, this.maxEvents, this.maxRetainedBytes);
    session.cursor = stored.cursor;
    session.nextSequence += 1;
    session.lastSeen = this.clock();
    this._persist();
    return stored;
  }

  replay(token, cursor = 0) {
    const session = this._session(token);
    if (!Number.isSafeInteger(Number(cursor)) || Number(cursor) < 0) throw new Error('cursor must be a non-negative safe integer');
    const safeCursor = Number(cursor);
    if (safeCursor > session.cursor) throw new Error('cursor is ahead of the current telemetry epoch');
    const firstRetained = session.events[0]?.cursor ?? session.cursor + 1;
    return { cursor: session.cursor, replay_gap: safeCursor < firstRetained - 1, events: session.events.filter(item => item.cursor > safeCursor) };
  }

  snapshot(token) {
    const session = this._session(token);
    return this._snapshotSession(session);
  }

  _snapshotSession(session) {
    const now = this.clock();
    const fields = {};
    const latest = new Map();
    for (const event of session.events) for (const [key, value] of Object.entries(event.fields)) latest.set(key, { value, meta: event.freshness[key] });
    for (const [key, item] of latest) {
      const meta = item.meta;
      if (meta && Date.parse(meta.expires_at) > now) fields[key] = { value: item.value, source: meta.source, received_at: meta.received_at, expires_at: meta.expires_at };
    }
    return { instance_id: session.instanceId, session_id: session.sessionId, epoch: session.epoch, binding: session.binding, fields };
  }

  snapshotForAgent(agentId, bindingTarget, projectRoot, workspaceGeneration = null) {
    const scope = canonicalProjectRoot(projectRoot);
    const matches = [];
    for (const session of this.sessions.values()) {
      if (session.revoked || session.projectRoot !== scope || (workspaceGeneration != null && session.workspaceGeneration !== workspaceGeneration) || session.binding?.state !== 'verified' || session.binding.agent_id !== agentId) continue;
      if (this.clock() - session.lastSeen > this.heartbeatTtlMs) continue;
      let current;
      try { current = bindingTarget?.(agentId); } catch { current = null; }
      if (!current || hash(current) !== hash(session.binding.target)) { session.revoked = true; this._audit('binding_invalidated', { instance_id: session.instanceId, project_root: session.projectRoot, workspace_generation: session.workspaceGeneration }); this._persist(); continue; }
      matches.push(this._snapshotSession(session));
    }
    if (matches.length !== 1) return { binding: { state: matches.length > 1 ? 'ambiguous' : 'unbound', agent_id: null }, fields: {} };
    return matches[0];
  }
}

const MockTelemetryServer = NativeTelemetryServer;
module.exports = { PROTOCOL_VERSION, HEARTBEAT_TTL_MS, MAX_PAIRINGS, MAX_SESSIONS, canonicalProjectRoot, sanitizeFields, sanitizeEvent, NativeTelemetryServer, MockTelemetryServer };
