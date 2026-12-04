'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { createTools, callTool, toolList } = require('../lib/tools');

// Keep the real runner's global configuration deterministic without changing
// the operator's Git configuration. Node isolates this test file's process.
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-git-review-home-'));
const savedHome = Object.fromEntries(['HOME', 'XDG_CONFIG_HOME', 'USERPROFILE'].map(key => [key, process.env[key]]));
process.env.HOME = home;
process.env.XDG_CONFIG_HOME = home;
process.env.USERPROFILE = home;
test.after(() => {
  for (const [key, value] of Object.entries(savedHome)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  fs.rmSync(home, { recursive: true, force: true });
});

function git(cwd, args) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  return execFileSync('git', args, {
    cwd, env: { ...env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(cwd, '.nonexistent-global-config') },
    encoding: 'utf8'
  }).trim();
}

function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-git-review-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const state = { projectRoot: root, skipJail: false, readOnly: true, disableShell: true, disabledTools: [], enabledAgents: [] };
  const tools = createTools(state, () => {}, null);
  const invoke = (args, role = 'supervisor') => callTool(tools, 'git_diff', args, state, role);
  function repo(name) {
    const dir = path.join(root, name);
    fs.mkdirSync(dir);
    git(dir, ['init', '-q']);
    git(dir, ['config', 'user.name', 'Fixture']);
    git(dir, ['config', 'user.email', 'fixture@example.invalid']);
    git(dir, ['config', 'commit.gpgsign', 'false']);
    fs.mkdirSync(path.join(dir, 'src'));
    fs.writeFileSync(path.join(dir, 'src', 'literal[1].txt'), 'baseline\n');
    fs.writeFileSync(path.join(dir, 'src', 'literal1.txt'), 'other baseline\n');
    git(dir, ['--literal-pathspecs', 'add', '--', 'src/literal[1].txt', 'src/literal1.txt']);
    git(dir, ['commit', '-qm', 'initial']);
    return dir;
  }
  return { root, state, tools, invoke, repo };
}

test('explicit repository scopes a read-only diff and literal path to one nested repo', async t => {
  const { repo, invoke, state, tools } = fixture(t);
  const a = repo('repo-a');
  const b = repo('repo-b');
  fs.writeFileSync(path.join(a, 'src', 'literal[1].txt'), 'selected-change\n');
  fs.writeFileSync(path.join(a, 'src', 'literal1.txt'), 'not-selected-change\n');
  fs.writeFileSync(path.join(b, 'src', 'literal[1].txt'), 'other-repo-change\n');
  const selected = await invoke({ repository: 'repo-a', path: 'src/literal[1].txt' });
  assert.match(selected, /\+selected-change/);
  assert.doesNotMatch(selected, /not-selected-change|other-repo-change/);
  const whole = await invoke({ repository: 'repo-a' });
  assert.match(whole, /\+not-selected-change/);
  assert.doesNotMatch(whole, /other-repo-change/);
  assert.equal(await invoke({ repository: 'repo-b', path: 'src/literal1.txt' }), '(no diff)');
  assert.equal(state.disableShell, true);
  assert.equal(state.readOnly, true);
  const entry = toolList(tools, false, state).find(item => item.name === 'git_diff');
  assert.equal(entry.inputSchema.properties.repository.type, 'string');
  assert.equal(entry.annotations.readOnlyHint, true);
  await assert.rejects(() => invoke({ repository: 'repo-a' }, 'observer'), /not available to role/);
});

test('default repository remains usable and linked worktrees resolve explicitly', async t => {
  const { root, repo, invoke, state } = fixture(t);
  const a = repo('repo-a');
  const linked = path.join(root, 'linked-worktree');
  git(a, ['worktree', 'add', '-q', '-b', 'fixture-linked', linked]);
  fs.writeFileSync(path.join(linked, 'src', 'literal1.txt'), 'linked-only\n');
  assert.match(await invoke({ repository: 'linked-worktree' }), /\+linked-only/);
  fs.writeFileSync(path.join(a, 'src', 'literal1.txt'), 'default-only\n');
  const scoped = { ...state, projectRoot: a };
  const result = await callTool(createTools(scoped, () => {}, null), 'git_diff', { path: 'src/literal1.txt' }, scoped);
  assert.match(result, /\+default-only/);
  assert.doesNotMatch(result, /linked-only/);
});

