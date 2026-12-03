'use strict';

// Narrow, audited local-commit implementation. This module deliberately does
// not expose arbitrary Git arguments: callers select a repository and exact
// paths, then the operation is constructed from a temporary index and an
// old-value-checked ref update.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');
const { storageRoot, ensureDirectory, readJson, updateJson } = require('./persistent-store');

const MAX_PATHS = 100;
const MAX_CONTENT_BYTES = 64 * 1024 * 1024;
const MAX_MESSAGE_BYTES = 16 * 1024;
const MAX_OUTPUT = 2 * 1024 * 1024;
const PREVIEW_TTL_MS = 5 * 60 * 1000;
const MAX_RECORDS = 200;
const MAX_STORE_BYTES = 2 * 1024 * 1024;
const MAX_ARTIFACT_COUNT = 200;
const MAX_ARTIFACT_BYTES = 128 * 1024 * 1024;
const locks = new Map();
let recoveryInterleaveInjected = false;

function now() { return new Date().toISOString(); }
function sha256(value) { return crypto.createHash('sha256').update(value).digest('hex'); }
function bytes(value) { return Buffer.byteLength(String(value), 'utf8'); }
function bounded(value, max = 4000) { return String(value || '').slice(0, max); }
function storageDir() { return path.join(storageRoot(), 'git-commit'); }
function recordsFile() { return path.join(storageDir(), 'records.json'); }
function artifactRoot() { return path.join(storageDir(), 'approved'); }
function artifactDir(previewId) { return path.join(artifactRoot(), previewId); }
function artifactId(value) { return typeof value === 'string' && /^[a-z]+-[0-9a-f]{24}$/.test(value) ? value : null; }

function safeArtifactDirectory(previewId) {
  const idValue = artifactId(previewId);
  if (!idValue) return null;
  const root = artifactRoot();
  const target = artifactDir(idValue);
  try {
    const rootStat = fs.lstatSync(root);
    const targetStat = fs.lstatSync(target);
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink() || !targetStat.isDirectory() || targetStat.isSymbolicLink()) return null;
    if (canonicalPath(root) !== canonicalPath(path.dirname(target))) return null;
    if (canonicalPath(target) !== target) return null;
    return target;
  } catch { return null; }
}

function canonicalPath(value) {
  try { return fs.realpathSync(value); } catch { return path.resolve(value); }
}

function removeOwnedArtifact(previewId) {
  const target = safeArtifactDirectory(previewId);
  if (!target) return false;
  fs.rmSync(target, { recursive: true, force: true });
  return true;
}

function cleanupArtifacts(records) {
  const referenced = new Set((Array.isArray(records) ? records : [])
    .filter(item => item?.kind === 'preview' && artifactId(item.artifact_id))
    .map(item => item.artifact_id));
  let entries;
  try {
    const rootStat = fs.lstatSync(artifactRoot());
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink() || (typeof process.getuid === 'function' && rootStat.uid !== process.getuid())) return;
    entries = fs.readdirSync(artifactRoot(), { withFileTypes: true });
  } catch { return; }
  for (const entry of entries) {
    const name = entry.name;
    const previewId = name.endsWith('.staging') ? name.slice(0, -8) : name;
    if (!artifactId(previewId) || referenced.has(previewId)) continue;
    if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
    removeOwnedArtifact(previewId);
    if (name.endsWith('.staging')) {
      const staging = path.join(artifactRoot(), name);
      try {
        const stat = fs.lstatSync(staging);
        if (stat.isDirectory() && !stat.isSymbolicLink() && canonicalPath(path.dirname(staging)) === canonicalPath(artifactRoot())) fs.rmSync(staging, { recursive: true, force: true });
      } catch {}
    }
  }
}

