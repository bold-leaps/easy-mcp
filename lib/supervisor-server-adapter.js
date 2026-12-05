'use strict';

// Production composition for the default-off supervisor pilot. This module
// owns scope binding, fresh terminal observation, and the final pre-delivery
// checks. The pilot/ledger own persistence; they do not grant authority.

const crypto = require('crypto');
const path = require('path');
const { realpathOrAncestor } = require('./security');
const { storageRoot } = require('./persistent-store');
const { createTask, listTaskStatuses } = require('./agent-tasks');
const { projectBacklog } = require('./supervisor-backlog');
const { createSupervisorPilot } = require('./supervisor-pilot');
const { SupervisorTaskRegistryAdapter } = require('./supervisor-task-registry');
const { reservationGeneration } = require('./supervisor-service');
const { isStrictIdleStart } = require('./supervisor-idle');

function identityOf(target) {
  const lifetime = target?.continuity?.process_lifetime;
  if (!lifetime || !Number.isInteger(lifetime.pid) || !Number.isInteger(lifetime.start_time_ticks)) return null;
  return crypto.createHash('sha256').update(`${lifetime.pid}\0${lifetime.start_time_ticks}`).digest('hex').slice(0, 40);
}

function scopeFor(state) {
  if (typeof state.supervisorInstallationId !== 'string' || !state.supervisorInstallationId ||
      typeof state.supervisorScope !== 'string' || !state.supervisorScope) {
    throw Object.assign(new Error('supervisor scope identity is not configured'), { code: 'SUPERVISOR_SCOPE_UNBOUND' });
  }
  return { installation_id: state.supervisorInstallationId, workspace_id: realpathOrAncestor(state.projectRoot), supervisor_scope: state.supervisorScope };
}

function storageFor(scope) {
  const id = crypto.createHash('sha256').update(JSON.stringify(scope)).digest('hex').slice(0, 32);
  return path.join(storageRoot(), 'supervisor-server', id);
}

function semanticGeneration(scope, plan, attempts, agents) {
  const value = {
    scope,
    plan_revision: plan.revision,
    policy_revision: plan.policy_revision,
    // This is the inventory generation, not an execution-state generation.
    // Mutable status/readiness belongs to the selected reservation; including
    // it here lets an unrelated worker invalidate every dispatch in a cycle.
    agents: [...agents].sort((left, right) => String(left.agent_id).localeCompare(String(right.agent_id))).map(agent => ({
      id: agent.agent_id,
      identity: agent.target_identity || agent.pane_signature || null
    }))
  };
  return Number.parseInt(crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 12), 16);
}

function incomplete(scope, plan, state) {
  return { complete: false, generation: 0, project_root: realpathOrAncestor(state.projectRoot), items: [], attempts: [], policy_revision: plan.policy_revision, scope };
}

