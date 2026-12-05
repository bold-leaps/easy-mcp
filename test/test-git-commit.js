'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');

const storage = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-git-commit-storage-'));
process.env.EASY_MCP_AGENT_STORAGE_DIR = storage;
const { createTools, callTool, toolList } = require('../lib/tools');

function git(cwd, args, extra = {}) {
  return execFileSync('git', args, { cwd, env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0', ...extra }, encoding: 'utf8' }).trim();
}
function repo() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-git-commit-repo-'));
  git(root, ['init', '-q']);
  git(root, ['config', 'user.name', 'Test Human']);
  git(root, ['config', 'user.email', 'test@example.invalid']);
  fs.writeFileSync(path.join(root, 'tracked.txt'), 'one\n');
  fs.writeFileSync(path.join(root, 'delete-me.txt'), 'delete\n');
  git(root, ['add', '--', 'tracked.txt', 'delete-me.txt']);
  git(root, ['commit', '-qm', 'initial']);
  return root;
}
function state(projectRoot, extra = {}) {
  return { projectRoot, skipJail: false, readOnly: false, disableShell: true, disabledTools: [], enabledAgents: [], gitCommitEnabled: true, gitCommitSupported: true, role: 'supervisor', ...extra };
}
function toolsFor(s) { return createTools(s, () => {}, null); }
async function call(tools, name, args, s) { return JSON.parse(await callTool(tools, name, args, s)); }

test.after(() => fs.rmSync(storage, { recursive: true, force: true }));

test('safe local commit is exact-path, shell-independent, and reconciles by operation id', async () => {
  const root = repo();
  fs.writeFileSync(path.join(root, 'tracked.txt'), 'two\n');
  fs.writeFileSync(path.join(root, 'new file.txt'), 'new\n');
  fs.writeFileSync(path.join(root, 'unrelated.txt'), 'leave me\n');
  fs.unlinkSync(path.join(root, 'delete-me.txt'));
  const s = state(root);
  const tools = toolsFor(s);
  const preview = await call(tools, 'git_commit_preview', { repository: '.', paths: ['tracked.txt', 'new file.txt', 'delete-me.txt'], message: 'reviewed exact files' }, s);
  assert.ok(preview.preview_id);
  assert.equal(preview.effective_permission, 'enabled');
  const result = await call(tools, 'git_commit', { preview_id: preview.preview_id, correlation_key: 'lost-response-1' }, s);
  assert.equal(result.state, 'committed');
  assert.match(result.commit_hash, /^[0-9a-f]{40}$/);
  assert.deepEqual(git(root, ['show', '--format=', '--name-only', result.commit_hash]).split('\n').sort(), ['delete-me.txt', 'new file.txt', 'tracked.txt']);
  assert.equal(fs.readFileSync(path.join(root, 'unrelated.txt'), 'utf8'), 'leave me\n');
  const reconciled = await call(tools, 'git_commit_status', { operation_id: result.operation_id }, s);
  assert.equal(reconciled.state, 'committed');
  assert.equal(reconciled.commit_hash, result.commit_hash);
  assert.equal(git(root, ['status', '--porcelain']), '?? unrelated.txt');
  const replay = await call(tools, 'git_commit', { preview_id: preview.preview_id, correlation_key: 'lost-response-1' }, s);
  assert.equal(replay.commit_hash, result.commit_hash);
  assert.equal(git(root, ['rev-list', '--count', 'HEAD']), '2');
  assert.equal(s.disableShell, true);
  fs.rmSync(root, { recursive: true, force: true });
});

test('recovery classifies a deterministic index interleaving as unknown', async () => {
  const root = repo();
  fs.writeFileSync(path.join(root, 'tracked.txt'), 'interleaved\n');
  const s = state(root);
  const tools = toolsFor(s);
  const preview = await call(tools, 'git_commit_preview', { repository: '.', paths: ['tracked.txt'], message: 'interleaving recovery' }, s);
  const result = await call(tools, 'git_commit', { preview_id: preview.preview_id, correlation_key: 'interleaving-1' }, s);
  assert.equal(result.state, 'committed');
  const index = git(root, ['rev-parse', '--git-path', 'index']);
  const indexPath = path.isAbsolute(index) ? index : path.join(root, index);
  const original = fs.readFileSync(indexPath);
  process.env.EASY_MCP_TEST_RECOVERY_INTERLEAVE = indexPath;
  process.env.EASY_MCP_TEST_RECOVERY_ABA = '1';
  try {
    const reconciled = await call(tools, 'git_commit_status', { operation_id: result.operation_id }, s);
    assert.equal(reconciled.state, 'unknown');
    assert.equal(reconciled.error_code, 'recovery_observation_unstable');
  } finally {
    delete process.env.EASY_MCP_TEST_RECOVERY_INTERLEAVE;
    delete process.env.EASY_MCP_TEST_RECOVERY_ABA;
    fs.writeFileSync(indexPath, original);
  }
  fs.rmSync(root, { recursive: true, force: true });
});

test('permission, read-only, role, staged, and unsupported-config gates fail closed', async () => {
  const root = repo();
  fs.writeFileSync(path.join(root, 'tracked.txt'), 'changed\n');
  let s = state(root, { gitCommitEnabled: false });
  let tools = toolsFor(s);
  assert.equal((await call(tools, 'git_commit_preview', { repository: '.', paths: ['tracked.txt'], message: 'nope' }, s)).error_code, 'git_commit_disabled');
  s = state(root, { readOnly: true }); tools = toolsFor(s);
  await assert.rejects(() => callTool(tools, 'git_commit', { preview_id: 'missing' }, s), /read-only/);
  s = state(root, { role: 'agent' }); tools = toolsFor(s);
  // The authenticated call role is the authority; shared state can neither
  // grant nor revoke it. An agent is refused, and a supervisor call with
  // agent-shaped shared state still reaches the tool's own preview gate.
  await assert.rejects(() => callTool(tools, 'git_commit', { preview_id: 'missing' }, s, 'agent'),
    /not available to role/);
  assert.equal(JSON.parse(await callTool(tools, 'git_commit', { preview_id: 'missing' }, s, 'supervisor')).error_code,
    'preview_not_found');
  s = state(root); tools = toolsFor(s);
  git(root, ['add', '--', 'tracked.txt']);
  assert.equal((await call(tools, 'git_commit_preview', { repository: '.', paths: ['tracked.txt'], message: 'staged' }, s)).error_code, 'preexisting_staged_changes');
  git(root, ['reset', '-q']);
  git(root, ['config', 'filter.bad.clean', 'sh -c "touch marker"']);
  assert.equal((await call(tools, 'git_commit_preview', { repository: '.', paths: ['tracked.txt'], message: 'filter' }, s)).error_code, 'unsupported_git_configuration');
  assert.equal(fs.existsSync(path.join(root, 'marker')), false);
  git(root, ['config', '--unset', 'filter.bad.clean']);
  const hook = path.join(root, '.git', 'hooks', 'update');
  fs.writeFileSync(hook, '#!/bin/sh\ntouch marker-hook\n', { mode: 0o700 });
  assert.equal((await call(tools, 'git_commit_preview', { repository: '.', paths: ['tracked.txt'], message: 'hook' }, s)).error_code, 'unsupported_git_configuration');
  assert.equal(fs.existsSync(path.join(root, 'marker-hook')), false);
  fs.rmSync(root, { recursive: true, force: true });
});

test('commit mutation is unavailable when transaction recovery is not proven', async () => {
  const root = repo();
  fs.writeFileSync(path.join(root, 'tracked.txt'), 'gated\n');
  const s = state(root, { gitCommitSupported: false });
  const tools = toolsFor(s);
  const head = git(root, ['rev-parse', 'HEAD']);
  assert.equal(toolList(tools, false, s, 'supervisor').some(tool => tool.name === 'git_commit_preview'), false);
  await assert.rejects(() => callTool(tools, 'git_commit_preview', { repository: '.', paths: ['tracked.txt'], message: 'gated' }, s), /transaction recovery/);
  await assert.rejects(() => callTool(tools, 'git_commit', { preview_id: 'missing' }, s), /transaction recovery/);
  assert.equal(git(root, ['rev-parse', 'HEAD']), head);
  fs.rmSync(root, { recursive: true, force: true });
});

test('preview rejects deterministic content drift before mutation', async () => {
  const root = repo();
  const s = state(root); const tools = toolsFor(s);
  fs.writeFileSync(path.join(root, 'tracked.txt'), 'previewed\n');
  const preview = await call(tools, 'git_commit_preview', { repository: '.', paths: ['tracked.txt'], message: 'drift' }, s);
  fs.writeFileSync(path.join(root, 'tracked.txt'), 'drifted-after-preview\n');
  const result = await call(tools, 'git_commit', { preview_id: preview.preview_id, correlation_key: 'drift-1' }, s);
  assert.equal(result.error_code, 'preview_content_changed');
  assert.equal(git(root, ['rev-parse', 'HEAD']), preview.head);
  fs.rmSync(root, { recursive: true, force: true });
});

test('preview refuses an external writer that advances the branch before mutation', async () => {
  const root = repo();
  const s = state(root); const tools = toolsFor(s);
  fs.writeFileSync(path.join(root, 'tracked.txt'), 'previewed\n');
  const preview = await call(tools, 'git_commit_preview', { repository: '.', paths: ['tracked.txt'], message: 'external writer' }, s);
  git(root, ['add', '--', 'tracked.txt']); git(root, ['commit', '-qm', 'external writer']);
  const result = await call(tools, 'git_commit', { preview_id: preview.preview_id, correlation_key: 'external-writer-1' }, s);
  assert.equal(result.error_code, 'preview_stale');
  assert.equal(git(root, ['rev-list', '--count', 'HEAD']), '2');
  fs.rmSync(root, { recursive: true, force: true });
});

test('nested repository and literal hyphen filename are explicitly bound', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-git-nested-root-'));
  const nested = path.join(root, 'nested'); fs.mkdirSync(nested); git(nested, ['init', '-q']);
  git(nested, ['config', 'user.name', 'Nested Human']); git(nested, ['config', 'user.email', 'nested@example.invalid']);
  fs.writeFileSync(path.join(nested, '-literal.txt'), 'literal\n'); git(nested, ['add', '--', '-literal.txt']); git(nested, ['commit', '-qm', 'initial']);
  fs.writeFileSync(path.join(nested, '-literal.txt'), 'changed\n');
  const s = state(root); const tools = toolsFor(s);
  const preview = await call(tools, 'git_commit_preview', { repository: 'nested', paths: ['-literal.txt'], message: 'literal path' }, s);
  assert.equal(preview.repository, fs.realpathSync(nested));
  const result = await call(tools, 'git_commit', { preview_id: preview.preview_id }, s);
  assert.equal(result.state, 'committed');
  const glob = await call(tools, 'git_commit_preview', { repository: 'nested', paths: ['*.txt'], message: 'glob' }, s);
  assert.equal(glob.error_code, 'invalid_path');
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-outside-'));
  fs.symlinkSync(outside, path.join(nested, 'alias'));
  const symlink = await call(tools, 'git_commit_preview', { repository: 'nested', paths: ['alias/file.txt'], message: 'symlink' }, s);
  assert.equal(symlink.error_code, 'symlink_ancestor_unsupported');
  fs.rmSync(outside, { recursive: true, force: true });
  fs.rmSync(root, { recursive: true, force: true });
});

