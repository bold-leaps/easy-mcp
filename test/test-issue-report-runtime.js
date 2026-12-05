'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createIssueReportingRuntime } = require('../lib/issue-report-runtime');
const { readReportingPolicy } = require('../lib/issue-report-policy');
const { canonicalReport } = require('../lib/issue-reporting');

const config = {
  reportingEnabled: true,
  reportingTracker: { host: 'github.example.test', owner: 'fixture-owner', repository: 'fixture-repo', repository_id: 'R_FixtureRepo',
    native_type_mapping: { enhancement: { name: 'Feature', id: 'IT_Feature' } }, disclosure_policy: 'sanitized_only' },
};
const request = { kind: 'enhancement', component: 'terminal', operation: 'terminal.send_agent_message', problem_key: 'fixture-enhancement',
  title: 'Improve fixture delivery', summary: 'A new capability would help.', observed: 'Existing limitation.', proposed_outcome: 'A scoped supported improvement.' };
function fixture(overrides = {}) {
  let policy = readReportingPolicy(config);
  let state = { installationId: 'fixture-installation', workspace: '/fixture', workspaceActivation: 'epoch1', agentTaskReportingEnabled: true,
    enabledAgents: ['tab:1/pane:2'], disabledTools: [], readOnly: false, disableShell: true };
  let principal = { role: 'agent', principal_id: 'fixture-agent', agent_id: 'tab:1/pane:2', agent_instance_id: 'instance',
    session_id: 'session', session_generation: 1, project_root: state.workspace, terminal_authority: true };
  let proof = { service_ready: true, verified_at_ms: Date.now(), identity_verified: true, issues_enabled: true, write_verified: true,
    host: policy.identity.host, owner: policy.identity.owner, repository: policy.identity.repository, repository_id: policy.identity.repository_id,
    native_types: [{ name: 'Feature', id: 'IT_Feature' }] };
  const writes = [], reads = [];
  let duringWrite = () => {};
  let duringRead = () => {};
  const runtime = createIssueReportingRuntime({ getPolicy: () => policy, getState: () => state, getProof: () => proof,
    createService: spec => ({ async report(input) { writes.push({ spec, input }); await duringWrite(); input.authorization(); return { state: 'uncertain', operation_id: 'report-' + 'b'.repeat(24) }; } }),
    readReceipt: async input => { reads.push(input); await duringRead(); return { state: 'uncertain', operation_id: input.operation_id }; }, ...overrides });
  const context = { role: 'agent', reauthenticate: () => principal };
  return { runtime, context, writes, reads, setPolicy: p => { policy = p; }, setState: s => { state = { ...state, ...s }; },
    setPrincipal: p => { principal = p; }, setProof: p => { proof = { ...proof, ...p }; },
    duringWrite: f => { duringWrite = f; }, duringRead: f => { duringRead = f; } };
}

test('default-off and incomplete proof cannot construct a write service or use a caller override', async () => {
  const f = fixture();
  f.setProof({ write_verified: false });
  assert.equal(f.runtime.availability('agent').reason, 'tracker_write_unverified');
  await assert.rejects(f.runtime.submit(request, f.context), { code: 'REPORTING_UNAVAILABLE' });
  assert.equal(f.writes.length, 0);
  f.setProof({ write_verified: true });
  await assert.rejects(f.runtime.submit({ ...request, repository: 'unrelated' }, f.context), { code: 'INVALID_REPORT' });
  assert.equal(f.writes.length, 0);
  f.setPolicy(readReportingPolicy({}));
  assert.equal(f.runtime.availability('agent').reason, 'reporting_disabled');
  await assert.rejects(f.runtime.submit(request, f.context), { code: 'REPORTING_UNAVAILABLE' });
  assert.equal(f.writes.length, 0);
});

test('scoped registered enhancement works with generic Shell disabled only with current proof', async () => {
  const f = fixture();
  assert.equal(f.runtime.availability('agent').available, true);
  assert.equal((await f.runtime.submit(request, f.context)).state, 'uncertain');
  const { spec, input } = f.writes[0];
  assert.deepEqual(spec.nativeType, { id: 'IT_Feature', name: 'Feature' });
  assert.equal(input.identity.repository_id, 'R_FixtureRepo');
  assert.equal(input.validated_request.proposed_outcome, request.proposed_outcome);
  assert.match(input.scope.principal_id, /^[a-f0-9]{64}$/);
  assert.doesNotMatch(JSON.stringify(input.scope), /fixture-agent|\/fixture/);
  assert.equal(typeof input.authorization, 'function');
});

test('role, read-only, disabled tool, revocation and changed scope refuse fresh authorization', async () => {
  for (const role of ['observer', 'browser_worker', undefined]) {
    const f = fixture();
    assert.equal(f.runtime.availability(role).available, false);
    await assert.rejects(f.runtime.submit(request, { ...f.context, role }), { code: 'REPORTING_UNAVAILABLE' });
  }
  for (const change of [f => f.setState({ readOnly: true }), f => f.setState({ disabledTools: ['submit_issue_report'] }),
    f => f.setPrincipal(null), f => f.setState({ workspaceActivation: 'epoch2' }), f => f.setProof({ write_verified: false })]) {
    const f = fixture();
    f.duringWrite(() => change(f));
    await assert.rejects(f.runtime.submit(request, f.context), { code: 'AUTHORIZATION_REVOKED' });
  }
});

