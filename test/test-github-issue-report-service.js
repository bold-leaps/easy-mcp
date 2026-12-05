'use strict';

// Fixture-only Plan 15 factory controls. The tracker is an in-process stub and
// the journal lives in a disposable temporary directory: no gh process, no
// repository access, and no tracker activation.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');

const storage = fs.mkdtempSync(`${os.tmpdir()}/easy-mcp-report-factory-`);
process.env.EASY_MCP_AGENT_STORAGE_DIR = storage;

const { canonicalReport } = require('../lib/issue-reporting');
const { createIssueReportStore } = require('../lib/issue-report-store');
const {
  createGithubIssueReportService,
  GithubIssueReportServiceError
} = require('../lib/github-issue-report-service');

const identity = { host: 'github.example.test', owner: 'fixture-owner',
  repository: 'fixture-repo', repository_id: 'R_FixtureRepo' };
const nativeType = { id: 'IT_Bug', name: 'Bug' };
const policy = { enabled: true, identity, budget: 5,
  nativeTypeMapping: { bug: nativeType }, revision: 'fixture-policy-1' };
const request = { kind: 'bug', component: 'terminal',
  operation: 'terminal.send_agent_message', problem_key: 'factory-proof',
  title: 'Factory proof', summary: 'A bounded summary.',
  expected: 'The operation is accepted.',
  observed: 'The operation was refused.',
  context: 'A bounded fixture.', steps: ['Read the result.'] };
const canonical = canonicalReport(request);

function capability(overrides = {}) {
  return { create_issue: true, update_issue: true, label_issue: true, ...overrides };
}

function discoveredLabels(mapping = {}) {
  return canonical.labels.map((name, index) =>
    ({ name, id: mapping[name] || `LA_fixture${index}` }));
}

function scopeFor(value) {
  return { principal_id: 'agent:fixture',
    project_root_digest: 'a'.repeat(64), tracker_host: value.host,
    repository_id: value.repository_id };
}

let sequence = 0;
function inputFor(value) {
  sequence += 1;
  return { identity: value, scope: scopeFor(value),
    authorization: { principal_id: 'agent:fixture', epoch: 'fixture-1' },
    correlation_key: `factory-proof-${sequence}`, validated_request: request };
}

function trackerStub(options = {}) {
  const destination = options.identity || identity;
  const effects = [];
  const probe = typeof options.probe === 'function' ? options.probe
    : async () => ({ identity: destination, identity_verified: true,
      issues_enabled: true, native_types: [nativeType], ...options.probe });
  const discovery = typeof options.discovery === 'function' ? options.discovery
    : async () => ({ labels: discoveredLabels(options.labels),
      mutation_capabilities: capability(), ...options.discovery });
  return {
    effects,
    probe,
    labelDiscovery: discovery,
    prepareReport: async () => ({ canonical, candidates: [],
      search_complete: { all_states: true, pagination_complete: true,
        repository_verified: true, legacy_search_complete: true },
      decision: { action: 'create', reason: 'NO_VERIFIED_MATCH' } }),
    createIssue: async value => {
      effects.push(value);
      return { state: 'verified', operation_id: 'report-' + 'f'.repeat(24),
        issue_number: 19,
        issue_url: `https://${destination.host}/${destination.owner}/` +
          `${destination.repository}/issues/19`,
        labels: canonical.labels };
    }
  };
}

function service(tracker, options = {}) {
  return createGithubIssueReportService({ identity: options.identity || identity,
    nativeType: options.nativeType === undefined ? nativeType : options.nativeType,
    tracker, store: createIssueReportStore(),
    budget: options.budget || { admit: () => ({ admitted: true }) },
    getPolicy: options.getPolicy || (() => policy) });
}

test.after(() => fs.rmSync(storage, { recursive: true, force: true }));

