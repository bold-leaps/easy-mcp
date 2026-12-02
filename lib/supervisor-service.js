'use strict';

const crypto = require('crypto');

const ACTIVE_ATTEMPT_STATES = new Set(['queued', 'prepared', 'submitted', 'uncertain', 'acknowledged', 'running']);

class SupervisorService {
  constructor({ planStore, inventoryAdapter, backlogProjector, selection = projection => projection.eligible, reconciliationDriver = null, assignmentLedger = null, taskRegistryAdapter = null, targetBindingResolver = item => item.target_binding, enabled = false, max_items = 16, max_inventory_items = 256, max_inventory_attempts = 1024, cycleStore = null } = {}) {
    if (!planStore || typeof inventoryAdapter !== 'function' || typeof backlogProjector !== 'function') throw new Error('planStore, inventoryAdapter, and backlogProjector are required');
    if (!Number.isSafeInteger(max_items) || max_items < 1 || max_items > 64) throw new Error('max_items must be between 1 and 64');
    this.planStore = planStore; this.inventoryAdapter = inventoryAdapter; this.backlogProjector = backlogProjector; this.reconciliationDriver = reconciliationDriver;
    this.assignmentLedger = assignmentLedger; this.cycleStore = cycleStore; this.taskRegistryAdapter = taskRegistryAdapter;
    if (typeof targetBindingResolver !== 'function') throw new Error('targetBindingResolver must be a function');
    this.targetBindingResolver = targetBindingResolver;
    if (typeof selection !== 'function') throw new Error('selection must be a function');
    this.selection = selection; this.enabled = enabled === true; this.max_items = max_items;
    if (!Number.isSafeInteger(max_inventory_items) || max_inventory_items < 1 || max_inventory_items > 4096 || !Number.isSafeInteger(max_inventory_attempts) || max_inventory_attempts < 1 || max_inventory_attempts > 16384) throw new Error('inventory capacity is invalid');
    this.max_inventory_items = max_inventory_items; this.max_inventory_attempts = max_inventory_attempts;
  }

  async projectTaskEvidence() {
    if (!this.assignmentLedger || !this.taskRegistryAdapter) return [];
    const plan = this.planStore.read();
    const planScope = plan.scope;
    const projected = [];
    for (const intent of this.assignmentLedger.all()) {
      if (!scopeEqual(intent.scope, planScope)) continue;
      const taskId = intent.receipt?.task_id;
      if (intent.transport_state !== 'submitted' || !taskId) continue;
      const expected = { scope: planScope, work_item_id: intent.work_item_id, attempt_id: intent.attempt_id, criteria_revision: intent.payload.criteria_revision, acceptance_scope: intent.payload.acceptance_scope, target_binding: intent.target_binding };
      const observation = this.taskRegistryAdapter.read(taskId, expected);
      if (observation?.result && !intent.result) {
        assertPlanUnchanged(this.planStore, plan);
        const confirmed = this.taskRegistryAdapter.read(taskId, expected);
        if (!sameResultEvidence(observation.result, confirmed?.result)) throw evidenceChanged();
        const current = this.assignmentLedger.read();
        const result = this.assignmentLedger.result({ scope: intent.scope, work_item_id: intent.work_item_id, attempt_id: intent.attempt_id, idempotency_key: intent.idempotency_key, result: confirmed.result, principal_binding: intent.target_binding, expected_revision: current.revision });
        projected.push({ work_item_id: intent.work_item_id, state: 'result_recorded', revision: result.state.revision });
      }
      if (observation?.review && !intent.review) {
        assertPlanUnchanged(this.planStore, plan);
        const confirmed = this.taskRegistryAdapter.read(taskId, expected);
        if (!sameReviewEvidence(observation.review, confirmed?.review)) throw evidenceChanged();
        const current = this.assignmentLedger.read();
        const key = JSON.stringify([intent.scope.installation_id, intent.scope.workspace_id, intent.scope.supervisor_scope, intent.work_item_id, intent.attempt_id]);
        if (current.intents[key]?.result) {
          const review = this.assignmentLedger.review({ scope: intent.scope, work_item_id: intent.work_item_id, attempt_id: intent.attempt_id, idempotency_key: intent.idempotency_key, review: confirmed.review, expected_revision: current.revision });
          projected.push({ work_item_id: intent.work_item_id, state: 'review_recorded', revision: review.state.revision });
        }
      }
    }
    return projected;
  }

