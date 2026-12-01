'use strict';

const RESULT_STATES = ['restored', 'missing', 'observation_pending', 'changed_identity', 'revoked', 'policy_disabled', 'workspace_mismatch', 'unsupported_identity', 'error'];
const IDENTITY_FIELDS = ['workspace_id', 'workspace_generation', 'session_id', 'agent_id', 'pane_identity', 'process_pid', 'process_start_time_ticks'];
const DEFAULT_MAX_INVENTORY_AGE_MS = 5000;
const DEFAULT_MAX_INVENTORY_ITEMS = 256;
const DEFAULT_MAX_INVENTORY_ATTEMPTS = 1024;
const DEFAULT_MAX_GRANTS = 256;
const DEFAULT_MAX_REVOCATIONS = 256;

function identityValue(value, field) {
  if (['workspace_id', 'workspace_generation', 'session_id', 'agent_id', 'pane_identity'].includes(field)) {
    if (typeof value !== 'string' || value.length === 0 || value.length > 512 || value.includes('\0')) throw new Error(`restoration_identity_invalid:${field}`);
    return value;
  }
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`restoration_identity_invalid:${field}`);
  return value;
}

function identityTuple(value = {}) { return IDENTITY_FIELDS.map(field => [field, identityValue(value[field], field)]); }
function identityKey(value = {}) { return JSON.stringify(identityTuple(value)); }
function normalizeGrant(grant) { return grant && typeof grant === 'object' ? { ...grant, workspace_id: grant.workspace_id ?? grant.workspace } : grant; }
function pending(grants, reason) { return { policy: 'on', enabledAgents: [], desired: grants, results: grants.map(grant => ({ agent_id: grant?.agent_id || null, state: 'observation_pending', reason })) }; }

function inventoryObservation(inventory, workspaceId, now, maxAgeMs, maxItems, maxAttempts) {
  if (!inventory || typeof inventory !== 'object' || Array.isArray(inventory) || inventory.complete !== true || typeof inventory.generation !== 'string' || !inventory.generation || typeof inventory.observed_at !== 'string' || !Array.isArray(inventory.items) || inventory.items.length > maxItems || !Array.isArray(inventory.attempts) || inventory.attempts.length > maxAttempts || !inventory.scope || inventory.scope.workspace_id !== workspaceId) return false;
  const observed = Date.parse(inventory.observed_at); const current = now instanceof Date ? now.getTime() : Number(now);
  if (!Number.isFinite(observed) || !Number.isFinite(current) || observed > current || current - observed > maxAgeMs) return false;
  return inventory.items.every(item => { if (!item || typeof item.observed_at !== 'string') return false; const itemObserved = Date.parse(item.observed_at); return Number.isFinite(itemObserved) && itemObserved <= current && current - itemObserved <= maxAgeMs; });
}

