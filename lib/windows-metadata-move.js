'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const HELPER_PATH = path.resolve(__dirname, '..', 'native', 'windows-metadata-move.exe');
const HELPER_SHA256 = '1b3f350a3881b3a67c46bb73f374e252c580db6e302b168884af3cc4d2fd8775';
const HELPER_TIMEOUT_MS = 15000;
const MAX_HELPER_OUTPUT = 64 * 1024;

function resolveHelper(dependencies) {
  const helperPath = dependencies.helperPath || HELPER_PATH;
  const expectedHash = dependencies.helperSha256 || HELPER_SHA256;
  let stat;
  try {
    stat = fs.lstatSync(helperPath);
  } catch (error) {
    throw new Error(`Windows metadata helper is unavailable: ${error.code || 'stat_failed'}`);
  }
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw new Error('Windows metadata helper is not a regular trusted file');
  }
  const actualHash = crypto.createHash('sha256')
    .update(fs.readFileSync(helperPath))
    .digest('hex');
  if (actualHash !== expectedHash) {
    throw new Error('Windows metadata helper provenance mismatch');
  }
  return helperPath;
}

function runHelper(args, dependencies, failureCode, input) {
  const executable = resolveHelper(dependencies);
  const run = dependencies.spawnSync || spawnSync;
  let result;
  try {
    result = run(executable, args, {
      windowsHide: true,
      shell: false,
      timeout: HELPER_TIMEOUT_MS,
      maxBuffer: MAX_HELPER_OUTPUT,
      encoding: 'utf8',
      env: { SystemRoot: process.env.SystemRoot || '' },
      ...(input === undefined ? {} : { input })
    });
  } catch (error) {
    result = { error };
  }
  if (result.error || result.status !== 0 || result.signal) {
    const reason = result.error?.code || (result.signal ? 'terminated' : 'native_failure');
    const error = new Error(`Windows native metadata helper not confirmed (${reason})`);
    error.code = failureCode;
    throw error;
  }
}

function replaceWindowsMetadata(source, destination, dependencies = {}) {
  const from = path.resolve(source);
  const to = path.resolve(destination);
  const platform = dependencies.platform || process.platform;
  if (platform !== 'win32' || from === to ||
      path.dirname(from) !== path.dirname(to)) {
    throw new Error('Windows metadata publication requires distinct same-directory paths');
  }
  try {
    const sourceStat = fs.lstatSync(from);
    if (!sourceStat.isFile() || sourceStat.isSymbolicLink()) throw new Error('source is not a regular file');
  } catch (error) {
    if (error.code === 'ENOENT') {
      const failure = new Error('Windows metadata source is unavailable');
      failure.code = 'WINDOWS_METADATA_PUBLICATION_UNCONFIRMED';
      throw failure;
    }
    const failure = new Error(`Windows metadata path is unsafe: ${error.message}`);
    failure.code = 'WINDOWS_METADATA_PUBLICATION_UNCONFIRMED';
    throw failure;
  }
  try {
    const destinationStat = fs.lstatSync(to);
    if (!destinationStat.isFile() || destinationStat.isSymbolicLink()) throw new Error('destination is not a regular file');
  } catch (error) {
    if (error.code !== 'ENOENT') {
      const failure = new Error(`Windows metadata path is unsafe: ${error.message}`);
      failure.code = 'WINDOWS_METADATA_PUBLICATION_UNCONFIRMED';
      throw failure;
    }
  }
  runHelper([
    path.toNamespacedPath(from),
    path.toNamespacedPath(to)
  ], dependencies, 'WINDOWS_METADATA_PUBLICATION_UNCONFIRMED');
}

function assertWindowsPrivateFile(file, dependencies = {}) {
  if ((dependencies.platform || process.platform) !== 'win32') return;
  const target = path.resolve(file);
  runHelper([
    '--check-private',
    path.toNamespacedPath(target)
  ], dependencies, 'WINDOWS_METADATA_ACL_UNCONFIRMED');
}

function protectWindowsPrivatePath(target, dependencies = {}) {
  if ((dependencies.platform || process.platform) !== 'win32') return;
  runHelper([
    '--protect-private',
    path.toNamespacedPath(path.resolve(target))
  ], dependencies, 'WINDOWS_METADATA_ACL_UNCONFIRMED');
}

function ensureWindowsPrivateDirectory(target, dependencies = {}) {
  if ((dependencies.platform || process.platform) !== 'win32') return;
  runHelper([
    '--create-private-dir',
    path.toNamespacedPath(path.resolve(target))
  ], dependencies, 'WINDOWS_METADATA_ACL_UNCONFIRMED');
}

function writeWindowsPrivateFile(target, contents, dependencies = {}) {
  if ((dependencies.platform || process.platform) !== 'win32') {
    fs.writeFileSync(target, contents, { encoding: 'utf8', mode: 0o600 });
    return;
  }
  runHelper([
    '--write-private',
    path.toNamespacedPath(path.resolve(target))
  ], dependencies, 'WINDOWS_METADATA_ACL_UNCONFIRMED', contents);
}

module.exports = {
  HELPER_PATH,
  HELPER_SHA256,
  assertWindowsPrivateFile,
  ensureWindowsPrivateDirectory,
  protectWindowsPrivatePath,
  writeWindowsPrivateFile,
  replaceWindowsMetadata
};