function writeApprovedArtifacts(previewId, selected) {
  const directory = artifactDir(previewId);
  const staging = `${directory}.staging`;
  ensureDirectory(artifactRoot());
  try {
    const existing = fs.lstatSync(directory);
    if (existing.isSymbolicLink() || !existing.isDirectory()) throw new Error('preview_artifact_directory_unsafe');
    throw new Error('preview_artifact_directory_exists');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  try {
    const existing = fs.lstatSync(staging);
    if (existing.isSymbolicLink() || !existing.isDirectory()) throw new Error('preview_artifact_staging_unsafe');
    throw new Error('preview_artifact_staging_exists');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  fs.mkdirSync(staging, { mode: 0o700 });
  let stagingCreated = true;
  const manifest = [];
  try {
    for (const [index, item] of selected.entries()) {
    const name = `${String(index).padStart(3, '0')}.data`;
      const target = path.join(staging, name);
    if (item.exists) {
      const fd = fs.openSync(target, 'wx', 0o600);
      try {
        fs.writeFileSync(fd, item.content);
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
    }
    manifest.push({
      path: item.path,
      name,
      exists: item.exists,
      bytes: item.bytes,
      mode: item.mode,
      digest: item.exists ? sha256(item.content) : null
    });
    }
    const manifestPath = path.join(staging, 'manifest.json');
    fs.writeFileSync(manifestPath, JSON.stringify({ version: 1, files: manifest }), { mode: 0o600, flag: 'wx' });
    fsyncFile(manifestPath);
    fsyncDirectory(staging);
    fs.renameSync(staging, directory);
    stagingCreated = false;
    fsyncDirectory(artifactRoot());
    return { artifact_id: previewId, bytes: selected.reduce((total, item) => total + item.bytes, 0) };
  } catch (error) {
    if (stagingCreated) {
      try {
        const stat = fs.lstatSync(staging);
        if (stat.isDirectory() && !stat.isSymbolicLink()) fs.rmSync(staging, { recursive: true, force: true });
      } catch {}
    }
    throw error;
  }
}

function readApprovedArtifact(record, item) {
  if (!record.artifact_id || !item.exists) return item.exists ? null : Buffer.alloc(0);
  const name = path.basename(item.artifact_name || '');
  if (!name || name !== item.artifact_name) return null;
  if (record.artifact_id !== record.preview_id || !safeArtifactDirectory(record.artifact_id)) return null;
  const target = path.join(artifactDir(record.artifact_id), name);
  const stat = safeRegularFile(target);
  if (!stat || stat.size !== item.bytes) return null;
  const fd = fs.openSync(target, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    const content = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < content.length) {
      const count = fs.readSync(fd, content, offset, content.length - offset, offset);
      if (!count) return null;
      offset += count;
    }
    return sha256(content) === item.approved_digest ? content : null;
  } finally {
    fs.closeSync(fd);
  }
}
function writeRecord(kind, id, record) {
  ensureDirectory(storageDir());
  const next = updateJson(recordsFile(), MAX_STORE_BYTES, [], current => {
    const records = Array.isArray(current) ? current.filter(item => item && item.id !== id) : [];
    records.push({ ...record, kind, id });
    if (records.length <= MAX_RECORDS) return records;
    const removable = records.filter(item => item.state === 'committed' || item.state === 'refused' || item.state === 'no_changes' || (item.kind === 'preview' && previewRetirable(item, records)));
    const removeCount = records.length - MAX_RECORDS;
    const removeIds = new Set(removable.slice(0, removeCount).map(item => item.id));
    if (removeIds.size < removeCount) throw new Error('operation_record_capacity_exhausted_by_unresolved_operations');
    return records.filter(item => !removeIds.has(item.id));
  });
  cleanupArtifacts(next);
}

function previewRetirable(item, records) {
  const expires = Date.parse(item?.expires_at || '');
  if (item?.kind !== 'preview' || !Number.isFinite(expires) || expires > Date.now()) return false;
  return !records.some(candidate => candidate?.kind === 'operation' && candidate.preview_id === item.preview_id);
}

function writePreviewRecord(record, selected) {
  ensureDirectory(storageDir());
  ensureDirectory(artifactRoot());
  try {
    const next = updateJson(recordsFile(), MAX_STORE_BYTES, [], current => {
      const existing = Array.isArray(current) ? current.filter(item => item && item.id !== record.preview_id) : [];
      cleanupArtifacts(existing);
      const retained = existing.filter(item => !previewRetirable(item, existing));
      const artifactCount = retained.filter(item => item.kind === 'preview' && artifactId(item.artifact_id)).length;
      const artifactBytes = retained.filter(item => item.kind === 'preview').reduce((total, item) => total + (Number(item.artifact_bytes) || 0), 0);
      const newBytes = selected.reduce((total, item) => total + item.bytes, 0);
      if (artifactCount >= MAX_ARTIFACT_COUNT || artifactBytes + newBytes > MAX_ARTIFACT_BYTES) {
        const error = new Error('preview_artifact_capacity_exhausted');
        error.code = 'PREVIEW_ARTIFACT_CAPACITY';
        throw error;
      }
      const published = writeApprovedArtifacts(record.preview_id, selected);
      const publishedRecord = { ...record, artifact_id: published.artifact_id, artifact_bytes: published.bytes, kind: 'preview', id: record.preview_id };
      const records = [...retained, publishedRecord];
      if (records.length > MAX_RECORDS) throw new Error('operation_record_capacity_exhausted_by_unresolved_operations');
      return records;
    });
    cleanupArtifacts(next);
  } catch (error) {
    if (error.code === 'PREVIEW_ARTIFACT_CAPACITY') throw error;
    throw error;
  }
}
function readRecord(kind, id) {
  if (typeof id !== 'string' || !/^[a-z]+-[0-9a-f]{24}$/.test(id)) return null;
  try { return readJson(recordsFile(), MAX_STORE_BYTES, []).find(item => item?.kind === kind && item.id === id) || null; } catch { return null; }
}
function allRecords() { try { return readJson(recordsFile(), MAX_STORE_BYTES, []); } catch { return []; } }
function findOperation(previewId, principal) {
  const wanted = principalId(principal);
  return allRecords().find(item => item?.kind === 'operation' && item.preview_id === previewId && item.scope?.principal_id === wanted) || null;
}
async function reconcileOperation(operation, info) {
  const currentIndex = await ordinaryIndexPath(info);
  const evidence = operation.prepared_index_evidence || {};
  const artifact = typeof evidence.index_artifact === 'string' ? evidence.index_artifact : null;
  const first = await recoveryObservation(info, operation, currentIndex, artifact);
  const second = first.stable ? await recoveryObservation(info, operation, currentIndex, artifact) : first;
  const stable = first.stable && second.stable && JSON.stringify(first.value) === JSON.stringify(second.value);
  const observed = stable ? second.value : (second.value || first.value);
  const artifactMatches = !artifact || !observed.artifact?.present || Boolean(observed.artifact.regular && observed.artifact.digest === evidence.prepared_index_digest && observed.artifact.size === evidence.prepared_index_size && observed.artifact.format === evidence.prepared_index_format);
  const currentDigest = observed.current?.digest || null;
  const currentStat = observed.current;
  const currentMatchesPrepared = Boolean(observed.current?.regular && currentDigest === evidence.prepared_index_digest && currentStat.size === evidence.prepared_index_size && currentStat.format === evidence.prepared_index_format);
  const selected = Array.isArray(evidence.selected) ? evidence.selected : [];
  const observedWorktree = stable && selected.length ? await snapshot(info, selected.map(item => item.path)) : { selected: [] };
  const worktreeMatchesApproved = !observedWorktree.error && observedWorktree.selected.length === selected.length && selected.every(expected => {
    const actual = observedWorktree.selected.find(item => item.path === expected.path);
    return actual && actual.exists === expected.exists && actual.mode === expected.mode && actual.blob === (expected.exists ? expected.blob : null);
  });
  let state = 'unknown';
  let error_code = 'reconciliation_unresolved';
  if (!stable) {
    error_code = 'recovery_observation_unstable';
  } else if (operation.commit_hash && observed.ref === operation.commit_hash && artifactMatches && currentMatchesPrepared) {
    state = 'committed'; error_code = null;
  } else if (observed.ref === operation.previous_head && currentDigest === evidence.original_index_digest && currentStat?.size === evidence.original_index_size && artifactMatches && worktreeMatchesApproved) {
    state = 'not_applied'; error_code = 'ref_and_index_remain_at_original_state';
  }
  const updated = { ...operation, state, commit_hash: operation.commit_hash || null, error_code, observed_at: now(), reconciliation: { state, coherent_observation: stable, ref: observed.ref || null, original_index_digest: evidence.original_index_digest || null, current_index_digest: currentDigest, prepared_index_digest: evidence.prepared_index_digest || null, prepared_artifact_verified: artifactMatches, current_index_matches_prepared: currentMatchesPrepared, approved_worktree_verified: worktreeMatchesApproved, read_only: true } };
  writeRecord('operation', operation.operation_id, updated);
  return updated;
}
function id(prefix) { return `${prefix}-${crypto.randomBytes(12).toString('hex')}`; }

function gitEnv() {
  const env = {};
  for (const key of ['PATH', 'HOME', 'USER', 'USERNAME', 'TMPDIR', 'TEMP', 'TMP', 'LANG', 'LC_ALL', 'GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL']) {
    if (process.env[key]) env[key] = process.env[key];
  }
  env.GIT_CONFIG_NOSYSTEM = '1';
  env.GIT_CONFIG_GLOBAL = process.platform === 'win32' ? 'NUL' : '/dev/null';
  env.GIT_TERMINAL_PROMPT = '0';
  env.GIT_OPTIONAL_LOCKS = '0';
  env.GIT_PAGER = 'cat';
  env.GIT_EDITOR = 'true';
  return env;
}

function runGit(args, cwd, extraEnv = {}, timeout = 30000, preserveWhitespace = false) {
  return new Promise(resolve => {
    execFile('git', ['--no-pager', '--literal-pathspecs', ...args], { cwd, env: { ...gitEnv(), ...extraEnv }, shell: false, windowsHide: true, timeout, maxBuffer: MAX_OUTPUT }, (err, stdout, stderr) => {
      const raw = `${stdout || ''}${stderr || ''}`;
      const output = preserveWhitespace ? raw : raw.trim();
      resolve({ code: err ? (typeof err.code === 'number' ? err.code : -1) : 0, output: bounded(output, MAX_OUTPUT) });
    });
  });
}

function runGitInput(args, cwd, input, extraEnv = {}, timeout = 30000) {
  return new Promise(resolve => {
    const child = execFile('git', ['--no-pager', '--literal-pathspecs', ...args], { cwd, env: { ...gitEnv(), ...extraEnv }, shell: false, windowsHide: true, timeout, maxBuffer: MAX_OUTPUT }, (err, stdout, stderr) => {
      resolve({ code: err ? (typeof err.code === 'number' ? err.code : -1) : 0, output: bounded(`${stdout || ''}${stderr || ''}`).trim() });
    });
    child.stdin.end(input);
  });
}

function fail(reason, error = reason, extra = {}) { return { state: 'refused', error_code: reason, error: bounded(error), ...extra }; }
function principalId(principal) { return principal?.principal_id || 'local-supervisor'; }
function scopeFor(info, state, principal) { return { project_root: canonical(state.projectRoot), repository_root: info.root, repository_identity: info.identity, principal_id: principalId(principal) }; }
function scopeMatches(record, info, state, principal) {
  const scope = record?.scope || {};
  return scope.project_root === canonical(state.projectRoot) && scope.repository_root === info.root && scope.repository_identity === info.identity && scope.principal_id === principalId(principal);
}
function canonical(abs) { try { return fs.realpathSync(abs); } catch { return path.resolve(abs); } }
function inside(root, target) {
  const rel = path.relative(root, target);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}
function validRel(p) {
  if (typeof p !== 'string' || !p || /[\u0000-\u001f\u007f]/.test(p) || path.isAbsolute(p)) return false;
  const normalized = p.replace(/\\/g, '/');
  return normalized !== '.' && !normalized.startsWith('/') && !normalized.startsWith(':') && !/[?*\[]/.test(normalized) && !normalized.split('/').includes('..') && !normalized.split('/').includes('.git');
}
function messageError(message) {
  if (typeof message !== 'string' || !message.trim()) return 'message_required';
  if (bytes(message) > MAX_MESSAGE_BYTES || message.includes('\0') || /[\u0001-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(message)) return 'invalid_message';
  return null;
}

function blobFor(content) {
  return crypto.createHash('sha1').update(Buffer.concat([Buffer.from(`blob ${content.length}\0`), content])).digest('hex');
}

async function writeBlob(info, content) {
  const result = await runGitInput(['hash-object', '-w', '--stdin'], info.root, content);
  return result.code === 0 && /^[0-9a-f]{40}$/i.test(result.output) ? result.output : null;
}

function readExactRegularFile(abs, stat, maxBytes) {
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
  const fd = fs.openSync(abs, flags);
  try {
    const opened = fs.fstatSync(fd);
    if (!opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino || opened.size !== stat.size || opened.size > maxBytes) return { error: 'content_changed_during_snapshot' };
    const content = Buffer.alloc(opened.size + 1);
    let offset = 0;
    while (offset < content.length) {
      const count = fs.readSync(fd, content, offset, content.length - offset, offset);
      if (count === 0) break;
      offset += count;
    }
    const after = fs.fstatSync(fd);
    if (offset !== opened.size || after.dev !== opened.dev || after.ino !== opened.ino || after.size !== opened.size || (after.mode & 0o777) !== (opened.mode & 0o777)) return { error: 'content_changed_during_snapshot' };
    return { content: content.subarray(0, opened.size), stat: after };
  } finally { try { fs.closeSync(fd); } catch {} }
}

async function repoInfo(repository, projectRoot, skipJail) {
  if (typeof repository !== 'string' || !repository || repository.includes('\0') || path.isAbsolute(repository)) return { error: 'invalid_repository' };
  const requested = path.resolve(projectRoot, repository);
  const project = canonical(projectRoot);
  const reqReal = canonical(requested);
  if (!skipJail && !inside(project, reqReal)) return { error: 'repository_outside_project' };
  let probe = await runGit(['rev-parse', '--show-toplevel'], requested);
  if (probe.code !== 0) return { error: 'not_a_repository', detail: bounded(probe.output) };
  const root = canonical(probe.output.split(/\r?\n/).pop());
  if (!skipJail && !inside(project, root)) return { error: 'repository_outside_project' };
  const [gitDir, commonDir, bare, branch, head] = await Promise.all([
    runGit(['rev-parse', '--git-dir'], root), runGit(['rev-parse', '--git-common-dir'], root),
    runGit(['rev-parse', '--is-bare-repository'], root), runGit(['symbolic-ref', '--quiet', '--short', 'HEAD'], root),
    runGit(['rev-parse', '--verify', 'HEAD'], root)
  ]);
  if (bare.output === 'true') return { error: 'bare_repository_unsupported' };
  if (branch.code !== 0 || !branch.output) return { error: 'detached_or_unborn_head' };
  if (head.code !== 0 || !/^[0-9a-f]{40}$/i.test(head.output)) return { error: 'detached_or_unborn_head' };
  const gd = canonical(path.resolve(root, gitDir.output));
  const common = canonical(path.resolve(root, commonDir.output));
  if (!skipJail && (!inside(project, gd) || !inside(project, common))) return { error: 'external_git_metadata' };
  return { root, gitDir: gd, commonDir: common, branch: branch.output, head: head.output, identity: sha256(`${root}\n${gd}\n${common}`) };
}

async function safeConfig(info) {
  const config = await runGit(['config', '--show-origin', '--get-regexp', '.*'], info.root);
  if (config.code !== 0 && config.output) return { error: 'config_unreadable' };
  const lines = config.output.split(/\r?\n/);
  const hazards = [];
  for (const line of lines) {
    const lower = line.toLowerCase();
    if (/\b(core\.hooks?path|core\.fsmonitor|core\.autocrlf|core\.eol|commit\.gpgsign|gpg\.|filter\..*(clean|smudge|process)|diff\..*(external|textconv)|pager\.|mergetool\.)\b/.test(lower)) hazards.push('unsupported_config_key');
  }
  // Attributes can select filters/drivers even when the config key itself is
  // innocuous. Refuse executable-looking attributes rather than guessing.
  for (const file of ['.gitattributes', '.git/info/attributes']) {
    const p = path.join(info.root, file);
    try {
      const text = fs.readFileSync(p, 'utf8');
      if (/(^|\s)(filter|diff|merge|working-tree-encoding)=/m.test(text)) hazards.push('unsupported_attributes');
    } catch {}
  }
  for (const hooksDir of [path.join(info.gitDir, 'hooks'), path.join(info.commonDir, 'hooks')]) {
    try {
      for (const name of fs.readdirSync(hooksDir)) {
        const hook = path.join(hooksDir, name); const stat = fs.lstatSync(hook);
        if (!name.endsWith('.sample') && (stat.isSymbolicLink() || (stat.isFile() && (stat.mode & 0o111)))) hazards.push('executable_hook_present');
      }
    } catch {}
  }
  return hazards.length ? { error: 'unsupported_git_configuration', hazards: hazards.slice(0, 20) } : { ok: true };
}

async function statusInfo(info) {
  const status = await runGit(['status', '--porcelain=v1', '--untracked-files=all'], info.root, {}, 30000, true);
  if (status.code !== 0) return { error: 'status_failed', detail: status.output };
  const entries = status.output.trim().split(/\r?\n/).filter(Boolean);
  const stagedProbe = await runGit(['diff', '--cached', '--name-only', '--'], info.root);
  const staged = stagedProbe.output ? stagedProbe.output.split(/\r?\n/).filter(Boolean) : [];
  const conflicts = entries.filter(e => e.startsWith('U') || e[1] === 'U' || e.startsWith('AA') || e.startsWith('DD'));
  return { entries, staged, conflicts };
}

async function verifyTree(info, parent, tree, approved) {
  const diff = await runGit(['diff-tree', '--no-commit-id', '--name-only', '-r', parent, tree], info.root);
  if (diff.code !== 0) return { error: 'tree_verification_failed' };
  const changed = diff.output.split(/\r?\n/).filter(Boolean).sort();
  const expected = approved.map(item => item.path).sort();
  if (JSON.stringify(changed) !== JSON.stringify(expected)) return { error: 'tree_delta_not_exact' };
  for (const item of approved) {
    const listed = await runGit(['ls-tree', '-r', tree, '--', item.path], info.root);
    if (!item.exists) { if (listed.output) return { error: 'deleted_path_present_in_tree' }; continue; }
    const row = listed.output.split(/\r?\n/).find(Boolean);
    const blob = row?.match(/^(\d+) blob ([0-9a-f]{40})\t/);
    if (!blob || blob[2] !== item.blob || blob[1] !== item.mode) return { error: 'approved_content_mismatch' };
  }
  return { ok: true };
}

async function snapshot(info, paths, capture = false) {
  const selected = [];
  let total = 0;
  for (const rel of paths) {
    const abs = path.resolve(info.root, rel);
    if (!inside(info.root, abs) || !validRel(rel) || rel.replace(/\\/g, '/') === '.gitmodules') return { error: 'invalid_path' };
    let stat;
    try { stat = fs.lstatSync(abs); } catch { stat = null; }
    const tracked = await runGit(['ls-files', '--error-unmatch', '--', rel], info.root);
    const isTracked = tracked.code === 0;
    if (!isTracked && stat && (await runGit(['check-ignore', '-q', '--', rel], info.root)).code === 0) return { error: 'ignored_path' };
    if (stat && (stat.isSymbolicLink() || (!stat.isFile() && !stat.isDirectory()))) return { error: 'special_file_unsupported' };
    if (stat && stat.isDirectory()) return { error: 'directory_path_unsupported' };
    let ancestor = path.dirname(abs);
    while (inside(info.root, ancestor) && ancestor !== info.root) {
      try { if (fs.lstatSync(ancestor).isSymbolicLink()) return { error: 'symlink_ancestor_unsupported' }; } catch { return { error: 'missing_path_ancestor' }; }
      ancestor = path.dirname(ancestor);
    }
    const membership = await runGit(['rev-parse', '--show-toplevel'], stat ? path.dirname(abs) : info.root);
    if (membership.code === 0 && canonical(membership.output.split(/\r?\n/).pop()) !== info.root) return { error: 'nested_repository_path_unsupported' };
    if (!stat && !isTracked) return { error: 'path_not_tracked_or_present' };
    let content = Buffer.alloc(0);
    if (stat) {
      total += stat.size;
      if (total > MAX_CONTENT_BYTES) return { error: 'selected_content_too_large' };
      const snapshot = readExactRegularFile(abs, stat, MAX_CONTENT_BYTES);
      if (snapshot.error) return { error: snapshot.error };
      content = snapshot.content;
      stat = snapshot.stat;
    }
    const mode = stat ? (stat.mode & 0o111 ? '100755' : '100644') : 'deleted';
    const blob = stat ? blobFor(content) : null;
    const item = { path: rel.replace(/\\/g, '/'), tracked: isTracked, exists: Boolean(stat), bytes: stat ? stat.size : 0, mode, blob, fingerprint: sha256(Buffer.concat([Buffer.from(mode), Buffer.from('\0'), content])) };
    if (capture) item.content = content;
    selected.push(item);
  }
  const fingerprintItems = selected.map(({ content, ...item }) => item);
  return { selected, totalBytes: total, fingerprint: sha256(JSON.stringify(fingerprintItems)) };
}

async function ordinaryIndexPath(info) {
  const result = await runGit(['rev-parse', '--git-path', 'index'], info.root);
  if (result.code !== 0 || !result.output) return null;
  return path.isAbsolute(result.output) ? result.output : path.resolve(info.root, result.output);
}

function acquireIndexLock(indexPath, operationId) {
  const lockPath = `${indexPath}.lock`;
  let fd;
  try { fd = fs.openSync(lockPath, 'wx', 0o600); fs.writeFileSync(fd, JSON.stringify({ operation_id: operationId, pid: process.pid, created_at: now() })); const stat = fs.fstatSync(fd); return { fd, lockPath, dev: stat.dev, ino: stat.ino }; }
  catch (error) { try { if (fd != null) fs.closeSync(fd); } catch {} return { error: error.code === 'EEXIST' ? 'index_lock_unavailable' : 'index_lock_failed' }; }
}

function releaseIndexLock(lock) {
  if (!lock) return;
  try { fs.closeSync(lock.fd); } catch {}
  try { const stat = fs.lstatSync(lock.lockPath); if (stat.dev === lock.dev && stat.ino === lock.ino) fs.unlinkSync(lock.lockPath); } catch {}
}

function fsyncFile(file) {
  const fd = fs.openSync(file, 'r');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

function fsyncDirectory(directory) {
  const fd = fs.openSync(directory, 'r');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

function indexDigest(indexPath) {
  try { return sha256(fs.readFileSync(indexPath)); } catch { return null; }
}

function safeRegularFile(file) {
  try {
    const stat = fs.lstatSync(file);
    return stat.isFile() && !stat.isSymbolicLink() ? stat : null;
  } catch { return null; }
}

function indexFormat(file) {
  try {
    const header = fs.readFileSync(file).subarray(0, 12);
    if (header.length !== 12 || header.toString('ascii', 0, 4) !== 'DIRC') return null;
    return header.readUInt32BE(4);
  } catch { return null; }
}

function digestEvidence(file) {
  if (!file) return { present: false, regular: false, digest: null, size: null, format: null, stable: true };
  let fd;
  try {
    const beforePath = fs.lstatSync(file);
    if (!beforePath.isFile() || beforePath.isSymbolicLink()) return { present: true, regular: false, digest: null, size: null, format: null, stable: false };
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    const before = fs.fstatSync(fd);
    if (!before.isFile() || before.dev !== beforePath.dev || before.ino !== beforePath.ino || before.size > MAX_CONTENT_BYTES) return { present: true, regular: false, digest: null, size: null, format: null, stable: false };
    const content = Buffer.alloc(before.size);
    let offset = 0;
    while (offset < content.length) {
      const count = fs.readSync(fd, content, offset, content.length - offset, offset);
      if (count === 0) break;
      offset += count;
    }
    const after = fs.fstatSync(fd);
    const stable = offset === before.size && after.dev === before.dev && after.ino === before.ino && after.size === before.size && after.mtimeMs === before.mtimeMs && after.ctimeMs === before.ctimeMs;
    return { present: true, regular: true, digest: sha256(content), size: after.size, format: content.length >= 8 && content.toString('ascii', 0, 4) === 'DIRC' ? content.readUInt32BE(4) : null, dev: after.dev, ino: after.ino, mtimeMs: after.mtimeMs, ctimeMs: after.ctimeMs, stable };
  } catch (error) {
    if (error?.code === 'ENOENT') return { present: false, regular: false, digest: null, size: null, format: null, stable: true };
    return { present: true, regular: false, digest: null, size: null, format: null, stable: false };
  } finally { if (fd != null) { try { fs.closeSync(fd); } catch {} } }
}

function lockEvidence(file, operationId) {
  try {
    const stat = fs.lstatSync(file);
    let owner = null;
    try {
      const raw = fs.readFileSync(file, 'utf8');
      if (Buffer.byteLength(raw, 'utf8') <= 1024) owner = JSON.parse(raw);
    } catch {}
    const pid = Number.isInteger(owner?.pid) && owner.pid > 0 ? owner.pid : null;
    let alive = null;
    if (pid != null) {
      try { process.kill(pid, 0); alive = true; } catch (error) { alive = error?.code === 'EPERM'; }
    }
    return { present: true, dev: stat.dev, ino: stat.ino, size: stat.size, mtimeMs: stat.mtimeMs, operation_id: owner?.operation_id || null, pid, alive, stale_owner: owner?.operation_id === operationId && pid != null && alive === false };
  } catch { return { present: false, stale_owner: false }; }
}

async function recoveryObservation(info, operation, currentIndex, artifact) {
  const lockPath = currentIndex ? `${currentIndex}.lock` : null;
  const lockBefore = lockEvidence(lockPath, operation.operation_id);
  const refBefore = await runGit(['rev-parse', '--verify', `refs/heads/${operation.branch}`], info.root);
  const current = digestEvidence(currentIndex);
  const prepared = digestEvidence(artifact);
  const refAfter = await runGit(['rev-parse', '--verify', `refs/heads/${operation.branch}`], info.root);
  const lockAfter = lockEvidence(lockPath, operation.operation_id);
  const lockStable = (!lockBefore.present && !lockAfter.present) || (lockBefore.stale_owner && lockAfter.stale_owner && lockBefore.dev === lockAfter.dev && lockBefore.ino === lockAfter.ino && lockBefore.size === lockAfter.size && lockBefore.mtimeMs === lockAfter.mtimeMs);
  const stable = refBefore.code === 0 && refBefore.output === refAfter.output && lockStable && current.stable && prepared.stable;
  if (process.env.EASY_MCP_TEST_RECOVERY_INTERLEAVE === currentIndex && !recoveryInterleaveInjected) {
    recoveryInterleaveInjected = true;
    try {
      const currentBytes = fs.readFileSync(currentIndex);
      const changed = Buffer.from(currentBytes);
      changed[changed.length - 1] ^= 1;
      fs.writeFileSync(currentIndex, changed);
      if (process.env.EASY_MCP_TEST_RECOVERY_ABA === '1') fs.writeFileSync(currentIndex, currentBytes);
    } catch {}
  }
  return { stable, value: { ref: refAfter.output || refBefore.output || null, current, artifact: prepared, lock: { before: lockBefore, after: lockAfter } } };
}

function killTestProcess(phase) {
  if (process.env.NODE_ENV === 'test' && process.env.EASY_MCP_TEST_KILL_GIT_PHASE === phase) process.kill(process.pid, 'SIGKILL');
}

function withLock(key, fn) {
  const prior = locks.get(key) || Promise.resolve();
  const next = prior.then(fn, fn);
  const cleanup = next.finally(() => { if (locks.get(key) === cleanup) locks.delete(key); });
  locks.set(key, cleanup);
  return next;
}

async function preview(input, state, principal = null) {
  if (!state.gitCommitEnabled) return fail('git_commit_disabled', 'Git commit permission is off; enable it explicitly in the dashboard.');
  const msgError = messageError(input.message); if (msgError) return fail(msgError);
  if (!Array.isArray(input.paths) || !input.paths.length || input.paths.length > MAX_PATHS || new Set(input.paths).size !== input.paths.length) return fail('invalid_paths');
  const info = await repoInfo(input.repository, state.projectRoot, state.skipJail); if (info.error) return fail(info.error, info.detail || info.error);
  const config = await safeConfig(info); if (config.error) return fail(config.error, config.error, { hazards: config.hazards });
  const status = await statusInfo(info); if (status.error) return fail(status.error, status.detail);
  if (status.staged.length) return fail('preexisting_staged_changes', 'Refusing to risk including or changing pre-existing staged changes.');
  if (status.conflicts.length) return fail('unmerged_changes', 'Repository has unmerged changes.');
  const selected = await snapshot(info, input.paths, true); if (selected.error) return fail(selected.error);
  if (input.expected_head && input.expected_head !== info.head) return fail('head_mismatch', 'expected_head does not match current HEAD');
  const previewId = id('preview');
  const paths = selected.selected.map((item, index) => {
    const { content, ...metadata } = item;
    return {
      ...metadata,
      artifact_name: item.exists ? `${String(index).padStart(3, '0')}.data` : null,
      approved_digest: item.exists ? sha256(content) : null
    };
  });
  const record = { preview_id: previewId, created_at: now(), expires_at: new Date(Date.now() + PREVIEW_TTL_MS).toISOString(), repository: input.repository, info, scope: scopeFor(info, state, principal), message: input.message, paths, fingerprint: selected.fingerprint, expected_head: info.head, state: 'previewed' };
  try { writePreviewRecord(record, selected.selected); } catch (error) {
    if (error.code === 'PREVIEW_ARTIFACT_CAPACITY') return fail('preview_artifact_capacity_exhausted', 'Preview artifact storage is full; wait for expired previews to retire or reconcile unresolved operations.');
    return fail('preview_artifact_publish_failed', 'Preview artifact publication failed; no preview was published.');
  }
  const changed = selected.selected.filter(x => x.exists !== x.tracked || x.fingerprint !== x.previous_fingerprint);
  const diff = await runGit(['diff', '--quiet', '--no-ext-diff', '--no-textconv', 'HEAD', '--', ...input.paths], info.root);
  const untracked = await runGit(['ls-files', '--others', '--exclude-standard', '--', ...input.paths], info.root);
  const noChanges = diff.code === 0 && !untracked.output;
  const result = { preview_id: previewId, expires_at: record.expires_at, repository: info.root, repository_identity: info.identity, branch: info.branch, head: info.head, selected: paths.map(({ content, ...item }) => item), content_fingerprint: selected.fingerprint, diff_summary: bounded((await runGit(['diff', '--no-ext-diff', '--no-textconv', 'HEAD', '--', ...input.paths], info.root)).output, 12000), warnings: status.entries.length ? ['unrelated_worktree_changes_preserved'] : [], effective_permission: 'enabled', no_changes: noChanges };
  return result;
}

async function commit(input, state, principal = null) {
  if (!state.gitCommitEnabled) return fail('git_commit_disabled', 'Git commit permission is off.');
  if (!state.gitCommitSupported) return fail('git_commit_transaction_unavailable', 'Local Git commit is unavailable pending ref/index transaction recovery review.');
  const record = readRecord('preview', input.preview_id);
  if (!record) return fail('preview_not_found');
  const key = record.info.identity;
  return withLock(key, async () => {
    if (!state.gitCommitEnabled) return fail('git_commit_disabled');
    const info = await repoInfo(record.repository, state.projectRoot, state.skipJail); if (info.error) return fail(info.error);
    if (!scopeMatches(record, info, state, principal)) return fail('operation_scope_mismatch');
    const existing = findOperation(record.preview_id, principal);
    if (existing) {
      if ((input.correlation_key || null) !== (existing.correlation_key || null)) return fail('correlation_key_mismatch');
      return existing.state === 'pending' || existing.state === 'unknown' ? reconcileOperation(existing, info) : existing;
    }
    if (Date.now() > Date.parse(record.expires_at)) return fail('preview_expired');
    if (info.identity !== record.info.identity || info.branch !== record.info.branch || info.head !== record.expected_head) return fail('preview_stale');
    const config = await safeConfig(info); if (config.error) return fail(config.error);
    const status = await statusInfo(info); if (status.error) return fail(status.error, status.detail);
    if (status.staged.length) return fail('preexisting_staged_changes');
    if (status.conflicts.length) return fail('unmerged_changes');
    const current = await snapshot(info, record.paths.map(x => x.path)); if (current.error || current.fingerprint !== record.fingerprint) return fail('preview_content_changed');
    const selectedPaths = record.paths.map(x => x.path);
    const diff = await runGit(['diff', '--quiet', '--no-ext-diff', '--no-textconv', 'HEAD', '--', ...selectedPaths], info.root);
    const untracked = await runGit(['ls-files', '--others', '--exclude-standard', '--', ...selectedPaths], info.root);
    if (diff.code === 0 && !untracked.output) return { state: 'no_changes', error_code: 'no_changes', repository: info.root, branch: info.branch, previous_head: info.head, exact_paths: selectedPaths, evidence: 'selected_paths_match_HEAD' };
    const operationId = id('operation');
    const op = { operation_id: operationId, preview_id: record.preview_id, correlation_key: input.correlation_key || null, scope: scopeFor(info, state, principal), state: 'pending', phase: 'created', repository: info.root, branch: info.branch, previous_head: info.head, created_at: now(), paths: record.paths.map(x => x.path), prepared_index_evidence: null, index_reconciliation: 'pending' };
    writeRecord('operation', operationId, op);
    const indexPath = await ordinaryIndexPath(info);
    if (!indexPath) return fail('index_path_unavailable');
    const originalIndexDigest = indexDigest(indexPath);
    if (!originalIndexDigest) return fail('index_unreadable');
    const originalIndexStat = safeRegularFile(indexPath);
    if (!originalIndexStat) return fail('index_unreadable');
    const originalIndexFormat = indexFormat(indexPath);
    if (![2, 3, 4].includes(originalIndexFormat)) return fail('unsupported_index_format');
    const indexFlags = await runGit(['ls-files', '--debug'], info.root);
    if (indexFlags.code !== 0 || /(?:^|\n)\s*flags:\s*[1-9]/.test(indexFlags.output)) return fail('unsupported_index_flags');
    const indexLock = acquireIndexLock(indexPath, operationId);
    if (indexLock.error) return fail(indexLock.error, 'The ordinary Git index is locked by another operation; no mutation was attempted.');
    const tempDir = fs.mkdtempSync(path.join(path.dirname(indexPath), `easy-mcp-index-${operationId}-`));
    const index = path.join(tempDir, 'index');
    try {
      const lockedStatus = await statusInfo(info);
      if (lockedStatus.error) return fail(lockedStatus.error, lockedStatus.detail);
      if (lockedStatus.staged.length) return fail('preexisting_staged_changes');
      if (lockedStatus.conflicts.length) return fail('unmerged_changes');
      if (indexDigest(indexPath) !== originalIndexDigest) return fail('index_changed_before_lock');
      const lockedCurrent = await snapshot(info, record.paths.map(x => x.path));
      if (lockedCurrent.error || lockedCurrent.fingerprint !== record.fingerprint) return fail('preview_content_changed');
      let r = await runGit(['read-tree', info.head], info.root, { GIT_INDEX_FILE: index }); if (r.code !== 0) return fail('index_prepare_failed', r.output);
      for (const item of record.paths) {
        if (item.exists) {
          const content = readApprovedArtifact(record, item);
          if (!content) return fail('approved_artifact_unreadable');
          const blob = await writeBlob(info, content);
          if (blob !== item.blob) return fail('approved_content_mismatch', 'The approved bytes did not produce the approved Git blob.');
          r = await runGit(['update-index', '--add', '--cacheinfo', `${item.mode},${item.blob},${item.path}`], info.root, { GIT_INDEX_FILE: index });
        } else {
          r = await runGit(['update-index', '--remove', '--', item.path], info.root, { GIT_INDEX_FILE: index });
        }
        if (r.code !== 0) return fail('index_prepare_failed', r.output);
      }
      const tree = await runGit(['write-tree'], info.root, { GIT_INDEX_FILE: index }); if (tree.code !== 0) return fail('tree_write_failed', tree.output);
      const verifiedTree = await verifyTree(info, info.head, tree.output, record.paths); if (verifiedTree.error) { op.error_code = verifiedTree.error; writeRecord('operation', operationId, op); return fail(verifiedTree.error); }
      const durableIndexDir = path.join(path.dirname(indexPath), 'easy-mcp-prepared');
      ensureDirectory(durableIndexDir);
      const durableIndex = path.join(durableIndexDir, `${operationId}.index`);
      fs.copyFileSync(index, durableIndex, fs.constants.COPYFILE_EXCL);
      fsyncFile(durableIndex);
      fsyncDirectory(durableIndexDir);
      const preparedIndexStat = safeRegularFile(durableIndex);
      const preparedIndexDigest = indexDigest(durableIndex);
      if (!preparedIndexStat || !preparedIndexDigest) return fail('prepared_index_unreadable');
      op.tree = tree.output; op.prepared_at = now(); op.phase = 'prepared'; op.prepared_index_evidence = { index_path: indexPath, index_artifact: durableIndex, original_index_digest: originalIndexDigest, original_index_size: originalIndexStat.size, original_index_format: originalIndexFormat, prepared_index_digest: preparedIndexDigest, prepared_index_size: preparedIndexStat.size, prepared_index_format: indexFormat(durableIndex), tree: tree.output, parent: info.head, selected: record.paths.map(item => ({ path: item.path, mode: item.mode, blob: item.blob, exists: item.exists })) }; writeRecord('operation', operationId, op); killTestProcess('prepared');
      const msgFile = path.join(tempDir, 'message'); fs.writeFileSync(msgFile, record.message, { mode: 0o600 });
      const made = await runGit(['commit-tree', tree.output, '-p', info.head, '-F', msgFile], info.root, { GIT_INDEX_FILE: index });
      if (made.code !== 0 || !/^[0-9a-f]{40}$/i.test(made.output)) return fail('commit_object_failed', made.output);
      const hash = made.output.split(/\r?\n/).pop();
      op.commit_hash = hash; op.commit_object_created_at = now(); op.phase = 'commit_object_created'; op.prepared_index_evidence.commit_hash = hash; writeRecord('operation', operationId, op);
      const ref = `refs/heads/${info.branch}`;
      const beforeCas = await repoInfo(record.repository, state.projectRoot, state.skipJail);
      if (beforeCas.error || beforeCas.head !== info.head || beforeCas.branch !== info.branch || !state.gitCommitEnabled || state.readOnly === true) { op.state = 'unknown'; op.error_code = 'mutation_precondition_changed'; op.observed_at = now(); writeRecord('operation', operationId, op); return { ...op, evidence: 'prepared_but_refused_before_cas' }; }
      const beforeRefStatus = await statusInfo(info);
      const beforeRefSnapshot = await snapshot(info, record.paths.map(x => x.path));
      if (beforeRefStatus.error || beforeRefStatus.staged.length || beforeRefStatus.conflicts.length || beforeRefSnapshot.error || beforeRefSnapshot.fingerprint !== record.fingerprint) { op.state = 'unknown'; op.error_code = 'index_or_worktree_changed_before_cas'; op.observed_at = now(); writeRecord('operation', operationId, op); return { ...op, evidence: 'prepared_but_refused_before_cas' }; }
      const update = await runGit(['update-ref', ref, hash, info.head], info.root);
      if (update.code !== 0) {
        const observed = await runGit(['rev-parse', '--verify', ref], info.root);
        op.state = observed.output === hash ? 'unknown' : 'unknown'; op.commit_hash = hash; op.error_code = observed.output === hash ? 'index_reconciliation_required' : 'ref_update_failed'; op.observed_at = now(); writeRecord('operation', operationId, op);
        return { operation_id: operationId, state: op.state, repository: info.root, branch: info.branch, previous_head: info.head, commit_hash: op.commit_hash, exact_paths: op.paths, receipt_utc: op.observed_at, evidence: 'ref_update_reconciled', error_code: op.error_code };
      }
      const observed = await runGit(['rev-parse', '--verify', ref], info.root);
      if (observed.output !== hash) { op.state = 'unknown'; op.commit_hash = hash; op.error_code = 'post_update_verification_failed'; op.observed_at = now(); writeRecord('operation', operationId, op); return { operation_id: operationId, state: 'unknown', repository: info.root, branch: info.branch, previous_head: info.head, commit_hash: hash, exact_paths: op.paths, receipt_utc: op.observed_at, evidence: 'ref_update_not_verified', error_code: op.error_code }; }
      op.phase = 'ref_updated'; op.ref_after = hash; writeRecord('operation', operationId, op); killTestProcess('ref_updated');
      try {
        if (indexDigest(indexPath) !== originalIndexDigest) throw new Error('ordinary index changed during transaction');
        fs.renameSync(index, indexPath);
        fsyncDirectory(path.dirname(indexPath));
      } catch (error) {
        op.state = 'unknown'; op.commit_hash = hash; op.error_code = 'index_install_failed'; op.observed_at = now(); writeRecord('operation', operationId, op);
        return { operation_id: operationId, state: 'unknown', repository: info.root, branch: info.branch, previous_head: info.head, commit_hash: hash, exact_paths: op.paths, receipt_utc: op.observed_at, evidence: 'ref_updated_index_install_uncertain', error_code: op.error_code };
      }
      op.phase = 'index_installed'; op.installed_index_digest = indexDigest(indexPath); op.installed_index_size = safeRegularFile(indexPath)?.size || null; writeRecord('operation', operationId, op); killTestProcess('index_installed');
      const verifiedRef = await runGit(['rev-parse', '--verify', ref], info.root);
      const verificationIndex = path.join(tempDir, 'verification-index');
      fs.copyFileSync(indexPath, verificationIndex);
      const installedTree = await runGit(['write-tree'], info.root, { GIT_INDEX_FILE: verificationIndex });
      const verifiedIndex = installedTree.output === tree.output && (await runGit(['diff', '--cached', '--quiet', '--'], info.root, { GIT_INDEX_FILE: verificationIndex })).code === 0;
      if (verifiedRef.output !== hash || !verifiedIndex) {
        op.state = 'unknown'; op.commit_hash = hash; op.error_code = 'post_cas_index_or_ref_verification_failed'; op.observed_at = now(); writeRecord('operation', operationId, op);
        return { operation_id: operationId, state: 'unknown', repository: info.root, branch: info.branch, previous_head: info.head, commit_hash: hash, exact_paths: op.paths, receipt_utc: op.observed_at, evidence: 'ref_and_index_verification_uncertain', error_code: op.error_code };
      }
      const reconcile = { ok: true };
      op.index_reconciliation = 'atomic_replace';
      op.state = 'committed'; op.receipt_utc = now(); op.evidence = 'ref_tree_and_index_atomically_reconciled'; op.error_code = null; writeRecord('operation', operationId, op);
      return { operation_id: operationId, state: 'committed', repository: info.root, branch: info.branch, previous_head: info.head, commit_hash: hash, exact_paths: op.paths, remaining_change_count: (await statusInfo(info)).entries.length, receipt_utc: op.receipt_utc, evidence: op.evidence, error_code: op.error_code };
    } finally { releaseIndexLock(indexLock); try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {} }
  });
}

async function operationStatus(input, state = {}, principal = null) {
  const op = input.operation_id ? readRecord('operation', input.operation_id) : null;
  if (op && op.scope?.principal_id === principalId(principal) && (!state.projectRoot || op.scope.project_root === canonical(state.projectRoot))) {
    if (op.state === 'pending' || op.state === 'unknown' || op.state === 'committed') {
      const info = await repoInfo(path.relative(canonical(state.projectRoot), op.repository) || '.', state.projectRoot, state.skipJail);
      if (!info.error) return reconcileOperation(op, info);
    }
    return op;
  }
  if (input.correlation_key) {
    const found = allRecords().find(item => item?.kind === 'operation' && item.correlation_key === input.correlation_key && item.scope?.principal_id === principalId(principal) && (!state.projectRoot || item.scope.project_root === canonical(state.projectRoot)));
    if (found?.state === 'pending' || found?.state === 'unknown' || found?.state === 'committed') {
      const info = await repoInfo(path.relative(canonical(state.projectRoot), found.repository) || '.', state.projectRoot, state.skipJail);
      if (!info.error) return reconcileOperation(found, info);
    }
    return found || fail('operation_not_found');
  }
  return fail('operation_id_or_correlation_key_required');
}

module.exports = { preview, commit, operationStatus, MAX_PATHS, MAX_CONTENT_BYTES, PREVIEW_TTL_MS };
