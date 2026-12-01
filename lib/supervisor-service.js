'use strict';

class SupervisorService {
  constructor({ planStore, inventoryAdapter, backlogProjector, selection = projection => projection.eligible, reconciliationDriver = null, enabled = false, max_items = 16 } = {}) {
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
  }

  async status() {
    const plan = this.planStore.read();
    const inventory = await this.inventoryAdapter({ scope: plan.scope, limit: this.max_items });
    if (!inventory || inventory.complete !== true || !Number.isSafeInteger(inventory.generation) || inventory.generation < 0 || !inventory.project_root || !Array.isArray(inventory.items) || !Array.isArray(inventory.attempts) || !Number.isSafeInteger(inventory.policy_revision) || inventory.policy_revision < 0) return { state: 'observe', reason: 'incomplete_or_malformed_inventory', enabled: this.enabled, plan_revision: plan.revision, inventory: { complete: false } };
    if (JSON.stringify(inventory.scope) !== JSON.stringify(plan.scope)) return { state: 'blocked', reason: 'scope_mismatch', enabled: this.enabled, plan_revision: plan.revision };
    const projection = this.backlogProjector({ scope: inventory.scope, items: inventory.items.slice(0, this.max_items), attempts: inventory.attempts.slice(0, this.max_items * 4), inventory_complete: true, policy_revision: inventory.policy_revision });
    if (!projection || !Array.isArray(projection.items) || !Array.isArray(projection.eligible)) return { state: 'blocked', reason: 'invalid_backlog_projection', enabled: this.enabled, plan_revision: plan.revision };
    const decisions = this.selection(projection);
    if (!Array.isArray(decisions)) throw new Error('selection callback must return an array');
    const driver = this.reconciliationDriver ? this.reconciliationDriver.status() : null;
    return { state: 'status_only', enabled: this.enabled, plan_revision: plan.revision, inventory_generation: inventory.generation, projection, selected: decisions.slice(0, this.max_items), decisions: projection.items, reconciliation: driver };
  }

  async cycle(options = {}) {
    const status = await this.status();
    if (!this.enabled || !this.reconciliationDriver) return status;
    return { ...status, reconciliation_cycle: this.reconciliationDriver.cycle(options) };
  }
}

function formatSupervisorStatus(value) { return JSON.stringify(value, null, 2); }

module.exports = { SupervisorService, formatSupervisorStatus };
