'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const { canonicalReport } = require('../lib/issue-reporting');
const { createIssueReportStore } = require('../lib/issue-report-store');
const { createIssueReportService } = require('../lib/issue-report-service');

const storage = fs.mkdtempSync(`${os.tmpdir()}/easy-mcp-report-service-`);
process.env.EASY_MCP_AGENT_STORAGE_DIR = storage;
const identity = { host: 'github.com', owner: 'bold-leaps',
  repository: 'easy-mcp', repository_id: 'R_kgDOWBUbhg' };
const scope = { principal_id: 'agent:service',
  project_root_digest: 'b'.repeat(64), tracker_host: 'github.com',
  repository_id: identity.repository_id };
const authorization = { principal_id: 'agent:service', epoch: 'epoch-1' };
const request = { kind: 'bug', component: 'terminal',
  operation: 'terminal.send_agent_message', problem_key: 'service-orchestration',
  title: 'Bounded report title', summary: 'A bounded summary.',
  expected: 'The report is accepted.', observed: 'The report was observed.',
  context: 'A bounded execution context.', steps: ['Observe the refusal.'] };
const report = { kind: request.kind, component: request.component,
  operation: request.operation, problem_key: request.problem_key };
const canonical = canonicalReport(report);
const reportingPolicy = { enabled: true, budget: 20 };

function input() {
  return { identity, scope, authorization, correlation_key: 'service-1' };
}

test.after(() => fs.rmSync(storage, { recursive: true, force: true }));

test('one report reservation spans comment and label effects', async () => {
  const calls = [];
  const tracker = {
    async prepareReport() {
      return { canonical, candidates: [],
        search_complete: { all_states: true, pagination_complete: true,
          repository_verified: true, legacy_search_complete: true },
        decision: { action: 'comment', reason: 'OPEN_EXACT_MATCH',
          candidate: { number: 7 } } };
    },
    async commentIssue(value) {
      calls.push(['comment', value.reservation.id]);
      return { state: 'verified', operation_id: 'report-' + 'a'.repeat(24), issue_number: 7 };
    },
    async labelIssue(value) {
      calls.push(['label', value.reservation.id]);
      return { state: 'verified', operation_id: 'report-' + 'b'.repeat(24), issue_number: 7 };
    }
  };
  const store = createIssueReportStore();
  const service = createIssueReportService({ tracker, store, reporting_policy: reportingPolicy, native_type: 'Bug',
    native_type_id: 'IT_bug', label_ids: ['LA_1'],
    label_names: ['emcp:report:v1'] });
  const result = await service.report({ ...input(), validated_request: request });
  assert.equal(result.state, 'commented');
  assert.match(result.receipt_timestamp, /^\d{4}-\d{2}-\d{2}T/);
  assert.deepEqual(result.native_issue_type, { id: 'IT_bug', name: 'Bug' });
  assert.deepEqual(result.verified_issue, { number: 7, url: null });
  assert.deepEqual(result.search_complete, { all_states: true,
    pagination_complete: true, repository_verified: true,
    legacy_search_complete: true });
  assert.deepEqual(result.verified_labels, result.canonical_labels);
  assert.deepEqual(calls.map(item => item[0]), ['comment', 'label']);
  assert.equal(new Set(calls.map(item => item[1])).size, 1);
  assert.equal(store.read().filter(item => item.kind === 'reservation' && item.state === 'active').length, 0);
});

test('incomplete search refuses before any effect', async () => {
  let effectCalled = false;
  const tracker = {
    async prepareReport() {
      return { canonical, candidates: [],
        search_complete: { all_states: true, pagination_complete: false,
          repository_verified: true, legacy_search_complete: false },
        decision: { action: 'create', reason: 'NO_VERIFIED_MATCH' } };
    },
    async createIssue() { effectCalled = true; return { state: 'verified' }; }
  };
  const service = createIssueReportService({ tracker, reporting_policy: reportingPolicy,
    store: createIssueReportStore(), native_type: 'Bug', native_type_id: 'IT_bug' });
  const result = await service.report({ ...input(), correlation_key: 'service-2',
    validated_request: request });
  assert.equal(result.state, 'needs_review');
  assert.equal(effectCalled, false);
});

