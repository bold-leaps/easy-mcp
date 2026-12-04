'use strict';

// Orchestrates one complete issue report from read-only decision through
// bounded effects. The service owns the report-wide reservation and never
// retries an effect whose remote outcome is uncertain.
const crypto = require('node:crypto');
const { createIssueReportStore } = require('./issue-report-store');

function digest(value) {
  return crypto.createHash('sha256').update(String(value), 'utf8').digest('hex');
}

function createIssueReportService(options = {}) {
  const tracker = options.tracker;
  const store = options.store || createIssueReportStore();
  if (!tracker || typeof tracker.prepareReport !== 'function') {
    throw new TypeError('tracker with prepareReport is required');
  }

  async function report(input) {
    const preflight = await tracker.prepareReport(input);
    const decision = preflight.decision;
    if (!decision || !['create', 'comment', 'reopen'].includes(decision.action)) {
      return { state: decision?.action === 'existing' ? 'existing' : 'needs_review',
        decision, receipts: [] };
    }
    if (!preflight.search_complete.pagination_complete ||
        !preflight.search_complete.repository_verified ||
        !preflight.search_complete.legacy_search_complete) {
      return { state: 'needs_review', decision, receipts: [], reason: 'INCOMPLETE_SEARCH' };
    }

    const scope = { ...input.scope,
      repository_id: input.identity.repository_id,
      tracker_host: input.identity.host };
    const authorization = typeof input.authorization === 'function'
      ? input.authorization() : input.authorization;
    const owner = authorization.principal_id;
    const reservation = store.acquireReservation({
      scope, fingerprint: preflight.canonical.fingerprint, owner, lease_ms: 30000
    }, Date.now());
    const number = decision.candidate?.number || input.issue_number || null;
    const base = { ...input, preflight, reservation, issue_number: number };
    const receipts = [];
    try {
      const effectInputs = [];
      if (decision.action === 'create') effectInputs.push({ kind: 'create', input: base });
      if (decision.action === 'reopen') effectInputs.push({ kind: 'reopen', input: base });
      if (decision.action === 'comment') effectInputs.push({ kind: 'comment', input: base });
      if (Array.isArray(input.label_ids) && input.label_ids.length &&
          decision.action !== 'create') {
        effectInputs.push({ kind: 'label', input: base });
      }
      for (const effect of effectInputs) {
        const correlation = `${input.correlation_key}:${effect.kind}`;
        const result = await tracker[`${effect.kind}Issue`]({
          ...effect.input,
          correlation_key: correlation,
          payload_digest: digest(`${input.payload_digest}:${effect.kind}`)
        });
        receipts.push({ kind: effect.kind, operation_id: result.operation_id,
          issue_number: result.issue_number, state: result.state });
        if (result.state !== 'verified') {
          return { state: result.state, decision, receipts };
        }
      }
      return { state: 'verified', decision, receipts };
    } finally {
      store.releaseReservation({ reservation_id: reservation.id, owner }, Date.now());
    }
  }

  return Object.freeze({ report });
}

module.exports = { createIssueReportService };