  async status({ includeSnapshot = false } = {}) {
    const plan = this.planStore.read();
    let inventory;
    try { inventory = await this.inventoryAdapter({ scope: plan.scope, complete: true }); } catch { return { state: 'observe', reason: 'inventory_unavailable', enabled: this.enabled, plan_revision: plan.revision, inventory: { complete: false } }; }
    if (!inventory || inventory.complete !== true || !Number.isSafeInteger(inventory.generation) || inventory.generation < 0 || !inventory.project_root || !Array.isArray(inventory.items) || !Array.isArray(inventory.attempts) || !Number.isSafeInteger(inventory.policy_revision) || inventory.policy_revision < 0) return { state: 'observe', reason: 'incomplete_or_malformed_inventory', enabled: this.enabled, plan_revision: plan.revision, inventory: { complete: false } };
    if (inventory.items.length > this.max_inventory_items || inventory.attempts.length > this.max_inventory_attempts) return { state: 'observe', reason: 'inventory_exceeds_capacity', enabled: this.enabled, plan_revision: plan.revision, inventory: { complete: false } };
    if (JSON.stringify(inventory.scope) !== JSON.stringify(plan.scope)) return { state: 'blocked', reason: 'scope_mismatch', enabled: this.enabled, plan_revision: plan.revision };
    if (inventory.policy_revision !== plan.policy_revision) return { state: 'blocked', reason: 'policy_revision_mismatch', enabled: this.enabled, plan_revision: plan.revision };
    if (new Set(inventory.items.map(item => item?.id)).size !== inventory.items.length) return { state: 'blocked', reason: 'duplicate_inventory_identity', enabled: this.enabled, plan_revision: plan.revision };
    const planItems = new Map(plan.work_items.map(item => [item.id, item]));
    if (inventory.items.length !== plan.work_items.length || inventory.items.some(item => { const expected = planItems.get(item?.id); return !expected || item.objective !== expected.text || item.acceptance_scope !== expected.acceptance_scope || item.criteria_revision !== expected.criteria_revision || item.priority !== expected.priority || JSON.stringify(item.depends_on || []) !== JSON.stringify(expected.depends_on || []); })) return { state: 'blocked', reason: 'inventory_does_not_match_authoritative_plan', enabled: this.enabled, plan_revision: plan.revision };
    let projection;
    try { projection = this.backlogProjector({ scope: inventory.scope, items: inventory.items, attempts: inventory.attempts, inventory_complete: true, policy_revision: inventory.policy_revision, plan: { revision: plan.revision, policy_revision: plan.policy_revision, objectives: plan.objectives, work_items: plan.work_items, acceptance: plan.acceptance } }); } catch { return { state: 'blocked', reason: 'invalid_backlog_projection', enabled: this.enabled, plan_revision: plan.revision }; }
    if (!projection || !Array.isArray(projection.items) || !Array.isArray(projection.eligible)) return { state: 'blocked', reason: 'invalid_backlog_projection', enabled: this.enabled, plan_revision: plan.revision };
    let decisions;
    try { decisions = this.selection(projection); } catch { return { state: 'blocked', reason: 'invalid_selection', enabled: this.enabled, plan_revision: plan.revision, projection }; }
    if (!Array.isArray(decisions)) throw new Error('selection callback must return an array');
    const driver = this.reconciliationDriver ? this.reconciliationDriver.status() : null;
    const selected = decisions.slice(0, this.max_items);
    const projectionIds = projection.items.map(item => item && item.id); const eligibleIdsList = projection.eligible.map(item => item && item.id); const selectedIds = selected.map(item => item && item.id);
    if (new Set(projectionIds).size !== projectionIds.length || new Set(eligibleIdsList).size !== eligibleIdsList.length) return { state: 'blocked', reason: 'duplicate_projection_identity', enabled: this.enabled, plan_revision: plan.revision, projection };
    if (new Set(selectedIds).size !== selectedIds.length) return { state: 'blocked', reason: 'duplicate_selection_identity', enabled: this.enabled, plan_revision: plan.revision, projection };
    const eligibleIds = new Set(eligibleIdsList);
    if (selected.some(item => !item || !eligibleIds.has(item.id))) return { state: 'blocked', reason: 'selection_not_eligible', enabled: this.enabled, plan_revision: plan.revision, projection };
    const state = projection.state === 'blocked' ? 'blocked' : projection.state === 'observe' ? 'observe' : 'status_only';
    const result = { state, enabled: this.enabled, plan_revision: plan.revision, inventory_generation: inventory.generation, projection, selected, decisions: projection.items, reconciliation: driver };
    if (includeSnapshot) result.snapshot = { scope: { ...plan.scope }, plan_revision: plan.revision, policy_revision: plan.policy_revision, generation: inventory.generation, project_root: inventory.project_root, items: inventory.items, attempts: inventory.attempts };
    return result;
  }

