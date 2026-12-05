'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { storageRoot, readJson, updateJson } = require('./persistent-store');

const FILE = path.join(storageRoot(), 'agent-deliveries.json');
const LEGACY_FILE = path.resolve(process.env.EASY_MCP_LEGACY_DELIVERY_FILE || path.join(require('os').homedir(), '.easy-mcp', 'agent-deliveries.json'));
const MAX_RECORDS = 200;
const MAX_BYTES = 512 * 1024;
const CAPACITY_CODE = 'DELIVERY_JOURNAL_CAPACITY_EXHAUSTED';

// Bounded operator diagnostics. Counts, caps and stable reason codes only:
// never a path, request identifier, instruction text or raw error message.
let refusalCount = 0;
let lastRefusal = null;

function noteRefusal(reason) {
  refusalCount += 1;
  lastRefusal = { reason, at: new Date().toISOString() };
}

function capacityError() {
  const error = new Error('delivery journal capacity exhausted; reconcile unresolved deliveries before admitting new work');
  error.code = CAPACITY_CODE;
  noteRefusal('capacity_exhausted');
  return error;
}

// Unknown delivery outcomes and expiry tombstones are recovery evidence,
// not ordinary history. Only known settled transport receipts can be retired.
function mayRetire(record) {
  return record?.transport_state === 'submitted' &&
    record.delivery_state === 'submitted' &&
    record.instruction_reference?.state !== 'expired';
}

function fitRecords(records, protectedId) {
  const result = [...records];
  while (result.length > MAX_RECORDS ||
      Buffer.byteLength(JSON.stringify(result, null, 2)) > MAX_BYTES) {
    const index = result.findIndex(record =>
      record.request_id !== protectedId && mayRetire(record));
    if (index < 0) throw capacityError();
    result.splice(index, 1);
  }
  return result;
}

// A legacy journal is evidence, never authority. A corrupt or oversized legacy
// file must not block canonical writes and must not smuggle rows into admission.
function legacyRows() {
  try {
    const records = readJson(LEGACY_FILE, MAX_BYTES, []);
    if (!Array.isArray(records)) return [];
    return records.filter(record => record &&
      typeof record.request_id === 'string' && typeof record.agent_id === 'string');
  } catch { return []; }
}

function canonicalRecords() {
  try {
    const records = readJson(FILE, MAX_BYTES, null);
    return Array.isArray(records) ? records : null;
  } catch { return null; }
}

function mergeLegacy(current, legacy, includeSettled) {
  if (!Array.isArray(current)) throw new Error('delivery journal is invalid');
  const ids = new Set(current.map(record => record?.request_id));
  const result = [...current];
  for (const record of legacy) {
    if (!record || typeof record.request_id !== 'string' || typeof record.agent_id !== 'string') continue;
    if (!ids.has(record.request_id) && (includeSettled || !mayRetire(record))) {
      result.push({ ...record, migrated_from_legacy: true });
      ids.add(record.request_id);
    }
  }
  return result;
}

// One canonical authority: promote unresolved legacy evidence into the journal
// so it stays reconcilable and tombstoneable instead of lingering as a read-only
// shadow that no mutating path can act on. Settled legacy history stays out.
function promoteLegacy(legacy) {
  // Decide outside the write lock what is genuinely missing, so a steady-state
  // read never rewrites the durable journal.
  const canonical = canonicalRecords();
  if (canonical === null) return null;
  const known = new Set(canonical.map(record => record?.request_id));
  const unresolved = legacy.filter(record => !mayRetire(record) && !known.has(record.request_id));
  if (!unresolved.length) return null;
  try {
    return updateJson(FILE, MAX_BYTES, [], latest => {
      const merged = mergeLegacy(latest, unresolved, false);
      if (merged.length === latest.length) return latest;
      return fitRecords(merged);
    });
  } catch { /* Quota holds unresolved evidence: keep the journal intact and surface the legacy rows read-only. */ }
}

function load() {
  // Read views may expose more than the admission limit after a legacy
  // migration. Never truncate the unresolved evidence to make it fit.
  let current = [];
  let readable = true;
  try {
    current = readJson(FILE, MAX_BYTES, []);
    if (!Array.isArray(current)) { current = []; readable = false; }
  } catch { readable = false; }
  const legacy = legacyRows();
  const absent = !fs.existsSync(FILE);
  if (absent && readable && legacy.length) {
    try {
      return updateJson(FILE, MAX_BYTES, [], latest =>
        fitRecords(mergeLegacy(latest, legacy, true)));
    } catch { /* Leave the legacy evidence intact and expose it for review. */ }
  }
  if (!absent) {
    const promoted = promoteLegacy(legacy);
    if (promoted) return promoted;
  }
  return mergeLegacy(current, legacy, absent);
}

function upsert(record) {
  const next = updateJson(FILE, MAX_BYTES, [], current => {
    // Only bootstrap from legacy before a canonical journal exists.
    // Re-importing stale legacy pending rows could resurrect retired requests.
    const combined = mergeLegacy(current, fs.existsSync(FILE) ? [] : legacyRows(), true);
    const records = combined.filter(item => item.request_id !== record.request_id);
    const previous = combined.find(item => item.request_id === record.request_id);
    const previousEnter = previous?.enter_attempted_proof === true;
    const mergedEvidence = previousEnter
      ? [...(previous.evidence || []), ...(record.evidence || []).filter(event => !previous.evidence?.some(item => item.state === event.state))]
      : record.evidence;
    const staleWriter = previousEnter && record.enter_attempted_proof !== true;
    const merged = previousEnter
      ? { ...record, ...(staleWriter ? { transport_state: previous.transport_state, delivery_state: previous.delivery_state, failed_phase: previous.failed_phase, error: previous.error } : {}), enter_attempted_proof: true, evidence: mergedEvidence, enter_reservation_id: previous.enter_reservation_id || record.enter_reservation_id }
      : record;
    records.push({ ...merged, updated_at: new Date().toISOString() });
    return fitRecords(records, record.request_id);
  });
  return next.find(item => item.request_id === record.request_id) || record;
}

