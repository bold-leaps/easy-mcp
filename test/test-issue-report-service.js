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
  expected: 'The report is accepted.', observed: 'The report was observed.' };
const report = { kind: request.kind, component: request.component,
  operation: request.operation, problem_key: request.problem_key };
const canonical = canonicalReport(report);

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
  const service = createIssueReportService({ tracker, store, native_type: 'Bug',
    native_type_id: 'IT_bug', label_ids: ['LA_1'],
    label_names: ['emcp:report:v1'] });
  const result = await service.report({ ...input(), validated_request: request });
  assert.equal(result.state, 'verified');
  assert.deepEqual(calls.map(item => item[0]), ['comment', 'label']);
  assert.equal(new Set(calls.map(item => item[1])).size, 1);
  assert.equal(store.read().filter(item => item.kind === 'reservation' && item.state === 'active').length, 0);
});

test('incomplete search refuses before any effect', async () => {
  let effectCalled = false;
  const tracker = {
    async prepareReport() {
      return { canonical, candidates: [],
        search_complete: { pagination_complete: false,
          repository_verified: true, legacy_search_complete: false },
        decision: { action: 'create', reason: 'NO_VERIFIED_MATCH' } };
    },
    async createIssue() { effectCalled = true; return { state: 'verified' }; }
  };
  const service = createIssueReportService({ tracker,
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
  const service = createIssueReportService({ tracker, store,
    native_type: 'Bug', native_type_id: 'IT_bug' });
  const result = await service.report({ ...input(), correlation_key: 'service-3',
    validated_request: request });
  assert.equal(result.state, 'uncertain');
  assert.equal(store.read().filter(item => item.kind === 'reservation' &&
    item.state === 'active').length, 1);
  const status = service.status({ operation_id: result.operation_id,
    scope, authorization });
  assert.equal(status.state, 'uncertain');
  assert.equal(Object.prototype.hasOwnProperty.call(status, 'candidate'), false);
});