  async cycle(options = {}) {
    if (!this.enabled) return this.status();
    // Validate the durable receipt and its target provenance before importing
    // any task result or review. A task registry is not evidence for the
    // supervisor until the ledger receipt has been checked against the same
    // scoped target and correlation.
    const preflight = await this.status({ includeSnapshot: false });
    if (preflight.state === 'observe' && ['inventory_unavailable', 'incomplete_or_malformed_inventory', 'inventory_exceeds_capacity'].includes(preflight.reason)) {
      return { ...preflight, projected: [], reconciliation_cycle: { state: 'blocked', reason: 'receipt_provenance_unavailable' } };
    }
    let projected = [];
    try { projected = await this.projectTaskEvidence(); } catch (error) {
      return { state: error?.code === 'PLAN_CHANGED_DURING_EVIDENCE' ? 'blocked' : 'observe', reason: error?.code === 'PLAN_CHANGED_DURING_EVIDENCE' ? 'plan_changed_during_evidence' : 'task_registry_projection_failed', enabled: this.enabled };
    }
    const status = await this.status({ includeSnapshot: true });
    if (status.snapshot) { const observedPlan = this.planStore.read(); if (observedPlan.revision !== status.snapshot.plan_revision || observedPlan.policy_revision !== status.snapshot.policy_revision || canonical(observedPlan.scope) !== canonical(status.snapshot.scope)) return { ...status, projected, reconciliation_cycle: { state: 'blocked', reason: 'plan_changed_before_reservation' } }; }
    if (status.state !== 'status_only' || status.projection?.state === 'blocked' || status.projection?.state === 'observe') return { ...status, projected, reconciliation_cycle: { state: 'blocked', reason: 'status_not_dispatchable' } };
    if (!this.reconciliationDriver) return { ...status, projected };
    if (!this.assignmentLedger) return { ...status, projected, reconciliation_cycle: { state: 'blocked', reason: 'assignment_ledger_required' } };
    const snapshot = status.snapshot; const currentPlan = this.planStore.read();
    if (currentPlan.revision !== snapshot.plan_revision || canonical(currentPlan.scope) !== canonical(snapshot.scope) || currentPlan.policy_revision !== snapshot.policy_revision) return { ...status, projected, reconciliation_cycle: { state: 'blocked', reason: 'plan_changed_before_reservation' } };
    const byId = new Map(snapshot.items.map(item => [item.id, item])); const targetKeys = new Set(); const resolvedTargets = new Map();
    for (const selected of status.selected) {
      try { const targetBinding = this.targetBindingResolver(byId.get(selected.id)); if (!targetBinding) continue; const item = byId.get(selected.id); if (item.input_readiness !== 'ready' || item.target_grant !== true) continue; const targetKey = targetIdentityKey(targetBinding); if (targetKeys.has(targetKey)) return { ...status, projected, reconciliation_cycle: { state: 'blocked', reason: 'duplicate_target_selected' } }; targetKeys.add(targetKey); resolvedTargets.set(selected.id, targetBinding); } catch {}
    }
    const prepared = [];
    for (const selected of status.selected) {
      const item = byId.get(selected.id);
      try {
        const targetBinding = resolvedTargets.get(selected.id); if (!targetBinding) throw new Error('verified_target_binding_required');
        const attemptId = selected.attempt_id || `attempt:${status.plan_revision}:${selected.id}`; const idempotencyKey = `assignment:${status.plan_revision}:${selected.id}:${attemptId}`;
        const payload = { work_item_id: selected.id, objective: item.objective, acceptance_scope: item.acceptance_scope, criteria_revision: item.criteria_revision, plan_revision: snapshot.plan_revision, policy_revision: snapshot.policy_revision, inventory_generation: snapshot.generation, reservation_generation: item.reservation_generation, target_binding: targetBinding, input_readiness: item.input_readiness, target_grant: item.target_grant === true };
        const latestPlan = this.planStore.read(); if (latestPlan.revision !== snapshot.plan_revision || latestPlan.policy_revision !== snapshot.policy_revision || canonical(latestPlan.scope) !== canonical(snapshot.scope)) throw new Error('plan_changed_before_reservation');
        const appended = this.assignmentLedger.append({ scope: snapshot.scope, work_item_id: selected.id, attempt_id: attemptId, idempotency_key: idempotencyKey, payload, target_binding: targetBinding, expected_revision: this.assignmentLedger.read().revision });
        let intent = appended.intent; if (intent.transport_state === 'queued') intent = this.assignmentLedger.transition({ scope: intent.scope, work_item_id: intent.work_item_id, attempt_id: intent.attempt_id, idempotency_key: intent.idempotency_key, transport_state: 'prepared', expected_revision: appended.state.revision }).intent;
        prepared.push({ state: 'prepared', work_item_id: selected.id, attempt_id: intent.attempt_id });
      } catch (error) { prepared.push({ state: 'blocked', work_item_id: selected.id, reason: String(error.code || error.message || error).slice(0, 160) }); }
    }
    const eligibleIds = new Set(status.projection.eligible.map(item => item && item.id)); const selectedById = new Map(status.selected.map(item => [item.id, item])); const itemById = new Map(snapshot.items.map(item => [item.id, item]));
    const stalePrepared = this.assignmentLedger.unresolved().filter(intent => {
      if (!scopeEqual(intent.scope, snapshot.scope)) return false;
      if (intent.transport_state !== 'prepared') return false;
      const selected = selectedById.get(intent.work_item_id); const item = itemById.get(intent.work_item_id); const target = selected && resolvedTargets.get(selected.id); const expectedAttempt = selected && (selected.attempt_id || `attempt:${status.plan_revision}:${selected.id}`);
      return !selected || !eligibleIds.has(intent.work_item_id) || canonical(intent.scope) !== canonical(snapshot.scope) || intent.attempt_id !== expectedAttempt || !target || canonical(intent.target_binding) !== canonical(target) || intent.payload.work_item_id !== intent.work_item_id || intent.payload.objective !== item?.objective || intent.payload.acceptance_scope !== item?.acceptance_scope || intent.payload.plan_revision !== snapshot.plan_revision || intent.payload.policy_revision !== snapshot.policy_revision || intent.payload.inventory_generation !== snapshot.generation || intent.payload.reservation_generation !== item?.reservation_generation || intent.payload.criteria_revision !== item?.criteria_revision || intent.payload.input_readiness !== 'ready' || intent.payload.target_grant !== true;
    });
    const quarantined = [];
    for (const intent of stalePrepared) { try { const current = this.assignmentLedger.read(); const refused = this.assignmentLedger.transition({ scope: intent.scope, work_item_id: intent.work_item_id, attempt_id: intent.attempt_id, idempotency_key: intent.idempotency_key, transport_state: 'refused', reason: 'prepared_intent_quarantined_after_exact_binding_mismatch', expected_revision: current.revision }); quarantined.push({ work_item_id: intent.work_item_id, attempt_id: intent.attempt_id, state: 'quarantined', revision: refused.state.revision }); } catch (error) { return { ...status, projected, prepared, quarantined, reconciliation_cycle: { state: 'blocked', reason: `prepared_quarantine_failed:${String(error.code || error.message || error).slice(0, 120)}` } }; } }
    const finalPlan = this.planStore.read(); if (finalPlan.revision !== snapshot.plan_revision || finalPlan.policy_revision !== snapshot.policy_revision || canonical(finalPlan.scope) !== canonical(snapshot.scope)) return { ...status, projected, prepared, quarantined, reconciliation_cycle: { state: 'blocked', reason: 'plan_changed_before_transport' } };
    const reconciliation_cycle = this.reconciliationDriver.async_transport ? await this.reconciliationDriver.cycleAsync(options) : this.reconciliationDriver.cycle(options);
    if (this.cycleStore && options.cursor != null) this.cycleStore.advanceCursor(options.cursor);
    return { ...status, projected, prepared, quarantined, reconciliation_cycle };
  }

