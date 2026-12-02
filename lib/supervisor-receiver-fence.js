'use strict';

// Receiver-side pilot fence. It accepts a reserved intent once, persists the
// acceptance with CAS, and returns the same receipt on an identical retry.
// A different reservation for the same attempt is refused; callers must not
// replay an ambiguous transport automatically.

const crypto = require('crypto');
const path = require('path');
const { storageRoot, readJson, updateJson } = require('./persistent-store');
const { validateScope, LedgerError } = require('./supervisor-ledger');

const ROOT = path.join(storageRoot(), 'supervisor-receiver');
const MAX_BYTES = 128 * 1024;
function clone(value) { return JSON.parse(JSON.stringify(value)); }
function sameScope(a, b) { return a?.installation_id === b?.installation_id && a?.workspace_id === b?.workspace_id && a?.supervisor_scope === b?.supervisor_scope; }
function canonical(value) { if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`; if (value && typeof value === 'object') return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`; return JSON.stringify(value); }
function bounded(value, name) { if (typeof value !== 'string' || value.length === 0 || value.length > 240 || value.includes('\0')) fail('INVALID_RECEIVER_STATE', `${name} is invalid`); return value; }
function reservation(value, attemptId) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('RECEIVER_BINDING', 'reservation is malformed');
  const result = { reservation_id: bounded(value.reservation_id, 'reservation_id'), owner_id: bounded(value.owner_id, 'owner_id'), attempt_id: bounded(value.attempt_id, 'attempt_id'), fence_generation: value.fence_generation };
  if (result.attempt_id !== attemptId || !Number.isSafeInteger(result.fence_generation) || result.fence_generation < 1) fail('RECEIVER_BINDING', 'reservation does not exactly bind the intent');
  return result;
}
function intentFingerprint(intent) { return crypto.createHash('sha256').update(canonical({ scope: intent.scope, work_item_id: intent.work_item_id, attempt_id: intent.attempt_id, idempotency_key: intent.idempotency_key, payload: intent.payload, target_binding: intent.target_binding || null })).digest('hex'); }
function fail(code, message) { throw new LedgerError(code, message); }
function receiptId(reservation) { return `receiver-${crypto.createHash('sha256').update(`${reservation.reservation_id}\0${reservation.attempt_id}\0${reservation.fence_generation}`).digest('hex').slice(0, 32)}`; }

