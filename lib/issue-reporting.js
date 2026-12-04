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
  'tool', 'error_code', 'summary', 'expected', 'observed', 'proposed_outcome', 'context', 'steps', 'reproduction', 'evidence',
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

  const trimmed = value.trim();
  assertAscii(trimmed, 'problem_key');
  const collapsed = trimmed.toLowerCase().replace(/-+/g, '-');
  if (byteLength(collapsed) < 3 || byteLength(collapsed) > MAX_KEY_BYTES ||
      !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(collapsed)) {
    fail('INVALID_PROBLEM_KEY', 'problem_key must be a bounded lowercase slug');
  }

  return Object.prototype.hasOwnProperty.call(taxonomy.aliases, collapsed)
    ? taxonomy.aliases[collapsed] : collapsed;
}

function operationForTool(toolName) {
  const operation = Object.prototype.hasOwnProperty.call(taxonomy.operations, toolName)
    ? taxonomy.operations[toolName] : null;
  if (!operation) fail('UNKNOWN_OPERATION', `No taxonomy operation for ${toolName}`);
  return { tool_name: toolName, ...operation };
}

function operationForId(operationId) {
  const entry = Object.entries(taxonomy.operations)
    .find(([, operation]) => operation.id === operationId);
  if (entry) return { tool_name: entry[0], ...entry[1] };
  const internal = taxonomy.internal_operations[operationId];
  if (!internal) fail('UNKNOWN_OPERATION', `Unknown operation ${operationId}`);
  return { tool_name: null, id: operationId, ...internal };
}

function suggestedNativeTypes(kind) {
  if (!taxonomy.kinds.includes(kind)) fail('INVALID_KIND', 'Unknown report kind');
  return [...taxonomy.native_type_suggestions[kind]];
}

