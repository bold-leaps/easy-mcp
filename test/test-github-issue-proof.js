'use strict';

// Fixture-only Plan 15 proof controls. Every tracker here is an in-process
// stub: no gh process, no repository access, and no tracker activation.
const test = require('node:test');
const assert = require('node:assert/strict');
const { readReportingPolicy, reportingCapability } = require('../lib/issue-report-policy');
const {
  createGithubIssueProof,
  GithubIssueProofError
} = require('../lib/github-issue-proof');

const config = { reportingEnabled: true, reportingTracker: {
  host: 'github.example.test', owner: 'fixture-owner',
  repository: 'fixture-repo', repository_id: 'R_FixtureRepo',
  native_type_mapping: { bug: { id: 'IT_Bug', name: 'Bug' },
    enhancement: { id: 'IT_feature', name: 'Feature' } },
  disclosure_policy: 'sanitized_only'
}, reportingBudget: 5 };

function capability(overrides = {}) {
  return { create_issue: true, update_issue: true, label_issue: true, ...overrides };
}

function fixture(overrides = {}) {
  let now = 100000;
  const policy = readReportingPolicy(config);
  const calls = [];
  const tracker = {
    async probe() {
      calls.push('probe');
      return { identity: policy.identity, identity_verified: true,
        issues_enabled: true, native_types: [{ id: 'IT_Bug', name: 'Bug' },
          { id: 'IT_feature', name: 'Feature' }], ...overrides.probe };
    },
    async labelDiscovery() {
      calls.push('labelDiscovery');
      return { labels: [], mutation_capabilities: capability(),
        capability_provenance: { create_issue: 'declared_field',
          update_issue: 'declared_field', label_issue: 'declared_field' },
        permission_ceiling: 'WRITE',
        ...overrides.discovery };
    }
  };
  const proof = createGithubIssueProof({ getPolicy: () => policy,
    trackerFactory: () => tracker, now: () => now, ttl_ms: 1000 });
  return { policy, proof, calls, advance: value => { now += value; } };
}

test('default-off or unbudgeted policy refuses proof without any remote call', async () => {
  for (const policy of [{ enabled: false }, { ...readReportingPolicy(config), budget: 0 },
      { enabled: true, identity: readReportingPolicy(config).identity,
        nativeTypeMapping: {}, budget: 5 }]) {
    let calls = 0;
    const proof = createGithubIssueProof({ getPolicy: () => policy,
      trackerFactory: () => ({ probe: async () => { calls += 1; },
        labelDiscovery: async () => { calls += 1; } }) });
    await assert.rejects(() => proof.refresh(), error =>
      error instanceof GithubIssueProofError &&
      error.code === 'PROOF_POLICY_UNAVAILABLE');
    assert.equal(calls, 0);
    assert.equal(proof.get(), null);
  }
});

test('read-only discovery is bounded and policy-bound but cannot prove writes', async () => {
  const live = createGithubIssueProof({ getPolicy: () => readReportingPolicy(config),
    trackerFactory: () => ({
      probe: async () => ({ identity: readReportingPolicy(config).identity,
        identity_verified: true, issues_enabled: true,
        native_types: [{ id: 'IT_Bug', name: 'Bug' },
          { id: 'IT_feature', name: 'Feature' }] }),
      labelDiscovery: async () => ({ labels: [], mutation_capabilities: capability(),
        capability_provenance: { create_issue: 'declared_field',
          update_issue: 'declared_field', label_issue: 'declared_field' },
        permission_ceiling: 'WRITE' })
    }) });
  const policy = readReportingPolicy(config);
  const evidence = await live.refresh();
  // The evidence keeps its own provenance record so an operator can see which
  // capability came from a declared field and which permission ceiling saw.
  assert.deepEqual(evidence.capability_basis, { create_issue: 'declared_field',
    update_issue: 'declared_field', label_issue: 'declared_field' });
  assert.equal(evidence.permission_ceiling, 'WRITE');
  // The read-only evidence is bound and fresh, but cannot activate a writer.
  assert.deepEqual(reportingCapability(policy, evidence),
    { available: false, reason: 'tracker_write_unverified' });
  assert.equal(reportingCapability(policy, { ...evidence, write_verified: false }).reason,
    'tracker_write_unverified');
  assert.equal(reportingCapability(policy,
    { ...evidence, verified_at_ms: Date.now() - 31000 }).reason, 'tracker_verification_stale');

  const f = fixture();
  const result = await f.proof.refresh();
  assert.equal(result.write_verified, false);
  assert.deepEqual(f.calls, ['probe', 'labelDiscovery']);
  assert.equal(f.proof.get(f.policy).identity_verified, true);
  f.advance(1001);
  assert.equal(f.proof.get(f.policy), null);
  f.advance(-1001);
  assert.equal(f.proof.get({ ...f.policy, revision: 'changed' }), null);
  // Expiry and policy drift cannot silently revalidate cached evidence.
  assert.equal(f.proof.get(f.policy), null);
  await f.proof.refresh();
  assert.equal(f.proof.get(f.policy).repository_id, 'R_FixtureRepo');
  f.proof.invalidate();
  assert.equal(f.proof.get(f.policy), null);
});

