'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { storageRoot, readJson, updateJson } = require('./persistent-store');

const FILE = path.join(storageRoot(), 'agent-deliveries.json');
const LEGACY_FILE = path.resolve(process.env.EASY_MCP_LEGACY_DELIVERY_FILE || path.join(require('os').homedir(), '.easy-mcp', 'agent-deliveries.json'));
const MAX_RECORDS = 200;
const MAX_BYTES = 512 * 1024;

function load() {
  const records = new Map();
  let newStoreReadable = true;
  let legacyRecords = [];
  for (const file of [FILE, LEGACY_FILE]) {
    try {
      const value = readJson(file, MAX_BYTES, []);
      if (file === FILE && !Array.isArray(value)) newStoreReadable = false;
      if (file === LEGACY_FILE && Array.isArray(value)) legacyRecords = value;
      if (!Array.isArray(value)) continue;
      for (const record of value.slice(-MAX_RECORDS)) {
        if (!record || typeof record.request_id !== 'string' || typeof record.agent_id !== 'string') continue;
        if (!records.has(record.request_id) || file === FILE) records.set(record.request_id, { ...record, migrated_from_legacy: file === LEGACY_FILE });
      }
    } catch {}
  }
  if (!fs.existsSync(FILE) && newStoreReadable && legacyRecords.length) {
    try {
      updateJson(FILE, MAX_BYTES, [], current => {
        const merged = new Map(Array.isArray(current) ? current.map(item => [item?.request_id, item]) : []);
        for (const record of legacyRecords) if (record?.request_id && !merged.has(record.request_id)) merged.set(record.request_id, { ...record, migrated_from_legacy: true });
        return [...merged.values()].slice(-MAX_RECORDS);
      });
    } catch {}
  }
  return [...records.values()].slice(-MAX_RECORDS);
}

function upsert(record) {
  const next = updateJson(FILE, MAX_BYTES, [], current => {
    const records = Array.isArray(current) ? current.filter(item => item.request_id !== record.request_id) : [];
    const previous = Array.isArray(current) ? current.find(item => item.request_id === record.request_id) : null;
    const previousEnter = previous?.enter_attempted_proof === true;
    const mergedEvidence = previousEnter
      ? [...(previous.evidence || []), ...(record.evidence || []).filter(event => !previous.evidence?.some(item => item.state === event.state))]
      : record.evidence;
    const staleWriter = previousEnter && record.enter_attempted_proof !== true;
    const merged = previousEnter
      ? { ...record, ...(staleWriter ? { transport_state: previous.transport_state, delivery_state: previous.delivery_state, failed_phase: previous.failed_phase, error: previous.error } : {}), enter_attempted_proof: true, evidence: mergedEvidence, enter_reservation_id: previous.enter_reservation_id || record.enter_reservation_id }
      : record;
    records.push({ ...merged, updated_at: new Date().toISOString() });
    return records.slice(-MAX_RECORDS);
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
    return records;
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

function findByCorrelation(correlationKey, projectRoot, agentId) {
  return load().find(item => item.correlation_key === correlationKey && item.project_root === projectRoot && item.agent_id === agentId) || null;
}

module.exports = { FILE, LEGACY_FILE, MAX_RECORDS, upsert, get, getCurrent, findByCorrelation, claimEnterAttempt, load };
