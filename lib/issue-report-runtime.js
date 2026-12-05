'use strict';

const { reportingCapability, captureReportingAuthorityAsync, ReportingPolicyError } = require('./issue-report-policy');
const { validateReportRequest, validateStatusRequest } = require('./issue-report-request');
const taxonomy = require('./issue-reporting');
const { projectIssueReportResult } = require('./issue-report-result');

// Trusted server-side dependencies only. No wire request can choose a
// tracker, proof, service, receipt reader, principal, epoch or configuration.
function createIssueReportingRuntime({ getPolicy, getState, getProof = () => null, createService = null, readReceipt = null }) {
  if (typeof getPolicy !== 'function' || typeof getState !== 'function') throw new TypeError('Reporting runtime requires local policy and state');
  const authorizedRole = role => ['supervisor', 'agent'].includes(role);
  const unavailable = reason => ({ available: false, reason, kinds: [] });
  const fail = (code, message) => { throw new ReportingPolicyError(code, message); };

  function availability(role, mode = 'write') {
    if (!authorizedRole(role)) return unavailable('role_unavailable');
    const state = getState();
    if (role === 'agent' && state.agentTaskReportingEnabled !== true) return unavailable('agent_task_reporting_unavailable');
    const tool = mode === 'status' ? 'issue_report_status' : 'submit_issue_report';
    if (state.disabledTools?.includes(tool)) return unavailable('disabled_by_user');
    if (mode === 'write' && state.readOnly === true) return unavailable('read_only');
    try {
      const policy = getPolicy();
      if (mode === 'status') {
        return typeof readReceipt === 'function' && policy?.identity
          ? { available: true, reason: null, kinds: [] } : unavailable('reporting_status_unavailable');
      }
      if (!policy?.enabled) return unavailable(policy?.reason || 'reporting_disabled');
      if (typeof createService !== 'function') return unavailable('reporting_service_unavailable');
      const cap = reportingCapability(policy, getProof(policy));
      return cap.available ? cap : unavailable(cap.reason);
    } catch { return unavailable('reporting_policy_unavailable'); }
  }

  // The write and status paths reauthenticate through the asynchronous path
  // whenever the transport provides one, because a registered agent's pane and
  // registration continuity cannot be re-established synchronously.
  async function authorize(role, reauthenticate, reauthenticateAsync, mode, kind) {
    const source = typeof reauthenticateAsync === 'function' ? reauthenticateAsync : reauthenticate;
    if (typeof source !== 'function') fail('REPORTING_UNAUTHORIZED', 'Current authenticated principal is required');
    const getPrincipal = async () => {
      const current = await source();
      return current?.role === role ? current : null;
    };
    return captureReportingAuthorityAsync({ getPolicy, getState, getPrincipal, getProof, mode, kind });
  }

  async function submit(args, { role, reauthenticate, reauthenticateAsync } = {}) {
    const cap = availability(role);
    if (!cap.available) fail('REPORTING_UNAVAILABLE', 'Verified reporting capability is unavailable: ' + cap.reason);
    const request = validateReportRequest(args, { operationForId: taxonomy.operationForId,
      normalizeProblemKey: taxonomy.normalizeProblemKey, kindsFor: () => taxonomy.taxonomy.kinds });
    const authority = await authorize(role, reauthenticate, reauthenticateAsync, 'write', request.kind);
    // Construct the fixed destination-specific service only after the actual
    // request has been validated and fresh authority established. Every remote
    // effect is preceded by an awaited fresh reauthentication.
    const service = createService({ identity: authority.identity, nativeType: authority.nativeType, getPolicy,
      before_effect: () => authority.reauthorize() });
    if (!service || typeof service.report !== 'function') fail('REPORTING_UNAVAILABLE', 'Reporting service is unavailable');
    authority.authorization();
    let result;
    try {
      result = await service.report({ validated_request: request, scope: authority.scope,
        identity: authority.identity, authorization: authority.authorization });
    } catch (error) {
      if (error?.code === 'AUTHORIZATION_REVOKED') fail('AUTHORIZATION_REVOKED', 'Reporting authority changed; reconcile any existing operation without replay');
      fail('REPORT_SERVICE_FAILURE', 'Reporting operation failed; reconcile any existing operation with the supervisor before retrying');
    }
    authority.authorization();
    await authority.reauthorize();
    return projectIssueReportResult(result, { identity: authority.identity,
      canonical: taxonomy.canonicalReport({ kind: request.kind, component: request.component, operation: request.operation, problem_key: request.problem_key }),
      nativeType: authority.nativeType });
  }

  async function status(args, { role, reauthenticate, reauthenticateAsync } = {}) {
    if (!availability(role, 'status').available) fail('REPORTING_UNAVAILABLE', 'Scoped report status is unavailable');
    const operationId = validateStatusRequest(args);
    const authority = await authorize(role, reauthenticate, reauthenticateAsync, 'status');
    authority.authorization();
    // Status ownership is principal/workspace/repository scoped, not the
    // historical WRITE epoch. Read-only and later policy changes must not
    // grant a replay or prevent an authorized owner from reading a receipt.
    let result;
    try {
      result = await readReceipt({ operation_id: operationId, scope: authority.scope });
    } catch {
      // Do not distinguish foreign IDs from absent IDs, or echo store errors.
      fail('REPORT_STATUS_UNAVAILABLE', 'Report receipt is unavailable to this connection');
    }
    // The receipt read is bounded by fresh reauthentication on both sides.
    await authority.reauthorize();
    return projectIssueReportResult(result, { identity: authority.identity, operationId });
  }

  return Object.freeze({ availability, submit, status });
}

module.exports = { createIssueReportingRuntime };
