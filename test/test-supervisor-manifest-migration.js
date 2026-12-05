'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { SupervisorPlanStore } = require('../lib/supervisor-plan-store');
const { projectBacklog } = require('../lib/supervisor-backlog');
const v1 = require('../docs/plans/acceptance-backlog-v1.json');
const v2 = require('../docs/plans/acceptance-backlog-v2.json');

const scope = { installation_id: 'fixture-install', workspace_id: '/fixture', supervisor_scope: 'fixture-supervisor' };
const clone = value => JSON.parse(JSON.stringify(value));
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-manifest-migration-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return new SupervisorPlanStore({ scope, file: path.join(dir, 'plan.json') });
}
const conflict = error => error.code === 'MANIFEST_CONFLICT';

test('seed binds operational identity, not merely revision and item count', t => {
  const store = fixture(t);
  const first = store.seedManifest(v1);
  assert.match(first.state.manifest_digest, /^[a-f0-9]{64}$/);
  assert.equal(first.idempotent, false);
  assert.equal(store.seedManifest(v1).idempotent, true);
  const same = clone(v1);
  same.items[0].design = 'renamed-document.md';
  assert.equal(store.seedManifest(same).idempotent, true);
  const extraObjectiveStore = fixture(t);
  extraObjectiveStore.seedManifest(v1);
  extraObjectiveStore.mutate(0, state => {
    state.objectives.push({ id: 'custom-objective', text: 'Custom', state: 'pending' });
    return state;
  });
  assert.throws(() => extraObjectiveStore.seedManifest(v1), conflict);
  for (const change of [
    item => { item.objective += ' Changed.'; },
    item => { item.acceptance_scope += ':changed'; },
    item => { item.criteria_revision++; },
    item => { item.priority--; },
  ]) {
    const changed = clone(v1); change(changed.items[0]);
    assert.throws(() => store.seedManifest(changed), conflict);
  }
  assert.throws(() => store.seedManifest(v2), conflict);
  assert.deepEqual(store.read(), first.state);
});

test('legacy store may be recognized only by exact definition without silent writes', t => {
  const store = fixture(t);
  store.seedManifest(v1);
  store.mutate(0, state => { delete state.manifest_digest; state.work_items[0].state = 'in_progress'; return state; });
  const old = store.read();
  assert.equal(store.seedManifest(v1).idempotent, true);
  assert.deepEqual(store.read(), old);
  const changed = clone(v1); changed.items[0].objective += ' Changed.';
  assert.throws(() => store.seedManifest(changed), conflict);
  const migrated = store.migrateManifest({ previous_manifest: v1, next_manifest: v2, expected_revision: old.revision }).state;
  assert.equal(migrated.work_items[0].state, 'in_progress');
  assert.match(migrated.manifest_digest, /^[a-f0-9]{64}$/);
});

test('explicit migration preserves custom work, prior evidence and states with CAS', t => {
  const store = fixture(t);
  store.seedManifest(v1);
  store.mutate(0, state => {
    state.objectives[0].state = 'in_progress';
    state.work_items[0].state = 'in_progress';
    state.objectives.push({ id: 'custom-objective', text: 'Existing custom work', state: 'in_progress' });
    state.work_items.push({ id: 'custom-item', objective_id: 'custom-objective', text: 'Existing custom task', state: 'in_progress', depends_on: [], acceptance_scope: 'custom', criteria_revision: 1, priority: 500 });
    return state;
  });
  store.accept({ expected_revision: 1, id: 'prior-review', item_id: v1.items[1].id, criteria_revision: 1, outcome: 'accepted', evidence: 'Independent fixture evidence', independent: true });
  const old = store.read();
  assert.throws(() => store.migrateManifest({ previous_manifest: v1, next_manifest: v2, expected_revision: 1 }), e => e.code === 'REVISION_CONFLICT');
  assert.deepEqual(store.read(), old);
  const migrated = store.migrateManifest({ previous_manifest: v1, next_manifest: v2, expected_revision: old.revision }).state;
  assert.equal(migrated.revision, old.revision + 1);
  assert.equal(migrated.policy_revision, 2);
  assert.deepEqual(migrated.acceptance, old.acceptance);
  assert.deepEqual(migrated.objectives.slice(0, old.objectives.length), old.objectives);
  for (const item of old.work_items) {
    const actual = migrated.work_items.find(candidate => candidate.id === item.id);
    assert.deepEqual(actual, item.id === 'p-release-evidence' ? { ...item, depends_on: [...item.depends_on, 'p15-release-evidence'] } : item);
  }
  assert.equal(migrated.work_items.length, old.work_items.length + 5);
  assert.ok(migrated.work_items.filter(item => item.id.startsWith('p15-')).every(item => item.state === 'pending'));
  assert.throws(() => store.migrateManifest({ previous_manifest: v1, next_manifest: v2, expected_revision: migrated.revision }), conflict);
  assert.deepEqual(store.read(), migrated);
});