test('uncertain effect keeps the report reservation for reconciliation status', async () => {
  const store = createIssueReportStore();
  const tracker = {
    async prepareReport() {
      return { canonical, candidates: [], search_complete: { all_states: true,
        pagination_complete: true, repository_verified: true,
        legacy_search_complete: true }, decision: { action: 'comment',
        reason: 'OPEN_EXACT_MATCH', candidate: { number: 7 } } };
    },
    async commentIssue() {
      return { state: 'uncertain', operation_id: 'report-' + 'c'.repeat(24),
        issue_number: null };
    }
  };
  const service = createIssueReportService({ tracker, store, reporting_policy: reportingPolicy,
    native_type: 'Bug', native_type_id: 'IT_bug' });
  const uncertainScope = { ...scope, project_root_digest: 'e'.repeat(64) };
  const result = await service.report({ ...input(), scope: uncertainScope,
    correlation_key: 'service-3',
    validated_request: request });
  assert.equal(result.state, 'uncertain');
  assert.equal(store.read().filter(item => item.kind === 'reservation' &&
    item.state === 'active' && item.scope.project_root_digest === 'e'.repeat(64)).length, 1);
  const status = service.status({ operation_id: result.operation_id,
    scope: uncertainScope,
    authorization: { ...authorization, epoch: 'new-current-owner-epoch' } });
  assert.equal(status.state, 'uncertain');
  assert.equal(Object.prototype.hasOwnProperty.call(status, 'candidate'), false);
});

test('revocation between preflight and first effect refuses durably', async () => {
  let current = authorization;
  let effectCalled = false;
  const tracker = { async prepareReport() {
    current = { ...authorization, epoch: 'revoked-before-effect' };
    return { search_complete: { all_states: true, pagination_complete: true,
      repository_verified: true, legacy_search_complete: true },
      decision: { action: 'create', reason: 'NO_VERIFIED_MATCH' } };
  }, async createIssue() { effectCalled = true; return { state: 'verified' }; } };
  const service = createIssueReportService({ tracker, reporting_policy: reportingPolicy,
    store: createIssueReportStore(), native_type: 'Bug', native_type_id: 'IT_bug' });
  const result = await service.report({ ...input(), scope: { ...scope,
    project_root_digest: 'c'.repeat(64) }, correlation_key: 'service-4',
    authorization: () => current, validated_request: request });
  assert.equal(result.state, 'refused');
  assert.equal(effectCalled, false);
});

test('revocation between reopen and comment leaves durable uncertainty', async () => {
  let current = authorization;
  let commentCalled = false;
  const tracker = { async prepareReport() {
    return { search_complete: { all_states: true, pagination_complete: true,
      repository_verified: true, legacy_search_complete: true },
      decision: { action: 'reopen', reason: 'VERIFIED_NEW_REGRESSION',
        candidate: { number: 7 } } };
  }, async reopenIssue() {
    current = { ...authorization, epoch: 'revoked-between-effects' };
    return { state: 'verified', operation_id: 'report-' + 'd'.repeat(24), issue_number: 7 };
  }, async commentIssue() { commentCalled = true; return { state: 'verified' }; } };
  const store = createIssueReportStore();
  const service = createIssueReportService({ tracker, store, reporting_policy: reportingPolicy,
    native_type: 'Bug', native_type_id: 'IT_bug' });
  const result = await service.report({ ...input(), scope: { ...scope,
    project_root_digest: 'd'.repeat(64) }, correlation_key: 'service-5',
    authorization: () => current, validated_request: request });
  assert.equal(result.state, 'uncertain');
  assert.equal(commentCalled, false);
  assert.equal(store.read().filter(item => item.kind === 'reservation' &&
    item.state === 'active' && item.scope.project_root_digest === 'd'.repeat(64)).length, 1);
});

