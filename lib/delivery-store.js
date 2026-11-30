'use strict';

const path = require('path');
const { storageRoot, readJson, writeJson } = require('./persistent-store');

const FILE = path.join(storageRoot(), 'agent-deliveries.json');
const MAX_RECORDS = 200;
const MAX_BYTES = 512 * 1024;

function load() {
  try {
    const value = readJson(FILE, MAX_BYTES, []);
    return Array.isArray(value) ? value.slice(-MAX_RECORDS) : [];
  } catch { return []; }
}

function save(records) { writeJson(FILE, records.slice(-MAX_RECORDS), MAX_BYTES); }

function upsert(record) {
  const records = load().filter(item => item.request_id !== record.request_id);
  records.push({ ...record, updated_at: new Date().toISOString() });
  save(records);
  return record;
}

function get(requestId) { return load().find(item => item.request_id === String(requestId || '')) || null; }

function findByCorrelation(correlationKey, projectRoot, agentId) {
  return load().find(item => item.correlation_key === correlationKey && item.project_root === projectRoot && item.agent_id === agentId) || null;
}

module.exports = { FILE, MAX_RECORDS, upsert, get, findByCorrelation, load };
