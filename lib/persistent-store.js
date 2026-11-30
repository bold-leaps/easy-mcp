'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const DEFAULT_ROOT = path.join(os.homedir(), '.easy-mcp', 'agent-storage');
const LOCK_WAIT_MS = 10;
const LOCK_ATTEMPTS = 50;

function storageRoot() {
  return path.resolve(process.env.EASY_MCP_AGENT_STORAGE_DIR || DEFAULT_ROOT);
}

function ensureDirectory(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(dir, 0o700); } catch {}
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error(`Unsafe metadata directory: ${dir}`);
  if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) throw new Error(`Metadata directory is not owned by the server user: ${dir}`);
}

function withLock(file, fn) {
  const lock = `${file}.lock`;
  ensureDirectory(path.dirname(file));
  let fd;
  for (let attempt = 0; attempt < LOCK_ATTEMPTS; attempt += 1) {
    try { fd = fs.openSync(lock, 'wx', 0o600); break; } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      if (attempt === LOCK_ATTEMPTS - 1) throw new Error(`Metadata store is busy: ${path.basename(file)}`);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, LOCK_WAIT_MS);
    }
  }
  try { return fn(); } finally { try { fs.closeSync(fd); fs.unlinkSync(lock); } catch {} }
}

function readJson(file, maxBytes, fallback = []) {
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('metadata file is not a regular file');
    if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) throw new Error('metadata file ownership mismatch');
    if (stat.size > maxBytes) throw new Error(`metadata file exceeds ${maxBytes} bytes`);
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return parsed;
  } catch (error) {
    if (error.code === 'ENOENT') return fallback;
    throw error;
  }
}

function writeJson(file, value, maxBytes) {
  const encoded = JSON.stringify(value, null, 2);
  if (Buffer.byteLength(encoded) > maxBytes) throw new Error(`metadata exceeds ${maxBytes} bytes`);
  return withLock(file, () => {
    ensureDirectory(path.dirname(file));
    const tmp = `${file}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    const fd = fs.openSync(tmp, 'wx', 0o600);
    try { fs.writeFileSync(fd, encoded); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.renameSync(tmp, file);
    try {
      const dirfd = fs.openSync(path.dirname(file), 'r');
      try { fs.fsyncSync(dirfd); } finally { fs.closeSync(dirfd); }
    } catch {}
  });
}

module.exports = { DEFAULT_ROOT, storageRoot, ensureDirectory, readJson, writeJson, withLock };
