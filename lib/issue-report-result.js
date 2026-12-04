'use strict';

const STATES = ['created', 'commented', 'reopened', 'existing', 'refused', 'needs_review', 'unavailable', 'uncertain'];
const SUCCESS = new Set(STATES.slice(0, 4));
const KINDS = ['bug', 'enhancement', 'documentation', 'maintenance', 'task', 'question'];
const OPERATION_ID = /^report-[a-f0-9]{24}$/;
const HEX64 = /^[a-f0-9]{64}$/;
const SEARCH_FIELDS = ['all_states', 'pagination_complete', 'repository_verified', 'legacy_search_complete'];
const LABEL = /^emcp:(?:report:v1|area:[a-z0-9-]+|op:[a-z0-9-]+|key:[a-f0-9]{32})$/;
const NATIVE_ID = /^IT_[a-zA-Z0-9_-]{1,125}$/;
const NATIVE_NAME = /^[A-Za-z][A-Za-z0-9 _-]{0,79}$/;
const ERROR_CODE = /^[A-Z][A-Z0-9_]{0,79}$/;

const REPORT_OUTPUT_SCHEMA = {
  type: 'object', additionalProperties: false,
  properties: {
    operation_id: { type: 'string' }, state: { enum: STATES },
    kind: { enum: [...KINDS, null] },
    verified_issue: { type: ['object', 'null'], properties: { number: { type: 'integer', minimum: 1 }, url: { type: 'string' } }, required: ['number', 'url'], additionalProperties: false },
    native_issue_type: { type: ['object', 'null'], properties: { name: { type: 'string' }, id: { type: 'string' } }, required: ['name', 'id'], additionalProperties: false },
    canonical_labels: { type: 'array', items: { type: 'string' } }, verified_labels: { type: 'array', items: { type: 'string' } },
    signature_version: { type: 'integer' }, fingerprint: { type: ['string', 'null'] },
    search_complete: { type: ['object', 'null'], properties: Object.fromEntries(SEARCH_FIELDS.map(key => [key, { type: 'boolean' }])), required: SEARCH_FIELDS, additionalProperties: false },
    error_code: { type: ['string', 'null'] }, retryable: { type: 'boolean' },
    receipt_timestamp: { type: ['string', 'null'] }, next_action: { enum: ['none', 'review', 'reconcile', 'notify_supervisor'] },
    comment_verified: { type: 'boolean' }
  }
};
REPORT_OUTPUT_SCHEMA.required = Object.keys(REPORT_OUTPUT_SCHEMA.properties);

// Only canonical metadata enters the MCP result. No arbitrary service
// objects, messages, paths, scope/authorization fields or GitHub prose.
function projectIssueReportResult(result, { identity, canonical = null, nativeType = null, operationId = null } = {}) {
  const validId = typeof result?.operation_id === 'string' && OPERATION_ID.test(result.operation_id);
  if (!validId || (operationId && result.operation_id !== operationId)) {
    const error = new Error('Report receipt is unavailable; reconcile with the supervisor before any retry');
    error.code = 'REPORT_RECEIPT_UNAVAILABLE';
    throw error;
  }
  const state = STATES.includes(result.state) ? result.state : 'uncertain';
  const labels = value => Array.isArray(value) && value.length <= 16 && value.every(label => typeof label === 'string' && label.length <= 50 && LABEL.test(label)) ? [...new Set(value)] : [];
  const fingerprint = typeof result.fingerprint === 'string' && HEX64.test(result.fingerprint) ? result.fingerprint : null;
  const canonicalLabels = labels(result.canonical_labels);
  const verifiedLabels = labels(result.verified_labels);
  const search = result.search_complete;
  const searchComplete = search && SEARCH_FIELDS.every(key => typeof search[key] === 'boolean')
    ? Object.fromEntries(SEARCH_FIELDS.map(key => [key, search[key]])) : null;
  const ref = result.verified_issue;
  const expectedUrl = identity && Number.isSafeInteger(ref?.number) && ref.number > 0
    ? 'https://' + identity.host + '/' + identity.owner + '/' + identity.repository + '/issues/' + ref.number : null;
  const verifiedIssue = expectedUrl && ref.url === expectedUrl ? { number: ref.number, url: expectedUrl } : null;
  const type = result.native_issue_type;
  const verifiedType = typeof type?.id === 'string' && NATIVE_ID.test(type.id) && typeof type.name === 'string' && NATIVE_NAME.test(type.name)
    ? { id: type.id, name: type.name } : null;
  const kind = canonical?.kind || (KINDS.includes(result.kind) ? result.kind : null);
  const rawTime = result.receipt_timestamp;
  let time = null;
  if (typeof rawTime === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(rawTime) && Number.isFinite(Date.parse(rawTime))) {
    if (new Date(rawTime).toISOString() === rawTime) time = rawTime;
  }
  const commentVerified = Array.isArray(result.receipts) && result.receipts.length <= 16 &&
    result.receipts.some(receipt => receipt?.kind === 'comment' && receipt.state === 'verified' && receipt.issue_number === verifiedIssue?.number);
  const labelsBound = canonicalLabels.length === 4 && canonicalLabels.includes('emcp:report:v1') &&
    canonicalLabels.filter(label => label.startsWith('emcp:area:')).length === 1 &&
    canonicalLabels.filter(label => label.startsWith('emcp:op:')).length === 1 &&
    fingerprint && canonicalLabels.includes('emcp:key:' + fingerprint.slice(0, 32)) &&
    canonicalLabels.every(label => verifiedLabels.includes(label));
  const canonicalBound = !canonical || (fingerprint === canonical.fingerprint &&
    canonical.labels.every(label => canonicalLabels.includes(label)));
  const typeBound = !nativeType || (verifiedType?.id === nativeType.id && verifiedType?.name === nativeType.name);
  const complete = verifiedIssue && verifiedType && kind && time && labelsBound && canonicalBound && typeBound &&
    searchComplete && SEARCH_FIELDS.every(key => searchComplete[key]) &&
    (!['commented', 'reopened'].includes(state) || commentVerified);
  const success = SUCCESS.has(state) && complete;
  const incompleteSuccess = SUCCESS.has(state) && !complete;
  const finalState = incompleteSuccess ? 'needs_review' : state;
  const reason = typeof result.error_code === 'string' && ERROR_CODE.test(result.error_code) ? result.error_code :
    typeof result.reason === 'string' && ERROR_CODE.test(result.reason) ? result.reason : null;
  return {
    operation_id: result.operation_id, state: finalState, kind,
    verified_issue: success ? verifiedIssue : null,
    native_issue_type: success ? verifiedType : null,
    canonical_labels: canonical ? [...canonical.labels] : canonicalLabels,
    verified_labels: success ? verifiedLabels : [],
    signature_version: 1, fingerprint: canonical ? canonical.fingerprint : fingerprint,
    search_complete: searchComplete, error_code: incompleteSuccess ? 'UNVERIFIED_RECEIPT' : success ? null : reason || 'REPORT_REVIEW_REQUIRED',
    retryable: false, receipt_timestamp: time, next_action: success ? 'none' :
      finalState === 'uncertain' ? 'reconcile' : finalState === 'needs_review' ? 'review' : 'notify_supervisor',
    comment_verified: Boolean(success && commentVerified)
  };
}
module.exports = { REPORT_OUTPUT_SCHEMA, projectIssueReportResult };