test('construction refuses a missing identity, native type, or bounded budget', async () => {
  assert.throws(() => createGithubIssueReportService({ nativeType,
    tracker: trackerStub() }), { code: 'INVALID_TRACKER_IDENTITY' });
  assert.throws(() => createGithubIssueReportService({ identity,
    tracker: trackerStub(), nativeType: { id: 'Bug', name: 'Bug' } }),
  { code: 'NATIVE_ISSUE_TYPE_UNAVAILABLE' });

  let effectCalled = false;
  const tracker = trackerStub();
  tracker.createIssue = async () => { effectCalled = true; };
  const unbounded = service(tracker, { getPolicy: () => ({ ...policy, budget: 0 }) });
  await assert.rejects(() => unbounded.report(inputFor(identity)), error =>
    error instanceof GithubIssueReportServiceError &&
    error.code === 'REPORTING_BUDGET_UNAVAILABLE');
  assert.equal(effectCalled, false);
});

test('fresh proof requires explicit capability booleans before any effect', async () => {
  for (const discovery of [{ mutation_capabilities: undefined },
      { mutation_capabilities: capability({ label_issue: false }) },
      { mutation_capabilities: capability({ create_issue: false }) }]) {
    let effectCalled = false;
    const tracker = trackerStub({ discovery });
    tracker.createIssue = async () => { effectCalled = true; };
    await assert.rejects(() => service(tracker).report(inputFor(identity)), error =>
      error instanceof GithubIssueReportServiceError &&
      error.code === 'TRACKER_WRITE_CAPABILITY_UNVERIFIED');
    assert.equal(effectCalled, false);
    assert.equal(tracker.effects.length, 0);
  }

  // A real discovery response on the verified 2026-12-05 schema declares only
  // create, so update/label arrive undeclared: the writer is refused outright
  // rather than assuming ADMIN or WRITE permission is enough.
  let undeclaredEffect = false;
  const liveShape = trackerStub({ discovery: { mutation_capabilities:
    { create_issue: true, update_issue: null, label_issue: null } } });
  liveShape.createIssue = async () => { undeclaredEffect = true; };
  await assert.rejects(() => service(liveShape).report(inputFor(identity)),
    { code: 'TRACKER_CAPABILITY_UNDECLARED' });
  assert.equal(undeclaredEffect, false);
});

test('unverified identity, native type, and labels refuse before any effect', async () => {
  const cases = [
    [{ probe: async () => ({ identity: { ...identity, repository_id: 'R_Other' },
        identity_verified: true, issues_enabled: true, native_types: [nativeType] }) },
      'TRACKER_IDENTITY_UNVERIFIED'],
    [{ probe: async () => ({ identity, identity_verified: true, issues_enabled: true,
        native_types: [{ id: 'IT_Other', name: 'Other' }] }) },
      'NATIVE_ISSUE_TYPE_UNAVAILABLE'],
    [{ probe: { issues_enabled: false } }, 'TRACKER_ISSUES_DISABLED'],
    // A canonical label that discovery cannot resolve, and two canonical names
    // colliding on one node ID, are both refused.
    [{ discovery: { labels: discoveredLabels().slice(0, -1) } }, 'LABEL_SETUP_UNAVAILABLE'],
    [{ labels: { [canonical.labels[1]]: 'LA_fixture0' } }, 'LABEL_SETUP_UNAVAILABLE']
  ];
  for (const [options, code] of cases) {
    let effectCalled = false;
    const tracker = trackerStub(options);
    tracker.createIssue = async () => { effectCalled = true; };
    await assert.rejects(() => service(tracker).report(inputFor(identity)),
      { code });
    assert.equal(effectCalled, false);
  }
});

test('the durable service re-checks admission and the approved destination', async () => {
  const exhausted = service(trackerStub(),
    { budget: { admit: () => ({ admitted: false, code: 'REPORT_BUDGET_EXHAUSTED' }) } });
  const result = await exhausted.report(inputFor(identity));
  assert.equal(result.state, 'refused');
  assert.equal(result.reason, 'REPORT_BUDGET_EXHAUSTED');

  // A tracker pointed at another repository is refused by the policy gate even
  // though its own discovery succeeded: proof is never a licence to relocate.
  const other = { host: 'github.example.test', owner: 'fixture-owner',
    repository: 'other-repo', repository_id: 'R_OtherRepo' };
  const mismatch = await service(trackerStub({ identity: other }),
    { identity: other }).report(inputFor(other));
  assert.equal(mismatch.state, 'refused');
  assert.equal(mismatch.reason, 'TRACKER_IDENTITY_MISMATCH');
});

