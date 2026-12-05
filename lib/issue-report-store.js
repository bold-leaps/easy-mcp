'use strict';

// Local P15-C journal and reservation state machine. This module never calls
// GitHub or another network service; it only records bounded, sanitized intent.
const crypto = require('node:crypto');
const path = require('node:path');
const {
  storageRoot, ensureDirectory, readJson, updateJson
} = require('./persistent-store');

const MAX_RECORDS = 500;
const MAX_STORE_BYTES = 2 * 1024 * 1024;
const DEFAULT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const ID_PATTERN = /^[a-z]+-[0-9a-f]{24}$/;
const DIGEST_PATTERN = /^[0-9a-f]{64}$/;
const TRANSITIONS = Object.freeze({
  prepared: ['searched', 'refused', 'unavailable', 'needs_review', 'uncertain'],
  searched: ['mutation_intent', 'refused', 'unavailable', 'needs_review', 'uncertain'],
  mutation_intent: ['receipt', 'refused', 'needs_review', 'uncertain'],
  receipt: ['verified', 'needs_review', 'uncertain'],
  uncertain: ['receipt', 'refused', 'needs_review'],
  refused: [],
  unavailable: [],
  needs_review: [],
  verified: []
});

class IssueReportStoreError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'IssueReportStoreError';
    this.code = code;
  }
}

function fail(code, message) {
  throw new IssueReportStoreError(code, message);
}

function text(value, field, max = 256) {
  if (typeof value !== 'string' || value.length < 1 || value.length > max ||
      /[\u0000-\u001f\u007f]/.test(value) ||
      /(?:token|secret|password|authorization|cookie)\s*[:=]/i.test(value)) {
    fail('UNSAFE_RECORD', `${field} is not safe bounded metadata`);
  }
  return value;
}

function digest(value, field) {
  if (typeof value !== 'string' || !DIGEST_PATTERN.test(value)) {
    fail('INVALID_DIGEST', `${field} must be a lowercase SHA-256 digest`);
  }
  return value;
}

function identifier(value, field) {
  if (typeof value !== 'string' || !ID_PATTERN.test(value)) fail('INVALID_ID', `${field} is invalid`);
  return value;
}

function nowMs(value) {
  const result = value === undefined ? Date.now() : value;
  if (!Number.isInteger(result) || result < 0) fail('INVALID_CLOCK', 'Clock value is invalid');
  return result;
}

function storeFile() {
  return path.join(storageRoot(), 'issue-reporting', 'journal.json');
}

function operationId(prefix) {
  return `${prefix}-${crypto.randomBytes(12).toString('hex')}`;
}

function scopeValue(scope) {
  if (!scope || typeof scope !== 'object' || Array.isArray(scope)) fail('INVALID_SCOPE', 'Scope is required');
  return {
    principal_id: text(scope.principal_id, 'principal_id'),
    project_root_digest: digest(scope.project_root_digest, 'project_root_digest'),
    tracker_host: text(scope.tracker_host, 'tracker_host', 100),
    repository_id: text(scope.repository_id, 'repository_id', 100)
  };
}

function sameScope(left, right) {
  return JSON.stringify(left) === JSON.stringify(right);
}

function sameReservationScope(left, right) {
  return left?.project_root_digest === right?.project_root_digest &&
    left?.tracker_host === right?.tracker_host &&
    left?.repository_id === right?.repository_id;
}

function readRecords() {
  return readJson(storeFile(), MAX_STORE_BYTES, []);
}

function activeReservation(records, scope, fingerprint, at) {
  return records.find(record => record.kind === 'reservation' &&
    record.state === 'active' && sameReservationScope(record.scope, scope) &&
    record.fingerprint === fingerprint && record.expires_ms > at) || null;
}

function expiredReservation(records, scope, fingerprint, at) {
  return records.find(record => record.kind === 'reservation' &&
    record.state === 'active' && sameReservationScope(record.scope, scope) &&
    record.fingerprint === fingerprint && record.expires_ms <= at) || null;
}

