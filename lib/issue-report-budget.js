'use strict';

// Local admission is a quota, not an authorization or permission to replay.
// The effect journal and current authority remain independent mandatory gates.
const crypto = require('node:crypto');
const path = require('node:path');
const { storageRoot, updateJson } = require('./persistent-store');

const WINDOW_MS = 24 * 60 * 60 * 1000;
const MAX_ENTRIES = 1024; // Worst-case serialized records stay below MAX_BYTES.
const MAX_BYTES = 512 * 1024;
const HEX64 = /^[a-f0-9]{64}$/;
const REPORT_ID = /^[a-z]+-[a-f0-9]{24}$/;
const REPOSITORY_ID = /^R_[A-Za-z0-9_-]{1,125}$/;
const HOST = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const digest = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');

class ReportingBudgetError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'ReportingBudgetError';
    this.code = code;
  }
}
function fail(code, message) { throw new ReportingBudgetError(code, message); }
function validTime(value) { return Number.isSafeInteger(value) && value >= 0; }
function validLimit(value) { return Number.isSafeInteger(value) && value >= 1 && value <= 200; }
function keysAre(value, expected) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === expected.length &&
    expected.every(key => Object.prototype.hasOwnProperty.call(value, key));
}

function keysFor(scope, operationId) {
  if (!scope || typeof scope !== 'object' ||
      typeof scope.tracker_host !== 'string' || scope.tracker_host.length > 253 ||
      !HOST.test(scope.tracker_host) || typeof scope.repository_id !== 'string' ||
      !REPOSITORY_ID.test(scope.repository_id) ||
      typeof scope.principal_id !== 'string' || !HEX64.test(scope.principal_id) ||
      typeof scope.project_root_digest !== 'string' || !HEX64.test(scope.project_root_digest) ||
      typeof operationId !== 'string' || !REPORT_ID.test(operationId)) {
    fail('REPORT_BUDGET_SCOPE_INVALID', 'Reporting admission requires a canonical scoped operation.');
  }
  const tracker = digest(['tracker-v1', scope.tracker_host, scope.repository_id]);
  return {
    tracker,
    principal: digest(['principal-v1', tracker, scope.principal_id]),
    operation: digest(['operation-v1', operationId])
  };
}

function checkState(state) {
  if (!keysAre(state, ['version', 'last_ms', 'entries']) || state.version !== 1 ||
      !validTime(state.last_ms) || !Array.isArray(state.entries) || state.entries.length > MAX_ENTRIES) {
    fail('REPORT_BUDGET_CORRUPT', 'Reporting admission state is invalid; local review is required.');
  }
  const seen = new Set();
  for (const entry of state.entries) {
    if (!keysAre(entry, ['tracker', 'principal', 'operation', 'scope', 'at_ms']) ||
        !['tracker', 'principal', 'operation', 'scope'].every(key =>
          typeof entry[key] === 'string' && HEX64.test(entry[key])) ||
        !validTime(entry.at_ms) || entry.at_ms > state.last_ms || seen.has(entry.operation)) {
      fail('REPORT_BUDGET_CORRUPT', 'Reporting admission state is invalid; local review is required.');
    }
    seen.add(entry.operation);
  }
  return state;
}

// All cooperating processes use the same persistent-store lock and atomic
// writer. A failed, uncertain, or completed effect never refunds admission.
function createReportingBudget() {
  const file = path.join(storageRoot(), 'issue-report-budget', 'admissions.json');
  function admit({ scope, operation_id, limit, principal_limit = limit, now } = {}) {
    if (!validLimit(limit) || !validLimit(principal_limit) || principal_limit > limit ||
        (now !== undefined && !validTime(now))) {
      fail('REPORT_BUDGET_CONFIG_INVALID', 'Reporting admission limit or clock is invalid.');
    }
    const keys = keysFor(scope, operation_id);
    const scopeDigest = digest([keys.tracker, keys.principal, scope.project_root_digest]);
    let result;
    try {
      updateJson(file, MAX_BYTES, { version: 1, last_ms: 0, entries: [] }, state => {
        checkState(state);
        // Sample the production clock under the lock, not before waiting for it.
        const at = now === undefined ? Date.now() : now;
        if (!validTime(at)) fail('REPORT_BUDGET_CONFIG_INVALID', 'Reporting admission clock is invalid.');
        if (at < state.last_ms) fail('REPORT_BUDGET_CLOCK', 'Reporting admission clock moved backward; local review is required.');
        // Refuse conflicting ownership even if the previous admission is
        // about to expire. Admission is never proof of operation ownership.
        const old = state.entries.find(entry => entry.operation === keys.operation);
        if (old && (old.tracker !== keys.tracker || old.principal !== keys.principal || old.scope !== scopeDigest)) {
          fail('REPORT_BUDGET_SCOPE_CONFLICT', 'Reporting admission operation scope does not match.');
        }
        const entries = state.entries.filter(entry => at - entry.at_ms < WINDOW_MS);
        const trackerCount = entries.filter(entry => entry.tracker === keys.tracker).length;
        const principalCount = entries.filter(entry => entry.principal === keys.principal).length;
        if (old && at - old.at_ms < WINDOW_MS) {
          result = { admitted: true, duplicate: true, tracker_count: trackerCount, principal_count: principalCount, limit };
        } else if (trackerCount >= limit || principalCount >= principal_limit) {
          result = { admitted: false, duplicate: false, code: 'REPORT_BUDGET_EXHAUSTED', tracker_count: trackerCount, principal_count: principalCount, limit };
        } else if (entries.length >= MAX_ENTRIES) {
          result = { admitted: false, duplicate: false, code: 'REPORT_BUDGET_CAPACITY', tracker_count: trackerCount, principal_count: principalCount, limit };
        } else {
          entries.push({ ...keys, scope: scopeDigest, at_ms: at });
          result = { admitted: true, duplicate: false, tracker_count: trackerCount + 1, principal_count: principalCount + 1, limit };
        }
        return { version: 1, last_ms: at, entries };
      });
    } catch (error) {
      if (error instanceof ReportingBudgetError) throw error;
      // Do not leak local file paths, lock contents, or malformed state.
      fail('REPORT_BUDGET_UNAVAILABLE', 'Reporting admission storage is unavailable; local review is required.');
    }
    return Object.freeze(result);
  }
  return Object.freeze({ admit });
}
module.exports = { createReportingBudget, ReportingBudgetError, WINDOW_MS };