test('status retains owner-scoped read authority independent of write permission and historical write epoch', async () => {
  const f = fixture();
  await f.runtime.submit(request, f.context);
  const operation_id = 'report-' + 'a'.repeat(24);
  f.setPolicy(readReportingPolicy({ ...config, reportingEnabled: false }));
  f.setState({ readOnly: true, disabledTools: ['submit_issue_report'] });
  assert.equal(f.runtime.availability('agent').available, false);
  assert.equal(f.runtime.availability('agent', 'status').available, true);
  assert.equal((await f.runtime.status({ operation_id }, f.context)).operation_id, operation_id);
  assert.deepEqual(f.reads[0].scope, f.writes[0].input.scope);
  assert.equal(f.reads[0].authorization, undefined);
  f.duringRead(() => f.setPrincipal(null));
  await assert.rejects(f.runtime.status({ operation_id }, f.context), { code: 'AUTHORIZATION_REVOKED' });
});

test('foreign or missing receipt errors are indistinguishable and status inputs cannot select scope', async () => {
  const f = fixture({ readReceipt: async () => { throw Error('private store detail'); } });
  const operation_id = 'report-' + 'a'.repeat(24);
  await assert.rejects(f.runtime.status({ operation_id }, f.context), { code: 'REPORT_STATUS_UNAVAILABLE', message: 'Report receipt is unavailable to this connection' });
  await assert.rejects(f.runtime.status({ operation_id, principal_id: 'foreign' }, f.context), { code: 'INVALID_REPORT_STATUS' });
  assert.equal(f.runtime.availability('observer', 'status').available, false);
});

test('verified submission projection retains its durable receipt timestamp', async () => {
  const canonical = canonicalReport({ kind: request.kind,
    component: request.component, operation: request.operation,
    problem_key: request.problem_key });
  const f = fixture({ createService: () => ({ report: async () => ({
    operation_id: 'report-' + 'c'.repeat(24), state: 'created', kind: request.kind,
    verified_issue: { number: 4,
      url: 'https://github.example.test/fixture-owner/fixture-repo/issues/4' },
    native_issue_type: { id: 'IT_Feature', name: 'Feature' },
    canonical_labels: canonical.labels, verified_labels: canonical.labels,
    fingerprint: canonical.fingerprint,
    search_complete: { all_states: true, pagination_complete: true,
      repository_verified: true, legacy_search_complete: true },
    receipt_timestamp: '2026-12-04T20:00:00.000Z', receipts: []
  }) }) });
  const result = await f.runtime.submit(request, f.context);
  assert.equal(result.state, 'created');
  assert.equal(result.receipt_timestamp, '2026-12-04T20:00:00.000Z');
});

const asyncPrincipal = { role: 'agent', principal_id: 'fixture-agent',
  agent_id: 'tab:1/pane:2', agent_instance_id: 'instance', session_id: 'session',
  session_generation: 1, project_root: '/fixture', terminal_authority: true };

test('registered-agent write authority uses the fresh asynchronous reauthentication path', async () => {
  const f = fixture();
  let asyncCalls = 0;
  // The synchronous path never re-establishes an agent principal: registered
  // pane and registration continuity need the asynchronous observation.
  await assert.rejects(f.runtime.submit(request, { role: 'agent', reauthenticate: () => null }),
    { code: 'REPORTING_UNAUTHORIZED' });
  assert.equal(f.writes.length, 0);
  const context = { role: 'agent', reauthenticate: () => null,
    reauthenticateAsync: async () => { asyncCalls += 1; return { ...asyncPrincipal }; } };
  assert.equal((await f.runtime.submit(request, context)).state, 'uncertain');
  assert.equal(f.writes.length, 1);
  // Authority is captured from a fresh reauthentication and re-checked after
  // the report; a cached principal snapshot is never reused as authority.
  assert.ok(asyncCalls >= 2, `fresh reauth calls: ${asyncCalls}`);
  assert.equal(typeof f.writes[0].spec.before_effect, 'function');
});

test('a lost agent continuity checkpoint aborts before any remote effect', async () => {
  let live = true;
  let boundaries = 0;
  let effects = 0;
  const f = fixture({ createService: spec => ({ async report() {
    boundaries += 1;
    await spec.before_effect();
    boundaries += 1;
    live = false;
    await spec.before_effect();
    effects += 1;
    return { state: 'verified' };
  } }) });
  const context = { role: 'agent',
    reauthenticateAsync: async () => (live ? { ...asyncPrincipal } : null) };
  await assert.rejects(f.runtime.submit(request, context),
    { code: 'AUTHORIZATION_REVOKED' });
  assert.equal(boundaries, 2);
  assert.equal(effects, 0);
});

test('status authority is reestablished asynchronously and rechecked after the read', async () => {
  const f = fixture();
  let asyncCalls = 0;
  const context = { role: 'agent', reauthenticate: () => null,
    reauthenticateAsync: async () => { asyncCalls += 1; return { ...asyncPrincipal }; } };
  const result = await f.runtime.status({ operation_id: 'report-' + 'c'.repeat(24) }, context);
  assert.equal(result.state, 'uncertain');
  assert.equal(f.reads.length, 1);
  assert.ok(asyncCalls >= 2, `fresh reauth calls: ${asyncCalls}`);
});