function resolveNativeType(kind, enabledTypes = null, approvedMapping) {
  const suggestions = suggestedNativeTypes(kind);
  const mappingSupplied = approvedMapping !== undefined;
  const hasMapping = mappingSupplied && isPlainObject(approvedMapping) &&
    Object.prototype.hasOwnProperty.call(approvedMapping, kind);
  if (mappingSupplied && !hasMapping) {
    return { name: null, status: 'needs_review', suggestions };
  }
  const mapped = hasMapping ? approvedMapping[kind] : undefined;
  if (hasMapping) {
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
  if (mapped) return { name: null, status: 'unavailable', suggestions };
  if (matching.length === 1) return { name: matching[0], status: 'verified', suggestions };
  if (!matching.length) return { name: null, status: 'unavailable', suggestions };
  return { name: null, status: 'conflict', suggestions };
}

function canonicalReport(input) {
  if (!isPlainObject(input)) fail('INVALID_REPORT', 'Report must be an object');
  const kind = input.kind;
  if (!taxonomy.kinds.includes(kind)) fail('INVALID_KIND', 'Unknown report kind');
  const hasExactOperation = typeof input.operation === 'string' ||
    typeof input.component === 'string';
  const operation = hasExactOperation
    ? operationForId(input.operation) : operationForTool(
      Object.prototype.hasOwnProperty.call(input, 'tool_name')
        ? input.tool_name : input.tool);
  if (hasExactOperation && input.component !== operation.component) {
    fail('CANONICAL_METADATA_CONFLICT', 'Operation component does not match taxonomy');
  }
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
  const result = {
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
  assertSuppliedCanonical(input, result);
  return result;
}

function assertSuppliedCanonical(input, result) {
  if (input.canonical_tuple !== undefined &&
      JSON.stringify(input.canonical_tuple) !== JSON.stringify(result.canonical_tuple)) {
    fail('CANONICAL_METADATA_CONFLICT', 'Supplied canonical_tuple does not match the report');
  }
  if (input.fingerprint !== undefined && input.fingerprint !== result.fingerprint) {
    fail('CANONICAL_METADATA_CONFLICT', 'Supplied fingerprint does not match the report');
  }
  if (input.labels !== undefined && JSON.stringify(input.labels) !== JSON.stringify(result.labels)) {
    fail('CANONICAL_METADATA_CONFLICT', 'Supplied labels do not match the report');
  }
}

function canonicalForMarker(report) {
  if (report?.tool_name || report?.tool || report?.operation) {
    return canonicalReport(report);
  }
  if (!isPlainObject(report) || !Array.isArray(report.canonical_tuple) ||
      report.canonical_tuple.length !== 5) {
    fail('INVALID_REPORT', 'A canonical report must include its source tool');
  }
  const [version, kind, component, operation, problemKey] = report.canonical_tuple;
  if (version !== taxonomy.schema_version) fail('CANONICAL_METADATA_CONFLICT', 'Unknown canonical version');
  const operationEntry = operationForId(operation);
  if (operationEntry.component !== component) fail('CANONICAL_METADATA_CONFLICT', 'Canonical component conflicts with operation');
  return canonicalReport({
    kind,
    component,
    operation,
    problem_key: problemKey,
    canonical_tuple: report.canonical_tuple,
    fingerprint: report.fingerprint,
    labels: report.labels
  });
}

function markerForReport(report) {
  const canonical = canonicalForMarker(report);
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
    if (key === 'reproduction' || key === 'steps') {
      if (!Array.isArray(input[key]) || input[key].length > MAX_REPRODUCTION_ITEMS) {
        fail('INVALID_EVIDENCE', 'Evidence steps must be a bounded list');
      }
      output[key] = input[key].map((item, index) => {
        const text = rejectUnsafeText(item, `${key}[${index}]`);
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
  const canonical = canonicalForMarker(report);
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
  const canonical = canonicalForMarker(report);
  return (Array.isArray(candidate.markers) && candidate.markers.includes(markerForReport(canonical))) ||
    (typeof candidate.body === 'string' && candidate.body.includes(markerForReport(canonical)));
}

function candidateLabelMatch(candidate, report) {
  const canonical = canonicalForMarker(report);
  const labels = Array.isArray(candidate.labels) ? candidate.labels : [];
  return labels.includes(`${taxonomy.labels.fingerprint_prefix}${canonical.fingerprint.slice(0, 32)}`);
}

function candidateMarkerFingerprints(candidate) {
  const values = [];
  const add = value => {
    if (typeof value !== 'string') return;
    for (const match of value.matchAll(/easy-mcp-report:v1;fingerprint=([0-9a-f]{64})/g)) {
      values.push(match[1]);
    }
  };
  add(candidate.body);
  for (const marker of Array.isArray(candidate.markers) ? candidate.markers : []) add(marker);
  return values;
}

function candidateReportMarkers(candidate) {
  const values = [];
  const add = value => {
    if (typeof value !== 'string') return;
    const starts = [...value.matchAll(/<!-- easy-mcp-report:v1;/g)];
    const matches = [...value.matchAll(/<!-- easy-mcp-report:v1;fingerprint=([0-9a-f]{64});kind=([a-z]+);component=([a-z]+);operation=([a-z0-9_.]+);problem_key=([a-z0-9-]+) -->/g)];
    if (starts.length !== matches.length) {
      values.push({ valid: false, fingerprint: null, tuple: null });
    }
    for (const match of matches) {
      values.push({
        valid: true,
        fingerprint: match[1],
        tuple: ['easy-mcp-issue-v1', match[2], match[3], match[4], match[5]]
      });
    }
  };
  add(candidate.body);
  for (const marker of Array.isArray(candidate.markers) ? candidate.markers : []) add(marker);
  return values;
}

function candidateIdentity(candidate, report) {
  const canonical = canonicalForMarker(report);
  const expectedMarker = candidateMarker(candidate, canonical);
  const fingerprints = candidateMarkerFingerprints(candidate);
  const fullFingerprint = typeof candidate.fingerprint === 'string' ? candidate.fingerprint : null;
  const expected = fullFingerprint === canonical.fingerprint || expectedMarker;
  const conflictContext = candidateLabelMatch(candidate, canonical) || expectedMarker ||
    fullFingerprint === canonical.fingerprint;
  const invalidMarker = candidateReportMarkers(candidate).some(marker => !marker.valid);
  const conflict = invalidMarker || (conflictContext &&
    ((fullFingerprint !== null && fullFingerprint !== canonical.fingerprint) ||
      fingerprints.some(value => value !== canonical.fingerprint) ||
      candidateReportMarkers(candidate).some(marker =>
        marker.fingerprint === canonical.fingerprint &&
        JSON.stringify(marker.tuple) !== JSON.stringify(canonical.canonical_tuple))));
  return { expected, conflict, labelOnly: candidateLabelMatch(candidate, canonical) && !expected };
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
  return { action, reason, candidate: candidate ? {
    number: candidate.number || null, url: candidate.url || null,
    native_type: candidate.native_type || null,
    native_type_id: candidate.native_type_id || null,
    labels: Array.isArray(candidate.labels) ? [...candidate.labels] : null,
    repository_verified: candidate.repository_verified === true
  } : null };
}

function decideDuplicate(input) {
  if (!isPlainObject(input) || !isPlainObject(input.report)) fail('INVALID_DECISION', 'Decision input is invalid');
  const report = canonicalReport(input.report);
  const nativeType = input.native_type || input.nativeType;
  if (typeof nativeType !== 'string' || !nativeType) return decision('refused', 'NATIVE_ISSUE_TYPE_UNAVAILABLE');
  const candidates = Array.isArray(input.candidates) ? input.candidates.filter(isPlainObject) : [];
  const usable = candidates.filter(item => item.pull_request !== true && item.repository_verified === true);
  const identities = usable.map(item => ({ item, identity: candidateIdentity(item, report) }));
  if (identities.some(entry => entry.identity.conflict || entry.identity.labelOnly)) {
    return decision('needs_review', 'FINGERPRINT_METADATA_CONFLICT');
  }
  if (usable.some(item => item.identity_status === 'legacy_unverified')) {
    return decision('needs_review', 'UNVERIFIED_LEGACY_CANDIDATE');
  }
  if (usable.some(item => item.identity_status === 'issue_hint')) {
    return decision('needs_review', 'ISSUE_HINT_UNVERIFIED');
  }
  const exact = identities.filter(entry => entry.identity.expected).map(entry => entry.item);
  const legacy = usable.filter(item => item.legacy_equivalent === true && !exact.includes(item));
  if ((exact.length && legacy.length) || exact.length > 1 || legacy.length > 1) {
    return decision('needs_review', 'AMBIGUOUS_MATCH');
  }
  const match = exact[0] || legacy[0];
  if (match) {
    const actualType = candidateNativeType(match);
    if (!actualType) return decision('needs_review', 'NATIVE_ISSUE_TYPE_UNAVAILABLE', match);
    if (actualType !== nativeType) return decision('needs_review', 'NATIVE_ISSUE_TYPE_CONFLICT', match);
    const sameIdentity = match.fingerprint === report.fingerprint || candidateMarker(match, report);
    const observationPattern = /^<!-- easy-mcp-observation:v1;digest=[0-9a-f]{64} -->$/;
    let verifiedObservation = false;
    if (input.observation_marker !== undefined) {
      if (!observationPattern.test(input.observation_marker) || !input.observation_evidence) {
        return decision('needs_review', 'OBSERVATION_MARKER_UNVERIFIED', match);
      }
      const expectedObservation = observationMarker(report, input.observation_evidence);
      verifiedObservation = expectedObservation === input.observation_marker;
      if (!verifiedObservation) return decision('needs_review', 'OBSERVATION_MARKER_UNVERIFIED', match);
    }
    if (sameIdentity && verifiedObservation && Array.isArray(match.observation_markers) &&
        match.observation_markers.includes(input.observation_marker)) {
      return decision('existing', 'OBSERVATION_ALREADY_RECORDED', match);
    }
    if (match.identity_status === 'label_collision' || match.identity_status === 'legacy_unverified') {
      return decision('needs_review', 'UNVERIFIED_LEGACY_CANDIDATE', match);
    }
    if (!searchIsComplete(input.search_complete)) return decision('needs_review', 'INCOMPLETE_SEARCH', match);
    if (match.locked === true || ['not_planned', 'duplicate', 'locked'].includes(match.closure_reason)) {
      return decision('needs_review', 'MAINTAINER_CLOSURE', match);
    }
    if (match.state === 'closed') {
      const canReopen = ['regression', 'continuing'].includes(input.recurrence) &&
        typeof input.resolution_evidence === 'string' && input.resolution_evidence.length > 0;
      return canReopen ? decision('reopen', 'VERIFIED_NEW_REGRESSION', match) :
        decision('existing', 'CLOSED_MATCH_NO_REOPEN', match);
    }
    if (match.state !== 'open') return decision('needs_review', 'UNKNOWN_ISSUE_STATE', match);
    return decision('comment', exact.length ? 'OPEN_EXACT_MATCH' : 'OPEN_LEGACY_MATCH', match);
  }
  if (!searchIsComplete(input.search_complete)) return decision('needs_review', 'INCOMPLETE_SEARCH');
  return decision('create', 'NO_VERIFIED_MATCH');
}

function validateTaxonomy(toolNames) {
  const names = Array.isArray(toolNames) ? toolNames : Object.keys(taxonomy.operations);
  const missing = names.filter(name =>
    !Object.prototype.hasOwnProperty.call(taxonomy.operations, name));
  if (missing.length) fail('INCOMPLETE_TAXONOMY', `Missing operations: ${missing.join(',')}`);
  const allOperations = [
    ...Object.values(taxonomy.operations),
    ...Object.values(taxonomy.internal_operations)
  ];
  const labels = allOperations.map(item => item.op_label_slug);
  if (labels.some(label => byteLength(`${taxonomy.labels.operation_prefix}${label}`) > MAX_LABEL_BYTES)) {
    fail('INVALID_TAXONOMY', 'Operation label exceeds 50 bytes');
  }
  return {
    tool_count: names.length,
    operation_count: Object.keys(taxonomy.operations).length,
    internal_operation_count: Object.keys(taxonomy.internal_operations).length
  };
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
