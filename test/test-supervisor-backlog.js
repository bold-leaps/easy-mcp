'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { projectBacklog } = require('../lib/supervisor-backlog');

const scope = { installation_id:'server-1', workspace_id:'project-1', supervisor_scope:'owner-1' };
const item = (id, depends_on = [], priority = 100) => ({ scope, id, depends_on, priority, objective:'Implement '+id, acceptance_scope:'accept-'+id, criteria_revision:1 });
const attempt = (work, state = 'running', id = '1') => ({
  scope, work_item_id:work.id, criteria_revision:work.criteria_revision, acceptance_scope:work.acceptance_scope,
  attempt_id:'attempt-'+id, task_id:'task-'+id, state
});
const terminal = (work, state = 'completed', id = '1') => {
  const a = attempt(work,state,id);
  a.result = {state, task_id:a.task_id, attempt_id:a.attempt_id, digest:'a'.repeat(64)};
  return a;
};
const evidence = a => ({
  scope, independent:true, work_item_id:a.work_item_id, task_id:a.task_id, attempt_id:a.attempt_id,
  criteria_revision:a.criteria_revision, acceptance_scope:a.acceptance_scope, evidence:'reviewed exact fixture',
  result_digest:a.result?.digest
});
const reviewed = (a, outcome = 'accepted') => ({...a, review:{...evidence(a),outcome}});
const superseded = a => ({...a, disposition:{...evidence(a),outcome:'superseded'}});
const run = (items, attempts = [], extra = {}) => projectBacklog({scope, items, attempts, inventory_complete:true, policy_revision:2, ...extra});
const ids = result => result.eligible.map(v => v.id);

