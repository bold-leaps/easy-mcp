'use strict';

// Plan 12 reference decision engine. Pure, advisory, no I/O or authority.
// Callers must reconcile durable records and revalidate grants/target before
// any side effect. A terminal observation cannot change a task's lifecycle.
const TERMINAL = new Set(['completed', 'failed', 'cancelled']);
const ACTIVE = new Set(['submitted', 'acknowledged', 'running']);
const VERIFICATIONS = new Set(['verified', 'rejected']);
const INTENT_STATES = new Set(['prepared', 'queued', 'submitted', 'acknowledged', 'uncertain', 'resolved', 'refused']);
const DEPENDENCY_STATES = new Set([...ACTIVE, ...TERMINAL, 'accepted', 'unknown']);
const DEPENDENCY_VERIFICATIONS = new Set(['verified', 'unverified', 'rejected', 'unknown']);
const nonempty = value => typeof value === 'string' && value.trim().length > 0;
const generation = value => Number.isSafeInteger(value) && value >= 0;

function validTarget(record) {
  return nonempty(record?.agent_id) && nonempty(record.project_root) &&
    nonempty(record.target_signature) && nonempty(record.target_identity) &&
    generation(record.workspace_generation);
}

function sameTarget(left, right) {
  return validTarget(left) && validTarget(right) &&
    ['agent_id', 'project_root', 'target_signature', 'target_identity', 'workspace_generation']
      .every(key => left[key] === right[key]);
}

function validInventory(tasks, intents) {
  if (!Array.isArray(tasks) || !Array.isArray(intents)) return false;
  const taskIds = new Set();
  for (const task of tasks) {
    if (!validTarget(task) || !nonempty(task.task_id) || taskIds.has(task.task_id) ||
        !nonempty(task.work_item_id) || !nonempty(task.acceptance_scope) ||
        !(ACTIVE.has(task.state) || TERMINAL.has(task.state) || task.state === 'unknown')) return false;
    taskIds.add(task.task_id);
  }
  const intentIds = new Set();
  for (const intent of intents) {
    if (!validTarget(intent) || !nonempty(intent.intent_id) || intentIds.has(intent.intent_id) ||
        !nonempty(intent.item_id) || !INTENT_STATES.has(intent.state)) return false;
    intentIds.add(intent.intent_id);
  }
  return true;
}

function validDependencies(dependencies, projectRoot, dependsOn) {
  if (!Array.isArray(dependencies) || !Array.isArray(dependsOn)) return false;
  const ids = new Set();
  for (const dependency of dependencies) {
    if (!dependency || dependency.project_root !== projectRoot || !nonempty(dependency.id) ||
        ids.has(dependency.id) || !DEPENDENCY_STATES.has(dependency.state) ||
        !DEPENDENCY_VERIFICATIONS.has(dependency.verification)) return false;
    ids.add(dependency.id);
  }
  const required = new Set();
  for (const id of dependsOn) {
    if (!nonempty(id) || required.has(id) || !ids.has(id)) return false;
    required.add(id);
  }
  return true;
}

function verificationMatches(task) {
  const v = task.supervisor_verification;
  return VERIFICATIONS.has(v?.outcome) && v.project_root === task.project_root &&
    typeof task.target_signature === 'string' && task.target_signature.length > 0 &&
    v.target_signature === task.target_signature &&
    nonempty(v.evidence) && nonempty(task.acceptance_scope) &&
    v.scope === task.acceptance_scope;
}
const MAX_OBSERVATION_AGE_MS = 15_000;

function decision(action, reason, extra = {}) {
  return { action, reason, ...extra };
}

function validTime(value) {
  return typeof value === 'string' && Number.isFinite(Date.parse(value))
    ? Date.parse(value) : NaN;
}

function freshObservation(agent, now, maxAgeMs) {
  const age = now - validTime(agent?.observed_at);
  return Number.isFinite(age) && Number.isFinite(maxAgeMs) && maxAgeMs >= 0 && age >= 0 && age <= maxAgeMs;
}

function safelyReady(agent) {
  return agent?.status === 'waiting_for_input' &&
    agent.execution_state === 'waiting_for_input' &&
    agent.input_readiness === 'ready' &&
    agent.input_safety === 'safe_to_prompt' &&
    agent.composer_state === 'empty' &&
    agent.draft_present === false &&
    agent.interactive_menu_state === 'none' &&
    agent.background_working === false &&
    Array.isArray(agent.submission_modes) &&
    agent.submission_modes.includes('auto');
}

function uncertainDelivery(task) {
  const delivery = task?.delivery;
  if (!delivery) return true;
  return delivery.delivery_state !== 'submitted' ||
    delivery.transport_state !== 'submitted';
}

