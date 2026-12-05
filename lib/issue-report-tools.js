'use strict';

const { REPORT_INPUT_SCHEMA, STATUS_INPUT_SCHEMA } = require('./issue-report-request');
const { REPORT_OUTPUT_SCHEMA } = require('./issue-report-result');

// Registration never confers authority; the same dynamic availability
// predicate governs discovery and the pre-invocation gate.
function createReportingTools(runtime = null) {
  function available(role, mode) {
    if (!runtime) return 'reporting_service_unavailable';
    const result = runtime.availability(role, mode);
    return result?.available === true ? null : result?.reason || 'reporting_service_unavailable';
  }
  return [
    { name: 'submit_issue_report', description: 'Report a sanitized Easy MCP bug or enhancement to the configured tracker. Use the canonical operation and stable problem key. Search, deduplicate and verify native issue type; never retry uncertain effects. No arbitrary repository, shell, actor, or label arguments.',
      roles: ['supervisor', 'agent'], write: true, openWorld: true,
      inputSchema: REPORT_INPUT_SCHEMA, outputSchema: REPORT_OUTPUT_SCHEMA,
      availabilityRefusal: role => available(role, 'write'),
      run: async (args, principal, context) => JSON.stringify(await runtime.submit(args, { role: principal?.role, reauthenticate: context?.reauthenticate, reauthenticateAsync: context?.reauthenticateAsync })) },
    { name: 'issue_report_status', description: 'Read an authenticated owner-scoped durable report receipt by opaque operation ID. This is observation only, not a new tracker request or authorization to retry.',
      roles: ['supervisor', 'agent'],
      inputSchema: STATUS_INPUT_SCHEMA, outputSchema: REPORT_OUTPUT_SCHEMA,
      availabilityRefusal: role => available(role, 'status'),
      run: async (args, principal, context) => JSON.stringify(await runtime.status(args, { role: principal?.role, reauthenticate: context?.reauthenticate, reauthenticateAsync: context?.reauthenticateAsync })) }
  ];
}
module.exports = { createReportingTools };
