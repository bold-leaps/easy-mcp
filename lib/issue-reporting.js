'use strict';

// Pure P15-A issue identity, privacy, and duplicate-decision primitives.
// This module performs no network, GitHub, filesystem, or tracker mutation.
const crypto = require('node:crypto');
const taxonomy = require('./issue-report-taxonomy.json');

const MAX_LABEL_BYTES = 50;
const MAX_KEY_BYTES = 80;
const MAX_EVIDENCE_BYTES = 4000;
const MAX_TEXT_BYTES = 2000;
const MAX_REPRODUCTION_ITEMS = 12;
const MAX_REPRODUCTION_BYTES = 400;
const ALLOWED_EVIDENCE_KEYS = new Set([
  'tool', 'error_code', 'summary', 'expected', 'observed', 'reproduction',
  'client', 'os', 'transport', 'version', 'commit', 'timing_ms',
  'resolution_evidence'
]);
const SECRET_PATTERN = /(?:api[_-]?key|authorization|cookie|password|secret|token)\s*[:=]/i;
const PRIVATE_PATH_PATTERN = /(?:^|[\s(])(?:~|\/(?:home|root|tmp|private|Users|var\/)|[A-Za-z]:[\\/])/;
const PRIVATE_URL_PATTERN = /https?:\/\/[^\s/@:]+:[^\s/@]+@|https?:\/\/[^\s?]+\?[^\s]*/i;
const CONTROL_PATTERN = /[\u0000-\u001f\u007f\u200b-\u200f\ufeff]/;

class IssueReportError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'IssueReportError';
    this.code = code;
  }
}

function fail(code, message) {
  throw new IssueReportError(code, message);
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' &&
    !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;
}

function byteLength(value) {
  return Buffer.byteLength(String(value), 'utf8');
}

function assertAscii(value, field) {
  if (!/^[\x00-\x7f]*$/.test(value)) {
    fail('INVALID_ASCII', `${field} must contain ASCII only`);
  }
}

function normalizeProblemKey(value) {
  if (typeof value !== 'string') fail('INVALID_PROBLEM_KEY', 'problem_key must be text');

  const trimmed = value.trim().toLowerCase();
  assertAscii(trimmed, 'problem_key');
  const collapsed = trimmed.replace(/-+/g, '-');
  if (byteLength(collapsed) < 3 || byteLength(collapsed) > MAX_KEY_BYTES ||
      !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(collapsed)) {
    fail('INVALID_PROBLEM_KEY', 'problem_key must be a bounded lowercase slug');
  }

  return taxonomy.aliases[collapsed] || collapsed;
}

function operationForTool(toolName) {
  const operation = taxonomy.operations[toolName];
  if (!operation) fail('UNKNOWN_OPERATION', `No taxonomy operation for ${toolName}`);
  return { tool_name: toolName, ...operation };
}

function operationForId(operationId) {
  const entry = Object.entries(taxonomy.operations)
    .find(([, operation]) => operation.id === operationId);
  if (!entry) fail('UNKNOWN_OPERATION', `Unknown operation ${operationId}`);
  return { tool_name: entry[0], ...entry[1] };
}

function suggestedNativeTypes(kind) {
  if (!taxonomy.kinds.includes(kind)) fail('INVALID_KIND', 'Unknown report kind');
  return [...taxonomy.native_type_suggestions[kind]];
}

function resolveNativeType(kind, enabledTypes = null, approvedMapping = {}) {
  const suggestions = suggestedNativeTypes(kind);
  const mapped = approvedMapping[kind];
  if (mapped !== undefined) {
    if (typeof mapped !== 'string' || !suggestions.includes(mapped)) {
      fail('NATIVE_ISSUE_TYPE_CONFLICT', 'Approved native type is not a suggestion');
    }
    if (!enabledTypes) return { name: mapped, status: 'mapped', suggestions };
  }
  if (!Array.isArray(enabledTypes)) {
    if (suggestions.length === 1) return { name: suggestions[0], status: 'suggested', suggestions };
    return { name: null, status: 'needs_review', suggestions };
  }
  const available = enabledTypes.filter(item => typeof item === 'string');
  const matching = available.filter(item => suggestions.includes(item));
  if (mapped && matching.includes(mapped)) {
    return { name: mapped, status: 'verified', suggestions };
  }
  if (matching.length === 1) return { name: matching[0], status: 'verified', suggestions };
  if (!matching.length) return { name: null, status: 'unavailable', suggestions };
  return { name: null, status: 'conflict', suggestions };
}

