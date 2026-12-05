'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const crypto = require('node:crypto');
const { createGithubIssueTracker } = require('../lib/github-issue-tracker');
const { createIssueReportStore } = require('../lib/issue-report-store');
const { canonicalReport, markerForReport, observationMarker } = require('../lib/issue-reporting');

const STORAGE = fs.mkdtempSync(`${os.tmpdir()}/easy-mcp-issue-effects-`);
process.env.EASY_MCP_AGENT_STORAGE_DIR = STORAGE;
const IDENTITY = { host: 'github.com', owner: 'bold-leaps', repository: 'easy-mcp', repository_id: 'R_kgDOWBUbhg' };
const SCOPE = { principal_id: 'agent:effects', project_root_digest: 'a'.repeat(64), tracker_host: 'github.com', repository_id: IDENTITY.repository_id };
const AUTH = { principal_id: 'agent:effects', epoch: 'epoch-1' };

// The adapter selects capability fields only after GitHub's own read-only
// schema introspection declares them, so the fake answers that fixed
// introspection with the shape verified on 2026-12-05 and never consumes a
// queued response for it.
function fixture(outputs, capabilityFields = ['viewerCanCreateIssues']) {
  const introspection = { data: { __type: { fields: ['id', 'nameWithOwner',
    'hasIssuesEnabled', 'viewerPermission', 'issueTypes', 'labels',
    ...['viewerCanCreateIssues', 'viewerCanUpdateIssues', 'viewerCanLabelIssues']
      .filter(field => capabilityFields.includes(field))].map(name => ({ name })) } } };
  const calls = [];
  const execFile = (file, args, options, callback) => {
    calls.push({ file, args, options });
    if (args.some(arg => typeof arg === 'string' && arg.includes('__type('))) {
      callback(null, JSON.stringify(introspection), '');
      return;
    }
    const next = outputs.shift();
    if (next instanceof Error) return callback(next, '', next.message);
    callback(null, typeof next === 'string' ? next : JSON.stringify(next), '');
  };
  return { calls, execFile };
}

function repository() {
  return { data: { repository: {
    id: IDENTITY.repository_id, nameWithOwner: 'bold-leaps/easy-mcp', hasIssuesEnabled: true,
    viewerPermission: 'WRITE', issueTypes: { nodes: [{ id: 'IT_bug', name: 'Bug' }], pageInfo: { hasNextPage: false } }
  } } };
}

function issuePage(items = []) {
  return { data: { repository: {
    id: IDENTITY.repository_id, nameWithOwner: 'bold-leaps/easy-mcp',
    issues: { nodes: items, pageInfo: { hasNextPage: false, endCursor: null } }
  } } };
}

function issue(report, overrides = {}) {
  return {
    id: 'I_kwDOissue', number: 42, url: 'https://github.com/bold-leaps/easy-mcp/issues/42',
    body: markerForReport(report), state: 'OPEN', stateReason: 'COMPLETED', locked: false,
    repository: { id: IDENTITY.repository_id, nameWithOwner: 'bold-leaps/easy-mcp' },
    issueType: { id: 'IT_bug', name: 'Bug' }, labels: { nodes: [], pageInfo: { hasNextPage: false } },
    comments: { nodes: [], pageInfo: { hasNextPage: false } }, ...overrides
  };
}

function readback(report, overrides = {}) {
  return { data: { repository: {
    id: IDENTITY.repository_id, nameWithOwner: 'bold-leaps/easy-mcp', issue: issue(report, overrides)
  } } };
}

function input(report, correlation = 'effects-correlation') {
  return {
    identity: IDENTITY, scope: SCOPE, authorization: AUTH, owner: AUTH.principal_id,
    correlation_key: correlation, payload_digest: crypto.createHash('sha256').update(correlation).digest('hex'),
    report, native_type: 'Bug', native_type_id: 'IT_bug', title: 'Bounded issue',
    body: 'A sanitized bounded report body.', issue_number: 42,
    label_ids: ['LA_1', 'LA_2', 'LA_3', 'LA_4'],
    label_names: canonicalReport(report).labels
  };
}

test.after(() => fs.rmSync(STORAGE, { recursive: true, force: true }));

