'use strict';

// Orchestrates validated issue reports through one report-level reservation.
// It owns request normalization, durable report receipts, and safe status
// projection; tracker effects remain bounded and independently verified.
const crypto = require('node:crypto');
const reporting = require('./issue-reporting');
const { validateReportRequest } = require('./issue-report-request');
const { createIssueReportStore } = require('./issue-report-store');
const { createReportingBudget } = require('./issue-report-budget');

function digest(value) {
  return crypto.createHash('sha256').update(String(value), 'utf8').digest('hex');
}

function authorizationValue(value, allowedRoles) {
  const result = typeof value === 'function' ? value() : value;
  if (!result || typeof result !== 'object') {
    const error = new Error('authorization is unavailable');
    error.code = 'AUTHORIZATION_REVOKED';
    throw error;
  }
  const roles = Array.isArray(allowedRoles) ? allowedRoles : ['supervisor', 'agent'];
  if ((Array.isArray(allowedRoles) || result.role !== undefined) && !roles.includes(result.role)) {
    const error = new Error('authorization role is not permitted');
    error.code = 'REPORTING_UNAUTHORIZED';
    throw error;
  }
  return { principal_id: result.principal_id, epoch: result.epoch, role: result.role };
}

function createIssueReportService(options = {}) {
  const tracker = options.tracker;
  const store = options.store || createIssueReportStore();
  if (!tracker || typeof tracker.prepareReport !== 'function') {
    throw new TypeError('tracker with prepareReport is required');
  }
  const nativeType = options.native_type;
  const nativeTypeId = options.native_type_id;
  const labelIds = Object.freeze([...(options.label_ids || [])]);
  const labelNames = Object.freeze([...(options.label_names || [])]);
  const budget = options.budget || createReportingBudget();
  const allowedRoles = options.allowed_roles;
  // Server-owned asynchronous authority checkpoint. Registered-agent authority
  // can only be re-established asynchronously (pane lifetime and registration
  // continuity), so it is awaited immediately before every remote effect.
  const beforeEffect = typeof options.before_effect === 'function'
    ? options.before_effect : null;
  // Server-owned fresh-binding checkpoint (current policy, proven executable,
  // unexpired capability proof). It is composed into the checkpoint handed to
  // the adapter, which awaits it immediately before each remote mutation.
  const proveEffect = typeof options.prove_effect === 'function'
    ? options.prove_effect : null;
  const trackerExecutable = typeof options.tracker.executable === 'function'
    ? options.tracker.executable() : options.tracker_executable;
  const policySource = options.get_reporting_policy ||
    (() => options.reporting_policy || { enabled: false });

  function validatedRequest(value) {
    return validateReportRequest(value, {
      operationForId: reporting.operationForId,
      normalizeProblemKey: reporting.normalizeProblemKey
    });
  }

  function reportShape(request) {
    return { kind: request.kind, component: request.component,
      operation: request.operation, problem_key: request.problem_key };
  }

  function evidenceFor(request) {
    const evidence = {};
    const fields = ['tool', 'error_code', 'summary', 'expected', 'observed',
      'proposed_outcome', 'context', 'steps', 'reproduction', 'evidence',
      'client', 'os', 'transport', 'version', 'commit', 'timing_ms',
      'resolution_evidence'];
    for (const field of fields) {
      if (request[field] !== undefined) evidence[field] = request[field];
    }
    return reporting.sanitizeEvidence(evidence);
  }

  function publicResult(record) {
    return { operation_id: record.id, state: record.public_state || record.state,
      receipts: Array.isArray(record.receipts) ? record.receipts : [],
      receipt_timestamp: Number.isSafeInteger(record.updated_ms)
        ? new Date(record.updated_ms).toISOString() : null,
      verified_issue: record.verified_issue || null,
      native_issue_type: record.native_issue_type || null,
      canonical_labels: record.canonical_labels || [],
      verified_labels: record.verified_labels || [],
      fingerprint: record.fingerprint,
      search_complete: record.search_complete || null,
      reason: record.reason || null };
  }

  function budgetScope(scope) {
    const opaque = value => /^[a-f0-9]{64}$/.test(value)
      ? value : digest(['report-budget-scope', value]);
    return { ...scope, principal_id: opaque(scope.principal_id),
      project_root_digest: opaque(scope.project_root_digest) };
  }

  function policyGateReason(policy, identity, kind) {
    if (!policy || policy.enabled !== true) {
      return policy?.reason ? String(policy.reason).toUpperCase() : 'REPORTING_DISABLED';
    }
    if (policy.identity && (!identity ||
        policy.identity.host !== identity.host ||
        policy.identity.owner !== identity.owner ||
        policy.identity.repository !== identity.repository ||
        policy.identity.repository_id !== identity.repository_id)) {
      return 'TRACKER_IDENTITY_MISMATCH';
    }
    if (policy.nativeTypeMapping) {
      const mapped = policy.nativeTypeMapping[kind];
      if (!mapped || mapped.name !== nativeType || mapped.id !== nativeTypeId) {
        return 'NATIVE_TYPE_UNAVAILABLE';
      }
    }
    if ((labelIds.length || labelNames.length) &&
        (labelIds.length !== labelNames.length ||
         labelIds.some(id => !/^LA_[A-Za-z0-9_-]+$/.test(id)))) {
      return 'LABEL_SETUP_UNAVAILABLE';
    }
    return null;
  }

  function currentBudget() {
    const policy = policySource();
    if (!policy || policy.enabled !== true || !Number.isSafeInteger(policy.budget) ||
        policy.budget < 1) return null;
    return { limit: policy.budget,
      principal_limit: policy.principal_budget || policy.budget };
  }

  async function report(input) {
    const request = validatedRequest(input.validated_request);
    const authorization = authorizationValue(input.authorization, allowedRoles);
    const canonical = reporting.canonicalReport(reportShape(request));
    const scope = { ...input.scope, repository_id: input.identity.repository_id,
      tracker_host: input.identity.host };
    const payloadDigest = digest(JSON.stringify(request));
    const correlation = request.correlation_key || input.correlation_key ||
      `report-${payloadDigest.slice(0, 20)}`;
    const durable = store.createReport({ scope, report_kind: request.kind,
      correlation_key: correlation,
      payload_digest: payloadDigest, fingerprint: canonical.fingerprint,
      authorization }, Date.now());
    if (['verified', 'uncertain', 'needs_review', 'refused'].includes(durable.state)) {
      return publicResult(durable);
    }
    const gateReason = policyGateReason(policySource(), input.identity, request.kind);
    if (gateReason) {
      store.updateReport({ operation_id: durable.id, state: 'refused',
        authorization, reason: gateReason }, Date.now());
      return publicResult(store.getReport(durable.id, scope));
    }
    const reservation = store.acquireReservation({ scope,
      fingerprint: canonical.fingerprint, owner: authorization.principal_id,
      lease_ms: 30000 }, Date.now());
    const receipts = [];
      let lastResult = null;
    let releaseReservation = true;
    let effectCount = 0;
    let effectAttempted = false;
    let base;
    const assertAuthority = () => {
      const current = authorizationValue(input.authorization, allowedRoles);
      if (current.principal_id !== authorization.principal_id ||
          current.epoch !== authorization.epoch) {
        const error = new Error('authorization changed');
        error.code = 'AUTHORIZATION_REVOKED';
        throw error;
      }
      return current;
    };
    try {
      const evidence = evidenceFor(request);
      const marker = reporting.observationMarker(canonical, evidence);
      base = { identity: input.identity, scope,
        authorization: input.authorization,
        report: reportShape(request), native_type: nativeType,
        native_type_id: nativeTypeId, title: request.title,
      recurrence: request.recurrence,
      resolution_evidence: request.resolution_evidence,
      issue_hint: request.issue_hint,
        body: reporting.renderEvidence(evidence), observation_marker: marker,
        observation_evidence: evidence, label_ids: labelIds,
        label_names: labelNames, correlation_key: correlation,
        payload_digest: payloadDigest };
      store.updateReport({ operation_id: durable.id, state: 'searched',
        authorization, canonical_labels: canonical.labels }, Date.now());
      const preflight = await tracker.prepareReport(base);
      assertAuthority();
      const postPreflightGate = policyGateReason(policySource(), input.identity, request.kind);
      if (postPreflightGate) {
        const error = new Error('reporting policy gate failed');
        error.code = postPreflightGate;
        error.isPolicyGate = true;
        throw error;
      }
      store.updateReport({ operation_id: durable.id, state: 'searched',
        authorization, search_complete: preflight.search_complete,
        canonical_labels: canonical.labels }, Date.now());
      if (!preflight.search_complete.all_states ||
          !preflight.search_complete.pagination_complete ||
          !preflight.search_complete.repository_verified ||
          !preflight.search_complete.legacy_search_complete) {
        store.updateReport({ operation_id: durable.id, state: 'needs_review',
          authorization, reason: 'INCOMPLETE_SEARCH' }, Date.now());
        return publicResult(store.getReport(durable.id, scope));
      }
      const decision = preflight.decision;
      if (!decision || !['create', 'comment', 'reopen'].includes(decision.action)) {
        if (decision?.action === 'existing') {
          const candidate = decision.candidate;
          const complete = candidate && typeof candidate.url === 'string' &&
            typeof candidate.native_type === 'string' &&
            typeof candidate.native_type_id === 'string' &&
            Array.isArray(candidate.labels) &&
            candidate.repository_verified === true;
          if (!complete) {
            store.updateReport({ operation_id: durable.id, state: 'needs_review',
              authorization, reason: 'READBACK_INCOMPLETE' }, Date.now());
            return publicResult(store.getReport(durable.id, scope));
          }
          store.updateReport({ operation_id: durable.id, state: 'verified',
            authorization, public_state: 'existing',
            native_issue_type: { id: candidate.native_type_id, name: candidate.native_type },
            verified_labels: candidate.labels,
            verified_issue: { number: candidate.number, url: candidate.url },
            canonical_labels: canonical.labels }, Date.now());
          return publicResult(store.getReport(durable.id, scope));
        }
        const state = decision?.action === 'existing' ? 'verified' : 'needs_review';
        store.updateReport({ operation_id: durable.id, state, authorization,
          public_state: state === 'verified' ? 'existing' : undefined,
          reason: decision?.reason || 'NO_ACTION' }, Date.now());
        return publicResult(store.getReport(durable.id, scope));
      }
      const admission = currentBudget();
      if (!admission) {
        store.updateReport({ operation_id: durable.id, state: 'refused',
          authorization, reason: 'REPORTING_DISABLED' }, Date.now());
        return publicResult(store.getReport(durable.id, scope));
      }
      assertAuthority();
      let budgetResult;
      try {
        budgetResult = budget.admit({ scope: budgetScope(scope),
          operation_id: durable.id, ...admission });
      } catch (error) {
        store.updateReport({ operation_id: durable.id, state: 'refused',
          authorization, reason: error.code || 'REPORT_BUDGET_UNAVAILABLE' }, Date.now());
        return publicResult(store.getReport(durable.id, scope));
      }
      if (!budgetResult.admitted) {
        store.updateReport({ operation_id: durable.id, state: 'refused',
          authorization, reason: budgetResult.code || 'REPORT_BUDGET_EXHAUSTED' }, Date.now());
        return publicResult(store.getReport(durable.id, scope));
      }
      const number = decision.candidate?.number || null;
      // Trusted last-moment checkpoint. The adapter awaits this immediately
      // before every gh mutation and again before the receipt, so the caller's
      // asynchronous reauthorization plus the fresh policy/executable/proof
      // binding are re-established at the instant of the write instead of being
      // carried as a cached snapshot through the probe and read-back round trips.
      const effectCheckpoint = async () => {
        if (beforeEffect) await beforeEffect();
        if (proveEffect) await proveEffect();
        const current = authorizationValue(input.authorization, allowedRoles);
        if (current.principal_id !== authorization.principal_id ||
            current.epoch !== authorization.epoch) {
          const error = new Error('authorization changed');
          error.code = 'AUTHORIZATION_REVOKED';
          throw error;
        }
        return { principal_id: authorization.principal_id, epoch: authorization.epoch };
      };
      const effectBase = { ...base, preflight, issue_number: number,
        authorize: effectCheckpoint, executable: trackerExecutable };
      const effects = decision.action === 'create' ? ['create'] :
        decision.action === 'reopen' ? ['reopen', 'comment'] : ['comment'];
      if (decision.action !== 'create' && labelIds.length) effects.push('label');
      for (const kind of effects) {
        assertAuthority();
        const effectGate = policyGateReason(policySource(), input.identity, request.kind);
        if (effectGate) {
          const error = new Error('reporting policy gate failed');
          error.code = effectGate;
          error.isPolicyGate = true;
          throw error;
        }
        if (beforeEffect) {
          try { await beforeEffect(); } catch (error) {
            const gate = new Error('reporting authority checkpoint failed');
            gate.code = error?.code || 'AUTHORIZATION_REVOKED';
            gate.isAuthorityGate = true;
            throw gate;
          }
        }
        if (!currentBudget()) {
          const error = new Error('reporting budget policy changed');
          error.code = 'REPORTING_POLICY_CHANGED';
          throw error;
        }
        effectAttempted = true;
        const result = await tracker[`${kind}Issue`]({ ...effectBase,
          reservation, correlation_key: `${correlation}:${kind}`,
          payload_digest: digest(`${payloadDigest}:${kind}`) });
        // The adapter re-awaited the trusted checkpoint immediately before its
        // own mutation and refused there, so nothing was sent. Its durable
        // operation is already refused and its reservation released: record a
        // refusal instead of overstating remote uncertainty, but only while no
        // earlier effect in this report has produced evidence.
        if (result.state === 'refused' && effectCount === 0 && receipts.length === 0 &&
            ['authorization_revoked', 'executable_mismatch'].includes(result.reason)) {
          const error = new Error(result.reason === 'executable_mismatch'
            ? 'tracker executable binding failed' : 'reporting authority checkpoint failed');
          error.code = result.reason === 'executable_mismatch'
            ? 'TRACKER_EXECUTABLE_MISMATCH' : 'AUTHORIZATION_REVOKED';
          error.isAuthorityGate = true;
          error.preRemoteRefusal = true;
          throw error;
        }
        const receipt = { kind, operation_id: result.operation_id,
          issue_number: result.issue_number, state: result.state,
          issue_url: result.issue_url };
        receipts.push(receipt);
        lastResult = result;
        if (result.state !== 'verified') {
          releaseReservation = false;
          store.updateReport({ operation_id: durable.id, state: 'uncertain',
            authorization, receipts, reason: 'EFFECT_UNCERTAIN' }, Date.now());
          return publicResult(store.getReport(durable.id, scope));
        }
        effectCount += 1;
        assertAuthority();
      }
      assertAuthority();
      const publicState = decision.action === 'create' ? 'created' :
        decision.action === 'comment' ? 'commented' : 'reopened';
      store.updateReport({ operation_id: durable.id, state: 'verified',
        authorization, receipts,
        public_state: publicState,
        native_issue_type: { id: nativeTypeId, name: nativeType },
        verified_labels: lastResult.labels || canonical.labels,
        verified_issue: { number: receipts[receipts.length - 1].issue_number,
          url: receipts[receipts.length - 1].issue_url || null },
        canonical_labels: canonical.labels }, Date.now());
      return publicResult(store.getReport(durable.id, scope));
    } catch (error) {
      if (error?.code === 'AUTHORIZATION_REVOKED' || error?.code === 'REPORTING_UNAUTHORIZED' ||
          error?.isPolicyGate === true || error?.isAuthorityGate === true) {
        if (effectCount > 0 || (effectAttempted && error.preRemoteRefusal !== true)) {
          releaseReservation = false;
          store.updateReport({ operation_id: durable.id, state: 'uncertain',
            authorization, receipts, reason: error.code }, Date.now());
          return publicResult(store.getReport(durable.id, scope));
        }
        store.updateReport({ operation_id: durable.id, state: 'refused',
          authorization, reason: error.code }, Date.now());
        return publicResult(store.getReport(durable.id, scope));
      }
      releaseReservation = effectAttempted ? false : releaseReservation;
      throw error;
    } finally {
      if (releaseReservation) {
        store.releaseReservation({ reservation_id: reservation.id,
          owner: authorization.principal_id }, Date.now());
      }
    }
  }

  function status(input) {
    const authorization = authorizationValue(input.authorization);
    return publicResult(store.getReport(input.operation_id, input.scope,
      authorization, { allow_epoch_change: true }));
  }

  return Object.freeze({ report, status });
}

module.exports = { createIssueReportService };