test('prioritizes eligible independent work deterministically while a dependency waits', () => {
  const a = item('a',[],50), b = item('b',['a'],100), c = item('c',[],70);
  const r = run([b,c,a]);
  assert.equal(r.state,'actionable');
  assert.deepEqual(ids(r),['c','a']);
  assert.equal(r.items.find(v => v.id === 'b').reason,'dependency_not_verified');
});
test('a completed claim needs a matching independent review; acceptance unblocks dependent work', () => {
  const a = item('a'), b = item('b',['a']);
  assert.deepEqual(ids(run([a,b],[terminal(a)])),[]);
  assert.deepEqual(ids(run([a,b],[reviewed(terminal(a))])),['b']);
  assert.equal(run([a,b],[reviewed(terminal(a)),reviewed(terminal(b,'completed','2'))]).state,'complete');
});
test('uncertain, running and unreviewed attempts prohibit duplicate assignment', () => {
  const a = item('a'), b = item('b');
  for (const state of ['prepared','submitted','uncertain','running','refused']) {
    assert.deepEqual(ids(run([a,b],[attempt(a,state)])),['b']);
  }
  assert.deepEqual(ids(run([a,b],[terminal(a,'failed')])),['b']);
});
test('reviewed rejection is immutable and needs explicit supersession before a new attempt', () => {
  const a = item('a');
  const failed = reviewed(terminal(a,'failed'),'rejected');
  assert.equal(run([a],[failed]).items[0].reason,'explicit_supersession_required');
  assert.deepEqual(ids(run([a],[superseded(failed)])),['a']);
  assert.equal(run([a],[superseded(failed),reviewed(terminal(a,'completed','2'))]).state,'complete');
});
test('refused transport can be superseded only with exact no-effect evidence; uncertain cannot', () => {
  const a = item('a'), refused = attempt(a,'refused');
  const disposition = {...evidence(refused),outcome:'superseded',no_side_effect_verified:true};
  assert.deepEqual(ids(run([a],[{...refused,disposition}])),['a']);
  assert.equal(run([a],[{...refused,disposition:{...disposition,no_side_effect_verified:false}}]).reason,'invalid_attempt_evidence');
  assert.equal(run([a],[{...refused,state:'uncertain',disposition}]).reason,'invalid_attempt_evidence');
});
test('criteria changes require explicit review disposition, never inherit earlier acceptance', () => {
  const a = item('a'), b = item('b',['a']);
  const old = reviewed(terminal(a)), updated = {...a,criteria_revision:2};
  assert.equal(run([updated,b],[old]).items.find(v => v.id === 'a').reason,'criteria_changed_review_required');
  assert.deepEqual(ids(run([updated,b],[superseded(old)])),['a']);
  assert.equal(run([a],[superseded(old)]).reason,'invalid_attempt_evidence');
});
test('binds reviews to exact scope, result digest, task and attempt identity', () => {
  const a = item('a'), verified = reviewed(terminal(a));
  for (const changed of [{result_digest:'b'.repeat(64)},{task_id:'other'},{attempt_id:'other'},
    {scope:{...scope,workspace_id:'other'}},{independent:false},{criteria_revision:2},{acceptance_scope:'other'}]) {
    assert.equal(run([a],[{...verified,review:{...verified.review,...changed}}]).reason,'invalid_attempt_evidence');
  }
});
test('rejects duplicate attempts, incomplete inventory, mixed scope, unknown dependencies and cycles', () => {
  const a = item('a'), b = item('b',['a']), x = attempt(a);
  assert.equal(run([a,b],[x,x]).reason,'invalid_attempt_evidence');
  assert.equal(run([a,b],[],{inventory_complete:false}).reason,'incomplete_inventory');
  assert.equal(run([a,b],[{...x,scope:{...scope,installation_id:'other'}}]).reason,'invalid_attempt_evidence');
  assert.equal(run([b]).reason,'missing_dependency');
  assert.equal(run([{...a,depends_on:['b']},b]).reason,'dependency_cycle');
  assert.equal(run([]).reason,'invalid_inventory');
});
test('conflicting attempts require reconciliation and cannot be accepted by priority', () => {
  const a = item('a');
  const r = run([a],[reviewed(terminal(a)),attempt(a,'running','2')]);
  assert.equal(r.items[0].reason,'conflicting_attempts');
  assert.equal(r.state,'blocked');
});
test('acceptance cannot silently satisfy downstream work if upstream evidence is absent', () => {
  const a = item('a'), b = item('b',['a']), c = item('c',['b']);
  const r = run([c,b,a],[reviewed(terminal(b))]);
  assert.deepEqual(ids(r),['a']);
  assert.equal(r.items.find(v => v.id === 'b').state,'reconcile');
  assert.equal(r.items.find(v => v.id === 'c').state,'blocked');
});
test('unassigned reservations use null task IDs without inventing identities or blocking independent work', () => {
  const a = item('a'), b = item('b'), c = item('c');
  const pending = {...attempt(a,'prepared','1'),task_id:null};
  const uncertain = {...attempt(b,'uncertain','2'),task_id:null};
  assert.deepEqual(ids(run([a,b,c],[pending,uncertain])),['c']);
  assert.equal(run([a],[{...pending,state:'submitted'}]).reason,'invalid_attempt_evidence');
  assert.equal(projectBacklog(null).reason,'invalid_inventory');
});
test('new acceptance conflicts with an unsuperseded older acceptance', () => {
  const old = item('a'), current = {...old,criteria_revision:2};
  const previous = reviewed(terminal(old)), latest = reviewed(terminal(current,'completed','2'));
  assert.equal(run([current],[previous,latest]).items[0].reason,'conflicting_attempts');
  assert.equal(run([current],[superseded(previous),latest]).state,'complete');
});
test('bounded input rejects excessive inventory without dispatch proposals', () => {
  assert.equal(run(Array.from({length:257},(_,i)=>item('item-'+i))).reason,'invalid_inventory');
  const a = item('a');
  const big = attempt(a); big.payload = 'a'.repeat(600000);
  assert.equal(run([a],[big]).reason,'inventory_too_large');
});
