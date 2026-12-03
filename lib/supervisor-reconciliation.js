'use strict';

// Review-gated Plan 11/12 driver. A cycle is bounded and status-producing;
// uncertain transport is never replayed. Dispatch requires both an explicit
// cycle flag and an injected transport function supplied by a reviewed caller.

class SupervisorReconciliationDriver {
  constructor({ ledger, lease, owner_id, max_decisions = 16, dispatch_enabled = false, transport = null, cycleStore = null } = {}) {
    if (!ledger || !lease || typeof owner_id !== 'string' || !owner_id) throw new Error('ledger, lease, and owner_id are required');
    if (!Number.isSafeInteger(max_decisions) || max_decisions < 1 || max_decisions > 64) throw new Error('max_decisions must be between 1 and 64');
    this.ledger = ledger;
    this.lease = lease;
    this.owner_id = owner_id;
    this.max_decisions = max_decisions;
    this.dispatch_enabled = dispatch_enabled === true;
    this.transport = transport;
    this.cycleStore = cycleStore;
    this.async_transport = transport?.asyncDelivery === true;
    this.fence = null;
  }

  status() {
    const unresolved = this.ledger.unresolved();
    return { enabled: this.dispatch_enabled, owner_id: this.owner_id, fence_generation: this.fence?.fence_generation || null, unresolved_count: unresolved.length, unresolved: unresolved.slice(0, this.max_decisions).map(intent => ({ work_item_id: intent.work_item_id, attempt_id: intent.attempt_id, transport_state: intent.transport_state, result_state: intent.result?.state || null })) };
  }

  cycle({ dispatch = null, now = Date.now(), runtime_fence = null } = {}) {
    if (!this.dispatch_enabled) return { state: 'disabled', decisions: this.status().unresolved };
    if (!dispatch && this.transport) dispatch = input => this.transport.send(input);
    if (typeof dispatch !== 'function') return { state: 'blocked', reason: 'dispatch_injection_required', decisions: this.status().unresolved };
    const leaseState = this.lease.read();
    const claimed = this.lease.claim({ owner_id: this.owner_id, expected_revision: leaseState.revision, lease_ms: 60 * 1000 });
    this.fence = claimed.lease;
    const decisions = [];
    for (const intent of this.ledger.unresolved().slice(0, this.max_decisions)) {
      this.lease.assertCurrent({ owner_id: this.owner_id, fence_generation: this.fence.fence_generation });
      if (intent.transport_state === 'uncertain') {
        decisions.push({ work_item_id: intent.work_item_id, attempt_id: intent.attempt_id, state: 'needs_reconciliation', reason: 'uncertain_transport_is_not_replayed' });
        continue;
      }
      if (intent.dispatch_reservation != null) {
        decisions.push({ work_item_id: intent.work_item_id, attempt_id: intent.attempt_id, state: 'reservation_pending', reason: 'reserved_before_transport; explicit reconciliation required' });
        continue;
      }
      const reservation = this.ledger.reserve({ scope: intent.scope, work_item_id: intent.work_item_id, attempt_id: intent.attempt_id, idempotency_key: intent.idempotency_key, reservation_id: `${this.owner_id}:${intent.attempt_id}:${this.fence.fence_generation}`, owner_id: this.owner_id, fence_generation: this.fence.fence_generation, expected_revision: this.ledger.read().revision });
      let receipt;
      try {
        receipt = dispatch({ intent: JSON.parse(JSON.stringify(reservation.intent)), owner_id: this.owner_id, fence_generation: this.fence.fence_generation, runtime_fence, now });
        if (!receipt || typeof receipt !== 'object') throw new Error('dispatch must return an explicit receipt');
        const transitioned = this.ledger.transition({ scope: intent.scope, work_item_id: intent.work_item_id, attempt_id: intent.attempt_id, idempotency_key: intent.idempotency_key, transport_state: 'submitted', receipt, expected_revision: reservation.state.revision });
        decisions.push({ work_item_id: intent.work_item_id, attempt_id: intent.attempt_id, state: 'submitted', revision: transitioned.state.revision });
      } catch (error) {
        const uncertain = this.ledger.transition({ scope: intent.scope, work_item_id: intent.work_item_id, attempt_id: intent.attempt_id, idempotency_key: intent.idempotency_key, transport_state: 'uncertain', reason: `dispatch_uncertain:${String(error.message || error).slice(0, 160)}`, expected_revision: reservation.state.revision });
        decisions.push({ work_item_id: intent.work_item_id, attempt_id: intent.attempt_id, state: 'uncertain', revision: uncertain.state.revision });
      }
    }
    this._record(decisions);
    return { state: 'completed', fence_generation: this.fence.fence_generation, decisions };
  }