test('a local TTL can never outlive the capability staleness bound', async () => {
  let now = 100000;
  const f = fixture();
  const proof = createGithubIssueProof({ getPolicy: () => f.policy,
    trackerFactory: () => ({
      probe: async () => ({ identity: f.policy.identity, identity_verified: true,
        issues_enabled: true, native_types: [{ id: 'IT_Bug', name: 'Bug' },
          { id: 'IT_feature', name: 'Feature' }] }),
      labelDiscovery: async () => ({ labels: [], mutation_capabilities: capability() })
    }), now: () => now, ttl_ms: 60000 });
  await proof.refresh();
  now = 100000 + 30000;
  assert.equal(proof.get(f.policy) !== null, true);
  now = 100000 + 30001;
  assert.equal(proof.get(f.policy), null);
});

test('unknown permissions, identity drift, and native-type drift fail closed', async () => {

  // A schema that declares the field and answers false is an explicit denial,
  // reported distinctly from a schema that is silent about the capability.
  const partial = fixture({ discovery: { mutation_capabilities:
    capability({ label_issue: false }) } });
  const denied = await partial.proof.refresh().catch(value => value);
  assert.equal(denied.code, 'PROOF_CAPABILITY_DENIED');
  assert.match(denied.message, /label_issue/);
  assert.equal(partial.proof.get(partial.policy), null);

  const drift = fixture({ probe: { native_types: [{ id: 'IT_Other', name: 'Other' }] } });
  await assert.rejects(() => drift.proof.refresh(), {
    code: 'PROOF_NATIVE_TYPE_UNAVAILABLE' });

  const identityDrift = fixture({ probe: { identity:
    { ...readReportingPolicy(config).identity, repository_id: 'R_Other' } } });
  await assert.rejects(() => identityDrift.proof.refresh(), { code: 'PROOF_UNVERIFIED' });

  const unverified = fixture({ probe: { identity_verified: false } });
  await assert.rejects(() => unverified.proof.refresh(), { code: 'PROOF_UNVERIFIED' });

  const unknown = fixture({ discovery: { mutation_capabilities: undefined } });
  await assert.rejects(() => unknown.proof.refresh(), { code: 'PROOF_UNVERIFIED' });
  assert.equal(unknown.proof.get(unknown.policy), null);
});

test('capabilities the live schema does not declare refuse proof instead of becoming a permission', async () => {
  // Verified shape of the live GitHub GraphQL schema on 2026-12-05: only
  // viewerCanCreateIssues is declared, so update/label cannot be proven by a
  // read-only field even for an ADMIN viewer.
  const liveShape = fixture({ discovery: {
    mutation_capabilities: { create_issue: true, update_issue: null,
      label_issue: null },
    capability_provenance: { create_issue: 'declared_field',
      update_issue: 'undeclared_field', label_issue: 'undeclared_field' },
    permission_ceiling: 'ADMIN' } });
  const error = await liveShape.proof.refresh().catch(value => value);
  assert.ok(error instanceof GithubIssueProofError);
  assert.equal(error.code, 'PROOF_CAPABILITY_UNDECLARED');
  assert.match(error.message, /update_issue/);
  assert.match(error.message, /label_issue/);
  assert.equal(liveShape.proof.get(liveShape.policy), null);
});

