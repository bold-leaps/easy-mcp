'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.join(os.homedir(), '.easy-mcp');
const FILE = path.join(ROOT, 'agent-deliveries.json');
const MAX_RECORDS = 200;
const MAX_BYTES = 512 * 1024;

function atomicWrite(value) {
  fs.mkdirSync(ROOT, { recursive: true, mode: 0o700 });
  const tmp = `${FILE}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  const fd = fs.openSync(tmp, 'w', 0o600);
  try { fs.writeFileSync(fd, JSON.stringify(value)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(tmp, FILE);
}

function load() {
  try {
    const stat = fs.statSync(FILE);
    if (!stat.isFile() || stat.size > MAX_BYTES) return [];
    const value = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    return Array.isArray(value) ? value.slice(-MAX_RECORDS) : [];
  } catch { return []; }
}

function save(records) { atomicWrite(records.slice(-MAX_RECORDS)); }

function upsert(record) {
  const records = load().filter(item => item.request_id !== record.request_id);
  records.push({ ...record, updated_at: new Date().toISOString() });
  save(records);
  return record;
}

function get(requestId) { return load().find(item => item.request_id === String(requestId || '')) || null; }

module.exports = { FILE, MAX_RECORDS, upsert, get, load };
