'use strict';

// Workspace-scoped remembered agent restoration policy.
//
// Responsibility: decide, from a fresh complete agent inventory plus durable
// remembered records, which previously approved agents may be re-authorized
// after a server restart, and which remembered selections stay non-authorizing
// preferences. This module is pure: it owns no state, performs no I/O, and
// never authorizes anything by itself. The owning server Part applies the
// returned enabled set atomically under its own authorization lock.
//
// Boundaries: server authorization, workspace preference, and browser
// monitoring preference stay distinct. A remembered preference is never a
// grant; only an exact, freshly observed identity tuple may restore one.

const RESULT_STATES = [
  'restored', 'missing', 'observation_pending', 'changed_identity', 'revoked',
  'policy_disabled', 'workspace_mismatch', 'unsupported_identity', 'error'
];
const IDENTITY_FIELDS = [
  'workspace_id', 'workspace_generation', 'session_id', 'agent_id',
  'pane_identity', 'process_pid', 'process_start_time_ticks'
];
const STRING_IDENTITY_FIELDS = [
  'workspace_id', 'workspace_generation', 'session_id', 'agent_id',
  'pane_identity'
];

const DEFAULT_MAX_INVENTORY_AGE_MS = 5000;
const DEFAULT_MAX_INVENTORY_ITEMS = 256;
const DEFAULT_MAX_INVENTORY_ATTEMPTS = 1024;
const DEFAULT_MAX_GRANTS = 256;
const DEFAULT_MAX_REVOCATIONS = 256;
const DEFAULT_MAX_PREFERENCES = 256;

function identityValue(value, field) {
  // Identity evidence is typed so recycled numbers cannot masquerade as ids.
  if (STRING_IDENTITY_FIELDS.includes(field)) {
    if (typeof value !== 'string' || value.length === 0 || value.length > 512 || value.includes('\0')) {
      throw new Error(`restoration_identity_invalid:${field}`);
    }
    return value;
  }
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`restoration_identity_invalid:${field}`);
  }
  return value;
}

function identityTuple(value = {}) {
  return IDENTITY_FIELDS.map(field => [field, identityValue(value[field], field)]);
}

function identityKey(value = {}) {
  return JSON.stringify(identityTuple(value));
}

function normalizeGrant(grant) {
  if (!grant || typeof grant !== 'object') return grant;
  return { ...grant, workspace_id: grant.workspace_id ?? grant.workspace };
}

// Builds one operator-readable decision. `source` names the evidence class the
// decision came from, and `requires_rebind` marks the remembered selections
// that a human must explicitly re-authorize.
function decision(grant, state, reason, { source, observedAt = null, scopeMismatch = false }) {
  const result = { agent_id: grant?.agent_id || null, state, reason, source };
  if (observedAt) result.observed_at = observedAt;
  if (state !== 'restored' && state !== 'observation_pending') result.requires_rebind = true;
  if (scopeMismatch) result.scope_mismatch = true;
  return result;
}

function summarize(results) {
  const counts = Object.fromEntries(RESULT_STATES.map(state => [state, 0]));
  for (const result of results) counts[result.state] = (counts[result.state] || 0) + 1;
  return counts;
}

// Observation failure is uncertainty: nothing is authorized and nothing is
// forgotten. Both remembered grants and remembered preferences stay visible.
function pendingReport(grants, preferences, reason) {
  const results = grants.map(grant => decision(
    grant, 'observation_pending', reason, { source: 'remembered_grant' }
  ));
  const remembered = (Array.isArray(preferences) ? preferences : []).map(preference => decision(
    normalizeGrant(preference), 'observation_pending', 'inventory_unavailable', { source: 'remembered_preference' }
  ));
  return {
    policy: 'on', enabledAgents: [], desired: grants, results,
    preferences: remembered, summary: summarize([...results, ...remembered])
  };
}

function inventoryObservation(inventory, workspaceId, now, maxAgeMs, maxItems, maxAttempts) {
  // A usable inventory is complete, in-scope, bounded, and fresh per item.
  if (!inventory || typeof inventory !== 'object' || Array.isArray(inventory)) return false;
  if (inventory.complete !== true) return false;
  if (typeof inventory.generation !== 'string' || !inventory.generation) return false;
  if (typeof inventory.observed_at !== 'string') return false;
  if (!Array.isArray(inventory.items) || inventory.items.length > maxItems) return false;
  if (!Array.isArray(inventory.attempts) || inventory.attempts.length > maxAttempts) return false;
  if (!inventory.scope || inventory.scope.workspace_id !== workspaceId) return false;
  const observed = Date.parse(inventory.observed_at);
  const current = now instanceof Date ? now.getTime() : Number(now);
  if (!Number.isFinite(observed) || !Number.isFinite(current)) return false;
  if (observed > current || current - observed > maxAgeMs) return false;
  return inventory.items.every(item => {
    if (!item || typeof item.observed_at !== 'string') return false;
    const itemObserved = Date.parse(item.observed_at);
    return Number.isFinite(itemObserved) && itemObserved <= current && current - itemObserved <= maxAgeMs;
  });
}