class SupervisorReceiverFence {
  constructor({ scope, file = path.join(ROOT, 'authority.json') } = {}) { this.scope = validateScope(scope); this.file = path.resolve(file); }
  _empty() { return { schema_version: 1, revision: 0, scope: { ...this.scope }, max_fence_generation: 0, accepted: {}, attempts: {} }; }
  _validate(state) {
    if (!state || state.schema_version !== 1 || !sameScope(state.scope, this.scope) || !Number.isSafeInteger(state.revision) || state.revision < 0 || !Number.isSafeInteger(state.max_fence_generation) || state.max_fence_generation < 0 || !state.accepted || typeof state.accepted !== 'object' || Array.isArray(state.accepted) || !state.attempts || typeof state.attempts !== 'object' || Array.isArray(state.attempts)) fail('INVALID_RECEIVER_STATE', 'receiver authority state is invalid');
    for (const [id, record] of Object.entries(state.accepted)) {
      if (!record || id !== record.reservation_id || typeof record.intent_fingerprint !== 'string' || record.intent_fingerprint.length !== 64 || typeof record.attempt_id !== 'string' || typeof record.owner_id !== 'string' || !Number.isSafeInteger(record.fence_generation) || record.fence_generation < 1 || !record.receipt || record.receipt.reservation_id !== id || record.receipt.attempt_id !== record.attempt_id) fail('INVALID_RECEIVER_STATE', 'accepted receiver record is malformed');
    }
    for (const [id, record] of Object.entries(state.attempts)) if (!record || id !== record.attempt_id || typeof record.reservation_id !== 'string' || typeof record.intent_fingerprint !== 'string' || record.intent_fingerprint.length !== 64 || !Number.isSafeInteger(record.fence_generation) || record.fence_generation < 1) fail('INVALID_RECEIVER_STATE', 'attempt receiver record is malformed');
    if (Buffer.byteLength(JSON.stringify(state)) > MAX_BYTES) fail('SIZE_LIMIT', 'receiver authority state exceeds capacity');
    return state;
  }
  read() { return clone(this._validate(readJson(this.file, MAX_BYTES, this._empty()))); }
  accept({ intent, context = {}, now = new Date().toISOString() } = {}) {
    if (!intent || !sameScope(intent.scope, this.scope) || !intent.dispatch_reservation) fail('RECEIVER_SCOPE', 'receiver requires a scoped reserved intent');
    if (!intent || typeof intent !== 'object' || Array.isArray(intent) || typeof intent.work_item_id !== 'string' || typeof intent.attempt_id !== 'string' || typeof intent.idempotency_key !== 'string' || !intent.payload || typeof intent.payload !== 'object' || Array.isArray(intent.payload)) fail('RECEIVER_BINDING', 'intent is malformed');
    const payload = intent.payload;
    const boundReservation = reservation(intent.dispatch_reservation, intent.attempt_id);
    if (intent.target_binding == null || typeof intent.target_binding !== 'object' || Array.isArray(intent.target_binding)) fail('RECEIVER_BINDING', 'intent target binding is missing');
    if (!Number.isSafeInteger(payload?.plan_revision) || !Number.isSafeInteger(payload?.policy_revision) || !Number.isSafeInteger(payload?.inventory_generation) || payload.input_readiness !== 'ready' || payload.target_grant !== true) fail('RECEIVER_NOT_AUTHORIZED', 'receiver requires current plan, policy, inventory, readiness, and grant evidence');
    if (payload.reservation_generation != null && (!Number.isSafeInteger(payload.reservation_generation) || payload.reservation_generation < 0)) fail('RECEIVER_NOT_AUTHORIZED', 'receiver reservation generation is invalid');
    if (context.scope && canonical(context.scope) !== canonical(intent.scope)) fail('RECEIVER_SCOPE', 'receiver context scope is stale');
    if (context.plan_revision != null && context.plan_revision !== payload.plan_revision) fail('RECEIVER_PLAN_STALE', 'receiver plan revision is stale');
    if (context.policy_revision != null && context.policy_revision !== payload.policy_revision) fail('RECEIVER_POLICY_STALE', 'receiver policy revision is stale');
    if (context.inventory_generation != null && context.inventory_generation !== payload.inventory_generation) fail('RECEIVER_INVENTORY_STALE', 'receiver inventory generation is stale');
    if (context.reservation_generation != null && context.reservation_generation !== payload.reservation_generation) fail('RECEIVER_RESERVATION_STALE', 'receiver reservation generation is stale');
    if (context.target_binding && canonical(context.target_binding) !== canonical(intent.target_binding)) fail('RECEIVER_TARGET_REPLACED', 'receiver target identity is stale');
    if (context.input_readiness != null && context.input_readiness !== payload.input_readiness) fail('RECEIVER_NOT_READY', 'receiver readiness is stale');
    if (context.target_grant != null && context.target_grant !== payload.target_grant) fail('RECEIVER_GRANT_STALE', 'receiver grant is stale');
    if (context.owner_id != null && context.owner_id !== boundReservation.owner_id) fail('RECEIVER_LEASE_STALE', 'receiver owner is stale');
    if (context.fence_generation != null && context.fence_generation !== boundReservation.fence_generation) fail('RECEIVER_LEASE_STALE', 'receiver fence is stale');
    const fingerprint = intentFingerprint(intent);
    let result;
    updateJson(this.file, MAX_BYTES, this._empty(), current => {
      const state = this._validate(current);
      if (boundReservation.fence_generation < state.max_fence_generation) fail('STALE_FENCE', 'receiver reservation fence is stale');
      const priorAttempt = state.attempts[intent.attempt_id];
      const prior = state.accepted[boundReservation.reservation_id];
      if (priorAttempt && (priorAttempt.reservation_id !== boundReservation.reservation_id || priorAttempt.intent_fingerprint !== fingerprint)) fail('RECEIVER_REPLAY', 'attempt was already accepted under another reservation or payload');
      if (prior) {
        if (prior.attempt_id !== intent.attempt_id || prior.owner_id !== boundReservation.owner_id || prior.fence_generation !== boundReservation.fence_generation || prior.intent_fingerprint !== fingerprint) fail('RECEIPT_CONFLICT', 'receiver reservation conflicts with prior immutable intent');
        result = { ...clone(prior.receipt), duplicate: true }; return state;
      }
      if (state.revision >= Number.MAX_SAFE_INTEGER) fail('REVISION_OVERFLOW', 'receiver authority revision cannot advance');
      const receipt = { receipt_id: receiptId(boundReservation), reservation_id: boundReservation.reservation_id, attempt_id: boundReservation.attempt_id, owner_id: boundReservation.owner_id, fence_generation: boundReservation.fence_generation, accepted_at: now };
      const next = { ...state, revision: state.revision + 1, max_fence_generation: Math.max(state.max_fence_generation, boundReservation.fence_generation), accepted: { ...state.accepted, [boundReservation.reservation_id]: { reservation_id: boundReservation.reservation_id, attempt_id: boundReservation.attempt_id, owner_id: boundReservation.owner_id, fence_generation: boundReservation.fence_generation, intent_fingerprint: fingerprint, receipt } }, attempts: { ...state.attempts, [intent.attempt_id]: { attempt_id: intent.attempt_id, reservation_id: boundReservation.reservation_id, fence_generation: boundReservation.fence_generation, intent_fingerprint: fingerprint } } };
      this._validate(next); result = clone(receipt); return next;
    });
    return result;
  }
}

module.exports = { SupervisorReceiverFence, ROOT, MAX_BYTES };
