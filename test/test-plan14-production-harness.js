'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { activeWorkerCount, atomicWrite, evaluateReleaseGate, nearestRank, normalizeNegativeCases, validateReceipts } = require('../scripts/plan14-production-volume');

const scenarios = ['draft', 'menu', 'busy', 'unknown', 'background', 'conflicting_paste', 'replacement_or_revocation', 'slow_or_partial_redraw', 'disconnect_or_crash'];
const passedNegativeCases = Object.fromEntries(scenarios.map(name => [name, { status: 'passed', unexpected_effect: false, source: 'real_disposable_zellij_fixture' }]));

test('harness uses nearest-rank percentiles and preserves missing, duplicate, and foreign receipts', () => {
  assert.equal(nearestRank([40, 10, 30, 20], 0.95), 40);
  assert.equal(nearestRank([40, NaN, 30], 0.95), null);
  assert.equal(nearestRank([40, -1, 30], 0.95), null);
  const expected = [{ path: 'a', payload_digest: 'd', worker: 0, pane_id: 'p' }];
  assert.equal(validateReceipts(expected, []).missing.length, 1);
  assert.equal(validateReceipts(expected, [expected[0], expected[0]]).duplicates.length, 1);
  assert.equal(validateReceipts(expected, [{ ...expected[0], payload_digest: 'foreign' }]).foreign.length, 1);
});

test('strict release gate rejects smoke, latency failure, missing negatives, and baseline override', () => {
  const base = { count: 1000, eligible: 1000, confirmed: 1000, submitted: 1000, receiver: { exact_receipts: true, received_count: 1000, consumed: 1000, confirmed: 1000, pasted: 1000, entered: 1000, read: 1000, enter_count: 1000, independent_enter_count: true, independent_receipts: true }, latencyMs: { p95: 500, p99: 2000 }, negativeCases: passedNegativeCases, executionCompleted: true };
  assert.equal(evaluateReleaseGate({ ...base, profile: 'baseline-unknown-readiness' }).pass, false);
  assert.equal(evaluateReleaseGate({ ...base, profile: 'strict', count: 10 }).pass, false);
  assert.equal(evaluateReleaseGate({ ...base, profile: 'strict', latencyMs: { p95: 1001, p99: 3001 } }).pass, false);
  assert.equal(evaluateReleaseGate({ ...base, profile: 'strict', negativeCases: { ...passedNegativeCases, draft: { status: 'failed', unexpected_effect: false } } }).pass, false);
});

test('negative campaign envelope normalizes aliases and requires real fixture provenance', () => {
  const source = 'real_disposable_zellij_fixture';
  const envelope = {
    cases: [
      { name: 'draft', status: 'passed', unexpected_effect: false, source },
      ...['menu', 'busy', 'unknown', 'background', 'conflicting_paste'].map(name => ({ name, status: 'passed', unexpected_effect: false, source })),
      { name: 'replacement', status: 'passed', unexpected_effect: false, source },
      { name: 'revocation', status: 'passed', unexpected_effect: false, source },
      { name: 'slow_partial_redraw', status: 'passed', unexpected_effect: false, source },
      { name: 'disconnect', status: 'passed', unexpected_effect: false, source }
    ]
  };
  const normalized = normalizeNegativeCases(envelope);
  assert.equal(normalized.replacement_or_revocation.status, 'passed');
  assert.equal(normalized.slow_or_partial_redraw.status, 'passed');
  assert.equal(normalized.disconnect_or_crash.status, 'passed');
  assert.equal(normalized.draft.source, source);
  assert.equal(normalizeNegativeCases({ cases: [{ name: 'draft', status: 'passed', unexpected_effect: false }] }).draft.source, undefined);
});

test('interruption checkpoint writes atomically and seven-worker smoke is one active worker when count is one', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-plan14-harness-'));
  const file = path.join(root, 'checkpoint.json');
  try {
    atomicWrite(file, { disposition: 'execution_interrupted', attempts: [{ index: 0, outcome: 'started' }] });
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).attempts[0].outcome, 'started');
    assert.equal(activeWorkerCount(7, 1), 1);
    assert.equal(activeWorkerCount(7, 1000), 7);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