function retain(records, at, ttl) {
  const live = records.filter(record => record.kind === 'operation' &&
    !['verified', 'refused', 'unavailable', 'needs_review'].includes(record.state));
  const recent = records.filter(record => {
    if (record.kind === 'reservation') {
      return record.state === 'active' ||
        (record.released_ms && record.released_ms + ttl > at);
    }
    return !record.finished_ms || record.finished_ms + ttl > at;
  });
  const merged = [...new Map([...live, ...recent].map(record => [record.id, record])).values()];
  if (merged.length > MAX_RECORDS) fail('JOURNAL_CAPACITY', 'Unresolved issue-report journal capacity is exhausted');
  return merged;
}

function safeEffect(effect) {
  if (!effect || typeof effect !== 'object' || Array.isArray(effect)) fail('INVALID_EFFECT', 'Effect intent is required');
  const result = {
    effect_id: identifier(effect.effect_id, 'effect_id'),
    kind: text(effect.kind, 'effect_kind', 32),
    repository_id: text(effect.repository_id, 'effect_repository_id', 100),
    fingerprint: digest(effect.fingerprint, 'effect_fingerprint'),
    issue_number: effect.issue_number === undefined ? null : effect.issue_number,
    marker_digest: effect.marker_digest === undefined ? null : digest(effect.marker_digest, 'marker_digest')
  };
  if (result.issue_number !== null && (!Number.isInteger(result.issue_number) || result.issue_number < 1)) {
    fail('INVALID_EFFECT', 'issue_number is invalid');
  }
  return result;
}

function safeReceipt(receipt) {
  if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt)) fail('INVALID_RECEIPT', 'Receipt is required');
  const result = {
    effect_id: identifier(receipt.effect_id, 'receipt effect_id'),
    repository_id: text(receipt.repository_id, 'receipt repository_id', 100),
    fingerprint: digest(receipt.fingerprint, 'receipt fingerprint'),
    issue_number: receipt.issue_number,
    verified_readback: receipt.verified_readback === true
  };
  if (!Number.isInteger(result.issue_number) || result.issue_number < 1) fail('INVALID_RECEIPT', 'Receipt issue_number is invalid');
  return result;
}

// A verified transition may never manufacture or replace effect evidence.
// Keep the original target (including a create's first known issue number)
// across retries. An unverified response can be retained as a receipt but
// requires a separate reconciliation through uncertain -> receipt.
function assertReceiptMatchesIntent(operation, effect, receipt) {
  if (!effect || !receipt ||
      !['create', 'comment', 'reopen', 'label'].includes(effect.kind) ||
      (effect.kind === 'create' ? effect.issue_number !== null :
        !Number.isSafeInteger(effect.issue_number) || effect.issue_number < 1) ||
      !Number.isSafeInteger(receipt.issue_number) || receipt.issue_number < 1 ||
      effect.repository_id !== operation.scope.repository_id ||
      effect.fingerprint !== operation.fingerprint ||
      receipt.effect_id !== effect.effect_id ||
      receipt.repository_id !== effect.repository_id ||
      receipt.fingerprint !== effect.fingerprint ||
      (effect.issue_number != null && receipt.issue_number !== effect.issue_number) ||
      (operation.receipt && operation.receipt.issue_number !== receipt.issue_number)) {
    fail('RECEIPT_MISMATCH', 'Receipt does not match immutable effect intent');
  }
}

function assertVerifiedReceipt(operation, effect, receipt) {
  assertReceiptMatchesIntent(operation, effect, receipt);
  if (!operation.receipt || operation.receipt.verified_readback !== true ||
      receipt.verified_readback !== true ||
      JSON.stringify(receipt) !== JSON.stringify(operation.receipt)) {
    fail('RECEIPT_MISMATCH', 'Verification requires the exact persisted verified read-back receipt');
  }
}

