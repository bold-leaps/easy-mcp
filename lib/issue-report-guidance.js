'use strict';

// Server-owned guidance, independent of user content or tracker data.
// A prompt or registration response cannot establish reporting authority:
// the recipient must discover the capability on its authenticated connection.
const PRIVACY = 'Use minimal sanitized evidence; never include secrets, raw transcripts, private paths or task text. Do not retry uncertain effects or bypass policy.';
const FALLBACK = 'Notify the supervisor if unavailable; follow docs/issue-reporting.md.';
const CONDITIONAL = 'For Easy MCP defects (bug) or missing capabilities (enhancement), use submit_issue_report only if your authenticated connection discovers and permits it. Include the affected tool and expected/observed behavior. ' +
  FALLBACK + ' ' + PRIVACY + ' If reporting itself fails, reconcile a known operation with issue_report_status when available; do not recursively report.';
const RESTRICTED = 'This connection is not authorized to submit issue reports. Notify the supervisor of Easy MCP defects or missing capabilities; follow docs/issue-reporting.md. ' + PRIVACY;

function reportingGuidance(role = 'unknown') {
  return role === 'observer' || role === 'browser_worker' || role === 'browser_observer'
    ? RESTRICTED : CONDITIONAL;
}

module.exports = { reportingGuidance };