function createSupervisorServerAdapter({ state, zellij } = {}) {
  if (!state || !zellij) throw new Error('state and zellij are required');
  let pilot = null;
  let pilotKey = null;

  const enabled = () => state.supervisorPilotEnabled === true;
  const dispatchEnabled = () => enabled() && state.agentTaskReportingEnabled === true && state.readOnly !== true;

  function ensurePilot() {
    const scope = scopeFor(state);
    const scopeKey = JSON.stringify(scope);
    const key = JSON.stringify({ scope: scopeKey, dispatch: dispatchEnabled(), agents: state.enabledAgents || [] });
    if (pilot && pilotKey === key) return pilot;
    const root = storageFor(scope);
    const inventoryAdapter = async () => {
      const currentScope = scopeFor(state);
      if (JSON.stringify(currentScope) !== scopeKey) throw new Error('supervisor scope changed');
      const plan = pilot.planStore.read();
      const ledger = pilot.assignmentLedger.all();
      if (zellij.available !== true || !Array.isArray(state.enabledAgents)) return incomplete(currentScope, plan, state);
      const observed = await zellij.statusSnapshot(state.enabledAgents, null);
      const agents = observed?.agents;
      const observedIds = Array.isArray(agents) ? agents.map(agent => agent?.agent_id) : [];
      if (observed?.available !== true || !Array.isArray(agents) || agents.length !== state.enabledAgents.length ||
          new Set(observedIds).size !== agents.length || observedIds.some(id => !state.enabledAgents.includes(id)) ||
          state.enabledAgents.some(id => !observedIds.includes(id)) ||
          agents.some(agent => !agent || typeof agent.agent_id !== 'string' || agent.status === 'unavailable')) {
        return incomplete(currentScope, plan, state);
      }
      const orderedAgents = [...agents].sort((left, right) => String(left.agent_id).localeCompare(String(right.agent_id)));
      const byAgent = new Map(orderedAgents.map(agent => [agent.agent_id, agent]));
      const existing = new Map(ledger.map(intent => [intent.work_item_id, intent]));
      const attempts = ledger.map(intent => ({ scope: currentScope, work_item_id: intent.work_item_id, attempt_id: intent.attempt_id, task_id: intent.receipt?.task_id || null, criteria_revision: intent.payload.criteria_revision, acceptance_scope: intent.payload.acceptance_scope, state: intent.result?.state || intent.transport_state, result: intent.result || null, review: intent.review || null }));
      // The supervisor ledger and the task registry are separate durable
      // authorities. A receipt is usable only when the registry contains the
      // same task, project and delivery correlation; otherwise inventory is
      // incomplete and must not allocate a second worker.
      const taskById = new Map(listTaskStatuses(realpathOrAncestor(state.projectRoot)).map(task => [task.task_id, task]));
      const taskStatuses = [...taskById.values()];
      const taskRegistry = new SupervisorTaskRegistryAdapter({ projectRoot: realpathOrAncestor(state.projectRoot), enabledAgents: state.enabledAgents, zellij });
      const linkedTaskIds = new Set();
      for (const intent of ledger) {
        const taskId = intent.receipt?.task_id;
        if (!taskId) continue;
        linkedTaskIds.add(taskId);
        const task = taskById.get(taskId);
        const binding = intent.target_binding;
        const taskTarget = task?.target;
        const targetMatches = Boolean(taskTarget && binding && task.agent_id === binding.agent_id && taskTarget.session_id === binding.session_id && identityOf(taskTarget) === binding.agent_instance_id);
        if (!task || task.correlation_key !== intent.attempt_id || task.project_root !== realpathOrAncestor(state.projectRoot) || !targetMatches) {
          return { ...incomplete(currentScope, plan, state), attempts };
        }
        const authoritative = taskRegistry.read(taskId, { scope: currentScope, work_item_id: intent.work_item_id, attempt_id: intent.attempt_id, criteria_revision: intent.payload.criteria_revision, acceptance_scope: intent.payload.acceptance_scope, objective: intent.payload.objective, strict_review_binding: true });
        if (intent.result && (!authoritative.result || authoritative.result.digest !== intent.result.digest || authoritative.result.state !== intent.result.state)) return { ...incomplete(currentScope, plan, state), attempts };
        if (intent.review && (!authoritative.review || authoritative.review.outcome !== intent.review.outcome || authoritative.review.result_digest !== intent.review.result_digest)) return { ...incomplete(currentScope, plan, state), attempts };
      }
      const baseItems = plan.work_items.map(item => ({ id: item.id, scope: currentScope, objective: item.text, acceptance_scope: item.acceptance_scope, criteria_revision: item.criteria_revision, priority: item.priority || 0, depends_on: item.depends_on || [], target_binding: null, input_readiness: 'unknown', target_grant: false }));
      const projected = projectBacklog({ scope: currentScope, items: baseItems, attempts, inventory_complete: true, policy_revision: plan.policy_revision });
      if (projected.state === 'blocked' && projected.reason === 'invalid_inventory') return incomplete(currentScope, plan, state);
      const eligibleIds = new Set((projected.eligible || []).map(item => item.id));
      const busyByAgent = new Map();
      for (const intent of ledger) {
        if (!['prepared', 'submitted', 'uncertain'].includes(intent.transport_state) || intent.review?.outcome === 'accepted' || !intent.target_binding?.agent_id) continue;
        const owners = busyByAgent.get(intent.target_binding.agent_id) || new Set();
        owners.add(intent.work_item_id); busyByAgent.set(intent.target_binding.agent_id, owners);
      }
      // Tasks created through another authorized path are still occupancy.
      // An unknown delivery cannot be proven harmless, so it blocks reuse
      // until it is reconciled or reaches a terminal state.
      for (const task of taskStatuses) {
        if (linkedTaskIds.has(task.task_id) || !state.enabledAgents.includes(task.agent_id)) continue;
        if (['completed', 'failed', 'cancelled'].includes(task.state)) continue;
        const owners = busyByAgent.get(task.agent_id) || new Set();
        owners.add(`external:${task.task_id}`); busyByAgent.set(task.agent_id, owners);
      }
      const busyAgents = new Set(busyByAgent.keys());
      const available = orderedAgents.filter(agent => isStrictIdleStart(agent, agent.agent_id) && !busyAgents.has(agent.agent_id));
      const used = new Set();
      const allocationOrder = plan.work_items
        .filter(item => eligibleIds.has(item.id) || existing.has(item.id))
        .sort((left, right) => (right.priority || 0) - (left.priority || 0) || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
      const assigned = new Map();
      for (const item of allocationOrder) {
        const prior = existing.get(item.id);
        const base = baseItems.find(candidate => candidate.id === item.id);
        if (!eligibleIds.has(item.id)) {
          const priorAgent = prior?.target_binding?.agent_id ? byAgent.get(prior.target_binding.agent_id) : null;
          if (prior && ['queued', 'prepared', 'submitted', 'uncertain'].includes(prior.transport_state) && priorAgent) {
            try {
              const target = await (zellij.authorizationTargetAsync || zellij.authorizationTarget)(priorAgent.agent_id, state.enabledAgents);
              if (identityOf(target) === prior.target_binding.agent_instance_id && target.session_id === prior.target_binding.session_id) {
                assigned.set(item.id, { ...base, target_binding: prior.target_binding, input_readiness: priorAgent.input_readiness || 'unknown', target_grant: isStrictIdleStart(priorAgent, priorAgent.agent_id) && state.enabledAgents.includes(priorAgent.agent_id), reservation_generation: reservationGeneration({ scope: currentScope, plan_revision: plan.revision, policy_revision: plan.policy_revision, attempts }, item, prior.target_binding, priorAgent, busyByAgent.get(priorAgent.agent_id)) });
              }
            } catch {}
          }
          continue;
        }
        let agent = prior?.target_binding?.agent_id ? byAgent.get(prior.target_binding.agent_id) : null;
        const priorOwners = agent ? busyByAgent.get(agent.agent_id) : null;
        if (agent && priorOwners && [...priorOwners].some(owner => owner !== item.id)) agent = null;
        if (agent && used.has(agent.agent_id)) agent = null;
        if (!agent) agent = available.find(candidate => !used.has(candidate.agent_id)) || null;
        let binding = null;
        if (prior?.target_binding?.agent_id && agent?.agent_id === prior.target_binding.agent_id) {
          try {
            const currentTarget = await (zellij.authorizationTargetAsync || zellij.authorizationTarget)(agent.agent_id, state.enabledAgents);
            if (identityOf(currentTarget) === prior.target_binding.agent_instance_id && currentTarget.session_id === prior.target_binding.session_id) binding = prior.target_binding;
          } catch {}
        }
        if (binding?.agent_id && (!agent || binding.agent_id !== agent.agent_id)) binding = null;
        if (!binding && agent) {
          try {
            const target = await (zellij.authorizationTargetAsync || zellij.authorizationTarget)(agent.agent_id, state.enabledAgents);
            const identity = identityOf(target);
            if (identity) {
              const priorGeneration = Number.isSafeInteger(prior?.target_binding?.session_generation) ? prior.target_binding.session_generation : 0;
              const changed = prior?.target_binding && (prior.target_binding.agent_instance_id !== identity || prior.target_binding.session_id !== target.session_id);
              binding = { principal_id: `terminal:${agent.agent_id}`, agent_instance_id: identity, session_id: target.session_id, session_generation: changed ? priorGeneration + 1 : Math.max(1, priorGeneration), agent_id: agent.agent_id };
            }
          } catch { binding = null; }
        }
        if (binding?.agent_id) used.add(binding.agent_id);
        assigned.set(item.id, { ...base, target_binding: binding, input_readiness: agent?.input_readiness || 'unknown', target_grant: Boolean(binding && isStrictIdleStart(agent, binding.agent_id) && state.enabledAgents.includes(binding.agent_id)), reservation_generation: binding ? reservationGeneration({ scope: currentScope, plan_revision: plan.revision, policy_revision: plan.policy_revision, attempts }, item, binding, agent, busyByAgent.get(binding.agent_id)) : null });
      }
      const latestPlan = pilot.planStore.read();
      if (JSON.stringify(scopeFor(state)) !== JSON.stringify(currentScope) ||
          latestPlan.revision !== plan.revision || latestPlan.policy_revision !== plan.policy_revision ||
          JSON.stringify(state.enabledAgents.slice().sort()) !== JSON.stringify(observedIds.slice().sort())) return incomplete(currentScope, plan, state);
      const items = plan.work_items.map(item => assigned.get(item.id) || baseItems.find(candidate => candidate.id === item.id));
      return { complete: true, generation: semanticGeneration(currentScope, plan, attempts, agents), project_root: realpathOrAncestor(state.projectRoot), items, attempts, policy_revision: plan.policy_revision, scope: currentScope };
    };
    const freshContext = async ({ intent, owner_id, fence_generation, runtime_fence = null }) => {
      const current = scopeFor(state);
      if (JSON.stringify(current) !== JSON.stringify(intent.scope)) throw new Error('supervisor scope changed before receiver authorization');
      const plan = pilot.planStore.read();
      if (plan.revision !== intent.payload.plan_revision || plan.policy_revision !== intent.payload.policy_revision) throw new Error('supervisor plan or policy changed before receiver authorization');
      const inventory = await inventoryAdapter();
      const item = inventory.items?.find(candidate => candidate.id === intent.work_item_id);
      const currentAttempt = inventory.attempts?.find(attempt => attempt.attempt_id === intent.attempt_id && attempt.work_item_id === intent.work_item_id);
      const currentObservation = await zellij.statusSnapshot(state.enabledAgents, intent.target_binding?.agent_id);
      const currentAgent = currentObservation?.agents?.find(agent => agent?.agent_id === intent.target_binding?.agent_id);
      let projected;
      try {
        // Validate the selected item's preconditions as if this in-flight
        // reservation were not yet present. Its own prepared attempt is the
        // side effect we are authorizing; dependency evidence and all other
        // occupancy/results remain in the projection.
        const preReservationAttempts = inventory.attempts.filter(attempt => attempt.attempt_id !== intent.attempt_id);
        projected = projectBacklog({ scope: current, items: inventory.items, attempts: preReservationAttempts, inventory_complete: true, policy_revision: inventory.policy_revision });
      } catch { projected = null; }
      const projection = projected?.items?.find(candidate => candidate.id === intent.work_item_id);
      const dependenciesReady = Array.isArray(item?.depends_on) && item.depends_on.every(dependencyId => projected?.items?.find(candidate => candidate.id === dependencyId)?.state === 'accepted');
      if (inventory.complete !== true || inventory.generation !== intent.payload.inventory_generation || !item ||
          item.reservation_generation !== intent.payload.reservation_generation ||
          JSON.stringify(item.target_binding) !== JSON.stringify(intent.target_binding) || !isStrictIdleStart(currentAgent, intent.target_binding?.agent_id) || item.input_readiness !== 'ready' || item.target_grant !== true ||
          !currentAttempt || !['queued', 'prepared'].includes(currentAttempt.state) || !projection || projection.state !== 'pending' || !dependenciesReady) {
        throw new Error('supervisor inventory, target grant, or readiness changed before receiver authorization');
      }
      return { scope: current, plan_revision: plan.revision, policy_revision: plan.policy_revision, inventory_generation: inventory.generation, reservation_generation: item.reservation_generation, target_binding: item.target_binding, input_readiness: item.input_readiness, target_grant: item.target_grant, owner_id, fence_generation, runtime_fence };
    };
    const deliver = async ({ intent, context }) => {
      if (typeof context?.runtime_fence === 'function') context.runtime_fence();
      if (!dispatchEnabled()) throw new Error('supervisor dispatch gate is disabled');
      const current = scopeFor(state);
      if (JSON.stringify(current) !== JSON.stringify(intent.scope) || (context?.scope && JSON.stringify(context.scope) !== JSON.stringify(current))) throw new Error('supervisor scope changed before delivery');
      const binding = intent.target_binding;
      if (!binding?.agent_id || !state.enabledAgents.includes(binding.agent_id)) throw new Error('target agent is no longer enabled');
      const target = await (zellij.authorizationTargetAsync || zellij.authorizationTarget)(binding.agent_id, state.enabledAgents);
      if (identityOf(target) !== binding.agent_instance_id || target.session_id !== binding.session_id) throw new Error('target identity changed before delivery');
      const fresh = await zellij.statusSnapshot(state.enabledAgents, binding.agent_id);
      const status = fresh?.agents?.[0];
      if (!isStrictIdleStart(status, binding.agent_id) || !dispatchEnabled() ||
          !state.enabledAgents.includes(binding.agent_id) || JSON.stringify(scopeFor(state)) !== JSON.stringify(intent.scope)) throw new Error('target is no longer strictly idle and safe to start');
      return createTask({ zellij, agentId: binding.agent_id, enabledAgents: state.enabledAgents, text: intent.payload.objective, projectRoot: state.projectRoot, correlationKey: intent.attempt_id, strictIdleStart: true, authorityScope: current, authorityBinding: binding, authorization: observedTarget => {
        if (typeof context?.runtime_fence === 'function') context.runtime_fence();
        if (!dispatchEnabled()) throw new Error('supervisor dispatch gate is disabled');
        const authorizedScope = scopeFor(state);
        const currentPlan = pilot.planStore.read();
        if (JSON.stringify(authorizedScope) !== JSON.stringify(intent.scope) || currentPlan.revision !== intent.payload.plan_revision || currentPlan.policy_revision !== intent.payload.policy_revision) throw new Error('supervisor authorization changed before task side effect');
        // The terminal controller supplies the target from its own fresh
        // inventory. Rechecking the external CLI here would reopen the
        // composer-to-effect window after the final screen capture.
        const validate = currentTarget => {
          if (typeof context?.runtime_fence === 'function') context.runtime_fence();
          if (!dispatchEnabled() || !state.enabledAgents.includes(binding.agent_id) ||
              JSON.stringify(scopeFor(state)) !== JSON.stringify(intent.scope) ||
              pilot.planStore.read().revision !== currentPlan.revision ||
              pilot.planStore.read().policy_revision !== currentPlan.policy_revision ||
              currentTarget?.agent_id !== binding.agent_id ||
              identityOf(currentTarget) !== binding.agent_instance_id || currentTarget.session_id !== binding.session_id) throw new Error('supervisor target identity changed before task side effect');
          return { enabled: true, project_root: state.projectRoot, read_only: state.readOnly === true, target_binding: binding, plan_revision: currentPlan.revision, policy_revision: currentPlan.policy_revision };
        };
        if (observedTarget) return validate(observedTarget);
        // Compatibility with injected offline test controllers; production
        // controllers always supply their own observed target.
        if (zellij.asyncInventoryOnly) throw new Error('fresh target authorization proof required');
        return Promise.resolve((zellij.authorizationTargetAsync || zellij.authorizationTarget)(binding.agent_id, state.enabledAgents)).then(validate);
      } });
    };
    pilot = createSupervisorPilot({ scope, files: { root }, inventoryAdapter, backlogProjector: projectBacklog, deliver, delivery_mode: 'async', contextProvider: freshContext, projectRoot: state.projectRoot, enabledAgents: state.enabledAgents, zellij, enabled: dispatchEnabled(), dispatch_enabled: dispatchEnabled(), targetBindingResolver: item => item.target_binding });
    pilotKey = key;
    return pilot;
  }

  return {
    async status() {
      try { return await ensurePilot().service.status({ includeSnapshot: true }); }
      catch (error) { if (['NOT_FOUND', 'SUPERVISOR_SCOPE_UNBOUND'].includes(error?.code)) return { state: 'observe', reason: error.code === 'NOT_FOUND' ? 'supervisor_plan_uninitialized' : 'supervisor_scope_unbound', enabled: enabled(), dispatch_enabled: dispatchEnabled() }; throw error; }
    },
    async cycle(options = {}) {
      try { return await ensurePilot().service.cycle(options); }
      catch (error) { if (['NOT_FOUND', 'SUPERVISOR_SCOPE_UNBOUND'].includes(error?.code)) return { state: 'observe', reason: error.code === 'NOT_FOUND' ? 'supervisor_plan_uninitialized' : 'supervisor_scope_unbound', enabled: enabled(), dispatch_enabled: dispatchEnabled() }; throw error; }
    },
    async poll(input = {}) {
      try { return await ensurePilot().service.poll(input); }
      catch (error) { if (['NOT_FOUND', 'SUPERVISOR_SCOPE_UNBOUND'].includes(error?.code)) return { state: 'observe', reason: error.code }; throw error; }
    },
    reconstruct() {
      try { return ensurePilot().service.reconstruct(); }
      catch (error) { if (['NOT_FOUND', 'SUPERVISOR_SCOPE_UNBOUND'].includes(error?.code)) return { state: 'observe', reason: error.code }; throw error; }
    },
    scope() { return scopeFor(state); },
    enabled,
    dispatchEnabled
  };
}

module.exports = { createSupervisorServerAdapter, scopeFor, storageFor };