test('typed create performs one fixed mutation and verifies native type/readback', async () => {
  const report = { kind: 'bug', tool_name: 'send_agent_message', problem_key: 'composer-wrap-unverified' };
  const fake = fixture([
    issuePage([]), 'gh version 2.45.0\n', repository(),
    { data: { createIssue: { issue: { id: 'I_kwDOissue', number: 42, url: 'https://github.com/issues/42', issueType: { id: 'IT_bug', name: 'Bug' } } } } },
    readback(report)
  ]);
  const tracker = createGithubIssueTracker({ identity: IDENTITY, exec_file: fake.execFile, store: createIssueReportStore() });
  const result = await tracker.createIssue(input(report));
  assert.equal(result.state, 'verified');
  assert.equal(result.issue_number, 42);
  assert.equal(fake.calls.filter(call => call.args.some(arg => arg.includes('createIssue'))).length, 1);
  assert.equal(fake.calls.filter(call => call.args.includes('addComment')).length, 0);
  assert.ok(fake.calls.some(call => call.args.some(arg => arg.includes('issueTypeId=IT_bug'))));
});

test('comment, reopen, and label effects use fixed typed mutations and readback', async () => {
  const report = { kind: 'bug', tool_name: 'send_agent_message', problem_key: 'composer-wrap-unverified' };
  const evidence = { tool: 'send_agent_message', error_code: 'E_PENDING' };
  const marker = observationMarker(report, evidence);
  const afterComment = issue(report, { comments: { nodes: [{ body: marker }], pageInfo: { hasNextPage: false } } });
  const commentFake = fixture([issuePage([issue(report)]), 'gh version 2.45.0\n', repository(), readback(report), { data: { addComment: { commentEdge: { node: { id: 'IC_1', body: marker } } } } }, readback(report, { comments: afterComment.comments })]);
  const commentTracker = createGithubIssueTracker({ identity: IDENTITY, exec_file: commentFake.execFile, store: createIssueReportStore() });
  const commentResult = await commentTracker.commentIssue({ ...input(report, 'comment-1'), observation_marker: marker, observation_evidence: evidence, body: marker });
  assert.equal(commentResult.state, 'verified');
  assert.ok(commentFake.calls.some(call => call.args.some(arg => arg.includes('addComment'))));

  const reopenFake = fixture([issuePage([issue(report, { state: 'CLOSED' })]), 'gh version 2.45.0\n', repository(), readback(report, { state: 'CLOSED' }), { data: { updateIssue: { issue: { id: 'I_kwDOissue', number: 42, state: 'OPEN', issueType: { id: 'IT_bug', name: 'Bug' } } } } }, readback(report)]);
  const reopenTracker = createGithubIssueTracker({ identity: IDENTITY, exec_file: reopenFake.execFile, store: createIssueReportStore() });
  assert.equal((await reopenTracker.reopenIssue({ ...input(report, 'reopen-1'), issue_number: 42, recurrence: 'regression', resolution_evidence: 'tested' })).state, 'verified');
  assert.ok(reopenFake.calls.some(call => call.args.some(arg => arg.includes('updateIssue'))));

  const labelFake = fixture([issuePage([issue(report)]), 'gh version 2.45.0\n', repository(), readback(report), { data: { addLabelsToLabelable: { clientMutationId: 'm1' } } }, readback(report, { labels: { nodes: [{ name: 'emcp:report:v1' }], pageInfo: { hasNextPage: false } } })]);
  const labelTracker = createGithubIssueTracker({ identity: IDENTITY, exec_file: labelFake.execFile, store: createIssueReportStore() });
  assert.equal((await labelTracker.labelIssue({ ...input(report, 'label-1'), issue_number: 42, label_ids: ['LA_report'], label_names: ['emcp:report:v1'] })).state, 'verified');
  assert.ok(labelFake.calls.some(call => call.args.some(arg => arg.includes('addLabelsToLabelable'))));
});

test('lost mutation response is uncertain and reconciliation verifies without a second mutation', async () => {
  const report = { kind: 'bug', tool_name: 'send_agent_message', problem_key: 'composer-wrap-unverified' };
  const lost = Object.assign(new Error('timeout'), { killed: true, code: 'ETIMEDOUT' });
  const first = fixture([issuePage([]), 'gh version 2.45.0\n', repository(), lost]);
  const store = createIssueReportStore();
  const tracker = createGithubIssueTracker({ identity: IDENTITY, exec_file: first.execFile, store });
  const args = input(report, 'lost-1');
  const uncertain = await tracker.createIssue(args);
  assert.equal(uncertain.state, 'uncertain');
  assert.equal(first.calls.filter(call => call.args.some(arg => arg.includes('createIssue'))).length, 1);

  const reconciler = fixture([{ data: { repository: {
    id: IDENTITY.repository_id, nameWithOwner: 'bold-leaps/easy-mcp',
    issues: { nodes: [issue(report)], pageInfo: { hasNextPage: false, endCursor: null } }
  } } }]);
  const sameTracker = createGithubIssueTracker({ identity: IDENTITY, exec_file: reconciler.execFile, store });
  const verified = await sameTracker.reconcileEffect({ ...args, operation_id: uncertain.operation_id });
  assert.equal(verified.state, 'verified');
  assert.equal(reconciler.calls.some(call => call.args.some(arg => arg.includes('createIssue'))), false);
});