  async poll({ cursor = null, event = null } = {}) {
    const prior = this.cycleStore ? this.cycleStore.read() : { cursor: null };
    const duplicate = cursor != null && cursor === prior.cursor;
    if (!duplicate && this.cycleStore && cursor != null) this.cycleStore.advanceCursor(cursor);
    const status = await this.status({ includeSnapshot: false });
    return { state: 'polled', duplicate, cursor: this.cycleStore?.read().cursor || cursor, event_type: event?.type || null, status, durable: this.cycleStore?.read() || null };
  }

  reconstruct() {
    return { plan: this.planStore.read(), ledger: this.assignmentLedger?.all() || [], lease: this.reconciliationDriver?.lease.read() || null, cycle: this.cycleStore?.read() || null };
  }
}

function canonical(value) { if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`; if (value && typeof value === 'object') return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`; return JSON.stringify(value); }
function scopeEqual(left, right) { return left?.installation_id === right?.installation_id && left?.workspace_id === right?.workspace_id && left?.supervisor_scope === right?.supervisor_scope; }
function assertPlanUnchanged(planStore, expected) {
  const current = planStore.read();
  if (current.revision !== expected.revision || current.policy_revision !== expected.policy_revision || !scopeEqual(current.scope, expected.scope)) {
    const error = new Error('plan changed during task evidence projection'); error.code = 'PLAN_CHANGED_DURING_EVIDENCE'; throw error;
  }
}
function sameResultEvidence(left, right) { return Boolean(left && right && ['task_id', 'attempt_id', 'state', 'digest'].every(key => left[key] == null || right[key] == null || left[key] === right[key])); }
function sameReviewEvidence(left, right) { return Boolean(left && right && ['task_id', 'attempt_id', 'outcome', 'result_digest'].every(key => left[key] == null || right[key] == null || left[key] === right[key])); }
function evidenceChanged() { const error = new Error('task registry provenance changed during evidence projection'); error.code = 'TASK_PROVENANCE_CHANGED_DURING_EVIDENCE'; return error; }
function targetIdentityKey(binding) { if (!binding || typeof binding.agent_instance_id !== 'string' || !binding.agent_instance_id) throw new Error('verified agent instance identity required'); return binding.agent_instance_id; }
function formatSupervisorStatus(value) { return JSON.stringify(value, null, 2); }

