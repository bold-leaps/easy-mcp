'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  canonicalReport,
  decideDuplicate,
  markerForReport,
  normalizeProblemKey,
  observationMarker,
  operationForId,
  renderEvidence,
  resolveNativeType,
  sanitizeEvidence,
  taxonomy,
  validateTaxonomy
} = require('../lib/issue-reporting');

const ALL_TOOL_NAMES = [
  'supervisor_status', 'supervisor_cycle', 'supervisor_poll',
  'supervisor_reconstruct', 'read_file', 'read_file_binary', 'read_files',
  'write_file', 'write_file_binary', 'write_files', 'edit_file', 'delete_file',
  'list_directory', 'search_files', 'get_file_info', 'execute_command',
  'start_job', 'job_status', 'stop_job', 'list_jobs', 'get_capabilities',
  'list_projects', 'git_status', 'git_log', 'git_diff', 'git_commit_preview',
  'git_commit', 'git_commit_status', 'fetch_url', 'get_current_project',
  'set_project', 'agent_status', 'list_agents', 'send_agent_message',
  'agent_message_status', 'agent_submit_pending_message', 'agent_task',
  'agent_task_status', 'agent_task_result', 'agent_task_correct',
  'agent_task_verify', 'read_agent_terminal', 'browser_worker_fetch',
  'browser_worker_ack', 'browser_worker_result', 'browser_worker_assign',
  'browser_worker_review', 'browser_worker_continue', 'browser_worker_wakeups',
  'agent_goal_set', 'agent_goal_status', 'agent_goal_control',
  'agent_adapter_manifest', 'agent_register', 'agent_heartbeat',
  'agent_report_status', 'agent_report_progress', 'agent_report_completion',
  'agent_get_assignment', 'observer_event_feed', 'submit_issue_report',
  'issue_report_status'
];

function report(overrides = {}) {
  return {
    kind: 'bug',
    tool_name: 'send_agent_message',
    problem_key: 'composer-wrap-unverified',
    ...overrides
  };
}

test('taxonomy maps every current and reporting tool exactly once', () => {
  const result = validateTaxonomy(ALL_TOOL_NAMES);
  assert.equal(result.tool_count, ALL_TOOL_NAMES.length);
  assert.ok(result.operation_count >= ALL_TOOL_NAMES.length - 10);
  assert.ok(result.internal_operation_count >= 18);
  assert.equal(new Set(ALL_TOOL_NAMES).size, ALL_TOOL_NAMES.length);
});

test('canonical normalization and fingerprint vector are portable', () => {
  assert.equal(normalizeProblemKey(' Composer--Wrap '), 'composer-wrap-unverified');
  const value = canonicalReport(report({ problem_key: 'Composer--Wrap' }));
  assert.deepEqual(value.canonical_tuple, [
    'easy-mcp-issue-v1', 'bug', 'terminal',
    'terminal.send_agent_message', 'composer-wrap-unverified'
  ]);
  assert.equal(value.fingerprint, '57ca69b5ff4d08de09ff5a38da70248124e5ca0350193e9a908388649d708b83');
  assert.deepEqual(value.labels, [
    'emcp:report:v1', 'emcp:area:terminal',
    'emcp:op:send-agent-message', 'emcp:key:57ca69b5ff4d08de09ff5a38da702481'
  ]);
  for (const vector of taxonomy.vectors) {
    const actual = canonicalReport({
      kind: vector.kind,
      tool_name: Object.keys(taxonomy.operations).find(name =>
        taxonomy.operations[name].id === vector.operation),
      problem_key: vector.problem_key
    });
    assert.equal(actual.canonical_bytes, vector.canonical_bytes);
    assert.equal(actual.fingerprint, vector.fingerprint);
    assert.deepEqual(actual.labels, vector.labels);
  }
});

test('distinct kind, operation, and problem identities never collide', () => {
  const base = canonicalReport(report());
  assert.notEqual(base.fingerprint, canonicalReport(report({ kind: 'enhancement' })).fingerprint);
  assert.notEqual(base.fingerprint, canonicalReport(report({ tool_name: 'git_diff' })).fingerprint);
  assert.notEqual(base.fingerprint, canonicalReport(report({ problem_key: 'different-symptom' })).fingerprint);
});