test('quota refusal and revocation after admission are durable and do not effect', async () => {
  let effectCalled = false;
  let current = authorization;
  const tracker = { async prepareReport() {
    return { search_complete: { all_states: true, pagination_complete: true,
      repository_verified: true, legacy_search_complete: true },
      decision: { action: 'create', reason: 'NO_VERIFIED_MATCH' } };
  }, async createIssue() { effectCalled = true; return { state: 'verified' }; } };
  const exhausted = { admit() { return { admitted: false,
    code: 'REPORT_BUDGET_EXHAUSTED' }; } };
  const refusedService = createIssueReportService({ tracker, budget: exhausted,
    reporting_policy: reportingPolicy, store: createIssueReportStore(),
    native_type: 'Bug', native_type_id: 'IT_bug' });
  const refused = await refusedService.report({ ...input(),
    correlation_key: 'service-6', validated_request: request });
  assert.equal(refused.state, 'refused');
  assert.equal(effectCalled, false);

  const admitted = { admit() { current = { ...authorization, epoch: 'after-admission' };
    return { admitted: true, duplicate: false }; } };
  const revokedService = createIssueReportService({ tracker, budget: admitted,
    reporting_policy: reportingPolicy, store: createIssueReportStore(),
    native_type: 'Bug', native_type_id: 'IT_bug' });
  const revoked = await revokedService.report({ ...input(),
    correlation_key: 'service-7', authorization: () => current,
    validated_request: request });
  assert.equal(revoked.state, 'refused');
  assert.equal(effectCalled, false);
});

test('same validated observation is idempotent and does not invoke effects twice', async () => {
  let calls = 0;
  const tracker = { async prepareReport() {
    return { search_complete: { all_states: true, pagination_complete: true,
      repository_verified: true, legacy_search_complete: true },
      decision: { action: 'comment', reason: 'OPEN_EXACT_MATCH',
        candidate: { number: 7 } } };
  }, async commentIssue() {
    calls += 1;
    return { state: 'verified', operation_id: 'report-' + 'e'.repeat(24),
      issue_number: 7 };
  } };
  const service = createIssueReportService({ tracker,
    reporting_policy: reportingPolicy, store: createIssueReportStore(),
    native_type: 'Bug', native_type_id: 'IT_bug' });
  const first = await service.report({ ...input(), correlation_key: 'service-8',
    validated_request: request });
  const second = await service.report({ ...input(), correlation_key: 'service-8',
    validated_request: request });
  assert.equal(first.state, 'commented');
  assert.equal(second.state, 'commented');
  assert.equal(calls, 1);
});

test('existing match is verified only from complete read-back metadata', async () => {
  const complete = { number: 9, url: 'https://github.com/bold-leaps/easy-mcp/issues/9',
    native_type: 'Bug', native_type_id: 'IT_bug', labels: ['emcp:report:v1'],
    repository_verified: true };
  const tracker = { async prepareReport(value) {
    assert.equal(value.recurrence, 'regression');
    assert.equal(value.resolution_evidence, 'Tested the current release.');
    assert.equal(value.issue_hint, 9);
    return { search_complete: { all_states: true, pagination_complete: true,
      repository_verified: true, legacy_search_complete: true },
      decision: { action: 'existing', reason: 'OBSERVATION_ALREADY_RECORDED',
        candidate: complete } };
  } };
  const service = createIssueReportService({ tracker,
    reporting_policy: reportingPolicy, store: createIssueReportStore(),
    native_type: 'Bug', native_type_id: 'IT_bug' });
  const result = await service.report({ ...input(), correlation_key: 'service-9',
    validated_request: { ...request, recurrence: 'regression',
      resolution_evidence: 'Tested the current release.', issue_hint: 9 } });
  assert.equal(result.state, 'existing');
  assert.deepEqual(result.verified_issue, { number: 9, url: complete.url });
  assert.deepEqual(result.native_issue_type, { id: 'IT_bug', name: 'Bug' });
  assert.deepEqual(result.verified_labels, complete.labels);
});

test('an attempted effect with revoked authority remains uncertain', async () => {
  let current = authorization;
  const tracker = { async prepareReport() {
    return { search_complete: { all_states: true, pagination_complete: true,
      repository_verified: true, legacy_search_complete: true },
      decision: { action: 'comment', reason: 'OPEN_EXACT_MATCH',
        candidate: { number: 7 } } };
  }, async commentIssue() {
    current = { ...authorization, epoch: 'revoked-after-attempt' };
    const error = new Error('authority changed after attempt');
    error.code = 'AUTHORIZATION_REVOKED';
    throw error;
  } };
  const store = createIssueReportStore();
  const service = createIssueReportService({ tracker,
    reporting_policy: reportingPolicy, store,
    native_type: 'Bug', native_type_id: 'IT_bug' });
  const result = await service.report({ ...input(), correlation_key: 'service-10',
    authorization: () => current, validated_request: request });
  assert.equal(result.state, 'uncertain');
  assert.equal(store.read().filter(item => item.kind === 'reservation' &&
    item.state === 'active').length > 0, true);
});