// A reservation generation describes evidence that can invalidate a selected
// dispatch. The selected item's own in-flight attempt and owner are excluded:
// appending/preparing that attempt is the reservation being represented, not a
// change to its precondition. Dependencies, terminal outcomes, reviews,
// competing occupancy, and the exact target remain part of the evidence.
function reservationGeneration(snapshot, item, targetBinding, agent = null, owners = []) {
  const dependencyIds = new Set([item.id, ...(item.depends_on || [])]);
  const attempts = (snapshot.attempts || [])
    .filter(attempt => dependencyIds.has(attempt.work_item_id))
    .filter(attempt => !(attempt.work_item_id === item.id && ACTIVE_ATTEMPT_STATES.has(attempt.state)))
    .map(attempt => ({
      work_item_id: attempt.work_item_id,
      attempt_id: attempt.attempt_id,
      task_id: attempt.task_id || null,
      state: attempt.state,
      result: attempt.result ? { state: attempt.result.state, digest: attempt.result.digest } : null,
      review: attempt.review ? { outcome: attempt.review.outcome, result_digest: attempt.review.result_digest } : null
    }))
    .sort((a, b) => canonical(a).localeCompare(canonical(b)));
  const value = {
    scope: snapshot.scope,
    plan_revision: snapshot.plan_revision,
    policy_revision: snapshot.policy_revision,
    item: { id: item.id, objective: item.objective, acceptance_scope: item.acceptance_scope, criteria_revision: item.criteria_revision, depends_on: item.depends_on || [] },
    attempts,
    agent: agent ? { id: agent.agent_id, readiness: agent.input_readiness, safety: agent.input_safety, identity: agent.target_identity || agent.pane_signature || null } : null,
    target_binding: targetBinding || null,
    owners: [...new Set(owners || [])].filter(owner => owner !== item.id).sort()
  };
  return Number.parseInt(crypto.createHash('sha256').update(canonical(value)).digest('hex').slice(0, 12), 16);
}

module.exports = { SupervisorService, formatSupervisorStatus, reservationGeneration };
