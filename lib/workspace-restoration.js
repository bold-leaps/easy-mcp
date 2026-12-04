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
// grant; only an exact, freshly observed identity tuple may restore one. The
// browser subscription layer is owned elsewhere and is never inferred here.
//
// Evidence rule: every reported timestamp is the timestamp of the evidence that
// supports that exact row. A fresh wall-clock stamp is never substituted for a
// historical fact such as a durable revocation or a remembered selection.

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

function identityValid(value) {
  try {
    identityKey(value);
    return true;
  } catch {
    return false;
  }
}

function normalizeGrant(grant) {
  if (!grant || typeof grant !== 'object') return grant;
  return { ...grant, workspace_id: grant.workspace_id ?? grant.workspace };
}

function durableTimestamp(record) {
  // The record's own stored time is the only honest evidence for a durable
  // fact. Absent evidence stays absent instead of becoming "just now".
  for (const field of ['revoked_at', 'remembered_at', 'observed_at', 'created_at']) {
    if (typeof record?.[field] === 'string' && record[field]) return record[field];
  }
  return null;
}

// Builds one operator-readable decision. `observed_at` names the evidence time
// for this row, `recorded_at` the durable record's own time when the row's
// fact came from that record, and `requires_rebind` marks selections a human
// must explicitly re-authorize.
function decision(record, state, reason, { source, observedAt = null, recordedAt = null, scopeMismatch = false }) {
  const result = { agent_id: record?.agent_id || null, state, reason, source };
  if (observedAt) result.observed_at = observedAt;
  if (recordedAt) result.recorded_at = recordedAt;
  if (state !== 'restored' && state !== 'observation_pending') result.requires_rebind = true;
  if (scopeMismatch) result.scope_mismatch = true;
  return result;
}

function summarize(results) {
  const counts = Object.fromEntries(RESULT_STATES.map(state => [state, 0]));
  for (const result of results) counts[result.state] = (counts[result.state] || 0) + 1;
  return counts;
}

// The "currently present" layer answers only what a fresh, complete
// observation actually saw. An unusable observation reports unknown (`null`),
// never an empty list that a control could read as genuine absence.
function noObservationLayer(reason) {
  return { agent_ids: null, unsupported_agent_ids: null, observed_at: null, complete: false, reason };
}

function presentLayer(inventory, workspaceId) {
  // Only items that belong to the observed scope count as present here; a
  // foreign item must never be presented as an agent of this workspace.
  const scoped = inventory.items.filter(item => item
    && item.workspace_id === workspaceId
    && item.workspace_generation === inventory.generation);
  return {
    agent_ids: [...new Set(scoped.map(item => item.agent_id).filter(Boolean))],
    unsupported_agent_ids: [
      ...new Set(scoped.filter(item => !identityValid(item)).map(item => item.agent_id).filter(Boolean))
    ],
    observed_at: inventory.observed_at,
    complete: true,
    reason: null
  };
}

// Observation failure suspends live authorization only. Durable facts stay
// reported as what they are: a human revocation is still revoked, and a
// remembered selection is still remembered. Nothing is forgotten.
function pendingReport(grants, preferences, reason) {
  const row = (record, source) => {
    const recordedAt = durableTimestamp(record);
    if (record?.revoked_at) {
      return decision(record, 'revoked',
        typeof record.pending_reason === 'string' ? record.pending_reason : 'revocation_tombstone',
        { source: 'durable_revocation', observedAt: record.revoked_at, recordedAt });
    }
    return decision(record, 'observation_pending', reason, { source, recordedAt });
  };
  const results = grants.map(grant => row(grant, 'remembered_grant'));
  const remembered = (Array.isArray(preferences) ? preferences : []).map(preference => row(normalizeGrant(preference), 'remembered_preference'));
  return {
    policy: 'on', enabledAgents: [], desired: grants, results,
    preferences: remembered, present: noObservationLayer(reason),
    summary: summarize([...results, ...remembered])
  };
}

