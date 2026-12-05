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

function assertAncestorDirectories(dir) {
  let current = path.resolve(dir);
  while (true) {
    const stat = fs.lstatSync(current);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error(`Unsafe metadata ancestor: ${current}`);
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
}

function under(root, target) {
  const relative = path.relative(root, target);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

function assertTrustedDirectory(dir, requireOwnership) {
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error(`Unsafe metadata directory: ${dir}`);
  if (requireOwnership && typeof process.getuid === 'function' && stat.uid !== process.getuid()) throw new Error(`Metadata directory is not owned by the server user: ${dir}`);
}

function ensureDirectory(dir) {
  const absolute = path.resolve(dir);
  const trustedRoot = storageRoot();
  const parsed = path.parse(absolute);
  let current = parsed.root;
  for (const part of absolute.slice(parsed.root.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    try {
      assertTrustedDirectory(current, under(trustedRoot, current));
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      if (process.platform === 'win32' && (current === trustedRoot || under(trustedRoot, current))) {
        require('./windows-metadata-move').ensureWindowsPrivateDirectory(current);
      } else {
        try { fs.mkdirSync(current, { mode: 0o700 }); } catch (mkdirError) {
          if (mkdirError.code !== 'EEXIST') throw mkdirError;
        }
      }
      assertTrustedDirectory(current, under(trustedRoot, current));
    }
    if (process.platform === 'win32' && (current === trustedRoot || under(trustedRoot, current))) {
      require('./windows-metadata-move').ensureWindowsPrivateDirectory(current);
    }
  }
  fs.chmodSync(absolute, 0o700);
  assertTrustedDirectory(absolute, under(trustedRoot, absolute));
  if (process.platform === 'win32' && (absolute === trustedRoot || under(trustedRoot, absolute))) {
    require('./windows-metadata-move').ensureWindowsPrivateDirectory(absolute);
  }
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
  try {
    stat = fs.lstatSync(lock);
    if (!stat.isFile() || stat.isSymbolicLink()) return false;
  } catch {
    // A prior owner may release between EEXIST and this observation.
    // Absence is ordinary contention, not evidence of an abandoned lock.
    return false;
  }
  let record = null;
  try { record = JSON.parse(readRegularBounded(lock, 4096)); } catch {}
  const age = Date.now() - (Number(record?.created_ms) || stat.mtimeMs);
  const pid = Number(record?.pid);
  const alive = processIsAlive(pid);
  const start = alive && age >= LOCK_STALE_MS && record?.process_start ? processStart(pid) : null;
  const stale = Boolean((record?.pid && !alive) ||
    (age >= LOCK_STALE_MS && (!alive || (start && record.process_start !== start))));
  if (!stale) return false;
  // This is a diagnosis only, never permission to unlink a lock. If the
  // pathname changed during observation, retry exclusive creation normally.
  try {
    const current = fs.lstatSync(lock);
    return current.isFile() && !current.isSymbolicLink() &&
      current.dev === stat.dev && current.ino === stat.ino;
  } catch { return false; }
}

function unlinkLockIfOwned(lock, fd) {
  let owned = false;
  try {
    const current = fs.lstatSync(lock);
    const held = fs.fstatSync(fd);
    owned = current.isFile() && !current.isSymbolicLink() &&
      current.dev === held.dev && current.ino === held.ino;
  } catch {}
  if (owned) {
    try { fs.unlinkSync(lock); } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
}

function withLock(file, fn) {
  const lock = `${file}.lock`;
  ensureDirectory(path.dirname(file));
  let fd;
  let lockRecord;
  for (let attempt = 0; attempt < LOCK_ATTEMPTS; attempt += 1) {
    try {
      fd = fs.openSync(lock, 'wx', 0o600);
      try {
        lockRecord = { token: crypto.randomBytes(16).toString('hex'), pid: process.pid, process_start: processStart(process.pid), created_ms: Date.now(), hostname: os.hostname() };
        if (process.platform === 'win32') require('./windows-metadata-move').protectWindowsPrivatePath(lock);
        fs.writeFileSync(fd, JSON.stringify(lockRecord));
        fs.fsyncSync(fd);
      } catch (error) {
        unlinkLockIfOwned(lock, fd);
        try { fs.closeSync(fd); } catch {}
        fd = null;
        throw error;
      }
      break;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      if (staleLock(lock)) throw new Error(`Metadata store lock is stale; offline recovery required: ${path.basename(file)}`);
      if (attempt === LOCK_ATTEMPTS - 1) throw new Error(`Metadata store is busy: ${path.basename(file)}`);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, LOCK_WAIT_MS);
    }
  }
  if (fd == null) throw new Error(`Could not acquire metadata lock: ${path.basename(file)}`);
  try { return fn(); } finally {
    let owned = false;
    try {
      const current = JSON.parse(readRegularBounded(lock, 4096));
      const currentStat = fs.lstatSync(lock);
      const heldStat = fs.fstatSync(fd);
      owned = current?.token === lockRecord.token && currentStat.dev === heldStat.dev && currentStat.ino === heldStat.ino;
    } catch {}
    try { fs.closeSync(fd); } catch {}
    if (owned) {
      try { fs.unlinkSync(lock); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    } else if (fs.existsSync(lock)) {
      throw new Error(`Metadata lock ownership changed; offline recovery required: ${path.basename(file)}`);
    }
  }
}

function openRegular(file) {
  assertAncestorDirectories(path.dirname(path.resolve(file)));
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
  const fd = fs.openSync(file, flags);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) throw new Error('metadata file is not a regular file');
    if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) throw new Error('metadata file ownership mismatch');
    return { fd, stat };
  } catch (error) {
    try { fs.closeSync(fd); } catch {}
    throw error;
  }
}

function readBounded(fd, maxBytes) {
  const buffer = Buffer.alloc(maxBytes + 1);
  let offset = 0;
  while (offset < buffer.length) {
    const count = fs.readSync(fd, buffer, offset, buffer.length - offset, offset);
    if (count === 0) break;
    offset += count;
  }
  if (offset > maxBytes) throw new Error(`metadata file exceeds ${maxBytes} bytes`);
  return buffer.subarray(0, offset).toString('utf8');
}

function readRegularBounded(file, maxBytes) {
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
  const fd = fs.openSync(file, flags);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > maxBytes) throw new Error('bounded metadata read refused');
    return readBounded(fd, maxBytes);
  } finally { try { fs.closeSync(fd); } catch {} }
}

function readJson(file, maxBytes, fallback = []) {
  let opened;
  try {
    opened = openRegular(file);
    if (opened.stat.size > maxBytes) throw new Error(`metadata file exceeds ${maxBytes} bytes`);
    return JSON.parse(readBounded(opened.fd, maxBytes));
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
    if (process.platform === 'win32') {
      require('./windows-metadata-move').writeWindowsPrivateFile(tmp, encoded);
      fd = fs.openSync(tmp, fs.constants.O_RDWR);
    } else {
      fd = fs.openSync(tmp, 'wx', 0o600);
      fs.writeFileSync(fd, encoded);
    }
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    if (process.platform === 'win32') {
      require('./windows-metadata-move').replaceWindowsMetadata(tmp, file);
    } else {
      fs.renameSync(tmp, file);
      const dirfd = fs.openSync(path.dirname(file), fs.constants.O_RDONLY);
      try { fs.fsyncSync(dirfd); } finally { fs.closeSync(dirfd); }
    }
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

module.exports = { DEFAULT_ROOT, LOCK_STALE_MS, storageRoot, ensureDirectory, readJson, writeJson, updateJson, withLock, staleLock };
