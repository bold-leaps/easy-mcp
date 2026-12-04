'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');

const STORAGE = fs.mkdtempSync(`${os.tmpdir()}/easy-mcp-issue-store-`);
process.env.EASY_MCP_AGENT_STORAGE_DIR = STORAGE;

const {
  IssueReportStoreError,
  createIssueReportStore
} = require('../lib/issue-report-store');

const SCOPE = {
  principal_id: 'agent:one',
  project_root_digest: 'a'.repeat(64),
  tracker_host: 'github.com',
  repository_id: 'R_kgDOWBUbhg'
};
const AUTH = { principal_id: 'agent:one', epoch: 'epoch-1' };
const FINGERPRINT = 'b'.repeat(64);

function effect(id = 'effect-000000000000000000000001') {
  return {
    effect_id: id,
    kind: 'comment',
    repository_id: SCOPE.repository_id,
    fingerprint: FINGERPRINT,
    issue_number: 42,
    marker_digest: 'c'.repeat(64)
  };
}

function receipt(id = effect().effect_id) {
  return {
    effect_id: id,
    repository_id: SCOPE.repository_id,
    fingerprint: FINGERPRINT,
    issue_number: 42,
    verified_readback: true
  };
}

test.after(() => fs.rmSync(STORAGE, { recursive: true, force: true }));

test('correlation is scoped and idempotent while changed payloads refuse', () => {
  const store = createIssueReportStore();
  const input = { scope: SCOPE, correlation_key: 'corr-1', payload_digest: FINGERPRINT, fingerprint: FINGERPRINT, authorization: AUTH };
  const first = store.createOperation(input, 1000);
  const repeat = store.createOperation(input, 1001);
  assert.equal(first.id, repeat.id);
  assert.throws(() => store.createOperation({ ...input, payload_digest: 'd'.repeat(64) }, 1002), { code: 'CORRELATION_CONFLICT' });
});

test('reservations serialize one fingerprint and preserve stale recovery', () => {
  const store = createIssueReportStore();
  const first = store.acquireReservation({ scope: SCOPE, fingerprint: FINGERPRINT, owner: 'writer-a', lease_ms: 1000 }, 2000);
  assert.throws(() => store.acquireReservation({ scope: SCOPE, fingerprint: FINGERPRINT, owner: 'writer-b', lease_ms: 1000 }, 2500), { code: 'RESERVATION_BUSY' });
  assert.throws(() => store.acquireReservation({ scope: SCOPE, fingerprint: FINGERPRINT, owner: 'writer-b', lease_ms: 1000 }, 3100), { code: 'RESERVATION_STALE' });
  assert.throws(() => store.releaseReservation({ reservation_id: first.id, owner: 'writer-b' }, 3200), { code: 'RESERVATION_OWNER' });
  assert.equal(store.releaseReservation({ reservation_id: first.id, owner: 'writer-a' }, 3200).state, 'released');
});

test('reservations serialize the fingerprint across authorized principals', () => {
  const store = createIssueReportStore();
  const otherScope = { ...SCOPE, principal_id: 'agent:two' };
  const first = store.acquireReservation({ scope: SCOPE, fingerprint: FINGERPRINT,
    owner: 'writer-a', lease_ms: 1000 }, 3300);
  assert.throws(() => store.acquireReservation({ scope: otherScope,
    fingerprint: FINGERPRINT, owner: 'writer-b', lease_ms: 1000 }, 3400),
  { code: 'RESERVATION_BUSY' });
  assert.equal(store.releaseReservation({ reservation_id: first.id,
    owner: 'writer-a' }, 3500).state, 'released');
});