  async cycleAsync({ dispatch = null, now = Date.now(), runtime_fence = null } = {}) {
    if (!this.dispatch_enabled) return { state: 'disabled', decisions: this.status().unresolved };
    if (!dispatch && this.transport) dispatch = input => this.transport.send(input);
    if (typeof dispatch !== 'function') return { state: 'blocked', reason: 'dispatch_injection_required', decisions: this.status().unresolved };
    const leaseState = this.lease.read(); const claimed = this.lease.claim({ owner_id: this.owner_id, expected_revision: leaseState.revision, lease_ms: 60 * 1000 }); this.fence = claimed.lease;
    const decisions = [];
    for (const intent of this.ledger.unresolved().slice(0, this.max_decisions)) {
      this.lease.assertCurrent({ owner_id: this.owner_id, fence_generation: this.fence.fence_generation });
      if (intent.transport_state === 'uncertain') { decisions.push({ work_item_id: intent.work_item_id, attempt_id: intent.attempt_id, state: 'needs_reconciliation', reason: 'uncertain_transport_is_not_replayed' }); continue; }
      if (intent.dispatch_reservation != null) { decisions.push({ work_item_id: intent.work_item_id, attempt_id: intent.attempt_id, state: 'reservation_pending', reason: 'reserved_before_transport; explicit reconciliation required' }); continue; }
      const reservation = this.ledger.reserve({ scope: intent.scope, work_item_id: intent.work_item_id, attempt_id: intent.attempt_id, idempotency_key: intent.idempotency_key, reservation_id: `${this.owner_id}:${intent.attempt_id}:${this.fence.fence_generation}`, owner_id: this.owner_id, fence_generation: this.fence.fence_generation, expected_revision: this.ledger.read().revision });
      try {
        const receipt = await dispatch({ intent: JSON.parse(JSON.stringify(reservation.intent)), owner_id: this.owner_id, fence_generation: this.fence.fence_generation, runtime_fence, now });
        if (!receipt || typeof receipt !== 'object') throw new Error('dispatch must return an explicit receipt');
        const transitioned = this.ledger.transition({ scope: intent.scope, work_item_id: intent.work_item_id, attempt_id: intent.attempt_id, idempotency_key: intent.idempotency_key, transport_state: 'submitted', receipt, expected_revision: reservation.state.revision });
        decisions.push({ work_item_id: intent.work_item_id, attempt_id: intent.attempt_id, state: 'submitted', revision: transitioned.state.revision });
      } catch (error) {
        const uncertain = this.ledger.transition({ scope: intent.scope, work_item_id: intent.work_item_id, attempt_id: intent.attempt_id, idempotency_key: intent.idempotency_key, transport_state: 'uncertain', reason: `dispatch_uncertain:${String(error.message || error).slice(0, 160)}`, expected_revision: reservation.state.revision });
        decisions.push({ work_item_id: intent.work_item_id, attempt_id: intent.attempt_id, state: 'uncertain', revision: uncertain.state.revision });
      }
    }
    this._record(decisions);
    return { state: 'completed', fence_generation: this.fence.fence_generation, decisions };
  }

  _record(decisions) {
    if (!this.cycleStore) return;
    for (const decision of decisions) this.cycleStore.recordDecision({ ...decision, fence_generation: this.fence?.fence_generation || null });
    for (const intent of this.ledger.all()) if (intent.receipt && intent.transport_state === 'submitted') this.cycleStore.recordReceipt({ attempt_id: intent.attempt_id, work_item_id: intent.work_item_id, receipt_id: intent.receipt.receipt_id || intent.receipt.event_id, task_id: intent.receipt.task_id || null });
  }
}

module.exports = { SupervisorReconciliationDriver };