test('ordinary index lock is a hard transaction boundary', async () => {
  const root = repo();
  fs.writeFileSync(path.join(root, 'tracked.txt'), 'locked\n');
  const s = state(root); const tools = toolsFor(s);
  const preview = await call(tools, 'git_commit_preview', { repository: '.', paths: ['tracked.txt'], message: 'locked' }, s);
  fs.writeFileSync(path.join(root, '.git', 'index.lock'), JSON.stringify({ owner: 'disposable-test' }));
  const result = await call(tools, 'git_commit', { preview_id: preview.preview_id, correlation_key: 'index-lock-1' }, s);
  assert.equal(result.error_code, 'index_lock_unavailable');
  assert.equal(git(root, ['rev-parse', 'HEAD']), preview.head);
  fs.rmSync(root, { recursive: true, force: true });
});

test('killed Git transactions reconcile read-only at prepared, ref, and index boundaries', async () => {
  const childCode = `const { createTools, callTool } = require(${JSON.stringify(path.join(__dirname, '..', 'lib', 'tools.js'))}); const s = { projectRoot: process.env.TEST_PROJECT, skipJail: false, readOnly: false, disableShell: true, disabledTools: [], enabledAgents: [], gitCommitEnabled: true, gitCommitSupported: true, role: 'supervisor' }; const t = createTools(s, () => {}, null); callTool(t, 'git_commit', { preview_id: process.env.TEST_PREVIEW, correlation_key: process.env.TEST_CORRELATION }, s).then(x => process.stdout.write(x)).catch(error => { process.stderr.write(error.stack); process.exitCode = 1; });`;
  for (const [phase, expected] of [['prepared', 'not_applied'], ['ref_updated', 'unknown'], ['index_installed', 'committed']]) {
    const root = repo();
    fs.writeFileSync(path.join(root, 'tracked.txt'), `crash-${phase}\n`);
    const s = state(root); const tools = toolsFor(s);
    const preview = await call(tools, 'git_commit_preview', { repository: '.', paths: ['tracked.txt'], message: `crash ${phase}` }, s);
    const child = spawnSync(process.execPath, ['-e', childCode], { cwd: root, env: { ...process.env, NODE_ENV: 'test', EASY_MCP_AGENT_STORAGE_DIR: storage, EASY_MCP_TEST_KILL_GIT_PHASE: phase, TEST_PROJECT: root, TEST_PREVIEW: preview.preview_id, TEST_CORRELATION: `crash-${phase}` }, encoding: 'utf8' });
    assert.equal(child.status, null, `${phase}: child should be killed`);
    const records = JSON.parse(fs.readFileSync(path.join(storage, 'git-commit', 'records.json'), 'utf8'));
    const operation = records.find(item => item.kind === 'operation' && item.preview_id === preview.preview_id);
    assert.ok(operation, `${phase}: durable operation record missing`);
    if (phase === 'ref_updated') {
      fs.unlinkSync(path.join(root, '.git', 'index.lock'));
      fs.writeFileSync(path.join(root, 'external.txt'), 'external writer\n');
      git(root, ['add', '--', 'external.txt']);
      git(root, ['commit', '-qm', 'external concurrent writer']);
    }
    const recovered = await call(tools, 'git_commit_status', { operation_id: operation.operation_id }, s);
    assert.equal(recovered.state, expected, `${phase}: ${JSON.stringify(recovered)}`);
    assert.equal(git(root, ['rev-list', '--count', 'HEAD']), phase === 'prepared' ? '1' : (phase === 'ref_updated' ? '3' : '2'));
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('index-byte drift after ref and install is unresolved even when the tree still matches', async () => {
  const root = repo();
  fs.writeFileSync(path.join(root, 'tracked.txt'), 'exact index bytes\n');
  const s = state(root); const tools = toolsFor(s);
  const preview = await call(tools, 'git_commit_preview', { repository: '.', paths: ['tracked.txt'], message: 'exact index bytes' }, s);
  const childCode = `const { createTools, callTool } = require(${JSON.stringify(path.join(__dirname, '..', 'lib', 'tools.js'))}); const s = { projectRoot: process.env.TEST_PROJECT, skipJail: false, readOnly: false, disableShell: true, disabledTools: [], enabledAgents: [], gitCommitEnabled: true, gitCommitSupported: true, role: 'supervisor' }; const t = createTools(s, () => {}, null); callTool(t, 'git_commit', { preview_id: process.env.TEST_PREVIEW }, s);`;
  const child = spawnSync(process.execPath, ['-e', childCode], { cwd: root, env: { ...process.env, NODE_ENV: 'test', EASY_MCP_AGENT_STORAGE_DIR: storage, EASY_MCP_TEST_KILL_GIT_PHASE: 'index_installed', TEST_PROJECT: root, TEST_PREVIEW: preview.preview_id }, encoding: 'utf8' });
  try {
    assert.equal(child.status, null);
    const records = JSON.parse(fs.readFileSync(path.join(storage, 'git-commit', 'records.json'), 'utf8'));
    const operation = records.find(item => item.kind === 'operation' && item.preview_id === preview.preview_id);
    assert.ok(operation);
    fs.unlinkSync(path.join(root, '.git', 'index.lock'));
    // Change index flags, not the tree, deterministically.
    const tree = git(root, ['write-tree']);
    git(root, ['update-index', '--assume-unchanged', 'tracked.txt']);
    assert.equal(git(root, ['write-tree']), tree);
    const recovered = await call(tools, 'git_commit_status', { operation_id: operation.operation_id }, s);
    assert.equal(recovered.state, 'unknown');
    assert.equal(git(root, ['rev-list', '--count', 'HEAD']), '2');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('prepared crash becomes unresolved when approved worktree bytes are changed externally', async () => {
  const root = repo();
  fs.writeFileSync(path.join(root, 'tracked.txt'), 'approved\n');
  const s = state(root); const tools = toolsFor(s);
  const preview = await call(tools, 'git_commit_preview', { repository: '.', paths: ['tracked.txt'], message: 'approved bytes' }, s);
  const childCode = `const { createTools, callTool } = require(${JSON.stringify(path.join(__dirname, '..', 'lib', 'tools.js'))}); const s = { projectRoot: process.env.TEST_PROJECT, skipJail: false, readOnly: false, disableShell: true, disabledTools: [], enabledAgents: [], gitCommitEnabled: true, gitCommitSupported: true, role: 'supervisor' }; const t = createTools(s, () => {}, null); callTool(t, 'git_commit', { preview_id: process.env.TEST_PREVIEW }, s);`;
  const child = spawnSync(process.execPath, ['-e', childCode], { cwd: root, env: { ...process.env, NODE_ENV: 'test', EASY_MCP_AGENT_STORAGE_DIR: storage, EASY_MCP_TEST_KILL_GIT_PHASE: 'prepared', TEST_PROJECT: root, TEST_PREVIEW: preview.preview_id }, encoding: 'utf8' });
  try {
    assert.equal(child.status, null);
    const records = JSON.parse(fs.readFileSync(path.join(storage, 'git-commit', 'records.json'), 'utf8'));
    const operation = records.find(item => item.kind === 'operation' && item.preview_id === preview.preview_id);
    assert.ok(operation);
    fs.unlinkSync(path.join(root, '.git', 'index.lock'));
    fs.writeFileSync(path.join(root, 'tracked.txt'), 'external bytes\n');
    const recovered = await call(tools, 'git_commit_status', { operation_id: operation.operation_id }, s);
    assert.equal(recovered.state, 'unknown');
    assert.equal(git(root, ['rev-list', '--count', 'HEAD']), '1');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('tampered approved artifact is refused before ref mutation', async () => {
  const root = repo();
  fs.writeFileSync(path.join(root, 'tracked.txt'), 'approved bytes\n');
  const s = state(root); const tools = toolsFor(s);
  const preview = await call(tools, 'git_commit_preview', {
    repository: '.', paths: ['tracked.txt'], message: 'artifact binding'
  }, s);
  const recordsPath = path.join(storage, 'git-commit', 'records.json');
  const records = JSON.parse(fs.readFileSync(recordsPath, 'utf8'));
  const saved = records.find(item => item.id === preview.preview_id);
  const artifact = path.join(storage, 'git-commit', 'approved', saved.artifact_id, saved.paths[0].artifact_name);
  fs.writeFileSync(artifact, 'tampered bytes\n');
  const result = await call(tools, 'git_commit', {
    preview_id: preview.preview_id, correlation_key: 'artifact-binding-1'
  }, s);
  assert.equal(result.error_code, 'approved_artifact_unreadable');
  assert.equal(git(root, ['rev-parse', 'HEAD']), preview.head);
  fs.rmSync(root, { recursive: true, force: true });
});

test('successful operation replays by scope after its preview expires', async () => {
  const root = repo();
  fs.writeFileSync(path.join(root, 'tracked.txt'), 'expiry-replay\n');
  const s = state(root); const tools = toolsFor(s);
  const preview = await call(tools, 'git_commit_preview', { repository: '.', paths: ['tracked.txt'], message: 'expiry replay' }, s);
  const result = await call(tools, 'git_commit', { preview_id: preview.preview_id, correlation_key: 'expiry-replay-1' }, s);
  assert.equal(result.state, 'committed');
  const recordsPath = path.join(storage, 'git-commit', 'records.json');
  const records = JSON.parse(fs.readFileSync(recordsPath, 'utf8'));
  const savedPreview = records.find(item => item.kind === 'preview' && item.id === preview.preview_id);
  savedPreview.expires_at = '2000-01-01T00:00:00.000Z';
  fs.writeFileSync(recordsPath, JSON.stringify(records));
  const replay = await call(tools, 'git_commit', { preview_id: preview.preview_id, correlation_key: 'expiry-replay-1' }, s);
  assert.equal(replay.state, 'committed');
  assert.equal(replay.commit_hash, result.commit_hash);
  assert.equal(git(root, ['rev-list', '--count', 'HEAD']), '2');
  fs.rmSync(root, { recursive: true, force: true });
});

test('preview artifacts serialize, bound capacity, and clean abandoned staging', async () => {
  const isolatedStorage = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-git-artifacts-'));
  const previousStorage = process.env.EASY_MCP_AGENT_STORAGE_DIR;
  process.env.EASY_MCP_AGENT_STORAGE_DIR = isolatedStorage;
  const root = repo();
  const s = state(root); const tools = toolsFor(s);
  try {
    const concurrent = await Promise.all(Array.from({ length: 8 }, (_, index) => call(
      tools, 'git_commit_preview', {
        repository: '.', paths: ['tracked.txt'], message: `concurrent ${index}`
      }, s)));
    assert.equal(new Set(concurrent.map(item => item.preview_id)).size, 8);
    const artifactRoot = path.join(isolatedStorage, 'git-commit', 'approved');
    fs.mkdirSync(path.join(artifactRoot, 'preview-deadbeefdeadbeefdeadbeef.staging'), { recursive: true });
    for (let index = 0; index < 192; index += 1) {
      const result = await call(tools, 'git_commit_preview', {
        repository: '.', paths: ['tracked.txt'], message: `capacity ${index}`
      }, s);
      assert.ok(result.preview_id);
    }
    const refused = await call(tools, 'git_commit_preview', {
      repository: '.', paths: ['tracked.txt'], message: 'capacity exhausted'
    }, s);
    assert.equal(refused.error_code, 'preview_artifact_capacity_exhausted');
    assert.equal(fs.existsSync(path.join(artifactRoot, 'preview-deadbeefdeadbeefdeadbeef.staging')), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(isolatedStorage, { recursive: true, force: true });
    if (previousStorage === undefined) delete process.env.EASY_MCP_AGENT_STORAGE_DIR;
    else process.env.EASY_MCP_AGENT_STORAGE_DIR = previousStorage;
  }
});

test('artifact parent symlink fails closed without foreign cleanup', async () => {
  const isolatedStorage = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-git-symlink-'));
  const previousStorage = process.env.EASY_MCP_AGENT_STORAGE_DIR;
  process.env.EASY_MCP_AGENT_STORAGE_DIR = isolatedStorage;
  const root = repo();
  const s = state(root); const tools = toolsFor(s);
  try {
    const gitStorage = path.join(isolatedStorage, 'git-commit');
    fs.mkdirSync(gitStorage, { recursive: true });
    const preserved = path.join(gitStorage, 'approved-real');
    fs.mkdirSync(preserved);
    const approved = path.join(gitStorage, 'approved');
    fs.symlinkSync(preserved, approved, 'dir');
    const result = await call(tools, 'git_commit_preview', {
      repository: '.', paths: ['tracked.txt'], message: 'symlink boundary'
    }, s);
    assert.equal(result.error_code, 'preview_artifact_publish_failed');
    assert.equal(fs.lstatSync(approved).isSymbolicLink(), true);
    assert.equal(fs.readdirSync(preserved).length, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(isolatedStorage, { recursive: true, force: true });
    if (previousStorage === undefined) delete process.env.EASY_MCP_AGENT_STORAGE_DIR;
    else process.env.EASY_MCP_AGENT_STORAGE_DIR = previousStorage;
  }
});