function reconcileRememberedAgents({ policy = 'off', workspaceId, grants = [], inventory, revocations = [], now = Date.now(), maxInventoryAgeMs = DEFAULT_MAX_INVENTORY_AGE_MS, maxInventoryItems = DEFAULT_MAX_INVENTORY_ITEMS, maxInventoryAttempts = DEFAULT_MAX_INVENTORY_ATTEMPTS, maxGrants = DEFAULT_MAX_GRANTS, maxRevocations = DEFAULT_MAX_REVOCATIONS } = {}) {
  if (policy !== 'on') return { policy: 'off', enabledAgents: [], desired: grants.map(grant => ({ ...grant, state: 'policy_disabled', reason: 'remembered_enablement_disabled' })), results: [] };
  if (!workspaceId) throw new Error('workspace_id_required');
  if (!Array.isArray(grants) || !inventory || typeof inventory !== 'object' || Array.isArray(inventory) || !Array.isArray(revocations)) throw new Error('restoration_input_invalid');
  if (![maxInventoryAgeMs, maxInventoryItems, maxInventoryAttempts, maxGrants, maxRevocations].every(value => Number.isSafeInteger(value) && value >= 0)) throw new Error('restoration_limits_invalid');
  if (grants.length > maxGrants || revocations.length > maxRevocations) return pending(grants, 'restoration_input_exceeds_capacity');
  const normalizedGrants = grants.map(normalizeGrant); const grantKeys = new Set(); const grantAgents = new Set(); const ambiguousAgents = new Set();
  for (const grant of normalizedGrants) {
    try {
      const key = identityKey(grant);
      if (grantKeys.has(key) || grantAgents.has(grant.agent_id)) { ambiguousAgents.add(grant.agent_id); continue; }
      grantKeys.add(key); grantAgents.add(grant.agent_id);
    } catch { if (grant?.agent_id) ambiguousAgents.add(grant.agent_id); }
  }
  if (!inventoryObservation(inventory, workspaceId, now, maxInventoryAgeMs, maxInventoryItems, maxInventoryAttempts)) return pending(grants, 'fresh_complete_scoped_inventory_required');
  const inventoryKeys = new Set();
  for (const item of inventory.items) {
    try { const key = identityKey(item); if (inventoryKeys.has(key)) continue; inventoryKeys.add(key); }
    catch { /* Per-agent identity validation below reports unsupported evidence. */ }
  }
  const revoked = new Set();
  for (const item of revocations) { try { revoked.add(identityKey(normalizeGrant(item))); } catch { return pending(grants, 'revocation_observation_invalid'); } }
  const seen = new Set(); const results = []; const enabledAgents = [];
  for (const grant of normalizedGrants) {
    if (!grant || typeof grant !== 'object') { results.push({ agent_id: null, state: 'unsupported_identity', reason: 'grant_identity_missing' }); continue; }
    if (ambiguousAgents.has(grant.agent_id)) { results.push({ agent_id: grant.agent_id, state: 'unsupported_identity', reason: 'ambiguous_grant_identity' }); continue; }
    if (grant.workspace_id !== workspaceId) { results.push({ agent_id: grant.agent_id || null, state: 'workspace_mismatch', reason: 'grant_workspace_mismatch' }); continue; }
    let grantKey; try { grantKey = identityKey(grant); } catch { results.push({ agent_id: grant.agent_id || null, state: 'unsupported_identity', reason: 'grant_identity_invalid' }); continue; }
    const candidates = inventory.items.filter(item => item && item.agent_id === grant.agent_id);
    if (!candidates.length) { results.push({ agent_id: grant.agent_id, state: 'missing', reason: 'agent_not_present' }); continue; }
    if (candidates.length !== 1) { results.push({ agent_id: grant.agent_id, state: 'changed_identity', reason: 'ambiguous_current_identity' }); continue; }
    const current = candidates[0];
    let currentKey; try { currentKey = identityKey(current); } catch { results.push({ agent_id: grant.agent_id, state: 'unsupported_identity', reason: 'current_identity_invalid' }); continue; }
    if (revoked.has(grantKey) || grant.revoked_at) { results.push({ agent_id: grant.agent_id, state: 'revoked', reason: 'revocation_tombstone' }); continue; }
    if (grantKey !== currentKey || current.workspace_generation !== inventory.generation) { results.push({ agent_id: grant.agent_id, state: 'changed_identity', reason: 'identity_changed' }); continue; }
    if (seen.has(currentKey)) { results.push({ agent_id: grant.agent_id, state: 'changed_identity', reason: 'duplicate_current_identity' }); continue; }
    seen.add(currentKey); enabledAgents.push(current.agent_id); results.push({ agent_id: current.agent_id, state: 'restored', reason: 'exact_identity_match', observed_at: current.observed_at || inventory.observed_at });
  }
  return { policy: 'on', enabledAgents: [...new Set(enabledAgents)], desired: grants, results };
}

module.exports = { RESULT_STATES, identityKey, reconcileRememberedAgents };