// Each remembered preference keeps an explicit non-restoration reason. The
// state below is only how that reason is classified for the operator; a
// preference never becomes a grant without a fresh exact identity match.
const PREFERENCE_STATES = {
  inventory_unavailable: 'observation_pending',
  identity_not_restorable: 'unsupported_identity',
  human_deselected: 'revoked',
  revocation_tombstone: 'revoked',
  not_currently_observed: 'missing'
};

// Non-authorizing remembered selections. They are reported for manual
// reconciliation and never contribute to `enabledAgents`.
function preferenceResults({ preferences, grants, inventory, workspaceId }) {
  const reported = new Set(grants.map(grant => grant?.agent_id).filter(Boolean));
  const results = [];
  for (const preference of preferences) {
    const normalized = normalizeGrant(preference);
    const agentId = normalized?.agent_id || null;
    if (agentId && reported.has(agentId)) continue;
    reported.add(agentId);
    const reason = typeof normalized?.pending_reason === 'string' ? normalized.pending_reason : 'identity_not_restorable';
    if (normalized?.revoked_at) {
      results.push(decision(normalized, 'revoked', reason, {
        source: 'remembered_preference', observedAt: inventory?.observed_at || null
      }));
      continue;
    }
    if (!normalized || typeof normalized !== 'object' || normalized.workspace_id !== workspaceId) {
      results.push(decision(normalized, 'workspace_mismatch', normalized?.workspace_id ? 'preference_workspace_mismatch' : 'preference_identity_missing', {
        source: 'remembered_preference', scopeMismatch: true
      }));
      continue;
    }
    const state = PREFERENCE_STATES[reason] || 'unsupported_identity';
    const observed = state === 'observation_pending' ? null : inventory?.observed_at || null;
    results.push(decision(normalized, state, reason, { source: 'remembered_preference', observedAt: observed }));
  }
  return results;
}

