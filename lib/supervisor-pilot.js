'use strict';

// Default-off composition for the supported single-supervisor pilot. Callers
// provide verified inventory/projector and an explicitly authorized delivery.

const path = require('path');
const { SupervisorPlanStore } = require('./supervisor-plan-store');
const { SupervisorLedgerStore } = require('./supervisor-ledger-store');
const { SupervisorLeaseStore } = require('./supervisor-lease-store');
const { SupervisorReceiverFence } = require('./supervisor-receiver-fence');
const { SupervisorPilotTransport } = require('./supervisor-pilot-transport');
const { SupervisorReconciliationDriver } = require('./supervisor-reconciliation');
const { SupervisorTaskRegistryAdapter } = require('./supervisor-task-registry');
const { SupervisorService } = require('./supervisor-service');
const { SupervisorCycleStore } = require('./supervisor-cycle-store');
const { validateScope } = require('./supervisor-ledger');

function scopedFile(root, candidate, name) {
  const file = path.resolve(candidate || path.join(root, name));
  const relative = path.relative(root, file);
  if (relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) throw new Error(`${name} must remain under the pilot storage root`);
  return file;
}

function createSupervisorPilot({ scope, files = {}, inventoryAdapter, backlogProjector, deliver, contextProvider, projectRoot, enabledAgents = null, zellij = null, enabled = false, dispatch_enabled = false, delivery_mode = 'sync', selection, targetBindingResolver } = {}) {
  const checkedScope = validateScope(scope);
  if (typeof inventoryAdapter !== 'function' || typeof backlogProjector !== 'function' || typeof deliver !== 'function') throw new Error('inventoryAdapter, backlogProjector, and deliver are required');
  if (enabled !== true && dispatch_enabled === true) throw new Error('dispatch_enabled cannot be enabled while the pilot is disabled');
  if (enabled === true && dispatch_enabled !== true) throw new Error('dispatch_enabled must be explicit when pilot is enabled');
  if (enabled === true && typeof contextProvider !== 'function') throw new Error('contextProvider is required when the pilot is enabled');
  if (!['sync', 'async'].includes(delivery_mode)) throw new Error('delivery_mode must be sync or async');
  const root = path.resolve(files.root || process.cwd());
  const planStore = new SupervisorPlanStore({ scope: checkedScope, file: scopedFile(root, files.plan, 'plan.json') });
  const assignmentLedger = new SupervisorLedgerStore({ scope: checkedScope, file: scopedFile(root, files.ledger, 'ledger.json') });
  const lease = new SupervisorLeaseStore({ scope: checkedScope, file: scopedFile(root, files.lease, 'lease.json') });
  const receiverFence = new SupervisorReceiverFence({ scope: checkedScope, file: scopedFile(root, files.receiver, 'receiver.json') });
  const cycleStore = new SupervisorCycleStore({ scope: checkedScope, file: scopedFile(root, files.cycle, 'cycle.json') });
  const transport = new SupervisorPilotTransport({ receiverFence, lease, contextProvider: contextProvider || (() => ({ scope: checkedScope })), deliver, asyncDelivery: delivery_mode === 'async' });
  const reconciliationDriver = new SupervisorReconciliationDriver({ ledger: assignmentLedger, lease, owner_id: checkedScope.supervisor_scope, dispatch_enabled, transport, cycleStore });
  const taskRegistryAdapter = projectRoot ? new SupervisorTaskRegistryAdapter({ projectRoot, enabledAgents, zellij }) : null;
  const service = new SupervisorService({ planStore, inventoryAdapter, backlogProjector, selection, reconciliationDriver, assignmentLedger, taskRegistryAdapter, targetBindingResolver, enabled, cycleStore });
  return { scope: checkedScope, planStore, assignmentLedger, lease, receiverFence, cycleStore, transport, reconciliationDriver, taskRegistryAdapter, service };
}

module.exports = { createSupervisorPilot };
