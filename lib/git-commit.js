'use strict';

// Narrow, audited local-commit implementation. This module deliberately does
// not expose arbitrary Git arguments: callers select a repository and exact
// paths, then the operation is constructed from a temporary index and an
// old-value-checked ref update.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');

const MAX_PATHS = 100;
const MAX_CONTENT_BYTES = 64 * 1024 * 1024;
const MAX_MESSAGE_BYTES = 16 * 1024;
const MAX_OUTPUT = 2 * 1024 * 1024;
const PREVIEW_TTL_MS = 5 * 60 * 1000;
const locks = new Map();

function now() { return new Date().toISOString(); }
function sha256(value) { return crypto.createHash('sha256').update(value).digest('hex'); }
function bytes(value) { return Buffer.byteLength(String(value), 'utf8'); }
function bounded(value, max = 4000) { return String(value || '').slice(0, max); }
function storageDir() { return process.env.EASY_MCP_AGENT_STORAGE_DIR || path.join(os.homedir(), '.easy-mcp', 'git-commit'); }
function ensureStorage() { fs.mkdirSync(storageDir(), { recursive: true, mode: 0o700 }); }
function recordPath(kind, id) { return path.join(storageDir(), `${kind}-${id}.json`); }
function writeRecord(kind, id, record) {
  ensureStorage();
  const target = recordPath(kind, id);
  const tmp = `${target}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(record), { mode: 0o600 });
  fs.renameSync(tmp, target);
}
function readRecord(kind, id) {
  if (typeof id !== 'string' || !/^[a-z]+-[0-9a-f]{24}$/.test(id)) return null;
  try { return JSON.parse(fs.readFileSync(recordPath(kind, id), 'utf8')); } catch { return null; }
}
function id(prefix) { return `${prefix}-${crypto.randomBytes(12).toString('hex')}`; }

function gitEnv() {
  const env = {};
  for (const key of ['PATH', 'HOME', 'USER', 'USERNAME', 'TMPDIR', 'TEMP', 'TMP', 'LANG', 'LC_ALL', 'GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL']) {
    if (process.env[key]) env[key] = process.env[key];
  }
  env.GIT_CONFIG_NOSYSTEM = '1';
  env.GIT_TERMINAL_PROMPT = '0';
  env.GIT_OPTIONAL_LOCKS = '0';
  env.GIT_PAGER = 'cat';
  env.GIT_EDITOR = 'true';
  return env;
}

function runGit(args, cwd, extraEnv = {}, timeout = 30000, preserveWhitespace = false) {
  return new Promise(resolve => {
    execFile('git', ['--no-pager', ...args], { cwd, env: { ...gitEnv(), ...extraEnv }, shell: false, windowsHide: true, timeout, maxBuffer: MAX_OUTPUT }, (err, stdout, stderr) => {
      const raw = `${stdout || ''}${stderr || ''}`;
      const output = preserveWhitespace ? raw : raw.trim();
      resolve({ code: err ? (typeof err.code === 'number' ? err.code : -1) : 0, output: bounded(output, MAX_OUTPUT) });
    });
  });
}

function fail(reason, error = reason, extra = {}) { return { state: 'refused', error_code: reason, error: bounded(error), ...extra }; }
function canonical(abs) { try { return fs.realpathSync(abs); } catch { return path.resolve(abs); } }
function inside(root, target) {
  const rel = path.relative(root, target);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}
function validRel(p) {
  if (typeof p !== 'string' || !p || /[\u0000-\u001f\u007f]/.test(p) || path.isAbsolute(p)) return false;
  const normalized = p.replace(/\\/g, '/');
  return normalized !== '.' && !normalized.startsWith('/') && !normalized.split('/').includes('..') && !normalized.split('/').includes('.git');
}
function messageError(message) {
  if (typeof message !== 'string' || !message.trim()) return 'message_required';
  if (bytes(message) > MAX_MESSAGE_BYTES || message.includes('\0') || /[\u0001-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(message)) return 'invalid_message';
  return null;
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
    if (/\b(core\.hooks?path|core\.fsmonitor|commit\.gpgsign|gpg\.|filter\..*(clean|smudge|process)|diff\..*(external|textconv)|pager\.|mergetool\.)\b/.test(lower)) hazards.push(line.slice(0, 500));
  }
  // Attributes can select filters/drivers even when the config key itself is
  // innocuous. Refuse executable-looking attributes rather than guessing.
  for (const file of ['.gitattributes', '.git/info/attributes']) {
    const p = path.join(info.root, file);
    try {
      const text = fs.readFileSync(p, 'utf8');
      if (/(^|\s)(filter|diff|merge|working-tree-encoding)=/m.test(text)) hazards.push(`${file}: executable or non-default attribute`);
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

async function snapshot(info, paths) {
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
    if (!stat && !isTracked) return { error: 'path_not_tracked_or_present' };
    if (stat) {
      total += stat.size;
      if (total > MAX_CONTENT_BYTES) return { error: 'selected_content_too_large' };
    }
    const content = stat ? fs.readFileSync(abs) : Buffer.alloc(0);
    const mode = stat ? (stat.mode & 0o111 ? '100755' : '100644') : 'deleted';
    selected.push({ path: rel.replace(/\\/g, '/'), tracked: isTracked, exists: Boolean(stat), bytes: stat ? stat.size : 0, mode, fingerprint: sha256(Buffer.concat([Buffer.from(mode), Buffer.from('\0'), content])) });
  }
  return { selected, totalBytes: total, fingerprint: sha256(JSON.stringify(selected)) };
}

function withLock(key, fn) {
  const prior = locks.get(key) || Promise.resolve();
  const next = prior.then(fn, fn);
  locks.set(key, next.finally(() => { if (locks.get(key) === next) locks.delete(key); }));
  return next;
}

async function preview(input, state) {
  if (!state.gitCommitEnabled) return fail('git_commit_disabled', 'Git commit permission is off; enable it explicitly in the dashboard.');
  const msgError = messageError(input.message); if (msgError) return fail(msgError);
  if (!Array.isArray(input.paths) || !input.paths.length || input.paths.length > MAX_PATHS || new Set(input.paths).size !== input.paths.length) return fail('invalid_paths');
  const info = await repoInfo(input.repository, state.projectRoot, state.skipJail); if (info.error) return fail(info.error, info.detail || info.error);
  const config = await safeConfig(info); if (config.error) return fail(config.error, config.error, { hazards: config.hazards });
  const status = await statusInfo(info); if (status.error) return fail(status.error, status.detail);
  if (status.staged.length) return fail('preexisting_staged_changes', 'Refusing to risk including or changing pre-existing staged changes.');
  if (status.conflicts.length) return fail('unmerged_changes', 'Repository has unmerged changes.');
  const selected = await snapshot(info, input.paths); if (selected.error) return fail(selected.error);
  if (input.expected_head && input.expected_head !== info.head) return fail('head_mismatch', 'expected_head does not match current HEAD');
  const previewId = id('preview');
  const record = { preview_id: previewId, created_at: now(), expires_at: new Date(Date.now() + PREVIEW_TTL_MS).toISOString(), repository: input.repository, info, message: input.message, paths: selected.selected, fingerprint: selected.fingerprint, expected_head: info.head, state: 'previewed' };
  writeRecord('preview', previewId, record);
  const changed = selected.selected.filter(x => x.exists !== x.tracked || x.fingerprint !== x.previous_fingerprint);
  const diff = await runGit(['diff', '--quiet', '--no-ext-diff', '--no-textconv', 'HEAD', '--', ...input.paths], info.root);
  const untracked = await runGit(['ls-files', '--others', '--exclude-standard', '--', ...input.paths], info.root);
  const noChanges = diff.code === 0 && !untracked.output;
  const result = { preview_id: previewId, expires_at: record.expires_at, repository: info.root, repository_identity: info.identity, branch: info.branch, head: info.head, selected: selected.selected, content_fingerprint: selected.fingerprint, diff_summary: bounded((await runGit(['diff', '--no-ext-diff', '--no-textconv', 'HEAD', '--', ...input.paths], info.root)).output, 12000), warnings: status.entries.length ? ['unrelated_worktree_changes_preserved'] : [], effective_permission: 'enabled', no_changes: noChanges };
  return result;
}

async function commit(input, state) {
  if (!state.gitCommitEnabled) return fail('git_commit_disabled', 'Git commit permission is off.');
  const record = readRecord('preview', input.preview_id);
  if (!record) return fail('preview_not_found');
  if (Date.now() > Date.parse(record.expires_at)) return fail('preview_expired');
  const key = record.info.identity;
  return withLock(key, async () => {
    if (!state.gitCommitEnabled) return fail('git_commit_disabled');
    const info = await repoInfo(record.repository, state.projectRoot, state.skipJail); if (info.error) return fail(info.error);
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
    const op = { operation_id: operationId, preview_id: record.preview_id, correlation_key: input.correlation_key || null, state: 'pending', repository: info.root, branch: info.branch, previous_head: info.head, created_at: now(), paths: record.paths.map(x => x.path) };
    writeRecord('operation', operationId, op);
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-git-index-'));
    const index = path.join(tempDir, 'index');
    try {
      let r = await runGit(['read-tree', info.head], info.root, { GIT_INDEX_FILE: index }); if (r.code !== 0) return fail('index_prepare_failed', r.output);
      r = await runGit(['add', '--', ...op.paths], info.root, { GIT_INDEX_FILE: index }); if (r.code !== 0) return fail('index_add_failed', r.output);
      const tree = await runGit(['write-tree'], info.root, { GIT_INDEX_FILE: index }); if (tree.code !== 0) return fail('tree_write_failed', tree.output);
      const msgFile = path.join(tempDir, 'message'); fs.writeFileSync(msgFile, record.message, { mode: 0o600 });
      const made = await runGit(['commit-tree', tree.output, '-p', info.head, '-F', msgFile], info.root, { GIT_INDEX_FILE: index });
      if (made.code !== 0 || !/^[0-9a-f]{40}$/i.test(made.output)) return fail('commit_object_failed', made.output);
      const hash = made.output.split(/\r?\n/).pop();
      const ref = `refs/heads/${info.branch}`;
      const update = await runGit(['update-ref', ref, hash, info.head], info.root);
      if (update.code !== 0) {
        const observed = await runGit(['rev-parse', '--verify', ref], info.root);
        op.state = observed.output === hash ? 'committed' : 'unknown'; op.commit_hash = observed.output === hash ? hash : null; op.error_code = observed.output === hash ? null : 'ref_update_failed'; op.observed_at = now(); writeRecord('operation', operationId, op);
        return { operation_id: operationId, state: op.state, repository: info.root, branch: info.branch, previous_head: info.head, commit_hash: op.commit_hash, exact_paths: op.paths, receipt_utc: op.observed_at, evidence: 'ref_update_reconciled', error_code: op.error_code };
      }
      const observed = await runGit(['rev-parse', '--verify', ref], info.root);
      if (observed.output !== hash) { op.state = 'unknown'; op.error_code = 'post_update_verification_failed'; op.observed_at = now(); writeRecord('operation', operationId, op); return { operation_id: operationId, state: 'unknown', repository: info.root, branch: info.branch, previous_head: info.head, commit_hash: null, exact_paths: op.paths, receipt_utc: op.observed_at, evidence: 'ref_update_not_verified', error_code: op.error_code }; }
      op.state = 'committed'; op.commit_hash = hash; op.receipt_utc = now(); op.evidence = 'ref_and_commit_verified'; writeRecord('operation', operationId, op);
      return { operation_id: operationId, state: 'committed', repository: info.root, branch: info.branch, previous_head: info.head, commit_hash: hash, exact_paths: op.paths, remaining_change_count: (await statusInfo(info)).entries.length, receipt_utc: op.receipt_utc, evidence: op.evidence };
    } finally { try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {} }
  });
}

function operationStatus(input) {
  const op = input.operation_id ? readRecord('operation', input.operation_id) : null;
  if (op) return op;
  if (input.correlation_key) {
    try { return fs.readdirSync(storageDir()).filter(f => f.startsWith('operation-')).map(f => { try { return JSON.parse(fs.readFileSync(path.join(storageDir(), f))); } catch { return null; } }).find(x => x && x.correlation_key === input.correlation_key) || fail('operation_not_found'); } catch { return fail('operation_not_found'); }
  }
  return fail('operation_id_or_correlation_key_required');
}

module.exports = { preview, commit, operationStatus, MAX_PATHS, MAX_CONTENT_BYTES, PREVIEW_TTL_MS };
