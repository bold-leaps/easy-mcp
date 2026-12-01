'use strict';

const path = require('path');
const { storageRoot, readJson, updateJson } = require('./persistent-store');
const { validateScope, LedgerError } = require('./supervisor-ledger');

const ROOT = path.join(storageRoot(), 'supervisor-plans');
const DEFAULT_FILE = path.join(ROOT, 'plan.json');
const MAX_BYTES = 256 * 1024;
const MAX_RECORDS = 256;
const STATES = new Set(['pending', 'in_progress', 'completed', 'blocked']);
function clone(value) { return JSON.parse(JSON.stringify(value)); }
function fail(code, message) { throw new LedgerError(code, message); }
function text(value, name, max = 240) { if (typeof value !== 'string' || !value.trim() || value.length > max || value.includes('\0')) fail('INVALID_PLAN', `${name} is invalid`); return value; }
function scopeEqual(a, b) { return a?.installation_id === b?.installation_id && a?.workspace_id === b?.workspace_id && a?.supervisor_scope === b?.supervisor_scope; }
function validateState(state, expectedScope) {
  if (!state || state.schema_version !== 1 || !Number.isSafeInteger(state.revision) || state.revision < 0 || !Number.isSafeInteger(state.policy_revision) || state.policy_revision < 0 || !scopeEqual(state.scope, expectedScope)) fail('INVALID_PLAN_STATE', 'plan state is invalid or outside scope');
  for (const [name, records] of [['objectives', state.objectives], ['work_items', state.work_items], ['dependencies', state.dependencies], ['acceptance', state.acceptance]]) if (!Array.isArray(records) || records.length > MAX_RECORDS) fail('INVALID_PLAN_STATE', `${name} is invalid or exceeds capacity`);
  const ids = new Set();
  for (const objective of state.objectives) { const id = text(objective.id, 'objective.id'); if (ids.has(id)) fail('INVALID_PLAN_STATE', 'duplicate objective'); ids.add(id); text(objective.text, 'objective.text', 4000); if (!STATES.has(objective.state)) fail('INVALID_PLAN_STATE', 'objective state is invalid'); }
  const itemIds = new Set();
  for (const item of state.work_items) { const id = text(item.id, 'work_item.id'); if (itemIds.has(id)) fail('INVALID_PLAN_STATE', 'duplicate work item'); itemIds.add(id); const objectiveId = text(item.objective_id, 'work_item.objective_id'); if (!ids.has(objectiveId)) fail('INVALID_PLAN_STATE', 'work item references unknown objective'); text(item.text, 'work_item.text', 4000); if (!STATES.has(item.state)) fail('INVALID_PLAN_STATE', 'work item state is invalid'); if (!Array.isArray(item.depends_on) || new Set(item.depends_on).size !== item.depends_on.length || item.depends_on.some(id => !itemIds.has(id) && !state.work_items.some(candidate => candidate.id === id))) fail('INVALID_PLAN_STATE', 'work item dependencies are invalid'); }
  const visiting = new Set(); const visited = new Set();
  const visit = id => { if (visiting.has(id)) fail('INVALID_PLAN_STATE', 'work item dependency cycle'); if (visited.has(id)) return; visiting.add(id); const item = state.work_items.find(candidate => candidate.id === id); for (const dependency of item.depends_on) visit(dependency); visiting.delete(id); visited.add(id); };
  for (const item of state.work_items) visit(item.id);
  for (const dependency of state.dependencies) { text(dependency.id, 'dependency.id'); text(dependency.project_root, 'dependency.project_root', 2000); if (!STATES.has(dependency.state)) fail('INVALID_PLAN_STATE', 'dependency state is invalid'); text(dependency.verification, 'dependency.verification'); }
  const acceptanceIds = new Set();
  for (const record of state.acceptance) { const id = text(record.id, 'acceptance.id'); if (acceptanceIds.has(id)) fail('INVALID_PLAN_STATE', 'duplicate acceptance record'); acceptanceIds.add(id); const itemId = text(record.item_id, 'acceptance.item_id'); const item = state.work_items.find(candidate => candidate.id === itemId); if (!item || record.criteria_revision !== item.criteria_revision) fail('INVALID_PLAN_STATE', 'acceptance criteria are not current'); if (record.independent !== true) fail('INVALID_PLAN_STATE', 'acceptance must be independent'); if (!['accepted', 'rejected', 'needs_followup'].includes(record.outcome)) fail('INVALID_PLAN_STATE', 'acceptance outcome is invalid'); text(record.evidence, 'acceptance.evidence', 4000); }
  if (Buffer.byteLength(JSON.stringify(state)) > MAX_BYTES) fail('SIZE_LIMIT', 'plan state exceeds capacity');
  return clone(state);
}

