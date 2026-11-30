'use strict';

const fs = require('fs');
const path = require('path');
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
    records.push({ ...record, updated_at: new Date().toISOString() });
    return records.slice(-MAX_RECORDS);
  });
  return next.find(item => item.request_id === record.request_id) || record;
}

function get(requestId) { return load().find(item => item.request_id === String(requestId || '')) || null; }

function findByCorrelation(correlationKey, projectRoot, agentId) {
  return load().find(item => item.correlation_key === correlationKey && item.project_root === projectRoot && item.agent_id === agentId) || null;
}

module.exports = { FILE, LEGACY_FILE, MAX_RECORDS, upsert, get, findByCorrelation, load };