test('authorization revocation after preparation refuses before the typed mutation', async () => {
  const report = { kind: 'bug', tool_name: 'send_agent_message', problem_key: 'authorization-revoked' };
  let current = AUTH;
  const fake = fixture([issuePage([]), 'gh version 2.45.0\n', repository()]);
  const tracker = createGithubIssueTracker({ identity: IDENTITY, exec_file: fake.execFile, store: createIssueReportStore() });
  const promise = tracker.createIssue({ ...input(report, 'revoked-1'), authorization: () => current });
  current = { ...AUTH, epoch: 'revoked' };
  const result = await promise;
  assert.equal(result.state, 'refused');
  assert.equal(fake.calls.some(call => call.args.some(arg => arg.includes('createIssue'))), false);
});

test('incomplete search and locked matches never reach a mutation', async () => {
  const report = { kind: 'bug', tool_name: 'send_agent_message',
    problem_key: 'adversarial-preflight' };
  const locked = issue(report, { locked: true });
  const incomplete = fixture([{
    data: { repository: { id: IDENTITY.repository_id,
      nameWithOwner: 'bold-leaps/easy-mcp', issues: {
        nodes: [], pageInfo: { hasNextPage: true, endCursor: 'cursor-1' }
      } } }
  }]);
  const incompleteTracker = createGithubIssueTracker({ identity: IDENTITY,
    exec_file: incomplete.execFile, store: createIssueReportStore(),
    limits: { max_pages: 1 } });
  const incompleteResult = await incompleteTracker.createIssue(input(report,
    'incomplete-1'));
  assert.equal(incompleteResult.state, 'refused');
  assert.equal(incomplete.calls.some(call => call.args.some(arg => arg.includes('createIssue'))), false);

  const lockedFake = fixture([issuePage([locked])]);
  const lockedTracker = createGithubIssueTracker({ identity: IDENTITY,
    exec_file: lockedFake.execFile, store: createIssueReportStore() });
  const lockedResult = await lockedTracker.commentIssue({ ...input(report,
    'locked-1'), observation_marker: '<!-- easy-mcp-observation:v1;digest=' +
    'b'.repeat(64) + ' -->', observation_evidence: { tool: 'send_agent_message',
    error_code: 'E_PENDING' } });
  assert.equal(lockedResult.state, 'refused');
  assert.equal(lockedFake.calls.some(call => call.args.some(arg => arg.includes('addComment'))), false);
});

// The trusted asynchronous authority gate. The adapter's own synchronous
// snapshot is never sufficient: the caller's async checkpoint is re-awaited
// after the remote native-type probe, immediately before every fixed mutation,
// and again before the receipt.
test('a revoked async checkpoint refuses durably after a completed probe and before any mutation', async () => {
  const report = { kind: 'bug', tool_name: 'send_agent_message', problem_key: 'revoked-during-probe' };
  const fake = fixture([issuePage([]), 'gh version 2.45.0\n', repository()]);
  let checkpoints = 0;
  const authorize = async () => {
    checkpoints += 1;
    if (checkpoints > 1) throw new Error('registered-agent continuity lost');
    return AUTH;
  };
  const tracker = createGithubIssueTracker({ identity: IDENTITY, exec_file: fake.execFile, store: createIssueReportStore() });
  const result = await tracker.createIssue({ ...input(report, 'revoked-during-probe'), authorize });
  assert.equal(result.state, 'refused');
  assert.equal(result.reason, 'authorization_revoked');
  assert.equal(fake.calls.filter(call => call.args.some(arg => arg.includes('createIssue'))).length, 0);
  // The remote probe really did happen first, which is exactly the window the
  // cached synchronous snapshot used to leave unguarded.
  assert.ok(fake.calls.some(call => call.args.some(arg => arg.includes('issueTypes'))));
  assert.ok(checkpoints >= 2);
});