test('role gate refuses unauthorized roles before tracker preflight', async () => {
  let prepared = false;
  const tracker = { async prepareReport() { prepared = true; return {}; } };
  const service = createIssueReportService({ tracker,
    reporting_policy: reportingPolicy, store: createIssueReportStore(),
    native_type: 'Bug', native_type_id: 'IT_bug' });
  await assert.rejects(
    () => service.report({ ...input(), correlation_key: 'service-b6b-role',
      authorization: { ...authorization, role: 'viewer' },
      validated_request: request }),
    err => err.code === 'REPORTING_UNAUTHORIZED'
  );
  assert.equal(prepared, false);
});

test('configuration gate refuses identity or native type mismatch before preflight', async () => {
  let prepared = false;
  const tracker = { async prepareReport() { prepared = true; return {}; } };
  const mismatchService = createIssueReportService({ tracker,
    reporting_policy: { enabled: true, budget: 10,
      identity: { ...identity, repository_id: 'R_other' } },
    store: createIssueReportStore(),
    native_type: 'Bug', native_type_id: 'IT_bug' });
  const mismatch = await mismatchService.report({ ...input(),
    correlation_key: 'service-b6b-cfg-id', validated_request: request });
  assert.equal(mismatch.state, 'refused');
  assert.equal(mismatch.reason, 'TRACKER_IDENTITY_MISMATCH');
  assert.equal(prepared, false);

  const typeService = createIssueReportService({ tracker,
    reporting_policy: { enabled: true, budget: 10,
      nativeTypeMapping: { bug: { name: 'Bug', id: 'IT_other' } } },
    store: createIssueReportStore(),
    native_type: 'Bug', native_type_id: 'IT_bug' });
  const typeMismatch = await typeService.report({ ...input(),
    correlation_key: 'service-b6b-cfg-type', validated_request: request });
  assert.equal(typeMismatch.state, 'refused');
  assert.equal(typeMismatch.reason, 'NATIVE_TYPE_UNAVAILABLE');
  assert.equal(prepared, false);
});

test('disabled-tracker gate refuses durably before tracker preflight', async () => {
  let prepared = false;
  const tracker = { async prepareReport() { prepared = true; return {}; } };
  const service = createIssueReportService({ tracker,
    reporting_policy: { enabled: false, reason: 'tracker_issues_disabled' },
    store: createIssueReportStore(),
    native_type: 'Bug', native_type_id: 'IT_bug' });
  const result = await service.report({ ...input(),
    correlation_key: 'service-b6b-disabled', validated_request: request });
  assert.equal(result.state, 'refused');
  assert.equal(result.reason, 'TRACKER_ISSUES_DISABLED');
  assert.equal(prepared, false);
});

test('safe label setup gate refuses invalid label ids before tracker preflight', async () => {
  let prepared = false;
  const tracker = { async prepareReport() { prepared = true; return {}; } };
  const service = createIssueReportService({ tracker,
    reporting_policy: reportingPolicy,
    store: createIssueReportStore(),
    native_type: 'Bug', native_type_id: 'IT_bug',
    label_ids: ['bad-label-id'], label_names: ['kind:bug'] });
  const result = await service.report({ ...input(),
    correlation_key: 'service-b6b-labels', validated_request: request });
  assert.equal(result.state, 'refused');
  assert.equal(result.reason, 'LABEL_SETUP_UNAVAILABLE');
  assert.equal(prepared, false);

  let acceptedPrepared = false;
  const acceptedTracker = {
    async prepareReport() {
      acceptedPrepared = true;
      return {
        search_complete: { all_states: true, pagination_complete: true,
          repository_verified: true, legacy_search_complete: true },
        decision: { action: 'existing', candidate: { number: 7,
          url: 'https://github.com/acme/easy-mcp/issues/7',
          native_type: 'Bug', native_type_id: 'IT_bug',
          labels: ['kind:bug'], repository_verified: true } }
      };
    }
  };
  const acceptedService = createIssueReportService({ tracker: acceptedTracker,
    reporting_policy: reportingPolicy,
    store: createIssueReportStore(),
    native_type: 'Bug', native_type_id: 'IT_bug',
    label_ids: ['LA_kwDO-123_abc'], label_names: ['kind:bug'] });
  const accepted = await acceptedService.report({ ...input(),
    correlation_key: 'service-b6b-labels-hyphen-underscore',
    validated_request: { ...request, problem_key: 'label-hyphen-underscore-ok' } });
  assert.equal(acceptedPrepared, true);
  assert.equal(accepted.state, 'existing');
});

