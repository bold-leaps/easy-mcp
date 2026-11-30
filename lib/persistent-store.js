'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const DEFAULT_ROOT = path.join(os.homedir(), '.easy-mcp', 'agent-storage');
const LOCK_WAIT_MS = 10;
const LOCK_ATTEMPTS = 100;
const LOCK_STALE_MS = 30 * 1000;

function storageRoot() {
  return path.resolve(process.env.EASY_MCP_AGENT_STORAGE_DIR || DEFAULT_ROOT);
}

function assertDirectory(dir) {
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error(`Unsafe metadata directory: ${dir}`);
  if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) throw new Error(`Metadata directory is not owned by the server user: ${dir}`);
}

function ensureDirectory(dir) {
  const absolute = path.resolve(dir);
  const parsed = path.parse(absolute);
  let current = parsed.root;
  for (const part of absolute.slice(parsed.root.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    try {
      assertDirectory(current);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      fs.mkdirSync(current, { mode: 0o700 });
      assertDirectory(current);
    }
  }
  fs.chmodSync(absolute, 0o700);
  assertDirectory(absolute);
}

function processIsAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; }
}

function processStart(pid) {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19] || null;
  } catch { return null; }
}

function staleLock(lock) {
  let stat;
  try { stat = fs.statSync(lock); } catch (error) { return error.code === 'ENOENT'; }
  let record = null;
  try { record = JSON.parse(fs.readFileSync(lock, 'utf8')); } catch {}
  const age = Date.now() - (Number(record?.created_ms) || stat.mtimeMs);
  const pid = Number(record?.pid);
  if (record?.pid && !processIsAlive(pid)) return true;
  if (age < LOCK_STALE_MS) return false;
  if (!processIsAlive(pid)) return true;
  return Boolean(record?.process_start && processStart(pid) && record.process_start !== processStart(pid));
}

function withLock(file, fn) {
  const lock = `${file}.lock`;
  ensureDirectory(path.dirname(file));
  let fd;
  for (let attempt = 0; attempt < LOCK_ATTEMPTS; attempt += 1) {
    try {
      fd = fs.openSync(lock, 'wx', 0o600);
      fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, process_start: processStart(process.pid), created_ms: Date.now(), hostname: os.hostname() }));
      fs.fsyncSync(fd);
      break;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      if (staleLock(lock)) {
        try { fs.unlinkSync(lock); } catch (unlinkError) { if (unlinkError.code !== 'ENOENT') throw unlinkError; }
        continue;
      }
      if (attempt === LOCK_ATTEMPTS - 1) throw new Error(`Metadata store is busy: ${path.basename(file)}`);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, LOCK_WAIT_MS);
    }
  }
  if (fd == null) throw new Error(`Could not acquire metadata lock: ${path.basename(file)}`);
  try { return fn(); } finally { try { fs.closeSync(fd); fs.unlinkSync(lock); } catch {} }
}

function openRegular(file) {
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
  const fd = fs.openSync(file, flags);
  const stat = fs.fstatSync(fd);
  if (!stat.isFile()) throw new Error('metadata file is not a regular file');
  if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) throw new Error('metadata file ownership mismatch');
  return { fd, stat };
}

function readJson(file, maxBytes, fallback = []) {
  let opened;
  try {
    opened = openRegular(file);
    if (opened.stat.size > maxBytes) throw new Error(`metadata file exceeds ${maxBytes} bytes`);
    return JSON.parse(fs.readFileSync(opened.fd, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return fallback;
    throw error;
  } finally {
    if (opened) try { fs.closeSync(opened.fd); } catch {}
  }
}

function atomicWrite(file, encoded) {
  ensureDirectory(path.dirname(file));
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  let fd;
  try {
    fd = fs.openSync(tmp, 'wx', 0o600);
    fs.writeFileSync(fd, encoded);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmp, file);
    const dirfd = fs.openSync(path.dirname(file), fs.constants.O_RDONLY);
    try { fs.fsyncSync(dirfd); } finally { fs.closeSync(dirfd); }
  } finally {
    if (fd != null) try { fs.closeSync(fd); } catch {}
    try { fs.unlinkSync(tmp); } catch {}
  }
}

function writeJson(file, value, maxBytes) {
  const encoded = JSON.stringify(value, null, 2);
  if (Buffer.byteLength(encoded) > maxBytes) throw new Error(`metadata exceeds ${maxBytes} bytes`);
  return withLock(file, () => atomicWrite(file, encoded));
}

function updateJson(file, maxBytes, fallback, updater) {
  return withLock(file, () => {
    let current;
    try { current = readJson(file, maxBytes, fallback); } catch (error) { throw new Error(`Metadata store is unreadable: ${error.message}`); }
    const next = updater(current);
    const encoded = JSON.stringify(next, null, 2);
    if (Buffer.byteLength(encoded) > maxBytes) throw new Error(`metadata exceeds ${maxBytes} bytes`);
    atomicWrite(file, encoded);
    return next;
  });
}

module.exports = { DEFAULT_ROOT, LOCK_STALE_MS, storageRoot, ensureDirectory, readJson, writeJson, updateJson, withLock };
