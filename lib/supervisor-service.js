'use strict';

class SupervisorService {
  constructor({ planStore, inventoryAdapter, backlogProjector, selection = projection => projection.eligible, reconciliationDriver = null, enabled = false, max_items = 16, max_inventory_items = 256, max_inventory_attempts = 1024 } = {}) {
    if (!planStore || typeof inventoryAdapter !== 'function' || typeof backlogProjector !== 'function') throw new Error('planStore, inventoryAdapter, and backlogProjector are required');
    if (!Number.isSafeInteger(max_items) || max_items < 1 || max_items > 64) throw new Error('max_items must be between 1 and 64');
    this.planStore = planStore;
    this.inventoryAdapter = inventoryAdapter;
    this.backlogProjector = backlogProjector;
    this.reconciliationDriver = reconciliationDriver;
    if (typeof selection !== 'function') throw new Error('selection must be a function');
    this.selection = selection;
    this.enabled = enabled === true;
    this.max_items = max_items;
    if (!Number.isSafeInteger(max_inventory_items) || max_inventory_items < 1 || max_inventory_items > 4096 || !Number.isSafeInteger(max_inventory_attempts) || max_inventory_attempts < 1 || max_inventory_attempts > 16384) throw new Error('inventory capacity is invalid');
    this.max_inventory_items = max_inventory_items;
    this.max_inventory_attempts = max_inventory_attempts;
  }

  async status() {
    const plan = this.planStore.read();
    let inventory;
    try { inventory = await this.inventoryAdapter({ scope: plan.scope, complete: true }); } catch { return { state: 'observe', reason: 'inventory_unavailable', enabled: this.enabled, plan_revision: plan.revision, inventory: { complete: false } }; }
    if (!inventory || inventory.complete !== true || !Number.isSafeInteger(inventory.generation) || inventory.generation < 0 || !inventory.project_root || !Array.isArray(inventory.items) || !Array.isArray(inventory.attempts) || !Number.isSafeInteger(inventory.policy_revision) || inventory.policy_revision < 0) return { state: 'observe', reason: 'incomplete_or_malformed_inventory', enabled: this.enabled, plan_revision: plan.revision, inventory: { complete: false } };
    if (inventory.items.length > this.max_inventory_items || inventory.attempts.length > this.max_inventory_attempts) return { state: 'observe', reason: 'inventory_exceeds_capacity', enabled: this.enabled, plan_revision: plan.revision, inventory: { complete: false } };
    if (JSON.stringify(inventory.scope) !== JSON.stringify(plan.scope)) return { state: 'blocked', reason: 'scope_mismatch', enabled: this.enabled, plan_revision: plan.revision };
    if (inventory.policy_revision !== plan.policy_revision) return { state: 'blocked', reason: 'policy_revision_mismatch', enabled: this.enabled, plan_revision: plan.revision };
    const planItems = new Map(plan.work_items.map(item => [item.id, item]));
    if (inventory.items.length !== plan.work_items.length || inventory.items.some(item => {
      const expected = planItems.get(item?.id);
      return !expected || item.objective !== expected.text || item.acceptance_scope !== expected.acceptance_scope || item.criteria_revision !== expected.criteria_revision || item.priority !== expected.priority || JSON.stringify(item.depends_on || []) !== JSON.stringify(expected.depends_on || []);
    })) return { state: 'blocked', reason: 'inventory_does_not_match_authoritative_plan', enabled: this.enabled, plan_revision: plan.revision };
    let projection;
    try { projection = this.backlogProjector({ scope: inventory.scope, items: inventory.items, attempts: inventory.attempts, inventory_complete: true, policy_revision: inventory.policy_revision, plan: { revision: plan.revision, policy_revision: plan.policy_revision, objectives: plan.objectives, work_items: plan.work_items, acceptance: plan.acceptance } }); } catch { return { state: 'blocked', reason: 'invalid_backlog_projection', enabled: this.enabled, plan_revision: plan.revision }; }
    if (!projection || !Array.isArray(projection.items) || !Array.isArray(projection.eligible)) return { state: 'blocked', reason: 'invalid_backlog_projection', enabled: this.enabled, plan_revision: plan.revision };
    let decisions;
    try { decisions = this.selection(projection); } catch { return { state: 'blocked', reason: 'invalid_selection', enabled: this.enabled, plan_revision: plan.revision, projection }; }
    if (!Array.isArray(decisions)) throw new Error('selection callback must return an array');
    const driver = this.reconciliationDriver ? this.reconciliationDriver.status() : null;
    const selected = decisions.slice(0, this.max_items);
    const projectionIds = projection.items.map(item => item && item.id);
    const eligibleProjectionIds = projection.eligible.map(item => item && item.id);
    const selectedIds = selected.map(item => item && item.id);
    if (new Set(projectionIds).size !== projectionIds.length || new Set(eligibleProjectionIds).size !== eligibleProjectionIds.length) return { state: 'blocked', reason: 'duplicate_projection_identity', enabled: this.enabled, plan_revision: plan.revision, projection };
    if (new Set(selectedIds).size !== selectedIds.length) return { state: 'blocked', reason: 'duplicate_selection_identity', enabled: this.enabled, plan_revision: plan.revision, projection };
    const eligibleIds = new Set(projection.eligible.map(item => item && item.id));
    if (selected.some(item => !item || !eligibleIds.has(item.id))) return { state: 'blocked', reason: 'selection_not_eligible', enabled: this.enabled, plan_revision: plan.revision, projection };
    const state = projection.state === 'blocked' ? 'blocked' : projection.state === 'observe' ? 'observe' : 'status_only';
    return { state, enabled: this.enabled, plan_revision: plan.revision, inventory_generation: inventory.generation, projection, selected, decisions: projection.items, reconciliation: driver };
  }

  async cycle(options = {}) {
    const status = await this.status();
    if (!this.enabled || !this.reconciliationDriver) return status;
    const eligibleIds = new Set(status.projection?.eligible?.map(item => item && item.id) || []);
    const stalePrepared = this.reconciliationDriver.ledger?.unresolved?.().some(intent => intent.transport_state === 'prepared' && !eligibleIds.has(intent.work_item_id));
    if (stalePrepared) return { ...status, reconciliation_cycle: { state: 'blocked', reason: 'prepared_intent_no_longer_eligible' } };
    const latestPlan = this.planStore.read();
    if (latestPlan.revision !== status.plan_revision) return { ...status, reconciliation_cycle: { state: 'blocked', reason: 'plan_changed_before_transport' } };
    return { ...status, reconciliation_cycle: this.reconciliationDriver.cycle(options) };
  }
}

function formatSupervisorStatus(value) { return JSON.stringify(value, null, 2); }

module.exports = { SupervisorService, formatSupervisorStatus };
