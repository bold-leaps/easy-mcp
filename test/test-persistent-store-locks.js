'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('node:child_process');
const { withLock, writeJson, readJson, staleLock } = require('../lib/persistent-store');

function tempRoot() { return fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-locks-')); }
function runChild(file, value) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', `const {writeJson}=require(${JSON.stringify(path.join(__dirname, '..', 'lib', 'persistent-store.js'))}); writeJson(${JSON.stringify(file)}, ${JSON.stringify(value)}, 10000);`], { stdio: 'ignore' });
    child.once('error', reject);
    child.once('exit', (code, signal) => resolve({ code, signal }));
  });
}

test('stale lock recovery refuses the pathname TOCTOU interleaving', () => {
  const root = tempRoot(); const file = path.join(root, 'state.json'); const lock = `${file}.lock`;
  try {
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(lock, JSON.stringify({ pid: 99999999, process_start: 'dead', created_ms: 1 }), { mode: 0o600 });
    assert.equal(staleLock(lock), true);
    // Reproducer for the rejected algorithm: A observes the old inode, B
    // replaces the pathname, then A renames/unlinks by pathname. Automatic
    // reclamation cannot prove which inode it is removing, so it must refuse.
    const replacement = `${lock}.replacement`;
    fs.renameSync(lock, replacement);
    fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, process_start: 'current', created_ms: Date.now() }), { mode: 0o600 });
    assert.throws(() => withLock(file, () => {}), /busy|stale|offline recovery/);
    assert.equal(fs.existsSync(lock), true);
    assert.equal(fs.existsSync(replacement), true);
    // Explicit offline recovery is an operator action after inspecting both
    // paths, not a server-side unlink or retry.
    fs.unlinkSync(replacement);
    fs.unlinkSync(lock);
    writeJson(file, { recovered: true }, 10000);
    assert.deepEqual(readJson(file, 10000, null), { recovered: true });
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('lock released immediately after EEXIST is ordinary contention, not stale recovery', () => {
  const root = tempRoot(); const file = path.join(root, 'state.json'); const lock = file + '.lock';
  const originalOpen = fs.openSync;
  let released = false;
  try {
    fs.writeFileSync(lock, JSON.stringify({ token: 'other-owner', pid: process.pid, created_ms: Date.now() }), { mode: 0o600 });
    fs.openSync = function (target, flags, ...args) {
      try { return originalOpen.call(this, target, flags, ...args); }
      catch (error) {
        if (target === lock && flags === 'wx' && error.code === 'EEXIST' && !released) {
          fs.unlinkSync(lock); released = true;
        }
        throw error;
      }
    };
    assert.equal(withLock(file, () => 'acquired'), 'acquired');
    assert.equal(released, true);
    assert.equal(fs.existsSync(lock), false);
    assert.equal(staleLock(lock), false);
  } finally { fs.openSync = originalOpen; fs.rmSync(root, { recursive: true, force: true }); }
});

test('a replaced stale candidate does not classify the new lock as abandoned', () => {
  const root = tempRoot(); const lock = path.join(root, 'state.json.lock');
  const previous = lock + '.previous';
  const originalRead = fs.readSync;
  let replaced = false;
  try {
    fs.writeFileSync(lock, JSON.stringify({ token: 'dead-owner', pid: 99999999, created_ms: 1 }), { mode: 0o600 });
    const old = fs.lstatSync(lock);
    fs.readSync = function (fd, ...args) {
      const current = fs.fstatSync(fd);
      if (!replaced && current.dev === old.dev && current.ino === old.ino) {
        fs.renameSync(lock, previous);
        fs.writeFileSync(lock, JSON.stringify({ token: 'new-owner', pid: process.pid, created_ms: Date.now() }), { mode: 0o600 });
        replaced = true;
      }
      return originalRead.call(this, fd, ...args);
    };
    assert.equal(staleLock(lock), false);
    assert.equal(replaced, true);
    assert.equal(JSON.parse(fs.readFileSync(lock)).token, 'new-owner');
    assert.equal(fs.existsSync(previous), true);
  } finally { fs.readSync = originalRead; fs.rmSync(root, { recursive: true, force: true }); }
});

test('bounded metadata reads reject growth beyond the declared limit', () => {
  const root = tempRoot(); const file = path.join(root, 'state.json');
  try {
    fs.writeFileSync(file, JSON.stringify({ value: '0123456789' }));
    assert.throws(() => readJson(file, 4, null), /exceeds 4 bytes/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('release refuses to unlink a replacement lock inode', () => {
  const root = tempRoot(); const file = path.join(root, 'state.json'); const lock = `${file}.lock`; const replacement = `${lock}.replacement`;
  try {
    assert.throws(() => withLock(file, () => {
      fs.renameSync(lock, replacement);
      fs.writeFileSync(lock, JSON.stringify({ token: 'replacement', pid: process.pid, created_ms: Date.now() }), { mode: 0o600 });
    }), /ownership changed|offline recovery/);
    assert.equal(fs.existsSync(lock), true);
    assert.equal(fs.existsSync(replacement), true);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('lock initialization failure refuses to unlink a replacement inode', () => {
  const root = tempRoot(); const file = path.join(root, 'state.json');
  const lock = `${file}.lock`; const replacement = `${lock}.replacement`;
  const originalWrite = fs.writeFileSync;
  let replaced = false;
  try {
    fs.writeFileSync = function (target, ...args) {
      if (typeof target === 'number' && !replaced) {
        fs.renameSync(lock, replacement);
        fs.writeFileSync(lock, JSON.stringify({ token: 'replacement' }), {
          mode: 0o600
        });
        replaced = true;
        throw new Error('injected lock initialization failure');
      }
      return originalWrite.call(this, target, ...args);
    };
    assert.throws(() => withLock(file, () => {}), /initialization failure/);
    assert.equal(fs.existsSync(lock), true);
    assert.equal(fs.existsSync(replacement), true);
  } finally {
    fs.writeFileSync = originalWrite;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('oversized stale-lock contents are bounded and fail closed', () => {
  const root = tempRoot(); const file = path.join(root, 'state.json'); const lock = `${file}.lock`;
  try {
    fs.writeFileSync(lock, 'x'.repeat(10000), { mode: 0o600 });
    assert.equal(staleLock(lock), false);
    assert.throws(() => withLock(file, () => {}), /busy/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('concurrent creation of nested metadata directories revalidates mkdir races', async () => {
  const root = tempRoot(); const directory = path.join(root, 'nested', 'metadata');
  try {
    const files = Array.from({ length: 6 }, (_, index) => path.join(directory, `state-${index}.json`));
    const results = await Promise.all(files.map((file, index) => runChild(file, { writer: index })));
    assert.ok(results.every(result => result.code === 0));
    assert.ok(files.every(file => Number.isInteger(JSON.parse(fs.readFileSync(file, 'utf8')).writer)));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('symlink lock and symlink ancestor fail closed', () => {
  const root = tempRoot(); const file = path.join(root, 'state.json'); const lock = `${file}.lock`; const target = path.join(root, 'target');
  try {
    fs.writeFileSync(target, 'not a lock');
    fs.symlinkSync(target, lock);
    assert.throws(() => withLock(file, () => {}), /busy|Could not acquire/);
    const outside = path.join(root, 'outside'); fs.mkdirSync(outside);
    const link = path.join(root, 'link'); fs.symlinkSync(outside, link);
    assert.throws(() => writeJson(path.join(link, 'state.json'), { unsafe: true }, 10000), /Unsafe metadata directory/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
