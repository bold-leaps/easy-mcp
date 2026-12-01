'use strict';

// Read-only projection over the durable agent task registry. The authorized
// transport creates tasks; this adapter only imports terminal result and
// independent verification evidence into supervisor state.

const { getTask } = require('./agent-tasks');

class SupervisorTaskRegistryAdapter {
  constructor({ projectRoot, enabledAgents = null, zellij = null } = {}) {
    if (typeof projectRoot !== 'string' || !projectRoot) throw new Error('projectRoot is required');
    this.projectRoot = projectRoot; this.enabledAgents = enabledAgents; this.zellij = zellij;
  }

  read(taskId) {
    const status = getTask(taskId, this.projectRoot, this.enabledAgents, this.zellij, { allowUnavailable: true });
    const result = status.result && ['completed', 'failed', 'cancelled'].includes(status.result.state) ? status.result : null;
    const verification = status.supervisor_verification;
    const review = verification?.outcome === 'verified' ? { outcome: 'accepted', evidence: verification.evidence } : verification?.outcome === 'rejected' ? { outcome: 'rejected', evidence: verification.evidence } : null;
    return { task_id: status.task_id, result, review, state: status.state };
  }
}

module.exports = { SupervisorTaskRegistryAdapter };