test('normalization rejects non-ASCII, invalid, and oversized identities', () => {
  assert.throws(() => normalizeProblemKey('café'), { code: 'INVALID_ASCII' });
  assert.throws(() => normalizeProblemKey('bad_key'), { code: 'INVALID_PROBLEM_KEY' });
  assert.throws(() => normalizeProblemKey('a'.repeat(81)), { code: 'INVALID_PROBLEM_KEY' });
});

test('normalization checks ASCII before case folding and ignores inherited aliases', () => {
  assert.throws(() => normalizeProblemKey('İ'), { code: 'INVALID_ASCII' });
  assert.equal(normalizeProblemKey('constructor'), 'constructor');
  assert.throws(() => require('../lib/issue-reporting').operationForTool('toString'), { code: 'UNKNOWN_OPERATION' });
  assert.throws(() => validateTaxonomy(['toString']), { code: 'INCOMPLETE_TAXONOMY' });
});

test('native type mapping refuses ambiguous or unavailable mappings', () => {
  assert.deepEqual(resolveNativeType('bug', ['Bug']).name, 'Bug');
  assert.equal(resolveNativeType('enhancement', ['Bug']).status, 'unavailable');
  assert.equal(resolveNativeType('enhancement', ['Feature', 'Enhancement']).status, 'conflict');
  assert.equal(resolveNativeType('enhancement', ['Feature'], { enhancement: 'Feature' }).name, 'Feature');
  assert.equal(resolveNativeType('bug', ['Bug'], {}).status, 'needs_review');
  assert.equal(resolveNativeType('enhancement', ['Enhancement'], { enhancement: 'Feature' }).status, 'unavailable');
});

test('markers are deterministic and cannot terminate their comment', () => {
  const value = report();
  const marker = markerForReport(value);
  assert.match(marker, /^<!-- easy-mcp-report:v1;.* -->$/);
  assert.ok(!marker.includes('--> <!--'));
  const first = observationMarker(value, { tool: 'send_agent_message', error_code: 'E_PENDING' });
  const second = observationMarker(value, { tool: 'send_agent_message', error_code: 'E_PENDING' });
  assert.equal(first, second);
  assert.notEqual(first, observationMarker(value, { tool: 'send_agent_message', error_code: 'E_OTHER' }));
});

test('evidence is allowlisted, bounded, and safely rendered', () => {
  const evidence = sanitizeEvidence({
    tool: 'send_agent_message', error_code: 'E_PENDING',
    summary: 'The delayed composer remained visible.',
    reproduction: ['Use a disposable pane', 'Observe the bounded refusal.'],
    timing_ms: 120
  });
  assert.match(renderEvidence(evidence), /error_code: E_PENDING/);
  assert.throws(() => sanitizeEvidence({ token: 'secret' }), { code: 'INVALID_EVIDENCE' });
  assert.throws(() => sanitizeEvidence({ summary: 'Authorization: bearer abc' }), { code: 'UNSAFE_EVIDENCE' });
  assert.throws(() => sanitizeEvidence({ summary: '/root/private/file.txt' }), { code: 'UNSAFE_EVIDENCE' });
  assert.throws(() => sanitizeEvidence({ summary: '<!-- forged -->' }), { code: 'UNSAFE_EVIDENCE' });
  assert.throws(() => sanitizeEvidence({ summary: 'x'.repeat(2001) }), { code: 'UNSAFE_EVIDENCE' });
});

test('same observation is idempotent on an exact open match', () => {
  const value = report();
  const observationEvidence = { tool: 'send_agent_message', error_code: 'E_PENDING' };
  const marker = observationMarker(value, observationEvidence);
  const result = decideDuplicate({
    report: value,
    native_type: 'Bug',
    observation_marker: marker,
    observation_evidence: observationEvidence,
    search_complete: true,
    candidates: [{
      number: 12, url: 'https://example.invalid/12', repository_verified: true, native_type: 'Bug',
      fingerprint: canonicalReport(value).fingerprint,
      observation_markers: [marker], state: 'open'
    }]
  });
  assert.deepEqual(result, { action: 'existing', reason: 'OBSERVATION_ALREADY_RECORDED', candidate: {
    number: 12, url: 'https://example.invalid/12', native_type: 'Bug',
    native_type_id: null, labels: null, repository_verified: true
  } });
  assert.equal(decideDuplicate({
    report: value,
    native_type: 'Bug',
    observation_marker: marker.replace(/[0-9a-f]{64}/, '0'.repeat(64)),
    observation_evidence: observationEvidence,
    search_complete: true,
    candidates: [{ fingerprint: canonicalReport(value).fingerprint, repository_verified: true, native_type: 'Bug', state: 'open' }]
  }).reason, 'OBSERVATION_MARKER_UNVERIFIED');
});

