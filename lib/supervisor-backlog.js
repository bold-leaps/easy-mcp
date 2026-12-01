'use strict';

// Plan 12 advisory backlog projection. No transport, ownership, or live grants.
// A caller must supply complete, independently verified scoped evidence.
const MAX_ITEMS = 256;
const MAX_ATTEMPTS = 1024;
const MAX_BYTES = 512 * 1024;
const TERMINAL = new Set(['completed', 'failed', 'cancelled']);
const REVIEW_OUTCOMES = new Set(['accepted', 'rejected', 'needs_followup']);
const string = (v, max = 240) => typeof v === 'string' && v.length > 0 && v.length <= max && !/[\x00-\x1f\x7f]/.test(v) && v.trim() === v;
const revision = v => Number.isSafeInteger(v) && v >= 0;
const sha = v => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v);
const object = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const key = (v) => JSON.stringify([v.installation_id, v.workspace_id, v.supervisor_scope]);
const validScope = v => object(v) && ['installation_id', 'workspace_id', 'supervisor_scope'].every(k => string(v[k]));
const sameScope = (a,b) => validScope(a) && validScope(b) && key(a) === key(b);
const invalid = reason => ({ state: 'blocked', reason, items: [], eligible: [] });
function order(a,b) { return b.priority - a.priority || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0); }
function validItem(v, scope) {
  return object(v) && sameScope(v.scope, scope) && string(v.id) &&
    string(v.objective, 4096) && string(v.acceptance_scope, 512) &&
    revision(v.criteria_revision) && Number.isSafeInteger(v.priority) && v.priority >= 0 && v.priority <= 1000 &&
    Array.isArray(v.depends_on) && v.depends_on.length <= MAX_ITEMS &&
    new Set(v.depends_on).size === v.depends_on.length && v.depends_on.every(x => string(x) && x !== v.id);
}
function boundEvidence(record, attempt, scope) {
  return object(record) && record.independent === true &&
    sameScope(record.scope,scope) && record.task_id === attempt.task_id &&
    record.attempt_id === attempt.attempt_id && record.work_item_id === attempt.work_item_id &&
    record.criteria_revision === attempt.criteria_revision &&
    record.acceptance_scope === attempt.acceptance_scope && string(record.evidence,2048);
}
function validAttempt(a, item, scope) {
  if (!object(a) || !sameScope(a.scope, scope) || !string(a.attempt_id) ||
      !(string(a.task_id) || (a.task_id === null && ['queued','prepared','uncertain','refused'].includes(a.state))) ||
      !string(a.work_item_id) || a.work_item_id !== item.id || !revision(a.criteria_revision) ||
      !string(a.acceptance_scope,512) || !['queued','prepared','submitted','uncertain','refused','acknowledged','running',...TERMINAL].includes(a.state)) return false;
  // Only an authoritative record can describe terminal outcomes.
  if (TERMINAL.has(a.state)) {
    if (!object(a.result) || a.result.state !== a.state || a.result.task_id !== a.task_id ||
        a.result.attempt_id !== a.attempt_id || !sha(a.result.digest)) return false;
  } else if (a.result != null) return false;
  if (a.review != null) {
    const r = a.review;
    if (!TERMINAL.has(a.state) || !boundEvidence(r,a,scope) || !REVIEW_OUTCOMES.has(r.outcome) ||
        r.result_digest !== a.result.digest) return false;
    if (r.outcome === 'accepted' && a.state !== 'completed') return false;
  }
  // An immutable review is not an implicit authorization to retry. Require a
  // separate, exactly bound supersession decision after review, or evidence
  // that a refused transport had no side effect. Never supersede uncertainty.
  if (a.disposition != null) {
    const d = a.disposition;
    if (!boundEvidence(d,a,scope) || d.outcome !== 'superseded') return false;
    if (TERMINAL.has(a.state)) {
      if (!a.review || d.result_digest !== a.result.digest) return false;
      if (a.review.outcome === 'accepted' && a.criteria_revision === item.criteria_revision &&
          a.acceptance_scope === item.acceptance_scope) return false;
    } else if (a.state !== 'refused' || d.no_side_effect_verified !== true || d.result_digest != null) return false;
  }
  return true;
}
function projectBacklog(input = {}) {
  if (!object(input)) return invalid('invalid_inventory');
  const { scope, items, attempts, inventory_complete, policy_revision } = input;
  if (!validScope(scope) || !revision(policy_revision)) return invalid('invalid_scope_or_policy');
  if (inventory_complete !== true) return invalid('incomplete_inventory');
  if (!Array.isArray(items) || items.length === 0 || items.length > MAX_ITEMS || !Array.isArray(attempts) || attempts.length > MAX_ATTEMPTS) return invalid('invalid_inventory');
  try {
    if (Buffer.byteLength(JSON.stringify({items,attempts})) > MAX_BYTES) return invalid('inventory_too_large');
  } catch { return invalid('invalid_inventory'); }
  const byId = new Map(), byItem = new Map(), seenAttempt = new Set(), seenTask = new Set();
  for (const item of items) {
    if (!validItem(item,scope) || byId.has(item.id)) return invalid('invalid_work_item');
    byId.set(item.id,item); byItem.set(item.id,[]);
  }
  for (const item of items) if (item.depends_on.some(id => !byId.has(id))) return invalid('missing_dependency');
  const visiting = new Set(), visited = new Set();
  function cycle(id) {
    if (visiting.has(id)) return true;
    if (visited.has(id)) return false;
    visiting.add(id);
    for (const dep of byId.get(id).depends_on) if (cycle(dep)) return true;
    visiting.delete(id); visited.add(id); return false;
  }
  for (const item of items) if (cycle(item.id)) return invalid('dependency_cycle');
  for (const attempt of attempts) {
    const item = byId.get(attempt?.work_item_id);
    if (!item || !validAttempt(attempt,item,scope) || seenAttempt.has(attempt.attempt_id) || (attempt.task_id !== null && seenTask.has(attempt.task_id))) return invalid('invalid_attempt_evidence');
    seenAttempt.add(attempt.attempt_id);
    if (attempt.task_id !== null) seenTask.add(attempt.task_id);
    byItem.get(item.id).push(attempt);
  }
  const projections = new Map();
  for (const item of items) {
    const history = byItem.get(item.id).filter(a => a.disposition == null);
    // Historical criteria never implicitly accept the current revision, and
    // unresolved earlier attempts still block new side effects.
    const accepted = history.filter(a => a.criteria_revision === item.criteria_revision && a.acceptance_scope === item.acceptance_scope && a.review?.outcome === 'accepted');
    const unresolved = history.filter(a => a.review?.outcome !== 'accepted');
    const obsoleteAcceptance = history.filter(a => a.review?.outcome === 'accepted' && !accepted.includes(a));
    let state, reason;
    if (unresolved.length > 1 || accepted.length > 1 || (accepted.length && (unresolved.length || obsoleteAcceptance.length))) {
      state = 'reconcile'; reason = 'conflicting_attempts';
    } else if (unresolved.length) {
      const a = unresolved[0];
      state = 'reconcile';
      reason = a.review != null ? 'explicit_supersession_required' : TERMINAL.has(a.state) ? 'independent_review_required' : 'unresolved_attempt';
    } else if (accepted.length === 1) {
      state = 'accepted'; reason = 'verified_current_criteria';
    } else if (history.some(a => a.review?.outcome === 'accepted')) {
      state = 'reconcile'; reason = 'criteria_changed_review_required';
    } else {
      state = 'pending'; reason = 'no_unresolved_attempt';
    }
    projections.set(item.id,{id:item.id,state,reason,priority:item.priority,criteria_revision:item.criteria_revision});
  }
  const memo = new Map();
  function dependencyAccepted(id) {
    if (memo.has(id)) return memo.get(id);
    const ok = projections.get(id).state === 'accepted' && byId.get(id).depends_on.every(dependencyAccepted);
    memo.set(id,ok); return ok;
  }
  for (const item of items) {
    const p = projections.get(item.id);
    const blocked = item.depends_on.filter(id => !dependencyAccepted(id));
    if (blocked.length && (p.state === 'pending' || p.state === 'accepted')) {
      p.state = p.state === 'accepted' ? 'reconcile' : 'blocked';
      p.reason = 'dependency_not_verified'; p.dependencies = blocked;
    }
  }
  const projected = [...projections.values()].sort(order);
  const eligible = projected.filter(v => v.state === 'pending').map(v => ({...v, objective:byId.get(v.id).objective, acceptance_scope:byId.get(v.id).acceptance_scope}));
  return {state:projected.every(v => v.state === 'accepted') ? 'complete' : eligible.length ? 'actionable' : 'blocked',
    policy_revision, items:projected, eligible};
}
module.exports = { projectBacklog, MAX_ITEMS, MAX_ATTEMPTS, MAX_BYTES };