test('policy disabled between reopen and comment preserves durable uncertainty', async () => {
  let policy = { ...reportingPolicy };
  const tracker = {
    async prepareReport() {
      return {
        search_complete: { all_states: true, pagination_complete: true,
          repository_verified: true, legacy_search_complete: true },
        decision: { action: 'reopen', candidate: { number: 43,
          url: 'https://github.com/acme/easy-mcp/issues/43',
          native_type: 'Bug', native_type_id: 'IT_bug',
          labels: [], repository_verified: true } }
      };
    },
    async reopenIssue() {
      policy = { enabled: false, reason: 'tracker_issues_disabled' };
      return { state: 'verified', operation_id: 'report-' + 'f'.repeat(24), issue_number: 43,
        url: 'https://github.com/acme/easy-mcp/issues/43',
        native_type: 'Bug', native_type_id: 'IT_bug', labels: [] };
    },
    async commentIssue() { throw new Error('must not run after policy disabled'); }
  };
  const service = createIssueReportService({ tracker,
    get_reporting_policy: () => policy, store: createIssueReportStore(),
    native_type: 'Bug', native_type_id: 'IT_bug' });
  const result = await service.report({ ...input(),
    correlation_key: 'service-b6b-policy-between-effects',
    validated_request: { ...request, problem_key: 'policy-disabled-between-effects' } });
  assert.equal(result.state, 'uncertain');
});

test('awaited authority checkpoint runs before every effect and stops a revoked writer', async () => {
  const events = [];
  const checkpointScope = { principal_id: 'agent:checkpoint',
    project_root_digest: 'a'.repeat(64), tracker_host: 'github.com',
    repository_id: identity.repository_id };
  const tracker = {
    async prepareReport() {
      return { canonical, candidates: [],
        search_complete: { all_states: true, pagination_complete: true,
          repository_verified: true, legacy_search_complete: true },
        decision: { action: 'reopen', reason: 'CLOSED_REGRESSION',
          candidate: { number: 43 } } };
    },
    async reopenIssue() {
      events.push('reopen');
      return { state: 'verified', operation_id: 'report-' + 'd'.repeat(24),
        issue_number: 43,
        url: 'https://github.example.test/fixture-owner/fixture-repo/issues/43' };
    },
    async commentIssue() {
      events.push('comment');
      return { state: 'verified', operation_id: 'report-' + 'e'.repeat(24),
        issue_number: 43 };
    }
  };
  const store = createIssueReportStore();
  const service = createIssueReportService({ tracker, store,
    reporting_policy: reportingPolicy,
    native_type: 'Bug', native_type_id: 'IT_bug',
    // A registered agent's continuity can only be observed asynchronously, so
    // the service awaits it immediately before each remote effect.
    before_effect: async () => {
      await Promise.resolve();
      events.push('checkpoint');
      if (events.filter(event => event === 'checkpoint').length > 1) {
        const error = new Error('agent continuity lost');
        error.code = 'AUTHORIZATION_REVOKED';
        throw error;
      }
    } });
  const result = await service.report({ ...input(), scope: checkpointScope,
    authorization: { principal_id: 'agent:checkpoint', epoch: 'epoch-checkpoint' },
    correlation_key: 'service-async-checkpoint',
    validated_request: { ...request, problem_key: 'async-checkpoint-revoked' } });
  assert.deepEqual(events, ['checkpoint', 'reopen', 'checkpoint']);
  assert.equal(result.state, 'uncertain');
  assert.equal(result.reason, 'AUTHORIZATION_REVOKED');
  assert.deepEqual(result.receipts.map(receipt => receipt.kind), ['reopen']);
  // The uncertain report keeps its reservation for reconciliation instead of
  // releasing it for a possible replay.
  assert.equal(store.read().filter(item => item.kind === 'reservation' &&
    item.state === 'active' &&
    item.scope.project_root_digest === 'a'.repeat(64)).length, 1);
  assert.equal(events.includes('comment'), false);
});