test('open, closed, and maintainer-protected matches make pure decisions', () => {
  const value = report();
  const fingerprint = canonicalReport(value).fingerprint;
  const base = { report: value, native_type: 'Bug', search_complete: true };
  assert.equal(decideDuplicate({ ...base, candidates: [{ fingerprint, repository_verified: true, native_type: 'Bug', state: 'open' }] }).action, 'comment');
  assert.equal(decideDuplicate({ ...base, recurrence: 'regression', resolution_evidence: 'tested 2.3.2', candidates: [{ fingerprint, repository_verified: true, native_type: 'Bug', state: 'closed', closure_reason: 'completed' }] }).action, 'reopen');
  assert.equal(decideDuplicate({ ...base, recurrence: 'regression', candidates: [{ fingerprint, repository_verified: true, native_type: 'Bug', state: 'closed', closure_reason: 'not_planned' }] }).action, 'needs_review');
});

test('incomplete search, ambiguity, legacy matches, and type conflicts fail closed', () => {
  const value = report();
  const fingerprint = canonicalReport(value).fingerprint;
  assert.equal(decideDuplicate({ report: value, native_type: 'Bug', search_complete: false, candidates: [] }).reason, 'INCOMPLETE_SEARCH');
  assert.equal(decideDuplicate({ report: value, native_type: 'Bug', search_complete: true, candidates: [{ fingerprint, repository_verified: true, native_type: 'Bug' }, { fingerprint, repository_verified: true, native_type: 'Bug' }] }).reason, 'AMBIGUOUS_MATCH');
  assert.equal(decideDuplicate({ report: value, native_type: 'Bug', search_complete: true, candidates: [{ legacy_equivalent: true, repository_verified: true, native_type: 'Bug', state: 'open' }] }).action, 'comment');
  assert.equal(decideDuplicate({ report: value, native_type: 'Bug', search_complete: true, candidates: [{ identity_status: 'legacy_unverified', repository_verified: true, native_type: 'Bug', state: 'open' }] }).reason, 'UNVERIFIED_LEGACY_CANDIDATE');
  assert.equal(decideDuplicate({ report: value, native_type: 'Bug', search_complete: true, candidates: [{ fingerprint, repository_verified: true, native_type: 'Feature' }] }).reason, 'NATIVE_ISSUE_TYPE_CONFLICT');
  assert.equal(decideDuplicate({ report: value, search_complete: true, candidates: [] }).reason, 'NATIVE_ISSUE_TYPE_UNAVAILABLE');
});

test('a forged fingerprint fragment in prose is not an identity marker', () => {
  const value = report();
  const fingerprint = canonicalReport(value).fingerprint;
  const result = decideDuplicate({
    report: value, native_type: 'Bug', search_complete: true,
    candidates: [{ body: `old prose fingerprint=${fingerprint}`, repository_verified: true, native_type: 'Bug', state: 'open' }]
  });
  assert.equal(result.action, 'create');
});

test('pull requests and foreign candidates cannot become matches', () => {
  const value = report();
  const result = decideDuplicate({
    report: value, native_type: 'Bug', search_complete: true,
    candidates: [{ fingerprint: canonicalReport(value).fingerprint, repository_verified: true, native_type: 'Bug', pull_request: true }]
  });
  assert.equal(result.action, 'create');
});