function safeReportReceipts(receipts) {
  if (!Array.isArray(receipts) || receipts.length > 16) {
    fail('INVALID_RECEIPT', 'Report receipts are bounded');
  }
  return receipts.map(receipt => {
    if (!receipt || typeof receipt !== 'object' ||
        typeof receipt.kind !== 'string' || receipt.kind.length > 32 ||
        !identifier(receipt.operation_id, 'report receipt operation_id') ||
        (receipt.issue_number !== null &&
          (!Number.isInteger(receipt.issue_number) || receipt.issue_number < 1)) ||
        !['verified', 'uncertain'].includes(receipt.state)) {
      fail('INVALID_RECEIPT', 'Report receipt is malformed');
    }
    const output = { kind: receipt.kind, operation_id: receipt.operation_id,
      issue_number: receipt.issue_number, state: receipt.state };
    if (receipt.issue_url !== undefined) {
      if (typeof receipt.issue_url !== 'string' ||
          !/^https:\/\/[^/]+\/[^/]+\/[^/]+\/issues\/[1-9][0-9]*$/.test(receipt.issue_url)) {
        fail('INVALID_RECEIPT', 'Report issue reference is malformed');
      }
      output.issue_url = receipt.issue_url;
    }
    return output;
  });
}

function safeSearchComplete(value) {
  if (!value || typeof value !== 'object' ||
      typeof value.all_states !== 'boolean' ||
      typeof value.pagination_complete !== 'boolean' ||
      typeof value.repository_verified !== 'boolean' ||
      typeof value.legacy_search_complete !== 'boolean') {
    fail('INVALID_REPORT', 'Search completeness is malformed');
  }
  return { all_states: value.all_states,
    pagination_complete: value.pagination_complete,
    repository_verified: value.repository_verified,
    legacy_search_complete: value.legacy_search_complete };
}

function safeLabels(value) {
  if (!Array.isArray(value) || value.length > 16 || value.some(label =>
      typeof label !== 'string' || label.length < 1 || label.length > 50 ||
      /[\u0000-\u001f\u007f]/.test(label))) {
    fail('INVALID_REPORT', 'Report labels are malformed');
  }
  return [...value];
}

function safeNativeType(value) {
  if (!value || typeof value !== 'object' ||
      typeof value.id !== 'string' || typeof value.name !== 'string' ||
      value.id.length > 128 || value.name.length > 80) {
    fail('INVALID_REPORT', 'Native issue type is malformed');
  }
  return { id: value.id, name: value.name };
}

function safeIssueReference(value) {
  if (!value || typeof value !== 'object' ||
      !Number.isInteger(value.number) || value.number < 1 ||
      (value.url !== null && typeof value.url !== 'string')) {
    fail('INVALID_RECEIPT', 'Verified issue reference is malformed');
  }
  return { number: value.number, url: value.url || null };
}

function safePublicState(value) {
  if (value === undefined) return null;
  if (!['created', 'commented', 'reopened', 'existing', 'refused',
    'needs_review', 'unavailable', 'uncertain'].includes(value)) {
    fail('INVALID_REPORT', 'Public report state is invalid');
  }
  return value;
}

function authValue(auth) {
  if (!auth || typeof auth !== 'object') fail('INVALID_AUTHORIZATION', 'Authorization proof is required');
  return {
    principal_id: text(auth.principal_id, 'authorization principal'),
    epoch: text(auth.epoch, 'authorization epoch', 128)
  };
}