test('revocation in the last instant before the mutation refuses without issuing any mutation', async () => {
  const report = { kind: 'bug', tool_name: 'send_agent_message', problem_key: 'revoked-at-the-gate' };
  const fake = fixture([issuePage([]), 'gh version 2.45.0\n', repository()]);
  let checkpoints = 0;
  const authorize = async () => {
    checkpoints += 1;
    if (checkpoints === 3) return { principal_id: AUTH.principal_id, epoch: 'epoch-rotated' };
    return AUTH;
  };
  const tracker = createGithubIssueTracker({ identity: IDENTITY, exec_file: fake.execFile, store: createIssueReportStore() });
  const result = await tracker.createIssue({ ...input(report, 'revoked-at-the-gate'), authorize });
  assert.equal(result.state, 'refused');
  assert.equal(result.reason, 'authorization_revoked');
  assert.equal(fake.calls.filter(call => call.args.some(arg => arg.includes('createIssue'))).length, 0);
  assert.equal(checkpoints, 3);
});

test('revocation during the final read-back stays durable uncertainty and never replays the mutation', async () => {
  const report = { kind: 'bug', tool_name: 'send_agent_message', problem_key: 'revoked-in-readback' };
  const fake = fixture([issuePage([]), 'gh version 2.45.0\n', repository(),
    { data: { createIssue: { issue: { id: 'I_kwDOissue', number: 42, url: 'https://github.com/issues/42', issueType: { id: 'IT_bug', name: 'Bug' } } } } },
    readback(report)]);
  let checkpoints = 0;
  const authorize = async () => {
    checkpoints += 1;
    if (checkpoints === 4) throw new Error('authorization revoked during read-back');
    return AUTH;
  };
  const tracker = createGithubIssueTracker({ identity: IDENTITY, exec_file: fake.execFile, store: createIssueReportStore() });
  const result = await tracker.createIssue({ ...input(report, 'revoked-in-readback'), authorize });
  assert.equal(result.state, 'uncertain');
  assert.equal(result.reason, 'REMOTE_EFFECT_UNCERTAIN');
  assert.equal(fake.calls.filter(call => call.args.some(arg => arg.includes('createIssue'))).length, 1);
  assert.equal(checkpoints, 4);
});

test('an effect only executes on the executable the capability proof was produced with', async () => {
  const report = { kind: 'bug', tool_name: 'send_agent_message', problem_key: 'executable-binding' };
  const mismatched = fixture([issuePage([]), 'gh version 2.45.0\n', repository()]);
  const guarded = createGithubIssueTracker({ identity: IDENTITY, exec_file: mismatched.execFile, store: createIssueReportStore() });
  assert.equal(guarded.executable(), 'gh');
  const refused = await guarded.createIssue({ ...input(report, 'executable-mismatch'), executable: '/other/gh' });
  assert.equal(refused.state, 'refused');
  assert.equal(refused.reason, 'executable_mismatch');
  assert.equal(mismatched.calls.filter(call => call.args.some(arg => arg.includes('createIssue'))).length, 0);

  const bound = fixture([issuePage([]), 'gh version 2.45.0\n', repository(),
    { data: { createIssue: { issue: { id: 'I_kwDOissue', number: 43, url: 'https://github.com/issues/43', issueType: { id: 'IT_bug', name: 'Bug' } } } } },
    readback(report, { id: 'I_kwDOissue43', number: 43 })]);
  const accepted = await createGithubIssueTracker({ identity: IDENTITY, exec_file: bound.execFile, store: createIssueReportStore() })
    .createIssue({ ...input(report, 'executable-bound'), executable: 'gh' });
  assert.equal(accepted.state, 'verified');
  assert.equal(bound.calls.filter(call => call.args.some(arg => arg.includes('createIssue'))).length, 1);
});

test('a legacy issue hint on a create never becomes the create target or its durable intent', async () => {
  const report = { kind: 'bug', tool_name: 'send_agent_message', problem_key: 'legacy-create-hint' };
  const fake = fixture([issuePage([]), 'gh version 2.45.0\n', repository(),
    { data: { createIssue: { issue: { id: 'I_kwDOissue44', number: 44, url: 'https://github.com/issues/44', issueType: { id: 'IT_bug', name: 'Bug' } } } } },
    readback(report, { id: 'I_kwDOissue44', number: 44 })]);
  const store = createIssueReportStore();
  const result = await createGithubIssueTracker({ identity: IDENTITY, exec_file: fake.execFile, store })
    .createIssue({ ...input(report, 'legacy-create-hint'), issue_number: 99 });
  assert.equal(result.state, 'verified');
  assert.equal(result.issue_number, 44);
  const operation = store.read().find(item => item.kind === 'operation' &&
    item.correlation_key === 'legacy-create-hint');
  assert.equal(operation.effect.issue_number, null);
  assert.equal(operation.receipt.issue_number, 44);
  assert.equal(fake.calls.filter(call => call.args.some(arg => /number=99/.test(arg))).length, 0);
});
