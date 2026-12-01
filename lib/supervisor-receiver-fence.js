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
function intentFingerprint(intent) { return crypto.createHash('sha256').update(canonical({ scope: intent.scope, work_item_id: intent.work_item_id, attempt_id: intent.attempt_id, idempotency_key: intent.idempotency_key, payload: intent.payload, target_binding: intent.target_binding || null, dispatch_reservation: intent.dispatch_reservation })).digest('hex'); }
function fail(code, message) { throw new LedgerError(code, message); }
function receiptId(reservation) { return `receiver-${crypto.createHash('sha256').update(`${reservation.reservation_id}\0${reservation.attempt_id}\0${reservation.fence_generation}`).digest('hex').slice(0, 32)}`; }

class SupervisorReceiverFence {
  constructor({ scope, file = path.join(ROOT, 'authority.json') } = {}) { this.scope = validateScope(scope); this.file = path.resolve(file); }
  _empty() { return { schema_version: 1, revision: 0, scope: { ...this.scope }, max_fence_generation: 0, accepted: {}, attempts: {} }; }
  _validate(state) {
    if (!state || state.schema_version !== 1 || !sameScope(state.scope, this.scope) || !Number.isSafeInteger(state.revision) || state.revision < 0 || !Number.isSafeInteger(state.max_fence_generation) || state.max_fence_generation < 0 || !state.accepted || typeof state.accepted !== 'object' || !state.attempts || typeof state.attempts !== 'object') fail('INVALID_RECEIVER_STATE', 'receiver authority state is invalid');
    if (Buffer.byteLength(JSON.stringify(state)) > MAX_BYTES) fail('SIZE_LIMIT', 'receiver authority state exceeds capacity');
    return state;
  }
  read() { return clone(this._validate(readJson(this.file, MAX_BYTES, this._empty()))); }
  accept({ intent, context = {}, now = new Date().toISOString() } = {}) {
    if (!intent || !sameScope(intent.scope, this.scope) || !intent.dispatch_reservation) fail('RECEIVER_SCOPE', 'receiver requires a scoped reserved intent');
    const payload = intent.payload;
    if (!Number.isSafeInteger(payload?.plan_revision) || !Number.isSafeInteger(payload?.policy_revision) || !Number.isSafeInteger(payload?.inventory_generation) || payload.input_readiness !== 'ready' || payload.target_grant !== true) fail('RECEIVER_NOT_AUTHORIZED', 'receiver requires current plan, policy, inventory, readiness, and grant evidence');
    if (context.scope && canonical(context.scope) !== canonical(intent.scope)) fail('RECEIVER_SCOPE', 'receiver context scope is stale');
    if (context.plan_revision != null && context.plan_revision !== payload.plan_revision) fail('RECEIVER_PLAN_STALE', 'receiver plan revision is stale');
    if (context.policy_revision != null && context.policy_revision !== payload.policy_revision) fail('RECEIVER_POLICY_STALE', 'receiver policy revision is stale');
    if (context.inventory_generation != null && context.inventory_generation !== payload.inventory_generation) fail('RECEIVER_INVENTORY_STALE', 'receiver inventory generation is stale');
    if (context.target_binding && canonical(context.target_binding) !== canonical(intent.target_binding)) fail('RECEIVER_TARGET_REPLACED', 'receiver target identity is stale');
    if (context.input_readiness != null && context.input_readiness !== payload.input_readiness) fail('RECEIVER_NOT_READY', 'receiver readiness is stale');
    if (context.target_grant != null && context.target_grant !== payload.target_grant) fail('RECEIVER_GRANT_STALE', 'receiver grant is stale');
    const reservation = intent.dispatch_reservation;
    const fingerprint = intentFingerprint(intent);
    let result;
    updateJson(this.file, MAX_BYTES, this._empty(), current => {
      const state = this._validate(current);
      if (reservation.fence_generation < state.max_fence_generation) fail('STALE_FENCE', 'receiver reservation fence is stale');
      const priorAttempt = state.attempts[intent.attempt_id];
      const prior = state.accepted[reservation.reservation_id];
      if (priorAttempt && priorAttempt.reservation_id !== reservation.reservation_id) fail('RECEIVER_REPLAY', 'attempt was already accepted under another reservation');
      if (prior) {
        if (prior.attempt_id !== intent.attempt_id || prior.owner_id !== reservation.owner_id || prior.fence_generation !== reservation.fence_generation || prior.intent_fingerprint !== fingerprint) fail('RECEIPT_CONFLICT', 'receiver reservation conflicts with prior acceptance');
        result = { ...clone(prior.receipt), duplicate: true }; return state;
      }
      const receipt = { receipt_id: receiptId(reservation), reservation_id: reservation.reservation_id, attempt_id: reservation.attempt_id, owner_id: reservation.owner_id, fence_generation: reservation.fence_generation, intent_fingerprint: fingerprint, accepted_at: now };
      const next = { ...state, revision: state.revision + 1, max_fence_generation: Math.max(state.max_fence_generation, reservation.fence_generation), accepted: { ...state.accepted, [reservation.reservation_id]: { reservation_id: reservation.reservation_id, attempt_id: reservation.attempt_id, owner_id: reservation.owner_id, fence_generation: reservation.fence_generation, intent_fingerprint: fingerprint, receipt } }, attempts: { ...state.attempts, [intent.attempt_id]: { reservation_id: reservation.reservation_id, fence_generation: reservation.fence_generation, intent_fingerprint: fingerprint } } };
      this._validate(next); result = clone(receipt); return next;
    });
    return result;
  }
}

module.exports = { SupervisorReceiverFence, ROOT, MAX_BYTES };
