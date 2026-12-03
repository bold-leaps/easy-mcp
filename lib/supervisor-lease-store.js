'use strict';

// Offline Plan 12 single-supervisor pilot. The persisted fence is scoped and
// monotonic; callers must still validate human policy before using it.

const path = require('path');
const { storageRoot, readJson, updateJson } = require('./persistent-store');
const { LedgerError, MAX_STATE_BYTES, validateScope } = require('./supervisor-ledger');

const DEFAULT_FILE = path.join(storageRoot(), 'supervisor-lease.json');
const SCHEMA_VERSION = 1;
const MAX_LEASE_MS = 15 * 60 * 1000;

function clone(value) { return JSON.parse(JSON.stringify(value)); }
function scopeEqual(a, b) { return a?.installation_id === b?.installation_id && a?.workspace_id === b?.workspace_id && a?.supervisor_scope === b?.supervisor_scope; }
function fail(code, message) { throw new LedgerError(code, message); }
function processAlive(pid) {
  try {
    const stat = require('fs').readFileSync(`/proc/${pid}/stat`, 'utf8');
    const close = stat.lastIndexOf(')');
    return stat.slice(close + 2).split(' ')[0] !== 'Z';
  } catch { return false; }
}

class SupervisorLeaseStore {
  constructor({ file = DEFAULT_FILE, scope, now = () => Date.now(), maxBytes = MAX_STATE_BYTES } = {}) {
    validateScope(scope);
    this.file = path.resolve(file);
    this.scope = { ...scope };
    this.now = now;
    this.maxBytes = maxBytes;
  }

  _empty() {
    return { schema_version: SCHEMA_VERSION, revision: 0, scope: { ...this.scope }, fence_generation: 0, owner_id: null, owner_pid: null, expires_at: null };
  }

  _validate(state) {
    if (!state || state.schema_version !== SCHEMA_VERSION || !Number.isSafeInteger(state.revision) || state.revision < 0 || !Number.isSafeInteger(state.fence_generation) || state.fence_generation < 0 || !scopeEqual(state.scope, this.scope)) fail('INVALID_LEASE_STATE', 'lease state is invalid or outside scope');
    if (state.owner_id != null && (typeof state.owner_id !== 'string' || state.owner_id.length === 0 || state.owner_id.length > 240)) fail('INVALID_LEASE_STATE', 'lease owner is invalid');
    if (state.owner_pid != null && (!Number.isSafeInteger(state.owner_pid) || state.owner_pid < 1)) fail('INVALID_LEASE_STATE', 'lease owner pid is invalid');
    if (state.expires_at != null && !Number.isFinite(state.expires_at)) fail('INVALID_LEASE_STATE', 'lease expiry is invalid');
    if (Buffer.byteLength(JSON.stringify(state)) > this.maxBytes) fail('SIZE_LIMIT', 'lease state exceeds the size limit');
    return state;
  }

  read() { return clone(this._validate(readJson(this.file, this.maxBytes, this._empty()))); }

  _mutate(expectedRevision, mutate) {
    let result;
    const state = updateJson(this.file, this.maxBytes, this._empty(), current => {
      const checked = this._validate(current);
      if (checked.revision !== expectedRevision) fail('REVISION_CONFLICT', 'lease revision precondition failed');
      result = mutate(clone(checked));
      this._validate(result.state);
      return result.state;
    });
    return { ...result, state: clone(this._validate(state)) };
  }

  claim({ owner_id, expected_revision, lease_ms = 60 * 1000 } = {}) {
    if (typeof owner_id !== 'string' || owner_id.length === 0 || owner_id.length > 240) fail('INVALID_OWNER', 'owner_id is invalid');
    if (!Number.isSafeInteger(lease_ms) || lease_ms < 1 || lease_ms > MAX_LEASE_MS) fail('INVALID_LEASE', 'lease_ms is invalid');
    return this._mutate(expected_revision, state => {
      const now = this.now();
      const ownerDead = state.owner_id && state.owner_id !== owner_id && Number.isSafeInteger(state.owner_pid) && state.owner_pid !== process.pid && !processAlive(state.owner_pid);
      if (state.owner_id && state.owner_id !== owner_id && state.expires_at > now && !ownerDead) fail('LEASE_BUSY', 'another supervisor lease is active');
      const next = { ...state, revision: state.revision + 1, fence_generation: state.fence_generation + 1, owner_id, owner_pid: process.pid, expires_at: now + lease_ms };
      return { state: next, lease: { owner_id, owner_pid: process.pid, fence_generation: next.fence_generation, expires_at: next.expires_at } };
    });
  }

  renew({ owner_id, fence_generation, expected_revision, lease_ms = 60 * 1000 } = {}) {
    if (!Number.isSafeInteger(fence_generation)) fail('STALE_FENCE', 'fence_generation is required');
    if (!Number.isSafeInteger(lease_ms) || lease_ms < 1 || lease_ms > MAX_LEASE_MS) fail('INVALID_LEASE', 'lease_ms is invalid');
    return this._mutate(expected_revision, state => {
      if (state.owner_id !== owner_id || state.fence_generation !== fence_generation) fail('STALE_FENCE', 'lease fence does not match');
      if (!(state.expires_at > this.now())) fail('LEASE_EXPIRED', 'lease has expired');
      const next = { ...state, revision: state.revision + 1, owner_pid: process.pid, expires_at: this.now() + lease_ms };
      return { state: next, lease: { owner_id, owner_pid: process.pid, fence_generation, expires_at: next.expires_at } };
    });
  }

  release({ owner_id, fence_generation, expected_revision } = {}) {
    return this._mutate(expected_revision, state => {
      if (state.owner_id !== owner_id || state.fence_generation !== fence_generation) fail('STALE_FENCE', 'lease fence does not match');
      const next = { ...state, revision: state.revision + 1, fence_generation: state.fence_generation + 1, owner_id: null, owner_pid: null, expires_at: null };
      return { state: next, released: true };
    });
  }

  assertCurrent({ owner_id, fence_generation } = {}) {
    const state = this.read();
    if (state.owner_id !== owner_id || state.fence_generation !== fence_generation) fail('STALE_FENCE', 'lease fence does not match');
    if (!(state.expires_at > this.now())) fail('LEASE_EXPIRED', 'lease has expired');
    return { owner_id, fence_generation, expires_at: state.expires_at };
  }
}

module.exports = { SupervisorLeaseStore, MAX_LEASE_MS, DEFAULT_FILE };