function reconcileRememberedAgents({
  policy = 'off', workspaceId, grants = [], preferences = [], inventory,
  revocations = [], now = Date.now(),
  maxInventoryAgeMs = DEFAULT_MAX_INVENTORY_AGE_MS,
  maxInventoryItems = DEFAULT_MAX_INVENTORY_ITEMS,
  maxInventoryAttempts = DEFAULT_MAX_INVENTORY_ATTEMPTS,
  maxGrants = DEFAULT_MAX_GRANTS, maxPreferences = DEFAULT_MAX_PREFERENCES,
  maxRevocations = DEFAULT_MAX_REVOCATIONS
} = {}) {
  // A disabled policy keeps the remembered set visible but authorizes nothing.
  if (policy !== 'on') {
    const desired = grants.map(grant => ({
      ...grant, state: 'policy_disabled', reason: 'remembered_enablement_disabled'
    }));
    return {
      policy: 'off', enabledAgents: [], desired, results: [],
      preferences: preferenceResults({ preferences, grants: [], inventory, workspaceId }),
      summary: summarize([])
    };
  }
  if (!workspaceId) throw new Error('workspace_id_required');
  if (!Array.isArray(grants) || !Array.isArray(preferences) || !Array.isArray(revocations)) {
    throw new Error('restoration_input_invalid');
  }
  if (!inventory || typeof inventory !== 'object' || Array.isArray(inventory)) {
    throw new Error('restoration_input_invalid');
  }
  const limits = [maxInventoryAgeMs, maxInventoryItems, maxInventoryAttempts, maxGrants, maxPreferences, maxRevocations];
  if (!limits.every(value => Number.isSafeInteger(value) && value >= 0)) throw new Error('restoration_limits_invalid');
  if (grants.length > maxGrants || preferences.length > maxPreferences || revocations.length > maxRevocations) {
    return pendingReport(grants, preferences, 'restoration_input_exceeds_capacity');
  }

  // Duplicate or malformed grant identities poison every decision about them.
  const normalizedGrants = grants.map(normalizeGrant);
  const grantKeys = new Set();
  const grantAgents = new Set();
  const ambiguousAgents = new Set();
  for (const grant of normalizedGrants) {
    try {
      const key = identityKey(grant);
      if (grantKeys.has(key) || grantAgents.has(grant.agent_id)) {
        ambiguousAgents.add(grant.agent_id);
        continue;
      }
      grantKeys.add(key);
      grantAgents.add(grant.agent_id);
    } catch {
      if (grant?.agent_id) ambiguousAgents.add(grant.agent_id);
    }
  }

  // Nothing is authorized from a stale, partial or out-of-scope inventory.
  if (!inventoryObservation(inventory, workspaceId, now, maxInventoryAgeMs, maxInventoryItems, maxInventoryAttempts)) {
    return pendingReport(grants, preferences, 'fresh_complete_scoped_inventory_required');
  }

  const inventoryKeys = new Set();
  for (const item of inventory.items) {
    try {
      const key = identityKey(item);
      if (inventoryKeys.has(key)) continue;
      inventoryKeys.add(key);
    } catch { /* Per-agent identity validation below reports unsupported evidence. */ }
  }

  const revoked = new Set();
  for (const item of revocations) {
    try {
      revoked.add(identityKey(normalizeGrant(item)));
    } catch {
      return pendingReport(grants, preferences, 'revocation_observation_invalid');
    }
  }

  const seen = new Set();
  const results = [];
  const enabledAgents = [];
  for (const grant of normalizedGrants) {
    if (!grant || typeof grant !== 'object') {
      results.push(decision(grant, 'unsupported_identity', 'grant_identity_missing', { source: 'remembered_grant' }));
      continue;
    }
    if (ambiguousAgents.has(grant.agent_id)) {
      results.push(decision(grant, 'unsupported_identity', 'ambiguous_grant_identity', { source: 'remembered_grant' }));
      continue;
    }
    if (grant.workspace_id !== workspaceId) {
      results.push(decision(grant, 'workspace_mismatch', 'grant_workspace_mismatch', { source: 'remembered_grant', scopeMismatch: true }));
      continue;
    }
    let grantKey;
    try {
      grantKey = identityKey(grant);
    } catch {
      results.push(decision(grant, 'unsupported_identity', 'grant_identity_invalid', { source: 'remembered_grant' }));
      continue;
    }
    // Grants minted under another installation or workspace path are a scope
    // mismatch, not a surviving identity, and never restore automatically.
    if (grant.workspace_generation !== inventory.generation) {
      results.push(decision(grant, 'changed_identity', 'workspace_generation_mismatch', {
        source: 'remembered_grant', observedAt: inventory.observed_at, scopeMismatch: true
      }));
      continue;
    }
    const candidates = inventory.items.filter(item => item && item.agent_id === grant.agent_id);
    if (!candidates.length) {
      results.push(decision(grant, 'missing', 'agent_not_present', { source: 'fresh_inventory', observedAt: inventory.observed_at }));
      continue;
    }
    if (candidates.length !== 1) {
      results.push(decision(grant, 'changed_identity', 'ambiguous_current_identity', { source: 'fresh_inventory', observedAt: inventory.observed_at }));
      continue;
    }
    const current = candidates[0];
    let currentKey;
    try {
      currentKey = identityKey(current);
    } catch {
      results.push(decision(grant, 'unsupported_identity', 'current_identity_invalid', { source: 'fresh_inventory' }));
      continue;
    }
    if (revoked.has(grantKey) || grant.revoked_at) {
      results.push(decision(grant, 'revoked', 'revocation_tombstone', { source: 'durable_revocation', observedAt: inventory.observed_at }));
      continue;
    }
    if (grantKey !== currentKey) {
      results.push(decision(grant, 'changed_identity', 'identity_changed', { source: 'fresh_inventory', observedAt: current.observed_at || inventory.observed_at }));
      continue;
    }
    if (seen.has(currentKey)) {
      results.push(decision(grant, 'changed_identity', 'duplicate_current_identity', { source: 'fresh_inventory', observedAt: inventory.observed_at }));
      continue;
    }
    seen.add(currentKey);
    enabledAgents.push(current.agent_id);
    results.push(decision(current, 'restored', 'exact_identity_match', { source: 'fresh_inventory', observedAt: current.observed_at || inventory.observed_at }));
  }

  const preference = preferenceResults({ preferences, grants: normalizedGrants, inventory, workspaceId });
  const allResults = [...results, ...preference];
  return {
    policy: 'on',
    enabledAgents: [...new Set(enabledAgents)],
    desired: grants,
    results,
    preferences: preference,
    summary: summarize(allResults)
  };
}

module.exports = {
  RESULT_STATES,
  IDENTITY_FIELDS,
  identityKey,
  reconcileRememberedAgents
};