test('labels are navigation only and conflicting identity metadata refuses mutation', () => {
  const value = report();
  const fingerprint = canonicalReport(value).fingerprint;
  const label = canonicalReport(value).labels[3];
  const labelOnly = decideDuplicate({
    report: value, native_type: 'Bug', search_complete: true,
    candidates: [{ labels: [label], repository_verified: true, native_type: 'Bug', state: 'open' }]
  });
  assert.equal(labelOnly.reason, 'FINGERPRINT_METADATA_CONFLICT');
  const conflicting = decideDuplicate({
    report: value, native_type: 'Bug', search_complete: true,
    candidates: [{ labels: [label], fingerprint: 'f'.repeat(64), repository_verified: true, native_type: 'Bug', state: 'open' }]
  });
  assert.equal(conflicting.reason, 'FINGERPRINT_METADATA_CONFLICT');
  const markerConflict = decideDuplicate({
    report: value, native_type: 'Bug', search_complete: true,
    candidates: [{ fingerprint, markers: [`<!-- easy-mcp-report:v1;fingerprint=${'e'.repeat(64)} -->`], repository_verified: true, native_type: 'Bug', state: 'open' }]
  });
  assert.equal(markerConflict.reason, 'FINGERPRINT_METADATA_CONFLICT');
});

test('exact and legacy matches, incomplete search, and unknown state never mutate', () => {
  const value = report();
  const fingerprint = canonicalReport(value).fingerprint;
  const exact = { fingerprint, repository_verified: true, native_type: 'Bug', state: 'open' };
  const legacy = { legacy_equivalent: true, repository_verified: true, native_type: 'Bug', state: 'open' };
  assert.equal(decideDuplicate({ report: value, native_type: 'Bug', search_complete: true, candidates: [exact, legacy] }).reason, 'AMBIGUOUS_MATCH');
  assert.equal(decideDuplicate({ report: value, native_type: 'Bug', search_complete: false, candidates: [exact] }).reason, 'INCOMPLETE_SEARCH');
  assert.equal(decideDuplicate({ report: value, native_type: 'Bug', search_complete: true, candidates: [{ ...exact, state: 'unknown' }] }).reason, 'UNKNOWN_ISSUE_STATE');
});

test('supplied canonical metadata is recomputed rather than trusted', () => {
  const value = report();
  assert.throws(() => canonicalReport({ ...value, canonical_tuple: ['easy-mcp-issue-v1', 'bug', 'git', 'git.diff', value.problem_key] }), { code: 'CANONICAL_METADATA_CONFLICT' });
  assert.throws(() => markerForReport({ ...value, canonical_tuple: ['easy-mcp-issue-v1', 'bug', 'git', 'git.diff', value.problem_key] }), { code: 'CANONICAL_METADATA_CONFLICT' });
  assert.throws(() => canonicalReport({ ...value, fingerprint: '0'.repeat(64) }), { code: 'CANONICAL_METADATA_CONFLICT' });
});

test('same fingerprint with a conflicting marker tuple refuses mutation', () => {
  const value = report();
  const canonical = canonicalReport(value);
  const marker = `<!-- easy-mcp-report:v1;fingerprint=${canonical.fingerprint};kind=bug;component=git;operation=git.diff;problem_key=${canonical.problem_key} -->`;
  const result = decideDuplicate({
    report: value,
    native_type: 'Bug',
    search_complete: true,
    candidates: [{
      fingerprint: canonical.fingerprint,
      markers: [marker],
      repository_verified: true,
      native_type: 'Bug',
      state: 'open'
    }]
  });
  assert.equal(result.reason, 'FINGERPRINT_METADATA_CONFLICT');
  assert.equal(decideDuplicate({
    report: value,
    native_type: 'Bug',
    search_complete: true,
    candidates: [{
      body: '<!-- easy-mcp-report:v1;fingerprint=not-a-valid-marker -->',
      repository_verified: true,
      native_type: 'Bug',
      state: 'open'
    }]
  }).reason, 'FINGERPRINT_METADATA_CONFLICT');
});

test('internal operations and exact operation components canonicalize directly', () => {
  const operation = operationForId('recovery.context');
  assert.equal(operation.component, 'recovery');
  // An internal operation canonicalizes for direct writers but is never a
  // catalog tool, so no wire caller can name it as its own operation.
  assert.equal(operation.tool_name, null);
  const result = canonicalReport({ kind: 'maintenance', component: 'recovery',
    operation: 'recovery.context', problem_key: 'context-recovery' });
  assert.deepEqual(result.canonical_tuple, ['easy-mcp-issue-v1',
    'maintenance', 'recovery', 'recovery.context', 'context-recovery']);
  assert.throws(() => canonicalReport({ kind: 'maintenance', component: 'git',
    operation: 'recovery.context', problem_key: 'context-recovery' }),
  { code: 'CANONICAL_METADATA_CONFLICT' });
});
