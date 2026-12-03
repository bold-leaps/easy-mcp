'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { discoverProcessIdentity } = require('../lib/zellij');

test('duplicate command and cwd do not guess a pane process identity', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-pane-association-'));
  const command = path.join(root, 'codex');
  fs.writeFileSync(command, '#!/usr/bin/env node\nsetInterval(() => {}, 1000);\n', { mode: 0o755 });
  const children = [spawn(command, ['--same'], { cwd: root, stdio: 'ignore' }), spawn(command, ['--same'], { cwd: root, stdio: 'ignore' })];
  try {
    await new Promise(resolve => setTimeout(resolve, 150));
    assert.equal(discoverProcessIdentity(`node ${command} --same`, root), null);
  } finally {
    await Promise.all(children.map(child => new Promise(resolve => { child.once('exit', resolve); child.kill('SIGTERM'); })));
    fs.rmSync(root, { recursive: true, force: true });
  }
});