test('migration rejects mutation/removal/collision, dependency drift and malformed input without writes', t => {
  const store = fixture(t);
  store.seedManifest(v1);
  const before = store.read();
  for (const change of [
    m => { m.items[0].objective += ' Changed.'; },
    m => { m.items[0].criteria_revision++; },
    m => { m.items[0].priority--; },
    m => { m.items = m.items.filter(item => item.id !== 'p01-detect'); },
    m => { m.items.at(-1).depends_on.shift(); },
    m => { m.items[0].depends_on.push('p15-taxonomy'); },
    m => { m.items[0].priority = Infinity; },
    m => { m.items[0].depends_on = ['p01-detect']; },
    m => { m.items[0].acceptance_scope = undefined; },
  ]) {
    const changed = clone(v2); change(changed);
    assert.throws(() => store.migrateManifest({ previous_manifest: v1, next_manifest: changed, expected_revision: 0 }));
    assert.deepEqual(store.read(), before);
  }
  store.mutate(0, state => {
    state.objectives.push({ id: 'custom', text: 'Custom', state: 'pending' });
    state.work_items.push({ id: 'p15-taxonomy', objective_id: 'custom', text: 'Collision', state: 'pending', depends_on: [], acceptance_scope: 'custom', criteria_revision: 1, priority: 1 });
    return state;
  });
  const collision = store.read();
  assert.throws(() => store.migrateManifest({ previous_manifest: v1, next_manifest: v2, expected_revision: 1 }), conflict);
  assert.deepEqual(store.read(), collision);
});

test('v2 adds exactly five criteria and blocks a previously accepted release until independently verified', t => {
  const store = fixture(t);
  const old = store.seedManifest(v1).state;
  const attempts = old.work_items.map(item => {
    const digest = 'a'.repeat(64);
    const binding = { scope, work_item_id: item.id, attempt_id: 'attempt:' + item.id, task_id: 'task:' + item.id, criteria_revision: item.criteria_revision, acceptance_scope: item.acceptance_scope };
    return { ...binding, state: 'completed', result: { ...binding, state: 'completed', digest },
      review: { ...binding, independent: true, outcome: 'accepted', evidence: 'Fixture independent review', result_digest: digest } };
  });
  function project(state) {
    return projectBacklog({ scope, inventory_complete: true, policy_revision: state.policy_revision,
      items: state.work_items.map(item => ({ ...item, scope, objective: item.text })), attempts });
  }
  assert.equal(project(old).state, 'complete');
  const next = store.migrateManifest({ previous_manifest: v1, next_manifest: v2, expected_revision: 0 }).state;
  assert.equal(store.seedManifest(v2).idempotent, true);
  const after = project(next);
  assert.notEqual(after.state, 'complete');
  assert.equal(after.items.find(item => item.id === 'p-release-evidence').state, 'reconcile');
  assert.equal(after.items.find(item => item.id === 'p-release-evidence').reason, 'dependency_not_verified');
  assert.deepEqual(after.eligible.map(item => item.id), ['p15-taxonomy']);
  assert.deepEqual(next.acceptance, []);
});

test('v3 adds the missing transport/native/restart/reliability gates without erasing evidence', t => {
  const v3 = require('../docs/plans/acceptance-backlog-v3.json');
  const store = fixture(t);
  const old = store.seedManifest(v2).state;
  const attempts = old.work_items.map(item => {
    const binding = { scope, work_item_id: item.id, attempt_id: 'attempt:' + item.id,
      task_id: 'task:' + item.id, criteria_revision: item.criteria_revision,
      acceptance_scope: item.acceptance_scope };
    return { ...binding, state: 'completed', result: { ...binding, state: 'completed', digest: 'a'.repeat(64) },
      review: { ...binding, independent: true, outcome: 'accepted', evidence: 'Fixture independent review', result_digest: 'a'.repeat(64) } };
  });
  const project = state => projectBacklog({ scope, inventory_complete: true, policy_revision: state.policy_revision,
    items: state.work_items.map(item => ({ ...item, scope, objective: item.text })), attempts });
  assert.equal(project(old).state, 'complete');
  const next = store.migrateManifest({ previous_manifest: v2, next_manifest: v3, expected_revision: 0 }).state;
  assert.equal(next.policy_revision, 3);
  assert.equal(next.work_items.length, old.work_items.length + 10);
  const fresh = next.work_items.filter(item => !old.work_items.some(prior => prior.id === item.id));
  assert.ok(fresh.every(item => item.state === 'pending'));
  assert.ok(fresh.some(item => item.id === 'p14-delivery'));
  assert.ok(fresh.some(item => item.id === 'p-native-first-dispatch'));
  assert.notEqual(project(next).state, 'complete');
  assert.equal(project(next).items.find(item => item.id === 'p-release-evidence').state, 'reconcile');
  assert.equal(store.seedManifest(v3).idempotent, true);
});
