'use strict';

const RESULT_STATES = ['restored', 'missing', 'observation_pending', 'changed_identity', 'revoked', 'policy_disabled', 'workspace_mismatch', 'unsupported_identity', 'error'];

function identityKey(value = {}) { return [value.workspace_id, value.session_id, value.agent_id, value.pane_identity, value.process_pid].map(item => String(item ?? '')).join('\0'); }

function reconcileRememberedAgents({ policy = 'off', workspaceId, grants = [], inventory = [], revocations = [] } = {}) {
  if (policy !== 'on') return { policy: 'off', enabledAgents: [], desired: grants.map(grant => ({ ...grant, state: 'policy_disabled', reason: 'remembered_enablement_disabled' })), results: [] };
  if (!workspaceId) throw new Error('workspace_id_required');
  if (!Array.isArray(grants) || !Array.isArray(inventory) || !Array.isArray(revocations)) throw new Error('restoration_input_invalid');
  const revoked = new Set(revocations.map(item => identityKey(item)));
  const results = []; const enabledAgents = [];
  for (const grant of grants) {
    if (!grant || grant.workspace_id !== workspaceId) { results.push({ agent_id: grant?.agent_id || null, state: 'workspace_mismatch', reason: 'grant_workspace_mismatch' }); continue; }
    const candidates = inventory.filter(item => item && item.agent_id === grant.agent_id);
    if (!candidates.length) { results.push({ agent_id: grant.agent_id, state: inventory.complete === false ? 'observation_pending' : 'missing', reason: inventory.complete === false ? 'inventory_incomplete' : 'agent_not_present' }); continue; }
    if (candidates.length !== 1) { results.push({ agent_id: grant.agent_id, state: 'changed_identity', reason: 'ambiguous_current_identity' }); continue; }
    const current = candidates[0];
    if (!current.session_id || !current.pane_identity || !current.process_pid) { results.push({ agent_id: grant.agent_id, state: 'unsupported_identity', reason: 'stable_identity_missing' }); continue; }
    if (revoked.has(identityKey(grant)) || grant.revoked_at) { results.push({ agent_id: grant.agent_id, state: 'revoked', reason: 'revocation_tombstone' }); continue; }
    if (identityKey(grant) !== identityKey(current)) { results.push({ agent_id: grant.agent_id, state: 'changed_identity', reason: 'identity_changed' }); continue; }
    enabledAgents.push(current.agent_id); results.push({ agent_id: current.agent_id, state: 'restored', reason: 'exact_identity_match', observed_at: current.observed_at || null });
  }
  return { policy: 'on', enabledAgents: [...new Set(enabledAgents)], desired: grants, results };
}

module.exports = { RESULT_STATES, identityKey, reconcileRememberedAgents };