function canonicalReport(input) {
  if (!isPlainObject(input)) fail('INVALID_REPORT', 'Report must be an object');
  const kind = input.kind;
  if (!taxonomy.kinds.includes(kind)) fail('INVALID_KIND', 'Unknown report kind');
  const operation = operationForTool(input.tool_name || input.tool);
  const problemKey = normalizeProblemKey(input.problem_key);
  const tuple = ['easy-mcp-issue-v1', kind, operation.component, operation.id, problemKey];
  const canonicalBytes = Buffer.from(JSON.stringify(tuple), 'utf8');
  const fingerprint = crypto.createHash('sha256').update(canonicalBytes).digest('hex');
  const labels = [
    taxonomy.labels.report,
    `${taxonomy.labels.area_prefix}${operation.component}`,
    `${taxonomy.labels.operation_prefix}${operation.op_label_slug}`,
    `${taxonomy.labels.fingerprint_prefix}${fingerprint.slice(0, 32)}`
  ];
  for (const label of labels) {
    if (byteLength(label) > MAX_LABEL_BYTES) fail('INVALID_TAXONOMY', 'Generated label exceeds 50 bytes');
  }
  return {
    schema_version: taxonomy.schema_version,
    kind,
    component: operation.component,
    operation: operation.id,
    operation_label_slug: operation.op_label_slug,
    problem_key: problemKey,
    canonical_tuple: tuple,
    canonical_bytes: canonicalBytes.toString('utf8'),
    fingerprint,
    labels
  };
}

function markerForReport(report) {
  const canonical = report?.canonical_tuple ? report : canonicalReport(report);
  return `<!-- easy-mcp-report:v1;fingerprint=${canonical.fingerprint};kind=${canonical.kind};component=${canonical.component};operation=${canonical.operation};problem_key=${canonical.problem_key} -->`;
}

function rejectUnsafeText(value, field) {
  if (typeof value !== 'string') fail('INVALID_EVIDENCE', `${field} must be text`);
  if (byteLength(value) > MAX_TEXT_BYTES || CONTROL_PATTERN.test(value) ||
      SECRET_PATTERN.test(value) || PRIVATE_PATH_PATTERN.test(value) ||
      PRIVATE_URL_PATTERN.test(value) || value.includes('<!--') ||
      value.includes('-->') || /\x1b\[|\x1b\]/.test(value)) {
    fail('UNSAFE_EVIDENCE', `${field} contains disallowed private or control data`);
  }
  return value.trim();
}

function sanitizeEvidence(input) {
  if (!isPlainObject(input)) fail('INVALID_EVIDENCE', 'Evidence must be an object');
  for (const key of Object.keys(input)) {
    if (!ALLOWED_EVIDENCE_KEYS.has(key)) fail('INVALID_EVIDENCE', `Evidence field ${key} is not allowed`);
  }
  const output = {};
  for (const key of ALLOWED_EVIDENCE_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(input, key)) continue;
    if (key === 'reproduction') {
      if (!Array.isArray(input[key]) || input[key].length > MAX_REPRODUCTION_ITEMS) {
        fail('INVALID_EVIDENCE', 'reproduction must be a bounded list');
      }
      output[key] = input[key].map((item, index) => {
        const text = rejectUnsafeText(item, `reproduction[${index}]`);
        if (byteLength(text) > MAX_REPRODUCTION_BYTES) fail('INVALID_EVIDENCE', 'reproduction item is too long');
        return text;
      });
      continue;
    }
    if (key === 'timing_ms') {
      if (!Number.isInteger(input[key]) || input[key] < 0 || input[key] > 86400000) {
        fail('INVALID_EVIDENCE', 'timing_ms is outside the bounded range');
      }
      output[key] = input[key];
      continue;
    }
    output[key] = rejectUnsafeText(input[key], key);
  }
  if (byteLength(JSON.stringify(output)) > MAX_EVIDENCE_BYTES) {
    fail('EVIDENCE_TOO_LARGE', 'Sanitized evidence exceeds 4000 bytes');
  }
  return output;
}

function observationMarker(report, evidence) {
  const canonical = report?.canonical_tuple ? report : canonicalReport(report);
  const sanitized = sanitizeEvidence(evidence);
  const bytes = Buffer.from(JSON.stringify([
    'easy-mcp-observation-v1', canonical.fingerprint, sanitized
  ]), 'utf8');
  return `<!-- easy-mcp-observation:v1;digest=${crypto.createHash('sha256').update(bytes).digest('hex')} -->`;
}

