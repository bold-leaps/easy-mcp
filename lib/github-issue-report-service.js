'use strict';

// Trusted runtime factory for Plan 15 issue reporting. It performs fresh,
// fixed, read-only tracker and label-capability proof immediately before a
// writer is constructed, and fails closed when any capability, native issue
// type, or deterministic label cannot be verified in that moment. Injection of
// the tracker, store, and admission budget stays server-owned; no wire request
// can select a destination. Activating this factory is a separate owner
// decision (Plan 15 P15-E); nothing here runs by itself.
const reporting = require('./issue-reporting');
const {
  createGithubIssueTracker,
  validateIdentity
} = require('./github-issue-tracker');
const { createIssueReportStore } = require('./issue-report-store');
const { createIssueReportService } = require('./issue-report-service');
const { createReportingBudget } = require('./issue-report-budget');

class GithubIssueReportServiceError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'GithubIssueReportServiceError';
    this.code = code;
  }
}

function fail(code, message) {
  throw new GithubIssueReportServiceError(code, message);
}

function createGithubIssueReportService(options = {}) {
  if (!options.identity) fail('INVALID_TRACKER_IDENTITY', 'A verified tracker identity is required');
  const identity = validateIdentity(options.identity);
  const nativeType = options.nativeType;
  if (!nativeType || typeof nativeType !== 'object' ||
      !/^IT_[A-Za-z0-9_-]+$/.test(nativeType.id || '') ||
      !/^[A-Za-z][A-Za-z0-9 _-]{0,79}$/.test(nativeType.name || '')) {
    fail('NATIVE_ISSUE_TYPE_UNAVAILABLE', 'A verified native issue type is required');
  }
  const getPolicy = typeof options.getPolicy === 'function'
    ? options.getPolicy : () => ({ enabled: false });
  const tracker = options.tracker || createGithubIssueTracker({
    identity, exec_file: options.exec_file, gh_path: options.gh_path,
    limits: options.limits
  });
  const store = options.store || createIssueReportStore();
  const budget = options.budget || createReportingBudget();
  // Server-owned short-lived capability proof. When supplied, the writer must be
  // bound to it: same current policy revision, same fixed executable, unexpired,
  // and re-checked immediately before every remote mutation.
  const getProof = typeof options.get_proof === 'function' ? options.get_proof : null;
  const trackerExecutable = typeof tracker.executable === 'function'
    ? tracker.executable() : (options.gh_path || 'gh');

  // Fresh policy + proven-executable + unexpired-proof binding. This is not a
  // capability claim: GitHub's read-only schema cannot prove that a mutation
  // will be authorized, so a separately approved verified-effect ceremony
  // (P15-E) remains the only way `write_verified` can ever be set.
  async function freshBinding() {
    const policy = boundedBudget();
    if (!policy) fail('REPORTING_POLICY_CHANGED', 'A bounded reporting policy is required');
    if (policy.ghPath !== undefined && policy.ghPath !== trackerExecutable) {
      fail('TRACKER_EXECUTABLE_MISMATCH',
        'Tracker executable does not match the human-owned policy');
    }
    if (!getProof) return { policy_revision: null, executable: trackerExecutable };
    const proof = await getProof(policy);
    if (!proof || proof.write_verified !== true || proof.identity_verified !== true ||
        proof.executable !== trackerExecutable ||
        proof.host !== identity.host || proof.owner !== identity.owner ||
        proof.repository !== identity.repository ||
        proof.repository_id !== identity.repository_id ||
        proof.policy_revision !== (policy.revision || null)) {
      fail('TRACKER_PROOF_STALE',
        'Capability proof is not fresh for the current policy and executable');
    }
    return { policy_revision: proof.policy_revision, executable: trackerExecutable };
  }

  function boundedBudget() {
    const policy = getPolicy();
    if (!policy || policy.enabled !== true || !Number.isSafeInteger(policy.budget) ||
        policy.budget < 1) return null;
    return policy;
  }

  function capabilities(discovery) {
    const value = discovery?.mutation_capabilities;
    // A capability the live API does not declare cannot be proven read-only;
    // it is refused as undeclared instead of being inferred from a permission
    // string or assumed from configuration.
    const undeclared = Object.entries(value || {})
      .filter(([, current]) => current === null).map(([name]) => name).sort();
    if (!value) {
      fail('TRACKER_WRITE_CAPABILITY_UNVERIFIED',
        'Explicit tracker mutation capabilities are unavailable');
    }
    // A capability the live API does not declare cannot be proven read-only;
    // it is refused as undeclared instead of inferred from a permission string
    // or assumed from configuration.
    if (undeclared.length) {
      fail('TRACKER_CAPABILITY_UNDECLARED',
        'Tracker capabilities are not declared by the live API: '
        + undeclared.join(', '));
    }
    if (value.create_issue !== true || value.update_issue !== true ||
        value.label_issue !== true) {
      fail('TRACKER_WRITE_CAPABILITY_UNVERIFIED',
        'Explicit tracker mutation capabilities are unavailable');
    }
    return value;
  }

  // Deterministic canonical label names must resolve to freshly discovered node
  // IDs. A guessed, absent, duplicated, or renamed label refuses the report.
  function discoverLabels(discovery, canonical) {
    const byName = new Map((discovery?.labels || []).map(label => [label.name, label.id]));
    const ids = canonical.labels.map(name => byName.get(name));
    if (ids.some(id => typeof id !== 'string') || new Set(ids).size !== ids.length) {
      fail('LABEL_SETUP_UNAVAILABLE', 'Deterministic labels are not freshly verified');
    }
    return { ids, names: [...canonical.labels] };
  }

  async function prove(canonical) {
    await freshBinding();
    const [capability, discovery] = await Promise.all([
      tracker.probe(identity),
      tracker.labelDiscovery(identity)
    ]);
    if (!capability?.identity_verified ||
        capability.identity?.repository_id !== identity.repository_id ||
        capability.identity?.host !== identity.host) {
      fail('TRACKER_IDENTITY_UNVERIFIED', 'Tracker identity is not freshly verified');
    }
    if (capability.issues_enabled !== true) {
      fail('TRACKER_ISSUES_DISABLED', 'Issues are not enabled on the approved repository');
    }
    const actualType = (capability.native_types || []).find(type =>
      type.id === nativeType.id && type.name === nativeType.name);
    if (!actualType) {
      fail('NATIVE_ISSUE_TYPE_UNAVAILABLE', 'Configured native issue type is not freshly verified');
    }
    capabilities(discovery);
    return discoverLabels(discovery, canonical);
  }

  async function report(input) {
    if (!boundedBudget()) {
      fail('REPORTING_BUDGET_UNAVAILABLE', 'A bounded reporting budget is required');
    }
    const request = input?.validated_request;
    if (!request) fail('INVALID_REPORT_REQUEST', 'A validated report request is required');
    const canonical = reporting.canonicalReport({ kind: request.kind,
      component: request.component, operation: request.operation,
      problem_key: request.problem_key });
    const labels = await prove(canonical);
    const service = createIssueReportService({ tracker, store, budget,
      native_type: nativeType.name, native_type_id: nativeType.id,
      label_ids: labels.ids, label_names: labels.names,
      allowed_roles: options.allowed_roles, before_effect: options.before_effect,
      prove_effect: freshBinding,
      get_reporting_policy: getPolicy });
    return service.report(input);
  }

  return Object.freeze({ report, executable: () => trackerExecutable });
}

module.exports = { GithubIssueReportServiceError, createGithubIssueReportService };
