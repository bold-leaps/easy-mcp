'use strict';

const fs = require('fs');
const path = require('path');

const LEVELS = Object.freeze({ error: 0, warn: 1, info: 2, debug: 3 });
let settings = { directory: '', verbosity: 'info', file: null };

function normalizeVerbosity(value) {
  const v = String(value || 'info').toLowerCase();
  return Object.prototype.hasOwnProperty.call(LEVELS, v) ? v : 'info';
}

function timestampName(date = new Date()) {
  const pad = n => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}_${pad(date.getHours())}-${pad(date.getMinutes())}-${pad(date.getSeconds())}.log`;
}

function configure({ directory, verbosity = 'info' } = {}) {
  const dir = path.resolve(String(directory || path.join(process.cwd(), 'playground', 'logs')));
  const level = normalizeVerbosity(verbosity);
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = path.join(dir, timestampName());
    fs.appendFileSync(file, '', { mode: 0o600 });
    try { fs.chmodSync(file, 0o600); } catch {}
    settings = { directory: dir, verbosity: level, file };
    write('info', 'logger_started', { verbosity: level });
  } catch {
    settings = { directory: dir, verbosity: level, file: null };
  }
  return { ...settings };
}

function safeMeta(meta) {
  if (!meta || typeof meta !== 'object') return {};
  const out = {};
  for (const [key, value] of Object.entries(meta)) {
    if (/token|secret|authorization|password|prompt|content|argument|body|path/i.test(key)) continue;
    if (typeof value === 'string') out[key] = value.slice(0, 300);
    else if (typeof value === 'number' || typeof value === 'boolean' || value === null) out[key] = value;
  }
  return out;
}

function write(level, event, meta = {}) {
  const normalized = normalizeVerbosity(level);
  if (!settings.file || LEVELS[normalized] > LEVELS[settings.verbosity]) return;
  const record = { ts: new Date().toISOString(), level: normalized, event, ...safeMeta(meta) };
  try { fs.appendFileSync(settings.file, JSON.stringify(record) + '\n', { mode: 0o600 }); } catch {}
}

function getLoggerSettings() {
  return { ...settings };
}

module.exports = { LEVELS, configure, write, getLoggerSettings, timestampName, normalizeVerbosity };
