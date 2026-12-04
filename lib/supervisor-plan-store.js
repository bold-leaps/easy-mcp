'use strict';

const path = require('path');
const { createHash } = require('crypto');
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
  if (state.manifest_digest !== undefined && (typeof state.manifest_digest !== 'string' || !/^[a-f0-9]{64}$/.test(state.manifest_digest))) fail('INVALID_PLAN_STATE', 'manifest digest is invalid');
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

// Digest only the operational definition, not review evidence, mutable state,
// documentation paths or property ordering of the source JSON.
function manifestDefinition(manifest, scope) {
  if (!manifest || manifest.schema_version !== 1 || !Number.isSafeInteger(manifest.criteria_revision) || manifest.criteria_revision < 0 ||
      typeof manifest.purpose !== 'string' || !/not a grant|not a completion|not a dispatch authorization/i.test(manifest.purpose) ||
      !Array.isArray(manifest.items) || !manifest.items.length || manifest.items.length > MAX_RECORDS) fail('INVALID_MANIFEST', 'manifest is not an objective-only acceptance manifest');
  const bounded = (value, max) => typeof value === 'string' && value.length > 0 && value.length <= max && value.trim() === value && !/[\x00-\x1f\x7f]/.test(value);
  const work_items = manifest.items.map(item => {
    if (!item || !bounded(item.id, 231) || !bounded(item.objective, 4000) || !bounded(item.acceptance_scope, 512) ||
        !Number.isSafeInteger(item.criteria_revision) || item.criteria_revision < 0 ||
        !Number.isSafeInteger(item.priority) || item.priority < 0 || item.priority > 1000 ||
        !Array.isArray(item.depends_on) || item.depends_on.length > MAX_RECORDS || item.depends_on.some(id => !bounded(id, 231))) fail('INVALID_MANIFEST', 'invalid operational criterion');
    return { id: item.id, objective_id: `manifest:${item.id}`, text: item.objective, state: 'pending', depends_on: [...item.depends_on], acceptance_scope: item.acceptance_scope, criteria_revision: item.criteria_revision, priority: item.priority };
  });
  const objectives = work_items.map(item => ({ id: item.objective_id, text: item.text, state: 'pending' }));
  const definition = { policy_revision: manifest.criteria_revision, objectives, work_items };
  validateState({ schema_version: 1, revision: 0, scope, ...definition, dependencies: [], acceptance: [] }, scope);
  return { ...definition, manifest_digest: createHash('sha256').update(JSON.stringify(definition)).digest('hex') };
}

function sameDefinition(a, b, compareDependencies = true) {
  return ['id', 'objective_id', 'text', 'acceptance_scope', 'criteria_revision', 'priority'].every(key => a[key] === b[key]) &&
    (!compareDependencies || JSON.stringify(a.depends_on) === JSON.stringify(b.depends_on));
}

function assertManifestMatch(current, definition, allowCustom) {
  if (current.policy_revision !== definition.policy_revision ||
      (current.manifest_digest !== undefined && current.manifest_digest !== definition.manifest_digest) ||
      (!allowCustom && (current.work_items.length !== definition.work_items.length ||
        current.objectives.length !== definition.objectives.length)) ||
      definition.work_items.some(item => !current.work_items.some(existing => sameDefinition(existing, item))) ||
      definition.objectives.some(objective => !current.objectives.some(existing => existing.id === objective.id && existing.text === objective.text))) fail('MANIFEST_CONFLICT', 'initialized plan conflicts with manifest');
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
    const definition = manifestDefinition(manifest, this.scope);
    const state = validateState({ ...this.empty(), ...definition }, this.scope);
    const prior = readJson(this.file, MAX_BYTES, null);
    if (prior != null) {
      const checked = validateState(prior, this.scope);
      assertManifestMatch(checked, definition, false);
      return { state: checked, idempotent: true };
    }
    updateJson(this.file, MAX_BYTES, null, current => { if (current != null) fail('REVISION_CONFLICT', 'plan was initialized concurrently'); return state; });
    return { state: clone(state), idempotent: false };
  }
  // An explicit offline migration operation, never called by seedManifest.
  // Caller must establish runtime and lease quiescence before calling it.
  migrateManifest({ previous_manifest, next_manifest, expected_revision }) {
    const previous = manifestDefinition(previous_manifest, this.scope);
    const next = manifestDefinition(next_manifest, this.scope);
    if (next.policy_revision !== previous.policy_revision + 1) fail('MANIFEST_CONFLICT', 'migration must advance the manifest revision by one');
    const oldIds = new Set(previous.work_items.map(item => item.id));
    const newItems = next.work_items.filter(item => !oldIds.has(item.id));
    const newIds = new Set(newItems.map(item => item.id));
    if (!newItems.length) fail('MANIFEST_CONFLICT', 'migration must add acceptance criteria');
    for (const old of previous.work_items) {
      const replacement = next.work_items.find(item => item.id === old.id);
      if (!replacement || !sameDefinition(old, replacement, false)) fail('MANIFEST_CONFLICT', 'migration changes or removes an existing criterion');
      const deps = replacement.depends_on;
      if (JSON.stringify(deps.slice(0, old.depends_on.length)) !== JSON.stringify(old.depends_on) ||
          deps.slice(old.depends_on.length).some(id => !newIds.has(id)) ||
          (deps.length !== old.depends_on.length && old.id !== 'p-release-evidence')) fail('MANIFEST_CONFLICT', 'migration changes existing dependencies');
    }
    return this.mutate(expected_revision, current => {
      assertManifestMatch(current, previous, true);
      for (const item of newItems) {
        if (current.work_items.some(existing => existing.id === item.id) || current.objectives.some(existing => existing.id === item.objective_id)) fail('MANIFEST_CONFLICT', 'migration collides with existing custom work');
      }
      for (const item of current.work_items) {
        const replacement = next.work_items.find(candidate => candidate.id === item.id);
        if (oldIds.has(item.id)) item.depends_on = clone(replacement.depends_on);
      }
      current.work_items.push(...clone(newItems));
      current.objectives.push(...clone(next.objectives.filter(objective => newItems.some(item => item.objective_id === objective.id))));
      current.policy_revision = next.policy_revision;
      current.manifest_digest = next.manifest_digest;
      return current;
    });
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