function renderEvidence(evidence) {
  const sanitized = sanitizeEvidence(evidence);
  const escaped = value => String(value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/`/g, "'");
  return Object.entries(sanitized).map(([key, value]) => {
    const text = Array.isArray(value) ? value.map(escaped).join(' | ') : escaped(value);
    return `${key}: ${text}`;
  }).join('\n');
}

function candidateMarker(candidate, report) {
  const canonical = report?.canonical_tuple ? report : canonicalReport(report);
  const labels = Array.isArray(candidate.labels) ? candidate.labels : [];
  return labels.includes(`${taxonomy.labels.fingerprint_prefix}${canonical.fingerprint.slice(0, 32)}`) ||
    (Array.isArray(candidate.markers) && candidate.markers.includes(markerForReport(canonical))) ||
    (typeof candidate.body === 'string' && candidate.body.includes(markerForReport(canonical)));
}

function candidateNativeType(candidate) {
  if (typeof candidate.native_type === 'string') return candidate.native_type;
  if (typeof candidate.nativeType === 'string') return candidate.nativeType;
  if (isPlainObject(candidate.native_type)) return candidate.native_type.name || null;
  if (isPlainObject(candidate.nativeType)) return candidate.nativeType.name || null;
  return null;
}

function searchIsComplete(search) {
  if (search === true) return true;
  return isPlainObject(search) && search.all_states === true && search.pagination_complete === true &&
    search.repository_verified === true && search.legacy_search_complete === true;
}

function decision(action, reason, candidate = null) {
  return { action, reason, candidate: candidate ? { number: candidate.number || null, url: candidate.url || null } : null };
}

function decideDuplicate(input) {
  if (!isPlainObject(input) || !isPlainObject(input.report)) fail('INVALID_DECISION', 'Decision input is invalid');
  const report = canonicalReport(input.report);
  const nativeType = input.native_type || input.nativeType;
  if (typeof nativeType !== 'string' || !nativeType) return decision('refused', 'NATIVE_ISSUE_TYPE_UNAVAILABLE');
  const candidates = Array.isArray(input.candidates) ? input.candidates.filter(isPlainObject) : [];
  const usable = candidates.filter(item => item.pull_request !== true && item.repository_verified === true);
  const exact = usable.filter(item => item.fingerprint === report.fingerprint || candidateMarker(item, report));
  const legacy = usable.filter(item => item.legacy_equivalent === true && !exact.includes(item));
  if (exact.length > 1 || legacy.length > 1) return decision('needs_review', 'AMBIGUOUS_MATCH');
  const match = exact[0] || legacy[0];
  if (match) {
    const actualType = candidateNativeType(match);
    if (!actualType) return decision('needs_review', 'NATIVE_ISSUE_TYPE_UNAVAILABLE', match);
    if (actualType !== nativeType) return decision('needs_review', 'NATIVE_ISSUE_TYPE_CONFLICT', match);
    const sameIdentity = match.fingerprint === report.fingerprint || candidateMarker(match, report);
    if (sameIdentity && Array.isArray(match.observation_markers) &&
        match.observation_markers.includes(input.observation_marker)) {
      return decision('existing', 'OBSERVATION_ALREADY_RECORDED', match);
    }
    if (match.locked === true || ['not_planned', 'duplicate', 'locked'].includes(match.closure_reason)) {
      return decision('needs_review', 'MAINTAINER_CLOSURE', match);
    }
    if (match.state === 'closed') {
      const canReopen = ['regression', 'continuing'].includes(input.recurrence) &&
        typeof input.resolution_evidence === 'string' && input.resolution_evidence.length > 0;
      return canReopen ? decision('reopen', 'VERIFIED_NEW_REGRESSION', match) :
        decision('existing', 'CLOSED_MATCH_NO_REOPEN', match);
    }
    return decision('comment', exact.length ? 'OPEN_EXACT_MATCH' : 'OPEN_LEGACY_MATCH', match);
  }
  if (!searchIsComplete(input.search_complete)) return decision('needs_review', 'INCOMPLETE_SEARCH');
  return decision('create', 'NO_VERIFIED_MATCH');
}

function validateTaxonomy(toolNames) {
  const names = Array.isArray(toolNames) ? toolNames : Object.keys(taxonomy.operations);
  const missing = names.filter(name => !taxonomy.operations[name]);
  if (missing.length) fail('INCOMPLETE_TAXONOMY', `Missing operations: ${missing.join(',')}`);
  const labels = Object.values(taxonomy.operations).map(item => item.op_label_slug);
  if (labels.some(label => byteLength(`${taxonomy.labels.operation_prefix}${label}`) > MAX_LABEL_BYTES)) {
    fail('INVALID_TAXONOMY', 'Operation label exceeds 50 bytes');
  }
  return { tool_count: names.length, operation_count: Object.keys(taxonomy.operations).length };
}

module.exports = {
  IssueReportError,
  taxonomy,
  canonicalReport,
  decideDuplicate,
  markerForReport,
  normalizeProblemKey,
  observationMarker,
  operationForId,
  operationForTool,
  renderEvidence,
  resolveNativeType,
  sanitizeEvidence,
  suggestedNativeTypes,
  validateTaxonomy
};