function claimEnterAttempt(requestId, expected, { pendingRecord } = {}) {
  let claimed;
  updateJson(FILE, MAX_BYTES, [], current => {
    const records = Array.isArray(current) ? current : [];
    const index = records.findIndex(item => item.request_id === String(requestId || ''));
    if (index < 0) throw new Error('pending delivery is unknown');
    const record = records[index];
    if (pendingRecord && JSON.stringify(record) !== JSON.stringify(pendingRecord)) throw new Error('pending delivery record changed before Enter');
    if (pendingRecord && (record.transport_state !== 'uncertain' || record.failed_phase !== 'paste_accepted' || record.instruction_reference?.state !== 'active')) throw new Error('pending delivery is no longer resumable');
    for (const [key, value] of Object.entries(expected || {})) {
      if (value != null && record[key] !== value) throw new Error(`pending delivery ${key} changed`);
    }
    if (record.enter_attempted_proof !== false || record.enter_reservation_id) throw new Error('Enter was already attempted or is reserved');
    if (!record.evidence?.some(event => event.state === 'paste_accepted')) throw new Error('paste acceptance is not durably proven');
    if (record.evidence?.some(event => ['enter_attempted', 'enter_accepted'].includes(event.state))) throw new Error('Enter was already attempted');
    const reservation = crypto.randomUUID();
    claimed = {
      ...record,
      enter_attempted_proof: true,
      enter_reservation_id: reservation,
      transport_state: 'enter_attempted',
      evidence: [...(record.evidence || []), { state: 'enter_attempted', reservation_id: reservation, observed_at: new Date().toISOString() }]
    };
    records[index] = claimed;
    return fitRecords(records, requestId);
  });
  return claimed;
}

// Mutating reconciliation must never silently use legacy/cached records if
// the current durable journal is missing, corrupt, or ambiguous.
function getCurrent(requestId) {
  const records = readJson(FILE, MAX_BYTES, []);
  if (!Array.isArray(records)) throw new Error('delivery journal is invalid');
  const matches = records.filter(record => record?.request_id === String(requestId || ''));
  if (matches.length > 1) throw new Error('delivery journal has ambiguous request identity');
  return matches[0] || null;
}

function get(requestId) { return load().find(item => item.request_id === String(requestId || '')) || null; }

// Admission dedupe is canonical-only. A legacy row that has not been promoted
// must not answer a new send with a phantom receipt it can never reconcile,
// and must not veto work it cannot itself be claimed or resolved against.
function findByCorrelation(correlationKey, projectRoot, agentId) {
  const pool = canonicalRecords();
  const matches = (pool === null ? load() : pool)
    .filter(item => item.correlation_key === correlationKey && item.project_root === projectRoot && item.agent_id === agentId);
  return matches[0] || null;
}

function emptyClasses() {
  return { unresolved: 0, expiry_tombstones: 0, settled: 0, malformed: 0 };
}

function countClasses(records) {
  const classes = emptyClasses();
  for (const record of records) {
    if (!record || typeof record.request_id !== 'string') { classes.malformed += 1; continue; }
    if (record.instruction_reference?.state === 'expired') classes.expiry_tombstones += 1;
    else if (mayRetire(record)) classes.settled += 1;
    else classes.unresolved += 1;
  }
  return classes;
}

// Durable-fact view for the operator: what the journal can still hold, how
// full it is, and the last admission it had to refuse. Cached on the file's
// size and timestamp so a status poll never re-parses the journal.
let classCache = null;

function retentionDiagnostics() {
  const out = {
    version: 1,
    present: false,
    readable: true,
    records: 0,
    classes: emptyClasses(),
    capacity: { max_records: MAX_RECORDS, max_bytes: MAX_BYTES },
    used_bytes: 0,
    pressure: 'healthy',
    refusals: { count: refusalCount, last: lastRefusal },
    observed_at: new Date().toISOString()
  };
  let stat;
  try { stat = fs.statSync(FILE); } catch { return Object.assign(out, { pressure: 'journal_absent' }); }
  out.present = true;
  out.used_bytes = stat.size;
  const key = `${stat.size}:${stat.mtimeMs}`;
  if (!classCache || classCache.key !== key) {
    try {
      const records = readJson(FILE, MAX_BYTES, []);
      if (!Array.isArray(records)) throw new Error('invalid');
      classCache = { key, classes: countClasses(records), records: records.length };
    } catch {
      return Object.assign(out, { readable: false, pressure: 'journal_unreadable' });
    }
  }
  out.classes = classCache.classes;
  out.records = classCache.records;
  const held = classCache.classes.unresolved + classCache.classes.expiry_tombstones;
  if (held >= MAX_RECORDS) out.pressure = 'exhausted';
  else if (held >= Math.ceil(MAX_RECORDS * 0.9)) out.pressure = 'near_capacity';
  return out;
}

module.exports = {
  FILE, LEGACY_FILE, MAX_RECORDS, MAX_BYTES, CAPACITY_CODE,
  upsert, get, getCurrent, findByCorrelation, claimEnterAttempt, load,
  retentionDiagnostics
};
