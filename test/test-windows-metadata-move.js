'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const store = require('../lib/persistent-store');
const move = require('../lib/windows-metadata-move');

test('Windows native helper protects and verifies owner-only metadata ACLs', { skip: process.platform !== 'win32' }, () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-move-acl-'));
  const file = path.join(root, 'journal.json');
  try {
    fs.writeFileSync(file, '{}');
    move.protectWindowsPrivatePath(root);
    move.protectWindowsPrivatePath(file);
    assert.doesNotThrow(() => move.assertWindowsPrivateFile(root));
    assert.doesNotThrow(() => move.assertWindowsPrivateFile(file));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('Windows private creation establishes ACLs before writing and rejects unsafe existing directories', { skip: process.platform !== 'win32' }, () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-private-create-'));
  const created = path.join(parent, 'private');
  const file = path.join(created, 'instruction.txt');
  try {
    assert.throws(() => move.ensureWindowsPrivateDirectory(parent), error =>
      error.code === 'WINDOWS_METADATA_ACL_UNCONFIRMED');
    move.ensureWindowsPrivateDirectory(created);
    move.writeWindowsPrivateFile(file, 'secret instruction');
    assert.doesNotThrow(() => move.assertWindowsPrivateFile(created));
    assert.doesNotThrow(() => move.assertWindowsPrivateFile(file));
    assert.equal(fs.readFileSync(file, 'utf8'), 'secret instruction');
  } finally { fs.rmSync(parent, { recursive: true, force: true }); }
});

test('Windows private creation rejects hardlink substitution and reparse ancestors', { skip: process.platform !== 'win32' }, () => {
  const container = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-private-race-'));
  const parent = path.join(container, 'private');
  const target = path.join(parent, 'target.txt');
  const alias = path.join(parent, 'alias.txt');
  const junction = path.join(parent, 'junction');
  try {
    move.ensureWindowsPrivateDirectory(parent);
    move.writeWindowsPrivateFile(target, 'private');
    fs.linkSync(target, alias);
    assert.throws(() => move.writeWindowsPrivateFile(alias, 'replacement'),
      error => error.code === 'WINDOWS_METADATA_ACL_UNCONFIRMED');
    try {
      fs.symlinkSync(parent, junction, 'junction');
    } catch (error) {
      if (['EPERM', 'EACCES', 'UNKNOWN'].includes(error.code)) return;
      throw error;
    }
    assert.throws(() => move.writeWindowsPrivateFile(path.join(junction, 'child.txt'), 'secret'),
      error => error.code === 'WINDOWS_METADATA_ACL_UNCONFIRMED');
  } finally { fs.rmSync(container, { recursive: true, force: true }); }
});

test('Windows journal storage and existing journal destinations require private ACLs', { skip: process.platform !== 'win32' }, () => {
  const container = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-journal-private-'));
  const storage = path.join(container, 'storage');
  const file = path.join(storage, 'journal.json');
  const previous = process.env.EASY_MCP_AGENT_STORAGE_DIR;
  try {
    process.env.EASY_MCP_AGENT_STORAGE_DIR = storage;
    store.writeJson(file, { phase: 'prepared' }, 4096);
    assert.doesNotThrow(() => move.assertWindowsPrivateFile(storage));
    assert.doesNotThrow(() => move.assertWindowsPrivateFile(file));
    const unsafe = path.join(storage, 'unsafe.json');
    fs.writeFileSync(unsafe, '{}');
    assert.throws(() => move.replaceWindowsMetadata(file, unsafe), error =>
      error.code === 'WINDOWS_METADATA_PUBLICATION_UNCONFIRMED');
  } finally {
    if (previous === undefined) delete process.env.EASY_MCP_AGENT_STORAGE_DIR;
    else process.env.EASY_MCP_AGENT_STORAGE_DIR = previous;
    fs.rmSync(container, { recursive: true, force: true });
  }
});

test('Windows metadata publication creates and replaces literal Unicode paths, and survives fresh process reads', { skip: process.platform !== 'win32' }, () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "easy-mcp-move-'ș-"));
  const file = path.join(root, "agent's journal.json");
  try {
    store.writeJson(file, { phase: 'prepared' }, 4096);
    assert.deepEqual(store.updateJson(file, 4096, null, old => {
      assert.equal(old.phase, 'prepared');
      return { phase: 'enter_attempted' };
    }), { phase: 'enter_attempted' });
    const child = spawnSync(process.execPath, ['-e',
      'const s=require(process.argv[1]); process.stdout.write(JSON.stringify(s.readJson(process.argv[2],4096,null)));',
      require.resolve('../lib/persistent-store'), file
    ], { encoding: 'utf8', timeout: 5000 });
    assert.equal(child.status, 0, child.stderr);
    assert.deepEqual(JSON.parse(child.stdout), { phase: 'enter_attempted' });
    assert.deepEqual(fs.readdirSync(root), [path.basename(file)]);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('Windows native move refusal does not fall back or overwrite an existing journal', { skip: process.platform !== 'win32' }, () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-move-refusal-'));
  const file = path.join(root, 'journal.json');
  try {
    fs.writeFileSync(file, '{"phase":"prepared"}');
    const before = fs.readFileSync(file);
    assert.throws(() => move.replaceWindowsMetadata(path.join(root, 'missing.tmp'), file),
      error => error.code === 'WINDOWS_METADATA_PUBLICATION_UNCONFIRMED');
    assert.deepEqual(fs.readFileSync(file), before);
    assert.throws(() => move.replaceWindowsMetadata(file, path.join(root, 'nested', 'journal.json')),
      /same-directory/);
    assert.deepEqual(fs.readFileSync(file), before);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('temporary-file flush failure propagates before publication', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-move-flush-'));
  const file = path.join(root, 'journal.json');
  const original = fs.fsyncSync;
  let calls = 0;
  try {
    fs.writeFileSync(file, '{"phase":"prepared"}');
    const before = fs.readFileSync(file);
    fs.fsyncSync = fd => {
      if (++calls === 2) throw new Error('injected temporary-file flush failure');
      return original(fd);
    };
    assert.throws(() => store.writeJson(file, { phase: 'enter_attempted' }, 4096),
      /injected temporary-file flush failure/);
    assert.equal(calls, 2);
    assert.deepEqual(fs.readFileSync(file), before);
    assert.deepEqual(fs.readdirSync(root), [path.basename(file)]);
  } finally {
    fs.fsyncSync = original;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('native helper failures never fall back to rename or report publication', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-move-failure-'));
  const source = path.join(root, 'journal.tmp');
  const destination = path.join(root, 'journal.json');
  const cases = [
    { result: { status: 1, signal: null }, label: 'native failure' },
    { result: { status: null, signal: 'SIGTERM' }, label: 'termination' },
    { error: Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' }), result: { status: null, signal: 'SIGTERM' }, label: 'timeout' },
    { result: { status: null, signal: null }, label: 'completed without confirmation' }
  ];
  try {
    fs.writeFileSync(source, 'new');
    fs.writeFileSync(destination, 'old');
    for (const testCase of cases) {
      assert.throws(() => move.replaceWindowsMetadata(source, destination, {
        env: { SystemRoot: process.env.SystemRoot },
        platform: 'win32',
        spawnSync: () => ({ error: testCase.error, ...testCase.result })
      }), error => error.code === 'WINDOWS_METADATA_PUBLICATION_UNCONFIRMED', testCase.label);
      assert.equal(fs.readFileSync(destination, 'utf8'), 'old');
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('native helper provenance is checked before any child process starts', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-move-provenance-'));
  const source = path.join(root, 'journal.tmp');
  const destination = path.join(root, 'journal.json');
  try {
    fs.writeFileSync(source, 'new');
    assert.throws(() => move.replaceWindowsMetadata(source, destination, {
      helperSha256: '0'.repeat(64),
      spawnSync: () => { throw new Error('child must not start'); }
    }), /provenance mismatch/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