class SupervisorPlanStore {
  constructor({ scope, file = DEFAULT_FILE } = {}) { this.scope = validateScope(scope); this.file = path.resolve(file); }
  empty() { return { schema_version: 1, revision: 0, policy_revision: 0, scope: { ...this.scope }, objectives: [], work_items: [], dependencies: [], acceptance: [] }; }
  read() { const state = readJson(this.file, MAX_BYTES, null); if (state == null) fail('NOT_FOUND', 'plan is not initialized'); return validateState(state, this.scope); }
  create({ objectives = [], work_items = [], dependencies = [] } = {}) {
    const state = validateState({ ...this.empty(), objectives, work_items, dependencies }, this.scope);
    const prior = readJson(this.file, MAX_BYTES, null);
    if (prior != null) { const checked = validateState(prior, this.scope); return { state: checked, idempotent: true }; }
    updateJson(this.file, MAX_BYTES, null, current => { if (current != null) fail('REVISION_CONFLICT', 'plan was initialized concurrently'); return state; });
    return { state: clone(state), idempotent: false };
  }
  seedManifest(manifest) {
    if (!manifest || manifest.schema_version !== 1 || !Number.isSafeInteger(manifest.criteria_revision) || manifest.criteria_revision < 0 || typeof manifest.purpose !== 'string' || !/not a grant|not a completion|not a dispatch authorization/i.test(manifest.purpose) || !Array.isArray(manifest.items) || manifest.items.length === 0) fail('INVALID_MANIFEST', 'manifest is not an objective-only acceptance manifest');
    const objectives = manifest.items.map(item => ({ id: `manifest:${item.id}`, text: item.objective, state: 'pending' }));
    const work_items = manifest.items.map(item => ({ id: item.id, objective_id: `manifest:${item.id}`, text: item.objective, state: 'pending', depends_on: item.depends_on, acceptance_scope: item.acceptance_scope, criteria_revision: item.criteria_revision, priority: item.priority }));
    const state = validateState({ ...this.empty(), policy_revision: manifest.criteria_revision, objectives, work_items, dependencies: [] }, this.scope);
    const prior = readJson(this.file, MAX_BYTES, null);
    if (prior != null) { const checked = validateState(prior, this.scope); if (checked.policy_revision !== manifest.criteria_revision || checked.work_items.length !== work_items.length) fail('MANIFEST_CONFLICT', 'initialized plan conflicts with manifest'); return { state: checked, idempotent: true }; }
    updateJson(this.file, MAX_BYTES, null, current => { if (current != null) fail('REVISION_CONFLICT', 'plan was initialized concurrently'); return state; });
    return { state: clone(state), idempotent: false };
  }
  mutate(expected_revision, updater) {
    let output;
    const state = updateJson(this.file, MAX_BYTES, null, current => {
      if (current == null) fail('NOT_FOUND', 'plan is not initialized');
      const currentState = validateState(current, this.scope);
      if (currentState.revision !== expected_revision) fail('REVISION_CONFLICT', 'plan revision precondition failed');
      const next = updater(clone(currentState));
      if (currentState.revision >= Number.MAX_SAFE_INTEGER) fail('REVISION_OVERFLOW', 'plan revision cannot advance');
      next.revision = currentState.revision + 1;
      output = validateState(next, this.scope);
      return output;
    });
    return { state: validateState(state, this.scope), output };
  }
  accept({ expected_revision, id, item_id, criteria_revision, outcome, evidence, independent = false }) { return this.mutate(expected_revision, state => { state.acceptance.push({ id: text(id, 'acceptance.id'), item_id: text(item_id, 'acceptance.item_id'), criteria_revision, outcome: text(outcome, 'acceptance.outcome'), evidence: text(evidence, 'acceptance.evidence', 4000), independent }); return state; }); }
}

module.exports = { SupervisorPlanStore, DEFAULT_FILE, MAX_BYTES };