test('failed refresh, clock rollback and invalidation during refresh discard old proof', async () => {
  const policy = readReportingPolicy(config);
  let now = 100000;
  let rejectProbe = false;
  let release;
  let pause = false;
  const proof = createGithubIssueProof({ getPolicy: () => policy, now: () => now,
    trackerFactory: () => ({
      async probe() {
        if (rejectProbe) throw new Error('fixture unavailable');
        if (pause) await new Promise(resolve => { release = resolve; });
        return { identity: policy.identity, identity_verified: true, issues_enabled: true,
          native_types: Object.values(policy.nativeTypeMapping) };
      },
      async labelDiscovery() { return { labels: [], mutation_capabilities: capability() }; }
    }) });
  await proof.refresh();
  rejectProbe = true;
  await assert.rejects(() => proof.refresh());
  assert.equal(proof.get(), null);
  rejectProbe = false;
  await proof.refresh();
  now -= 1;
  assert.equal(proof.get(), null);
  pause = true;
  const pending = proof.refresh();
  proof.invalidate();
  release();
  await assert.rejects(pending, { code: 'PROOF_SUPERSEDED' });
  assert.equal(proof.get(), null);
});

test('the proof uses only the fixed executable named by the human-owned policy', async () => {
  const seen = [];
  const proof = createGithubIssueProof({
    getPolicy: () => readReportingPolicy({ ...config,
      reportingTracker: { ...config.reportingTracker, gh_path: '/fixture/bin/gh' } }),
    trackerFactory: (identity, policy) => {
      seen.push({ identity: identity.repository_id, ghPath: policy.ghPath });
      return {
        probe: async () => { throw new Error('fixture stops here'); },
        labelDiscovery: async () => { throw new Error('fixture stops here'); }
      };
    } });
  await assert.rejects(() => proof.refresh());
  assert.deepEqual(seen, [{ identity: 'R_FixtureRepo', ghPath: '/fixture/bin/gh' }]);
  // Configuration cannot name an arbitrary or relative executable: the policy
  // falls back to the fixed default and reports the exact reason.
  const rejected = readReportingPolicy({ ...config,
    reportingTracker: { ...config.reportingTracker, gh_path: './fixture-gh' } });
  assert.equal(rejected.enabled, false);
  assert.equal(rejected.reason, 'tracker_gh_path_invalid');
  assert.equal(rejected.ghPath, 'gh');
});

test('proof evidence binds the fixed executable and the schema-declared capability fields', async () => {
  const f = fixture({ discovery: { capability_fields: ['viewerCanCreateIssues'] } });
  const evidence = await f.proof.refresh();
  assert.equal(evidence.executable, 'gh');
  assert.deepEqual(evidence.capability_fields, ['viewerCanCreateIssues']);

  // A policy that pins a different fixed executable produces proof for that
  // executable only: a writer bound to another path cannot reuse it.
  const pinned = readReportingPolicy({ ...config, reportingTracker: {
    ...config.reportingTracker, gh_path: '/opt/pinned/gh' } });
  const seen = [];
  const proof = createGithubIssueProof({ getPolicy: () => pinned,
    trackerFactory: (identity, policy) => {
      seen.push(policy.ghPath);
      return {
        probe: async () => ({ identity: pinned.identity, identity_verified: true,
          issues_enabled: true, native_types: [{ id: 'IT_Bug', name: 'Bug' },
            { id: 'IT_feature', name: 'Feature' }] }),
        labelDiscovery: async () => ({ labels: [], mutation_capabilities: capability(),
          capability_fields: ['viewerCanCreateIssues', 'viewerCanUpdateIssues',
            'viewerCanLabelIssues'] })
      };
    } });
  const bound = await proof.refresh();
  assert.equal(bound.executable, '/opt/pinned/gh');
  assert.deepEqual(bound.capability_fields, ['viewerCanCreateIssues',
    'viewerCanUpdateIssues', 'viewerCanLabelIssues']);
  assert.deepEqual(seen, ['/opt/pinned/gh']);
  assert.equal(reportingCapability(pinned, bound).reason, 'tracker_write_unverified');
  // Synthetic effect evidence isolates the policy/executable binding test.
  assert.equal(reportingCapability(pinned, { ...bound, write_verified: true }).available, true);
  assert.equal(reportingCapability(readReportingPolicy(config), { ...bound, write_verified: true }).available, false);
});
