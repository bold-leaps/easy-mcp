'use strict';

const path = require('path');
const { storageRoot, readJson, updateJson } = require('./persistent-store');
const { LedgerError, MAX_STATE_BYTES, validateScope } = require('./supervisor-ledger');

const SCHEMA_VERSION = 1;
const MAX_RECORDS = 256;
const MAX_CURSOR = 240;
const DEFAULT_FILE = path.join(storageRoot(), 'supervisor-cycle.json');

function clone(value) { return JSON.parse(JSON.stringify(value)); }
function fail(code, message) { throw new LedgerError(code, message); }
function scopeEqual(a, b) { return a?.installation_id === b?.installation_id && a?.workspace_id === b?.workspace_id && a?.supervisor_scope === b?.supervisor_scope; }
function bounded(value, name) {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_CURSOR || value.includes('\u0000')) fail('INVALID_CYCLE_RECORD', `${name} is invalid`);
  return value;
}

class SupervisorCycleStore {
  constructor({ scope, file = DEFAULT_FILE, maxBytes = MAX_STATE_BYTES, maxRecords = MAX_RECORDS } = {}) {
    this.scope = validateScope(scope); this.file = path.resolve(file); this.maxBytes = maxBytes; this.maxRecords = maxRecords;
  }
  _empty() { return { schema_version: SCHEMA_VERSION, revision: 0, scope: { ...this.scope }, cursor: null, decisions: [], receipts: [], retry_budget: 2, retry_counts: {} }; }
  _validate(state) {
    if (!state || state.schema_version !== SCHEMA_VERSION || !Number.isSafeInteger(state.revision) || state.revision < 0 || !scopeEqual(state.scope, this.scope)) fail('INVALID_CYCLE_STATE', 'cycle state is invalid or outside scope');
    if (state.cursor != null) bounded(state.cursor, 'cursor');
    if (!Array.isArray(state.decisions) || !Array.isArray(state.receipts) || state.decisions.length > this.maxRecords || state.receipts.length > this.maxRecords) fail('INVALID_CYCLE_STATE', 'cycle records are invalid');
    if (!Number.isSafeInteger(state.retry_budget) || state.retry_budget < 0 || state.retry_budget > 16 || !state.retry_counts || typeof state.retry_counts !== 'object') fail('INVALID_CYCLE_STATE', 'retry budget is invalid');
    if (Buffer.byteLength(JSON.stringify(state)) > this.maxBytes) fail('SIZE_LIMIT', 'cycle state exceeds the size limit');
    return state;
  }
  read() { return clone(this._validate(readJson(this.file, this.maxBytes, this._empty()))); }
  _mutate(mutator) {
    let output;
    const state = updateJson(this.file, this.maxBytes, this._empty(), current => {
      const checked = this._validate(current); output = mutator(clone(checked)); output.revision = checked.revision + 1; return this._validate(output);
    });
    return clone(this._validate(state));
  }
  advanceCursor(cursor) {
    if (cursor == null) return this.read();
    bounded(cursor, 'cursor');
    return this._mutate(state => { state.cursor = cursor; return state; });
  }
  recordDecision(decision) {
    if (!decision || typeof decision !== 'object' || Array.isArray(decision)) fail('INVALID_CYCLE_RECORD', 'decision is required');
    const value = clone(decision); if (value.work_item_id != null) bounded(value.work_item_id, 'decision.work_item_id'); if (value.attempt_id != null) bounded(value.attempt_id, 'decision.attempt_id');
    return this._mutate(state => { state.decisions.push({ ...value, recorded_at: Date.now() }); state.decisions = state.decisions.slice(-this.maxRecords); return state; });
  }
  recordReceipt(receipt) {
    if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt)) fail('INVALID_CYCLE_RECORD', 'receipt is required');
    const value = clone(receipt); if (value.receipt_id == null && value.event_id == null) fail('INVALID_CYCLE_RECORD', 'receipt identity is required');
    return this._mutate(state => { state.receipts.push({ ...value, recorded_at: Date.now() }); state.receipts = state.receipts.slice(-this.maxRecords); return state; });
  }
  noteRetry(key) {
    bounded(key, 'retry key');
    let allowed = false;
    const state = this._mutate(current => { const count = current.retry_counts[key] || 0; allowed = count < current.retry_budget; if (allowed) current.retry_counts[key] = count + 1; return current; });
    return { allowed, count: state.retry_counts[key] || 0, budget: state.retry_budget, state };
  }
}

module.exports = { SupervisorCycleStore, DEFAULT_FILE };
