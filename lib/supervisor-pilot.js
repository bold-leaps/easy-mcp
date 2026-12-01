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
const { validateScope } = require('./supervisor-ledger');

function createSupervisorPilot({ scope, files = {}, inventoryAdapter, backlogProjector, deliver, contextProvider, projectRoot, enabledAgents = null, zellij = null, enabled = false, dispatch_enabled = false, selection, targetBindingResolver } = {}) {
  const checkedScope = validateScope(scope);
  if (typeof inventoryAdapter !== 'function' || typeof backlogProjector !== 'function' || typeof deliver !== 'function') throw new Error('inventoryAdapter, backlogProjector, and deliver are required');
  if (enabled === true && dispatch_enabled !== true) throw new Error('dispatch_enabled must be explicit when pilot is enabled');
  if (enabled === true && typeof contextProvider !== 'function') throw new Error('contextProvider is required when the pilot is enabled');
  const root = path.resolve(files.root || process.cwd());
  const planStore = new SupervisorPlanStore({ scope: checkedScope, file: files.plan || path.join(root, 'plan.json') });
  const assignmentLedger = new SupervisorLedgerStore({ scope: checkedScope, file: files.ledger || path.join(root, 'ledger.json') });
  const lease = new SupervisorLeaseStore({ scope: checkedScope, file: files.lease || path.join(root, 'lease.json') });
  const receiverFence = new SupervisorReceiverFence({ scope: checkedScope, file: files.receiver || path.join(root, 'receiver.json') });
  const transport = new SupervisorPilotTransport({ receiverFence, contextProvider: contextProvider || (() => ({ scope: checkedScope })), deliver, asyncDelivery: deliver.constructor.name === 'AsyncFunction' });
  const reconciliationDriver = new SupervisorReconciliationDriver({ ledger: assignmentLedger, lease, owner_id: checkedScope.supervisor_scope, dispatch_enabled, transport });
  const taskRegistryAdapter = projectRoot ? new SupervisorTaskRegistryAdapter({ projectRoot, enabledAgents, zellij }) : null;
  const service = new SupervisorService({ planStore, inventoryAdapter, backlogProjector, selection, reconciliationDriver, assignmentLedger, taskRegistryAdapter, targetBindingResolver, enabled });
  return { scope: checkedScope, planStore, assignmentLedger, lease, receiverFence, transport, reconciliationDriver, taskRegistryAdapter, service };
}

module.exports = { createSupervisorPilot };