test('verified labels and native type reach the effect after fresh proof', async () => {
  const tracker = trackerStub();
  const result = await service(tracker).report(inputFor(identity));
  assert.equal(result.state, 'created');
  assert.deepEqual(result.native_issue_type, nativeType);
  assert.deepEqual(result.canonical_labels, canonical.labels);
  assert.deepEqual(result.verified_labels, canonical.labels);
  assert.deepEqual(result.verified_issue, { number: 19,
    url: `https://${identity.host}/${identity.owner}/${identity.repository}/issues/19` });
  assert.match(result.receipt_timestamp, /^\d{4}-\d{2}-\d{2}T/);
  assert.equal(result.receipts.length, 1);
  assert.equal(result.receipts[0].kind, 'create');
  assert.equal(tracker.effects.length, 1);
  // The writer may only use freshly discovered label node IDs.
  assert.deepEqual(tracker.effects[0].label_ids, discoveredLabels().map(l => l.id));
  assert.deepEqual(tracker.effects[0].label_names, canonical.labels);
  assert.equal(tracker.effects[0].native_type, nativeType.name);
  assert.equal(tracker.effects[0].native_type_id, nativeType.id);
});

// Fresh policy/executable/proof binding. A capability proof is only usable while
// it is unexpired, bound to the current policy revision, and bound to the same
// fixed executable the writer will actually invoke.
const boundProof = { write_verified: true, identity_verified: true, host: identity.host,
  owner: identity.owner, repository: identity.repository, repository_id: identity.repository_id,
  policy_revision: 'fixture-policy-1', executable: 'gh' };

function bound(tracker, options = {}) {
  return createGithubIssueReportService({ identity, nativeType, tracker,
    store: createIssueReportStore(), budget: { admit: () => ({ admitted: true }) },
    getPolicy: options.getPolicy || (() => policy),
    get_proof: 'get_proof' in options ? options.get_proof : () => boundProof });
}

test('a writer only acts on a fresh proof bound to the current policy and executable', async () => {
  for (const [value, label] of [[null, 'absent'],
      [{ ...boundProof, policy_revision: 'fixture-policy-0' }, 'stale policy revision'],
      [{ ...boundProof, executable: '/other/gh' }, 'other executable'],
      [{ ...boundProof, write_verified: false }, 'unverified write'],
      [{ ...boundProof, repository_id: 'R_Other' }, 'other destination']]) {
    const tracker = trackerStub();
    await assert.rejects(() => bound(tracker, { get_proof: () => value }).report(inputFor(identity)),
      error => error instanceof GithubIssueReportServiceError &&
        error.code === 'TRACKER_PROOF_STALE', label);
    assert.equal(tracker.effects.length, 0, label);
  }
  const accepted = trackerStub();
  const result = await bound(accepted).report(inputFor(identity));
  assert.equal(result.state, 'created');
  assert.equal(accepted.effects.length, 1);
});

test('the tracker executable must be the executable the human-owned policy names', async () => {
  const tracker = trackerStub();
  const moved = bound(tracker, { getPolicy: () => ({ ...policy, ghPath: '/opt/pinned/gh' }) });
  await assert.rejects(() => moved.report(inputFor(identity)), error =>
    error.code === 'TRACKER_EXECUTABLE_MISMATCH');
  assert.equal(tracker.effects.length, 0);
});

test('a proof that stops being fresh between discovery and the mutation refuses at the last-moment gate', async () => {
  let proofs = 0;
  const tracker = trackerStub();
  const create = tracker.createIssue;
  tracker.createIssue = async value => {
    // The adapter re-awaits the trusted checkpoint immediately before its own
    // mutation; the binding gate runs again there.
    await value.authorize();
    return create(value);
  };
  const service = bound(tracker, { get_proof: () => {
    proofs += 1;
    return proofs > 1 ? null : boundProof;
  } });
  await assert.rejects(() => service.report(inputFor(identity)), error =>
    error.code === 'TRACKER_PROOF_STALE');
  assert.equal(tracker.effects.length, 0);
  assert.ok(proofs >= 2);
});