function createIssueReportStore(options = {}) {
  const ttl = options.ttl_ms === undefined ? DEFAULT_TTL_MS : options.ttl_ms;
  if (!Number.isInteger(ttl) || ttl < 1) fail('INVALID_TTL', 'TTL is invalid');

  function createOperation(input, at) {
    const clock = nowMs(at);
    const scope = scopeValue(input?.scope);
    const correlationKey = text(input?.correlation_key, 'correlation_key', 128);
    const payloadDigest = digest(input?.payload_digest, 'payload_digest');
    const authorization = authValue(input?.authorization);
    if (authorization.principal_id !== scope.principal_id) {
      fail('AUTHORIZATION_REVOKED', 'Authorization principal does not match scope');
    }
    return updateJson(storeFile(), MAX_STORE_BYTES, [], current => {
      const records = retain(Array.isArray(current) ? current : [], clock, ttl);
      const existing = records.find(record => record.kind === 'operation' &&
        record.correlation_key === correlationKey && sameScope(record.scope, scope));
      if (existing) {
        if (existing.payload_digest !== payloadDigest) fail('CORRELATION_CONFLICT', 'Correlation key has a different payload');
        return records;
      }
      records.push({
        kind: 'operation', id: operationId('report'), state: 'prepared',
        scope, correlation_key: correlationKey, payload_digest: payloadDigest,
        fingerprint: digest(input.fingerprint, 'fingerprint'), authorization,
        created_ms: clock, updated_ms: clock, finished_ms: null,
        effect: null, receipt: null, uncertainty: null
      });
      return records;
    }).find(record => record.kind === 'operation' && record.correlation_key === correlationKey && sameScope(record.scope, scope));
  }

  function createReport(input, at) {
    const clock = nowMs(at);
    const scope = scopeValue(input?.scope);
    const reportKind = text(input?.report_kind, 'report_kind', 32);
    const correlationKey = text(input?.correlation_key, 'correlation_key', 128);
    const payloadDigest = digest(input?.payload_digest, 'payload_digest');
    const fingerprint = digest(input?.fingerprint, 'fingerprint');
    const authorization = authValue(input?.authorization);
    if (authorization.principal_id !== scope.principal_id) {
      fail('AUTHORIZATION_REVOKED', 'Authorization principal does not match scope');
    }
    return updateJson(storeFile(), MAX_STORE_BYTES, [], current => {
      const records = retain(Array.isArray(current) ? current : [], clock, ttl);
      const existing = records.find(record => record.kind === 'report' &&
        record.correlation_key === correlationKey && sameScope(record.scope, scope));
      if (existing) {
        if (existing.payload_digest !== payloadDigest) {
          fail('CORRELATION_CONFLICT', 'Correlation key has a different payload');
        }
        return records;
      }
      records.push({ kind: 'report', id: operationId('report'), state: 'prepared',
        scope, report_kind: reportKind, correlation_key: correlationKey,
        payload_digest: payloadDigest,
        fingerprint, authorization, public_state: null, receipts: [], reason: null,
        canonical_labels: [], verified_labels: [], native_issue_type: null, verified_issue: null,
        search_complete: null,
        created_ms: clock, updated_ms: clock, finished_ms: null });
      return records;
    }).find(record => record.kind === 'report' &&
      record.correlation_key === correlationKey && sameScope(record.scope, scope));
  }

  function getReport(reportId, scope, authorization, options = {}) {
    identifier(reportId, 'report_id');
    const record = readRecords().find(item => item.kind === 'report' && item.id === reportId);
    if (!record) fail('REPORT_NOT_FOUND', 'Report is not present');
    if (scope && !sameScope(record.scope, scopeValue(scope))) fail('SCOPE_MISMATCH', 'Report scope does not match');
    if (authorization) {
      const current = authValue(authorization);
      if (record.authorization.principal_id !== current.principal_id ||
          (!options.allow_epoch_change && record.authorization.epoch !== current.epoch)) {
        fail('AUTHORIZATION_REVOKED', 'Authorization changed');
      }
    }
    return record;
  }

  function updateReport(input, at) {
    const clock = nowMs(at);
    const report = getReport(input?.operation_id);
    const next = text(input?.state, 'report state', 32);
    const allowed = { prepared: ['searched', 'needs_review', 'refused', 'uncertain'],
      searched: ['searched', 'needs_review', 'uncertain', 'verified', 'refused'],
      uncertain: ['verified', 'uncertain'], needs_review: [], verified: [], refused: [] };
    if (!allowed[report.state]?.includes(next)) fail('ILLEGAL_TRANSITION', 'Report transition is not allowed');
    const authorization = authValue(input?.authorization);
    if (report.authorization.principal_id !== authorization.principal_id ||
        report.authorization.epoch !== authorization.epoch) fail('AUTHORIZATION_REVOKED', 'Authorization changed for report');
    const receipts = input.receipts === undefined ? report.receipts : safeReportReceipts(input.receipts);
    const searchComplete = input.search_complete === undefined ? report.search_complete : safeSearchComplete(input.search_complete);
    const canonicalLabels = input.canonical_labels === undefined ? report.canonical_labels : safeLabels(input.canonical_labels);
    const verifiedLabels = input.verified_labels === undefined ? report.verified_labels : safeLabels(input.verified_labels);
    const nativeType = input.native_issue_type === undefined ? report.native_issue_type : safeNativeType(input.native_issue_type);
    const verifiedIssue = input.verified_issue === undefined ? report.verified_issue : safeIssueReference(input.verified_issue);
    const publicState = input.public_state === undefined ? report.public_state : safePublicState(input.public_state);
    return updateJson(storeFile(), MAX_STORE_BYTES, [], records => records.map(record => {
      if (record.id !== report.id) return record;
      const updated = { ...record, state: next, public_state: publicState, receipts,
        search_complete: searchComplete, canonical_labels: canonicalLabels,
        verified_labels: verifiedLabels,
        native_issue_type: nativeType, verified_issue: verifiedIssue,
        reason: input.reason === undefined ? record.reason : text(input.reason, 'report reason', 160), updated_ms: clock };
      if (['verified', 'needs_review', 'refused'].includes(next)) updated.finished_ms = clock;
      return updated;
    })).find(record => record.id === report.id);
  }

  function getOperation(operationIdValue, scope) {
    identifier(operationIdValue, 'operation_id');
    const record = readRecords().find(item => item.kind === 'operation' && item.id === operationIdValue);
    if (!record) fail('OPERATION_NOT_FOUND', 'Operation is not present');
    if (scope && !sameScope(record.scope, scopeValue(scope))) fail('SCOPE_MISMATCH', 'Operation scope does not match');
    if (record.state === 'verified') assertVerifiedReceipt(record, record.effect, record.receipt);
    return record;
  }

  function transition(input, at) {
    const clock = nowMs(at);
    const operation = getOperation(input?.operation_id);
    const next = text(input?.state, 'state', 32);
    if (!TRANSITIONS[operation.state]?.includes(next)) fail('ILLEGAL_TRANSITION', 'Issue-report transition is not allowed');
    const authorization = authValue(input?.authorization);
    if (!sameScope(operation.scope, scopeValue({ ...operation.scope, principal_id: authorization.principal_id })) ||
        operation.authorization.epoch !== authorization.epoch) {
      fail('AUTHORIZATION_REVOKED', 'Authorization changed before the effect');
    }
    if (input.effect !== undefined && next !== 'mutation_intent') {
      fail('RECEIPT_MISMATCH', 'Effect intent cannot be replaced after preparation');
    }
    if (input.receipt !== undefined && !['receipt', 'verified'].includes(next)) {
      fail('RECEIPT_MISMATCH', 'Receipt evidence requires a receipt or verification transition');
    }
    const effect = input.effect === undefined ? operation.effect : safeEffect(input.effect);
    const receipt = input.receipt === undefined ? operation.receipt : safeReceipt(input.receipt);
    if (next === 'mutation_intent' && (!effect || operation.effect)) fail('INVALID_EFFECT', 'Mutation intent requires a new effect');
    if (next === 'mutation_intent' &&
        (effect.repository_id !== operation.scope.repository_id || effect.fingerprint !== operation.fingerprint ||
         !['create', 'comment', 'reopen', 'label'].includes(effect.kind) ||
         (effect.kind === 'create' ? effect.issue_number !== null : effect.issue_number === null))) {
      fail('INVALID_EFFECT', 'Effect intent does not match the operation scope, target or fingerprint');
    }
    if (next === 'receipt') assertReceiptMatchesIntent(operation, effect, receipt);
    if (next === 'verified') assertVerifiedReceipt(operation, effect, receipt);
    return updateJson(storeFile(), MAX_STORE_BYTES, [], records => records.map(record => {
      if (record.id !== operation.id) return record;
      if (record.state !== operation.state || record.authorization.epoch !== authorization.epoch ||
          record.scope.principal_id !== authorization.principal_id) {
        fail('AUTHORIZATION_REVOKED', 'Authorization or operation state changed before the effect');
      }
      if (JSON.stringify(record.effect) !== JSON.stringify(operation.effect) ||
          JSON.stringify(record.receipt) !== JSON.stringify(operation.receipt)) {
        fail('RECEIPT_MISMATCH', 'Effect or receipt changed concurrently');
      }
      if (next === 'receipt') assertReceiptMatchesIntent(record, effect, receipt);
      if (next === 'verified') assertVerifiedReceipt(record, effect, receipt);
      const updated = { ...record, state: next, updated_ms: clock, effect, receipt };
      if (next === 'uncertain') updated.uncertainty = text(input.reason || 'external_effect_uncertain', 'uncertainty', 160);
      if (['verified', 'refused', 'unavailable', 'needs_review'].includes(next)) updated.finished_ms = clock;
      return updated;
    })).find(record => record.id === operation.id);
  }

  function acquireReservation(input, at) {
    const clock = nowMs(at);
    const scope = scopeValue(input?.scope);
    const fingerprint = digest(input?.fingerprint, 'fingerprint');
    const owner = text(input?.owner, 'reservation owner', 128);
    const expiresMs = clock + (input?.lease_ms || 30000);
    if (!Number.isInteger(input?.lease_ms) || input.lease_ms < 1000 || input.lease_ms > 300000) fail('INVALID_LEASE', 'Lease is outside bounds');
    return updateJson(storeFile(), MAX_STORE_BYTES, [], current => {
      const records = retain(Array.isArray(current) ? current : [], clock, ttl);
      if (activeReservation(records, scope, fingerprint, clock)) fail('RESERVATION_BUSY', 'Fingerprint is reserved by another writer');
      if (expiredReservation(records, scope, fingerprint, clock)) fail('RESERVATION_STALE', 'Expired reservation requires explicit recovery');
      records.push({ kind: 'reservation', id: operationId('reserve'), state: 'active', scope, fingerprint, owner, created_ms: clock, expires_ms: expiresMs });
      return records;
    }).filter(record => record.kind === 'reservation' && record.owner === owner && record.fingerprint === fingerprint).pop();
  }

  function releaseReservation(input, at) {
    const clock = nowMs(at);
    const id = identifier(input?.reservation_id, 'reservation_id');
    const owner = text(input?.owner, 'reservation owner', 128);
    return updateJson(storeFile(), MAX_STORE_BYTES, [], records => records.map(record => {
      if (record.id !== id) return record;
      if (record.owner !== owner || record.state !== 'active') fail('RESERVATION_OWNER', 'Reservation owner does not match');
      return { ...record, state: 'released', released_ms: clock };
    })).find(record => record.id === id);
  }

  function verifyReceipt(input, at) {
    const operation = getOperation(input?.operation_id);
    if (operation.state !== 'receipt') fail('ILLEGAL_TRANSITION', 'Only a receipt can be verified');
    const receipt = input?.receipt;
    if (!receipt || receipt.repository_id !== operation.effect?.repository_id ||
        receipt.fingerprint !== operation.fingerprint ||
        receipt.effect_id !== operation.effect?.effect_id) fail('RECEIPT_MISMATCH', 'Receipt does not match intent');
    return transition({ operation_id: operation.id, state: 'verified', authorization: input.authorization, receipt }, at);
  }

  return Object.freeze({
    acquireReservation, createOperation, createReport, getOperation, getReport,
    read: readRecords, releaseReservation, transition, updateReport,
    verifyReceipt
  });
}

module.exports = { IssueReportStoreError, createIssueReportStore, TRANSITIONS };
