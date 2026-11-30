'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { normalizePolicy, POLICIES } = require('./codex-model-prompt');

function loadPolicy(file, fallback = '2') {
  try {
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (saved && POLICIES.has(String(saved.policy))) return String(saved.policy);
  } catch {}
  return normalizePolicy(fallback);
}

function savePolicy(file, policy) {
  if (!POLICIES.has(String(policy))) return false;
  const directory = path.dirname(file);
  const temporary = `${file}.tmp-${process.pid}-${crypto.randomUUID()}`;
  let descriptor;
  try {
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    descriptor = fs.openSync(temporary, 'wx', 0o600);
    fs.writeFileSync(descriptor, JSON.stringify({ policy: String(policy) }) + '\n');
    fs.fsyncSync(descriptor);
    fs.closeSync(descriptor);
    descriptor = undefined;
    fs.renameSync(temporary, file);
    return true;
  } catch {
    if (descriptor !== undefined) {
      try { fs.closeSync(descriptor); } catch {}
    }
    try { fs.unlinkSync(temporary); } catch {}
    return false;
  }
}

module.exports = { loadPolicy, savePolicy };
