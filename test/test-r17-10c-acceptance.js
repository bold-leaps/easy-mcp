'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'emcp-r17-10c-'));
process.env.EASY_MCP_AGENT_STORAGE_DIR = path.join(root, 'storage');
process.env.EASY_MCP_LEGACY_DELIVERY_FILE = path.join(root, 'legacy.json');

const { createZellijController } = require('../lib/zellij');

test.after(() => fs.rmSync(root, { recursive: true, force: true }));

function paneJson() {
  return JSON.stringify([{
    id: 1,
    tab_id: 1,
    tab_name: 'fixture',
    title: 'codex',
    pane_command: 'codex',
    pane_cwd: '/fixture',
    process_identity: {
      family: 'codex',
      pid: 4242,
      start_time_ticks: 123,
      source: 'fixture'
    },
    is_plugin: false,
    exited: false,
    is_held: false,
    is_selectable: true
  }]);
}

function controller(t, inventory) {
  const tempRoot = fs.mkdtempSync(path.join(root, 'instructions-'));
  const effects = [];
  const panes = paneJson();
  const instance = createZellijController({
    env: { ZELLIJ: '1', ZELLIJ_SESSION_NAME: 'fixture-r17-10c' },
    tempRoot,
    workspaceGeneration: () => 'generation',
    execSync: (_file, args) => args[0] === '--version' ? 'zellij 0.44.1' : panes,
    inventoryExec: async () => inventory(),
    exec: async (_file, args) => {
      if (args.includes('list-panes')) return { stdout: panes, stderr: '' };
      if (args.includes('paste') || args.includes('write')) {
        effects.push(args.includes('paste') ? 'paste' : 'enter');
      }
      if (args.includes('dump-screen')) {
        return {
          stdout: '› Ask Codex to do anything\n' +
            'GPT-5 medium · /fixture · ? for shortcuts',
          stderr: ''
        };
      }
      return { stdout: '', stderr: '' };
    }
  });
  t.after(() => instance.close());
  t.after(() => fs.rmSync(tempRoot, { recursive: true, force: true }));
  return { instance, effects, panes };
}

test('one complete observation advances inventory generation exactly once', async t => {
  const fixture = controller(t, () => ({ stdout: fixture.panes }));

  await fixture.instance.refreshInventory();

  const snapshot = fixture.instance.snapshot({
    displayOnly: true,
    enabledAgents: ['tab:1/pane:1']
  });
  assert.equal(snapshot.inventory.generation, 1);
  assert.equal(snapshot.inventory.complete, true);
});

test('a stale cached pane cannot authorize a send after fresh inventory fails', async t => {
  let failInventory = false;
  const fixture = controller(t, () => {
    if (failInventory) return Promise.reject(new Error('stalled inventory'));
    return { stdout: fixture.panes };
  });
  await fixture.instance.refreshInventory();
  assert.equal(fixture.instance.snapshot({ displayOnly: true }).panes.length, 1);

  failInventory = true;

  await assert.rejects(
    fixture.instance.sendMessage(
      'tab:1/pane:1',
      ['tab:1/pane:1'],
      'fixture task',
      { project_root: '/fixture', request_id: 'r17-10c-stale' }
    ),
    /pane is no longer available|inventory/
  );
  assert.deepEqual(fixture.effects, []);
});
