'use strict';

// Maintains short-lived, server-owned read-only GitHub capability proof for
// Plan 15 reporting. It performs only fixed read-only discovery, never a
// mutation, and never treats local configuration as live capability. The
// produced evidence is the shape `reportingCapability` in
// lib/issue-report-policy.js requires; nothing here activates a tracker.
const { createGithubIssueTracker, validateIdentity } = require('./github-issue-tracker');

// lib/issue-report-policy.js rejects proof older than this bound, so a longer
// local TTL could never be honored.
const MAX_TTL_MS = 30000;

class GithubIssueProofError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'GithubIssueProofError';
    this.code = code;
  }
}

function fail(code, message) {
  throw new GithubIssueProofError(code, message);
}

function sameIdentity(left, right) {
  return left?.host === right?.host && left?.owner === right?.owner &&
    left?.repository === right?.repository &&
    left?.repository_id === right?.repository_id;
}

function validMapping(mapping) {
  return mapping && typeof mapping === 'object' &&
    Object.values(mapping).length > 0 &&
    Object.values(mapping).every(value => value &&
      /^IT_[A-Za-z0-9_-]+$/.test(value.id || '') &&
      /^[A-Za-z][A-Za-z0-9 _-]{0,79}$/.test(value.name || ''));
}

function createGithubIssueProof(options = {}) {
  const getPolicy = typeof options.getPolicy === 'function'
    ? options.getPolicy : () => null;
  const clock = typeof options.now === 'function' ? options.now : Date.now;
  const ttlMs = Number.isSafeInteger(options.ttl_ms) && options.ttl_ms >= 1000
    ? Math.min(options.ttl_ms, MAX_TTL_MS) : MAX_TTL_MS;
  // The fixed gh executable comes from the same human-owned policy that
  // selected the identity, so a proof refresh can never be redirected to a
  // different binary by anything other than configuration.
  const trackerFactory = options.trackerFactory || ((identity, policy) =>
    createGithubIssueTracker({ identity, exec_file: options.exec_file,
      gh_path: policy.ghPath || options.gh_path, limits: options.limits }));
  let evidence = null;
  let generation = 0;

  function invalidate() { generation += 1; evidence = null; }

  // An approved identity is a request for proof, never proof itself. Absent,
  // disabled, malformed, or unbudgeted policy refuses without any remote call.
  function policyIdentity(policy) {
    if (!policy?.enabled || !policy.identity || !validMapping(policy.nativeTypeMapping) ||
        !Number.isSafeInteger(policy.budget) || policy.budget < 1) return null;
    try {
      return validateIdentity(policy.identity);
    } catch {
      return null;
    }
  }

  async function refresh(policy = getPolicy()) {
    invalidate();
    const refreshGeneration = generation;
    const identity = policyIdentity(policy);
    if (!identity) {
      if (refreshGeneration === generation) evidence = null;
      fail('PROOF_POLICY_UNAVAILABLE', 'Approved reporting policy is unavailable');
    }
    const tracker = trackerFactory(identity, policy);
    // The fixed executable used for this discovery is part of the evidence: a
    // writer may only act on proof produced through the same executable that
    // the human-owned policy names right now.
    const executable = policy.ghPath || options.gh_path || 'gh';
    const [result, discovery] = await Promise.all([
      tracker.probe(identity),
      tracker.labelDiscovery(identity)
    ]);
    const capabilities = discovery?.mutation_capabilities;
    if (!result?.identity_verified || result.issues_enabled !== true ||
        !sameIdentity(result.identity, identity)) {
      if (refreshGeneration === generation) evidence = null;
      fail('PROOF_UNVERIFIED', 'Tracker capability proof is incomplete');
    }
    const undeclared = Object.entries(capabilities || {})
      .filter(([, value]) => value === null).map(([name]) => name).sort();
    if (!capabilities) {
      if (refreshGeneration === generation) evidence = null;
      fail('PROOF_UNVERIFIED', 'Tracker capability proof is incomplete');
    }
    // A capability the live API does not declare cannot be proven by any
    // read-only field, and a permission string is not a capability. It is
    // reported as undeclared instead of being assumed or inferred.
    if (undeclared.length) {
      if (refreshGeneration === generation) evidence = null;
      fail('PROOF_CAPABILITY_UNDECLARED',
        'Tracker capabilities are not declared by the live API: '
        + undeclared.join(', '));
    }
    if (capabilities.create_issue !== true || capabilities.update_issue !== true ||
        capabilities.label_issue !== true) {
      // A schema that declares a capability can still answer false. That is an
      // explicit denial, distinct from a schema that is silent about the field.
      const denied = ['create_issue', 'update_issue', 'label_issue']
        .filter(name => capabilities[name] === false).sort();
      if (refreshGeneration === generation) evidence = null;
      if (denied.length) {
        fail('PROOF_CAPABILITY_DENIED',
          'Tracker capabilities are denied by the live API: ' + denied.join(', '));
      }
      fail('PROOF_UNVERIFIED', 'Tracker capability proof is incomplete');
    }
    const nativeTypes = Array.isArray(result.native_types)
      ? result.native_types.filter(type => typeof type?.id === 'string' &&
        typeof type?.name === 'string') : [];
    const mappings = Object.values(policy.nativeTypeMapping);
    if (!mappings.every(expected => nativeTypes.some(actual =>
      actual.id === expected.id && actual.name === expected.name))) {
      if (refreshGeneration === generation) evidence = null;
      fail('PROOF_NATIVE_TYPE_UNAVAILABLE',
        'Configured native issue types are not freshly verified');
    }
    if (refreshGeneration !== generation) fail('PROOF_SUPERSEDED', 'Capability proof refresh was superseded');
    evidence = Object.freeze({ service_ready: true,
      verified_at_ms: clock(), identity_verified: true, issues_enabled: true,
      // Read-only discovery cannot prove an authorized effect. P15-E must
      // implement separately approved, durable effect evidence before this
      // producer may set write_verified. Even future schema booleans are
      // insufficient. No configuration flag can override this fence.
      write_verified: false, host: identity.host, owner: identity.owner,
      repository: identity.repository, repository_id: identity.repository_id,
      native_types: nativeTypes, policy_revision: policy.revision || null,
      executable,
      capability_basis: Object.freeze({ ...(discovery.capability_provenance || {}) }),
      capability_fields: Object.freeze([...(discovery.capability_fields || [])]),
      permission_ceiling: discovery.permission_ceiling || 'UNKNOWN' });
    return evidence;
  }

  function current(policy = getPolicy()) {
    if (!evidence) return null;
    if (!policyIdentity(policy) ||
        !sameIdentity(policy.identity, evidence) ||
        (policy.revision || null) !== evidence.policy_revision) { invalidate(); return null; }
    return { ...evidence };
  }

  // Stale evidence is dropped, never refreshed implicitly; an in-process timer
  // or an operator action has to call refresh() again.
  function getIfFresh(policy = getPolicy()) {
    const value = current(policy);
    const age = value && clock() - value.verified_at_ms;
    if (!value) return null;
    if (!Number.isSafeInteger(age) || age < 0 || age > ttlMs) { invalidate(); return null; }
    return value;
  }

  return Object.freeze({ get: getIfFresh, invalidate,
    refresh });
}

module.exports = { GithubIssueProofError, MAX_TTL_MS, createGithubIssueProof };
