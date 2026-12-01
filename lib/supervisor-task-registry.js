'use strict';

// Read-only projection over the durable agent task registry. The authorized
// transport creates tasks; this adapter only imports terminal result and
// independent verification evidence into supervisor state.

const crypto = require('crypto');
const { getTask } = require('./agent-tasks');

function canonical(value) { if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`; if (value && typeof value === 'object') return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`; return JSON.stringify(value); }
function resultDigest(result) { return crypto.createHash('sha256').update(canonical({ task_id: result.task_id, result_contract_version: result.result_contract_version, state: result.state, summary: result.summary || '', error: result.error || null, timestamps: result.timestamps || {}, artifacts: result.artifacts || [] })).digest('hex'); }

class SupervisorTaskRegistryAdapter {
  constructor({ projectRoot, enabledAgents = null, zellij = null } = {}) {
    if (typeof projectRoot !== 'string' || !projectRoot) throw new Error('projectRoot is required');
    this.projectRoot = projectRoot; this.enabledAgents = enabledAgents; this.zellij = zellij;
  }

  read(taskId, expected = {}) {
    const status = getTask(taskId, this.projectRoot, this.enabledAgents, this.zellij, { allowUnavailable: true });
    const terminal = status.result && ['completed', 'failed', 'cancelled'].includes(status.result.state) && status.state === status.result.state;
    const provenanceMatches = !expected.attempt_id || status.correlation_key === expected.attempt_id;
    const result = terminal && provenanceMatches ? { ...status.result, task_id: status.task_id, attempt_id: expected.attempt_id || null, digest: resultDigest(status.result) } : null;
    const verification = status.supervisor_verification;
    const reviewScope = expected.acceptance_scope;
    const reviewBound = result && verification && typeof reviewScope === 'string' && verification.scope === reviewScope && verification.task_id === status.task_id && verification.project_root === status.project_root && verification.target_signature === status.target_signature;
    const review = reviewBound && verification.outcome === 'verified' ? { outcome: 'accepted', evidence: verification.evidence, independent: true, scope: expected.scope, task_id: status.task_id, attempt_id: expected.attempt_id, work_item_id: expected.work_item_id, criteria_revision: expected.criteria_revision, acceptance_scope: reviewScope, result_digest: result.digest } : reviewBound && verification.outcome === 'rejected' ? { outcome: 'rejected', evidence: verification.evidence, independent: true, scope: expected.scope, task_id: status.task_id, attempt_id: expected.attempt_id, work_item_id: expected.work_item_id, criteria_revision: expected.criteria_revision, acceptance_scope: reviewScope, result_digest: result.digest } : null;
    return { task_id: status.task_id, correlation_key: status.correlation_key, result, review, state: status.state, provenance: { task_id: status.task_id, attempt_id: expected.attempt_id || null, result_digest: result?.digest || null, reviewer_scope: verification?.scope || null } };
  }
}

module.exports = { SupervisorTaskRegistryAdapter };
