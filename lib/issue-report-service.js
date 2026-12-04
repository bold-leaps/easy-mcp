'use strict';

// Orchestrates validated issue reports through one report-level reservation.
// It owns request normalization, durable report receipts, and safe status
// projection; tracker effects remain bounded and independently verified.
const crypto = require('node:crypto');
const reporting = require('./issue-reporting');
const { validateReportRequest } = require('./issue-report-request');
const { createIssueReportStore } = require('./issue-report-store');

function digest(value) {
  return crypto.createHash('sha256').update(String(value), 'utf8').digest('hex');
}

function authorizationValue(value) {
  const result = typeof value === 'function' ? value() : value;
  if (!result || typeof result !== 'object') {
    const error = new Error('authorization is unavailable');
    error.code = 'AUTHORIZATION_REVOKED';
    throw error;
  }
  return { principal_id: result.principal_id, epoch: result.epoch };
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
    const evidence = { summary: request.summary, expected: request.expected,
      observed: request.observed };
    if (request.context !== undefined) evidence.context = request.context;
    if (request.steps !== undefined) evidence.steps = request.steps;
    if (request.reproduction !== undefined) evidence.reproduction = request.reproduction;
    return reporting.sanitizeEvidence(evidence);
  }

  function publicResult(record) {
    return { operation_id: record.id, state: record.state,
      receipts: Array.isArray(record.receipts) ? record.receipts : [],
      reason: record.reason || null };
  }

  async function report(input) {
    const request = validatedRequest(input.validated_request);
    const authorization = authorizationValue(input.authorization);
    const canonical = reporting.canonicalReport(reportShape(request));
    const scope = { ...input.scope, repository_id: input.identity.repository_id,
      tracker_host: input.identity.host };
    const payloadDigest = digest(JSON.stringify(request));
    const correlation = request.correlation_key || input.correlation_key ||
      `report-${payloadDigest.slice(0, 20)}`;
    const durable = store.createReport({ scope, correlation_key: correlation,
      payload_digest: payloadDigest, fingerprint: canonical.fingerprint,
      authorization }, Date.now());
    if (['verified', 'uncertain', 'needs_review', 'refused'].includes(durable.state)) {
      return publicResult(durable);
    }
    const reservation = store.acquireReservation({ scope,
      fingerprint: canonical.fingerprint, owner: authorization.principal_id,
      lease_ms: 30000 }, Date.now());
    const receipts = [];
    let releaseReservation = true;
    let effectCount = 0;
    let effectAttempted = false;
    let base;
    const assertAuthority = () => {
      const current = authorizationValue(input.authorization);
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
        body: reporting.renderEvidence(evidence), observation_marker: marker,
        observation_evidence: evidence, label_ids: labelIds,
        label_names: labelNames, correlation_key: correlation,
        payload_digest: payloadDigest };
      store.updateReport({ operation_id: durable.id, state: 'searched',
        authorization }, Date.now());
      const preflight = await tracker.prepareReport(base);
      assertAuthority();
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
        const state = decision?.action === 'existing' ? 'verified' : 'needs_review';
        store.updateReport({ operation_id: durable.id, state, authorization,
          reason: decision?.reason || 'NO_ACTION' }, Date.now());
        return publicResult(store.getReport(durable.id, scope));
      }
      const number = decision.candidate?.number || null;
      const effectBase = { ...base, preflight, issue_number: number };
      const effects = decision.action === 'create' ? ['create'] :
        decision.action === 'reopen' ? ['reopen', 'comment'] : ['comment'];
      if (decision.action !== 'create' && labelIds.length) effects.push('label');
      for (const kind of effects) {
        assertAuthority();
        effectAttempted = true;
        const result = await tracker[`${kind}Issue`]({ ...effectBase,
          reservation, correlation_key: `${correlation}:${kind}`,
          payload_digest: digest(`${payloadDigest}:${kind}`) });
        const receipt = { kind, operation_id: result.operation_id,
          issue_number: result.issue_number, state: result.state };
        receipts.push(receipt);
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
      store.updateReport({ operation_id: durable.id, state: 'verified',
        authorization, receipts }, Date.now());
      return publicResult(store.getReport(durable.id, scope));
    } catch (error) {
      if (error?.code === 'AUTHORIZATION_REVOKED') {
        if (effectCount > 0) {
          releaseReservation = false;
          store.updateReport({ operation_id: durable.id, state: 'uncertain',
            authorization, receipts, reason: 'AUTHORIZATION_REVOKED' }, Date.now());
          return publicResult(store.getReport(durable.id, scope));
        }
        store.updateReport({ operation_id: durable.id, state: 'refused',
          authorization, reason: 'AUTHORIZATION_REVOKED' }, Date.now());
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
      authorization));
  }

  return Object.freeze({ report, status });
}

module.exports = { createIssueReportService };
