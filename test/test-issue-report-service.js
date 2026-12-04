'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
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
const report = { kind: 'bug', tool_name: 'send_agent_message',
  problem_key: 'service-orchestration' };
const canonical = canonicalReport(report);

function input() {
  return { identity, scope, authorization, correlation_key: 'service-1',
    payload_digest: crypto.createHash('sha256').update('service-1').digest('hex'),
    report, native_type: 'Bug', native_type_id: 'IT_bug',
    title: 'Bounded report', body: 'Bounded body', label_ids: ['LA_1'],
    label_names: ['emcp:report:v1'] };
}

test.after(() => fs.rmSync(storage, { recursive: true, force: true }));

test('one report reservation spans comment and label effects', async () => {
  const calls = [];
  const tracker = {
    async prepareReport() {
      return { canonical, candidates: [],
        search_complete: { pagination_complete: true,
          repository_verified: true, legacy_search_complete: true },
        decision: { action: 'comment', reason: 'OPEN_EXACT_MATCH',
          candidate: { number: 7 } } };
    },
    async commentIssue(value) {
      calls.push(['comment', value.reservation.id]);
      return { state: 'verified', operation_id: 'report-comment', issue_number: 7 };
    },
    async labelIssue(value) {
      calls.push(['label', value.reservation.id]);
      return { state: 'verified', operation_id: 'report-label', issue_number: 7 };
    }
  };
  const store = createIssueReportStore();
  const service = createIssueReportService({ tracker, store });
  const result = await service.report({ ...input(),
    observation_marker: '<!-- easy-mcp-observation:v1;digest=' + 'a'.repeat(64) + ' -->',
    observation_evidence: { tool: 'send_agent_message', error_code: 'E_PENDING' } });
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
  const service = createIssueReportService({ tracker, store: createIssueReportStore() });
  const result = await service.report(input());
  assert.equal(result.state, 'needs_review');
  assert.equal(effectCalled, false);
});