test('effect intent, receipt, and verified readback are monotonic and exact', () => {
  const store = createIssueReportStore();
  const operation = store.createOperation({ scope: SCOPE, correlation_key: 'corr-2', payload_digest: FINGERPRINT, fingerprint: FINGERPRINT, authorization: AUTH }, 4000);
  store.transition({ operation_id: operation.id, state: 'searched', authorization: AUTH }, 4001);
  store.transition({ operation_id: operation.id, state: 'mutation_intent', authorization: AUTH, effect: effect() }, 4002);
  store.transition({ operation_id: operation.id, state: 'receipt', authorization: AUTH, receipt: receipt() }, 4003);
  const verified = store.verifyReceipt({ operation_id: operation.id, authorization: AUTH, receipt: receipt() }, 4004);
  assert.equal(verified.state, 'verified');
  assert.throws(() => store.transition({ operation_id: operation.id, state: 'searched', authorization: AUTH }, 4005), { code: 'ILLEGAL_TRANSITION' });
});

test('authorization revocation and ambiguous effects remain durable uncertainty', () => {
  const store = createIssueReportStore();
  const operation = store.createOperation({ scope: SCOPE, correlation_key: 'corr-3', payload_digest: FINGERPRINT, fingerprint: FINGERPRINT, authorization: AUTH }, 5000);
  assert.throws(() => store.transition({ operation_id: operation.id, state: 'searched', authorization: { ...AUTH, epoch: 'revoked' } }, 5001), { code: 'AUTHORIZATION_REVOKED' });
  store.transition({ operation_id: operation.id, state: 'uncertain', authorization: AUTH, reason: 'lost_remote_response' }, 5002);
  assert.equal(store.getOperation(operation.id).state, 'uncertain');
});

test('journal rejects secrets and never persists raw report evidence', () => {
  const store = createIssueReportStore();
  assert.throws(() => store.createOperation({ scope: SCOPE, correlation_key: 'token=secret', payload_digest: FINGERPRINT, fingerprint: FINGERPRINT, authorization: AUTH }, 6000), { code: 'UNSAFE_RECORD' });
  const raw = fs.readFileSync(`${STORAGE}/issue-reporting/journal.json`, 'utf8');
  assert.equal(raw.includes('secret'), false);
});

test('corrupt or mismatched receipts cannot be promoted', () => {
  const store = createIssueReportStore();
  const operation = store.createOperation({ scope: SCOPE, correlation_key: 'corr-4', payload_digest: FINGERPRINT, fingerprint: FINGERPRINT, authorization: AUTH }, 7000);
  store.transition({ operation_id: operation.id, state: 'searched', authorization: AUTH }, 7001);
  store.transition({ operation_id: operation.id, state: 'mutation_intent', authorization: AUTH, effect: effect() }, 7002);
  store.transition({ operation_id: operation.id, state: 'receipt', authorization: AUTH, receipt: receipt() }, 7003);
  assert.throws(() => store.verifyReceipt({ operation_id: operation.id, authorization: AUTH, receipt: receipt('effect-000000000000000000000002') }, 7004), { code: 'RECEIPT_MISMATCH' });
  assert.ok(crypto.createHash('sha256').update(FINGERPRINT).digest('hex'));
});

test('report receipts are durable, bounded, and scope protected', () => {
  const store = createIssueReportStore();
  const report = store.createReport({ scope: SCOPE, report_kind: 'enhancement',
    correlation_key: 'report-1',
    payload_digest: FINGERPRINT, fingerprint: FINGERPRINT,
    authorization: AUTH }, 8000);
  assert.equal(report.report_kind, 'enhancement');
  const receipt = { kind: 'comment', operation_id: 'report-' + 'a'.repeat(24),
    issue_number: 42, state: 'verified' };
  store.updateReport({ operation_id: report.id, state: 'searched',
    authorization: AUTH }, 8001);
  const verified = store.updateReport({ operation_id: report.id,
    state: 'verified', authorization: AUTH, receipts: [receipt] }, 8002);
  assert.deepEqual(verified.receipts, [receipt]);
  assert.throws(() => store.getReport(report.id,
    { ...SCOPE, principal_id: 'agent:other' }), { code: 'SCOPE_MISMATCH' });
});
