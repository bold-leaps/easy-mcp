'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { createZellijController } = require('../lib/zellij');

test('duplicate command and cwd do not guess a pane process identity', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-pane-association-'));
  const command = path.join(root, 'codex');
  fs.writeFileSync(command, '#!/usr/bin/env node\nsetInterval(() => {}, 1000);\n', { mode: 0o755 });
  const children = [spawn(command, ['--same'], { cwd: root, stdio: 'ignore' }), spawn(command, ['--same'], { cwd: root, stdio: 'ignore' })];
  try {
    await new Promise(resolve => setTimeout(resolve, 150));
    const panes = JSON.stringify([
      { id: 1, tab_id: 0, tab_name: 'A', pane_command: `node ${command} --same`, pane_cwd: root, is_plugin: false, exited: false, is_suppressed: false, is_selectable: true },
      { id: 2, tab_id: 0, tab_name: 'B', pane_command: `node ${command} --same`, pane_cwd: root, is_plugin: false, exited: false, is_suppressed: false, is_selectable: true }
    ]);
    const controller = createZellijController({ env: { ZELLIJ: '1', ZELLIJ_SESSION_NAME: 'association-test' }, workspaceGeneration: () => 'association-generation', execSync: (file, args) => args[0] === '--version' ? 'zellij 0.44.1' : panes, exec: async () => ({ stdout: '', stderr: '' }) });
    const target = controller.authorizationTarget('tab:0/pane:1', ['tab:0/pane:1', 'tab:0/pane:2']);
    assert.equal(target.continuity.process_lifetime, null);
  } finally {
    await Promise.all(children.map(child => new Promise(resolve => { child.once('exit', resolve); child.kill('SIGTERM'); })));
    fs.rmSync(root, { recursive: true, force: true });
  }
});