// A usable inventory is a complete, in-scope, bounded, fresh observation whose
// per-item evidence is also fresh. The returned reason is operator-facing.
function inventoryObservation(inventory, workspaceId, now, maxAgeMs, maxItems, maxAttempts) {
  if (!inventory || typeof inventory !== 'object' || Array.isArray(inventory)) return { ok: false, reason: 'inventory_shape_invalid' };
  if (typeof inventory.generation !== 'string' || !inventory.generation) return { ok: false, reason: 'inventory_generation_missing' };
  if (typeof inventory.observed_at !== 'string') return { ok: false, reason: 'inventory_observation_time_missing' };
  if (!Array.isArray(inventory.items) || inventory.items.length > maxItems) return { ok: false, reason: 'inventory_capacity_exceeded' };
  if (!Array.isArray(inventory.attempts) || inventory.attempts.length > maxAttempts) return { ok: false, reason: 'inventory_capacity_exceeded' };
  if (!inventory.scope || inventory.scope.workspace_id !== workspaceId) return { ok: false, reason: 'inventory_scope_mismatch' };

  const observed = Date.parse(inventory.observed_at);
  const current = now instanceof Date ? now.getTime() : Number(now);
  if (!Number.isFinite(observed) || !Number.isFinite(current)) return { ok: false, reason: 'inventory_observation_time_invalid' };
  if (observed > current) return { ok: false, reason: 'inventory_observed_in_future' };
  if (current - observed > maxAgeMs) return { ok: false, reason: 'inventory_stale' };
  if (inventory.complete !== true) return { ok: false, reason: 'inventory_incomplete' };

  // A completeness claim is only credible when every item's own evidence is
  // present and fresh; a single stale item makes the whole observation stale.
  const fresh = inventory.items.every(item => {
    if (!item || typeof item.observed_at !== 'string') return false;
    const itemObserved = Date.parse(item.observed_at);
    return Number.isFinite(itemObserved) && itemObserved <= current && current - itemObserved <= maxAgeMs;
  });
  if (!fresh) return { ok: false, reason: 'inventory_item_evidence_stale' };
  return { ok: true, reason: null };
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
function preferenceResults({ preferences, grants, workspaceId, observedAt: inventoryObservedAt = null }) {
  const reported = new Set(grants.map(grant => grant?.agent_id).filter(Boolean));
  const results = [];
  for (const preference of preferences) {
    const normalized = normalizeGrant(preference);
    const agentId = normalized?.agent_id || null;
    if (agentId && reported.has(agentId)) continue;
    reported.add(agentId);
    const recordedAt = durableTimestamp(normalized);
    const reason = typeof normalized?.pending_reason === 'string' ? normalized.pending_reason : 'identity_not_restorable';
    if (normalized?.revoked_at) {
      // A durable revocation is a historical fact. Its timestamp is the
      // revocation itself, never the time of the current observation.
      results.push(decision(normalized, 'revoked', reason, {
        source: 'durable_revocation', observedAt: normalized.revoked_at, recordedAt
      }));
      continue;
    }
    if (!normalized || typeof normalized !== 'object' || normalized.workspace_id !== workspaceId) {
      results.push(decision(normalized, 'workspace_mismatch', normalized?.workspace_id ? 'preference_workspace_mismatch' : 'preference_identity_missing', {
        source: 'remembered_preference', recordedAt, scopeMismatch: true
      }));
      continue;
    }
    const state = PREFERENCE_STATES[reason] || 'unsupported_identity';
    // Genuine absence is evidence from this observation; anything else can
    // only cite the remembered record's own time.
    results.push(decision(normalized, state, reason, {
      source: 'remembered_preference',
      observedAt: state === 'missing' ? inventoryObservedAt : recordedAt,
      recordedAt
    }));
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
      preferences: preferenceResults({ preferences, grants: [], workspaceId }),
      present: noObservationLayer('remembered_enablement_disabled'),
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
  const invalidAgents = new Set();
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
      // An unusable stored identity is not ambiguity: it is invalid evidence,
      // and it poisons every claim about that agent id.
      if (grant?.agent_id) invalidAgents.add(grant.agent_id);
    }
  }

  // Nothing is authorized from a stale, partial or out-of-scope inventory.
  const observation = inventoryObservation(inventory, workspaceId, now, maxInventoryAgeMs, maxInventoryItems, maxInventoryAttempts);
  if (!observation.ok) return pendingReport(grants, preferences, observation.reason);
  const present = presentLayer(inventory, workspaceId);

  const revocationTimes = new Map();
  for (const item of revocations) {
    try {
      const normalized = normalizeGrant(item);
      revocationTimes.set(identityKey(normalized), durableTimestamp(normalized));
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
    if (invalidAgents.has(grant.agent_id)) {
      results.push(decision(grant, 'unsupported_identity', 'invalid_grant_identity', { source: 'remembered_grant', recordedAt: durableTimestamp(grant) }));
      continue;
    }
    if (ambiguousAgents.has(grant.agent_id)) {
      results.push(decision(grant, 'unsupported_identity', 'ambiguous_grant_identity', { source: 'remembered_grant', recordedAt: durableTimestamp(grant) }));
      continue;
    }
    if (grant.workspace_id !== workspaceId) {
      results.push(decision(grant, 'workspace_mismatch', 'grant_workspace_mismatch', { source: 'remembered_grant', recordedAt: durableTimestamp(grant), scopeMismatch: true }));
      continue;
    }
    let grantKey;
    try {
      grantKey = identityKey(grant);
    } catch {
      results.push(decision(grant, 'unsupported_identity', 'grant_identity_invalid', { source: 'remembered_grant', recordedAt: durableTimestamp(grant) }));
      continue;
    }
    // Grants minted under another installation or workspace path are a scope
    // mismatch, not a surviving identity, and never restore automatically.
    if (grant.workspace_generation !== inventory.generation) {
      results.push(decision(grant, 'changed_identity', 'workspace_generation_mismatch', {
        source: 'remembered_grant', observedAt: inventory.observed_at, recordedAt: durableTimestamp(grant), scopeMismatch: true
      }));
      continue;
    }
    const candidates = inventory.items.filter(item => item && item.agent_id === grant.agent_id);
    if (!candidates.length) {
      results.push(decision(grant, 'missing', 'agent_not_present', { source: 'fresh_inventory', observedAt: inventory.observed_at, recordedAt: durableTimestamp(grant) }));
      continue;
    }
    if (candidates.length !== 1) {
      results.push(decision(grant, 'changed_identity', 'ambiguous_current_identity', { source: 'fresh_inventory', observedAt: inventory.observed_at, recordedAt: durableTimestamp(grant) }));
      continue;
    }
    const current = candidates[0];
    let currentKey;
    try {
      currentKey = identityKey(current);
    } catch {
      // Present but without restorable identity evidence: the pane is real,
      // the grant simply cannot be verified, so nothing is authorized and the
      // remembered selection stays untouched.
      results.push(decision(grant, 'unsupported_identity', 'current_identity_invalid', { source: 'fresh_inventory', observedAt: inventory.observed_at, recordedAt: durableTimestamp(grant) }));
      continue;
    }
    if (revocationTimes.has(grantKey) || grant.revoked_at) {
      results.push(decision(grant, 'revoked', 'revocation_tombstone', {
        source: 'durable_revocation',
        observedAt: revocationTimes.get(grantKey) || durableTimestamp(grant),
        recordedAt: revocationTimes.get(grantKey) || durableTimestamp(grant)
      }));
      continue;
    }
    if (grantKey !== currentKey) {
      results.push(decision(grant, 'changed_identity', 'identity_changed', { source: 'fresh_inventory', observedAt: current.observed_at, recordedAt: durableTimestamp(grant) }));
      continue;
    }
    if (seen.has(currentKey)) {
      results.push(decision(grant, 'changed_identity', 'duplicate_current_identity', { source: 'fresh_inventory', observedAt: inventory.observed_at }));
      continue;
    }
    seen.add(currentKey);
    enabledAgents.push(current.agent_id);
    results.push(decision(current, 'restored', 'exact_identity_match', { source: 'fresh_inventory', observedAt: current.observed_at }));
  }

  const preference = preferenceResults({
    preferences, grants: normalizedGrants, inventory, workspaceId, observedAt: inventory.observed_at
  });
  const allResults = [...results, ...preference];
  return {
    policy: 'on',
    enabledAgents: [...new Set(enabledAgents)],
    desired: grants,
    results,
    preferences: preference,
    present,
    summary: summarize(allResults)
  };
}

module.exports = {
  RESULT_STATES,
  IDENTITY_FIELDS,
  identityKey,
  reconcileRememberedAgents
};