test('rejects ambiguous repository roots, traversal, metadata and escaping symlinks', async t => {
  const { root, repo, invoke, state, tools } = fixture(t);
  const a = repo('repo-a');
  const b = repo('repo-b');
  await assert.rejects(() => invoke({}), /exact Git repository root/);
  await assert.rejects(() => invoke({ repository: 'repo-a/src' }), /exact Git repository root/);
  await assert.rejects(() => invoke({ repository: 'repo-a', path: '../repo-b' }), /escapes/);
  await assert.rejects(() => invoke({ repository: 'repo-a', path: '.git/config' }), /git internals/i);
  if (process.platform !== 'win32') {
    fs.symlinkSync(b, path.join(a, 'outside'));
    await assert.rejects(() => invoke({ repository: 'repo-a', path: 'outside/src/literal1.txt' }), /escapes/);
  }
  const outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-external-metadata-')));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  const linked = path.join(root, 'external-worktree');
  git(outside, ['clone', '-q', '--no-local', a, 'repo']);
  git(path.join(outside, 'repo'), ['worktree', 'add', '-q', '-b', 'external', linked]);
  await assert.rejects(() => invoke({ repository: 'external-worktree' }), /escapes/);
  for (const name of ['git_status', 'git_log']) {
    await assert.rejects(() => callTool(tools, name, { path: 'external-worktree' }, state), /escapes/);
    await assert.rejects(() => callTool(tools, name, { path: 'repo-a/src' }, state), /exact Git repository root/);
    await assert.rejects(() => callTool(tools, name, { path: 'missing-repo' }, state), /repository directory is unavailable/);
  }
});

test('status and history use the same explicit worktree boundary without Shell', async t => {
  const { root, repo, state, tools } = fixture(t);
  const a = repo('repo-a');
  const b = repo('repo-b');
  const linked = path.join(root, 'linked-worktree');
  git(a, ['worktree', 'add', '-q', '-b', 'fixture-review', linked]);
  fs.writeFileSync(path.join(a, 'a-only.txt'), 'a\n');
  fs.writeFileSync(path.join(b, 'b-only.txt'), 'b\n');
  fs.writeFileSync(path.join(linked, 'linked-only.txt'), 'linked\n');
  git(b, ['add', '--', 'b-only.txt']);
  git(b, ['commit', '-qm', 'second repo only']);
  const status = await callTool(tools, 'git_status', { path: 'linked-worktree' }, state);
  assert.match(status, /fixture-review/);
  assert.match(status, /linked-only\.txt/);
  assert.doesNotMatch(status, /a-only|b-only/);
  const log = await callTool(tools, 'git_log', { path: 'repo-b', limit: 1 }, state);
  assert.match(log, /second repo only/);
  assert.doesNotMatch(await callTool(tools, 'git_log', { path: 'linked-worktree', limit: 1 }, state), /second repo only/);

  // Local configuration must not trigger executable filters during status.
  git(a, ['config', 'filter.fixture.clean', 'false']);
  fs.writeFileSync(path.join(a, '.gitattributes'), '*.txt filter=fixture\n');
  await assert.rejects(() => callTool(tools, 'git_status', { path: 'repo-a' }, state), /filters or unreadable configuration/);
  // History is independent of working-tree filters.
  assert.match(await callTool(tools, 'git_log', { path: 'repo-a', limit: 1 }, state), /initial/);
  assert.equal(state.readOnly, true);
  assert.equal(state.disableShell, true);
});

test('diff refuses configured filters and ignores inherited Git repository overrides', async t => {
  const { repo, invoke } = fixture(t);
  const a = repo('repo-a');
  const b = repo('repo-b');
  fs.writeFileSync(path.join(a, 'src', 'literal1.txt'), 'only-repo-a\n');
  fs.writeFileSync(path.join(b, 'src', 'literal1.txt'), 'only-repo-b\n');
  const oldDir = process.env.GIT_DIR;
  const oldWorktree = process.env.GIT_WORK_TREE;
  process.env.GIT_DIR = path.join(b, '.git');
  process.env.GIT_WORK_TREE = b;
  try {
    const diff = await invoke({ repository: 'repo-a' });
    assert.match(diff, /\+only-repo-a/);
    assert.doesNotMatch(diff, /only-repo-b/);
  } finally {
    if (oldDir === undefined) delete process.env.GIT_DIR; else process.env.GIT_DIR = oldDir;
    if (oldWorktree === undefined) delete process.env.GIT_WORK_TREE; else process.env.GIT_WORK_TREE = oldWorktree;
  }
  git(a, ['config', 'filter.fixture.clean', 'false']);
  fs.writeFileSync(path.join(a, '.gitattributes'), '*.txt filter=fixture\n');
  await assert.rejects(() => invoke({ repository: 'repo-a' }), /filters or unreadable configuration/);

  git(a, ['config', '--unset-all', 'filter.fixture.clean']);
  await assert.rejects(() => invoke({ repository: 'repo-a' }), /filters or unreadable configuration/);
});