const completeSearch = { all_states: true, pagination_complete: true,
  repository_verified: true, legacy_search_complete: true };
// Distinct fingerprints keep these controls independent of reservations left by
// other controls in the same durable store.
function gateRequest(problemKey) {
  const shape = { kind: request.kind, component: request.component,
    operation: request.operation, problem_key: problemKey };
  return { request: { ...request, ...shape }, canonical: canonicalReport(shape) };
}

test('the effect input carries a trusted asynchronous authority gate and the proven executable', async () => {
  const { request: gate, canonical: gateCanonical } = gateRequest('authority-gate-freshness');
  const seen = [];
  let reauthorized = 0, bound = 0;
  const tracker = {
    executable: () => '/usr/local/bin/gh',
    async prepareReport() {
      return { canonical: gateCanonical, candidates: [], search_complete: completeSearch,
        decision: { action: 'create', reason: 'NO_MATCH', candidate: null } };
    },
    async createIssue(value) {
      seen.push({ authorize: typeof value.authorize, executable: value.executable });
      // The adapter re-awaits the caller's checkpoint at the last instant before
      // its own mutation, so both the fresh reauthorization and the fresh
      // policy/executable/proof binding must run again there.
      await value.authorize();
      await value.authorize();
      return { state: 'verified', operation_id: `report-${'c'.repeat(24)}`, issue_number: 8 };
    }
  };
  const service = createIssueReportService({ tracker, store: createIssueReportStore(),
    reporting_policy: reportingPolicy, native_type: 'Bug', native_type_id: 'IT_bug',
    before_effect: async () => { reauthorized += 1; },
    prove_effect: async () => { bound += 1; } });
  const result = await service.report({ ...input(), correlation_key: 'service-gate-1',
    validated_request: gate });
  assert.equal(result.state, 'created');
  assert.deepEqual(seen, [{ authorize: 'function', executable: '/usr/local/bin/gh' }]);
  assert.equal(reauthorized >= 3, true);
  assert.equal(bound >= 2, true);
});

test('an authority or binding refusal raised at the adapter gate is durable refusal without a second effect', async () => {
  const { request: gate, canonical: gateCanonical } = gateRequest('authority-gate-refusal');
  let effects = 0, gates = 0;
  const tracker = {
    async prepareReport() {
      return { canonical: gateCanonical, candidates: [], search_complete: completeSearch,
        decision: { action: 'create', reason: 'NO_MATCH', candidate: null } };
    },
    async createIssue(value) {
      effects += 1;
      try { await value.authorize(); } catch { /* the adapter records its own refusal */ }
      return { state: 'refused', operation_id: `report-${'d'.repeat(24)}`, issue_number: null,
        reason: 'executable_mismatch' };
    }
  };
  const store = createIssueReportStore();
  const service = createIssueReportService({ tracker, store,
    reporting_policy: reportingPolicy, native_type: 'Bug', native_type_id: 'IT_bug',
    prove_effect: async () => {
      gates += 1;
      const error = new Error('capability proof is not fresh');
      error.code = 'TRACKER_PROOF_STALE';
      throw error;
    } });
  const result = await service.report({ ...input(), correlation_key: 'service-gate-2',
    validated_request: gate });
  assert.equal(result.state, 'refused');
  assert.equal(result.reason, 'TRACKER_EXECUTABLE_MISMATCH');
  assert.equal(effects, 1);
  assert.equal(gates, 1);
  // A refusal before any remote call never leaves the report in the durable
  // uncertainty lane that a later reconciliation would have to resolve.
  assert.equal(store.read().find(item => item.kind === 'report' &&
    item.correlation_key === 'service-gate-2').state, 'refused');
});