// Task must be an authoritative scoped registry record supplied by caller.
// Verification is tied to this exact record. No free-form summaries are used.
function classifyTask(task, agent, { now = Date.now(), maxAgeMs = MAX_OBSERVATION_AGE_MS } = {}) {
  if (!task || !task.task_id || !task.agent_id || !task.project_root) {
    return decision('reconcile', 'missing_task_provenance');
  }
  if (task.result_available === true && TERMINAL.has(task.state) &&
      task.result?.task_id === task.task_id && task.result.state === task.state) {
    const verification = task.supervisor_verification;
    if (task.state === 'completed' && verificationMatches(task) && verification.outcome === 'verified') {
      return decision('accept', 'verified_terminal_result', { task_id: task.task_id });
    }
    if (verificationMatches(task) && verification.outcome === 'rejected') {
      return decision('correct', 'review_rejected', { task_id: task.task_id });
    }
    return decision('review', task.state === 'completed' ? 'terminal_result_unverified' : 'terminal_failure_or_partial', { task_id: task.task_id });
  }
  if (TERMINAL.has(task.state)) return decision('reconcile', 'terminal_claim_without_valid_result');
  if (uncertainDelivery(task)) return decision('reconcile', 'uncertain_delivery_no_resend');
  if (!ACTIVE.has(task.state)) return decision('reconcile', 'unknown_task_lifecycle');
  if (!sameTarget(agent, task)) return decision('reconcile', 'agent_target_continuity_unproven');
  if (!freshObservation(agent, now, maxAgeMs)) {
    return decision('observe', 'missing_or_stale_agent_observation');
  }
  if (safelyReady(agent)) {
    return decision('reconcile', 'idle_with_unresolved_task', { task_id: task.task_id });
  }
  if (agent.interactive_menu_state !== 'none' || agent.draft_present !== false) {
    return decision('hold', 'interactive_input_or_draft');
  }
  if (agent.execution_state === 'working') return decision('continue_independent_work', 'worker_active');
  return decision('observe', 'readiness_unproven');
}

// A proposed next assignment is not authorization. The caller must enforce
// scope, ownership and current grants at dispatch, persist the intent before
// transport, and reconcile its receipt. No automatic replay.
function proposeAssignment({ item, agent, tasks, intents, dependencies, scope,
  now = Date.now(), maxAgeMs = MAX_OBSERVATION_AGE_MS } = {}) {
  if (scope?.single_supervisor_confirmed !== true || scope.assignment_allowed !== true ||
      !nonempty(scope.project_root) || !generation(scope.workspace_generation) ||
      !Array.isArray(scope.agent_ids) || !Array.isArray(scope.agent_bindings)) {
    return decision('hold', 'supervisor_scope_unproven');
  }
  if (!item || typeof item.id !== 'string' || !item.id || item.project_root !== scope.project_root ||
      !agent?.agent_id || !scope.agent_ids.includes(agent.agent_id)) {
    return decision('hold', 'work_or_agent_outside_scope');
  }
  if (scope.inventory_complete !== true || !Array.isArray(tasks) || !Array.isArray(intents) || !Array.isArray(dependencies)) {
    return decision('reconcile', 'incomplete_inventory');
  }
  const bindings = scope.agent_bindings.filter(binding => binding?.agent_id === agent.agent_id);
  if (bindings.length !== 1 || !sameTarget(agent, bindings[0]) ||
      agent.project_root !== scope.project_root || agent.workspace_generation !== scope.workspace_generation) {
    return decision('hold', 'agent_target_continuity_unproven');
  }
  if (!validInventory(tasks, intents)) return decision('reconcile', 'malformed_inventory');
  if (!validDependencies(dependencies, scope.project_root, item.depends_on)) return decision('reconcile', 'malformed_inventory');
  if (tasks.some(t => !t || t.project_root !== scope.project_root) ||
      intents.some(i => !i || i.project_root !== scope.project_root)) {
    return decision('hold', 'mixed_workspace_inventory');
  }
  if (item.state !== 'pending') return decision('hold', 'work_not_pending');
  if (intents.some(i => i.item_id === item.id ||
      (i.agent_id === agent.agent_id && i.state !== 'resolved' && i.state !== 'refused'))) {
    return decision('reconcile', 'unresolved_assignment_intent');
  }
  for (const task of tasks) {
    if (task.agent_id !== agent.agent_id && task.work_item_id !== item.id) continue;
    const outcome = classifyTask(task, agent, { now, maxAgeMs });
    // Accepted work on this item cannot be dispatched a second time.
    if (task.work_item_id === item.id) return decision('reconcile', 'existing_work_item_attempt', { task_id: task.task_id });
    // Even a reviewed failure requires explicit supervisor disposition.
    if (outcome.action !== 'accept') {
      return decision('reconcile', 'agent_has_unresolved_task', { task_id: task.task_id });
    }
  }
  for (const id of item.depends_on) {
    const matches = dependencies.filter(dep => dep?.id === id && dep.project_root === scope.project_root);
    if (matches.length !== 1 || matches[0].state !== 'accepted' ||
        matches[0].verification !== 'verified') {
      return decision('hold', 'dependency_not_verified', { dependency_id: id });
    }
  }
  if (!freshObservation(agent, now, maxAgeMs)) return decision('observe', 'stale_agent_observation');
  if (!safelyReady(agent)) return decision('hold', 'agent_not_safely_ready');
  return decision('propose_assignment', 'eligible_pending_work', { item_id: item.id, agent_id: agent.agent_id });
}

module.exports = { MAX_OBSERVATION_AGE_MS, classifyTask, proposeAssignment };
