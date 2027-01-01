'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { inventoryPolicy } = require('../lib/zellij-inventory-policy');
const { createZellijController } = require('../lib/zellij');

test('Windows inventory allows a slow complete capture and keeps it fresh', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-inventory-test-'));
  let timeout;
  const capture = async (_file, _args, options) => {
    timeout = options.timeout;
    await new Promise(resolve => setTimeout(resolve, 2100));
    return { stdout: JSON.stringify([{ id: 6, tab_id: 6, tab_name: 'WslJohn', pane_command: 'wsl' }]) };
  };
  const controller = createZellijController({
    env: { ZELLIJ: '1', ZELLIJ_SESSION_NAME: 'fixture' },
    execSync: () => 'zellij 0.46.1',
    exec: capture,
    inventoryExec: capture,
    inventoryPlatform: 'win32',
    tempRoot: root
  });
  try {
    const observation = await controller.refreshInventory();
    assert.equal(timeout, 10000);
    assert.equal(observation.complete, true);
    const snapshot = controller.snapshot({ displayOnly: true, enabledAgents: [] });
    assert.equal(snapshot.inventory.state, 'complete');
    assert.equal(snapshot.panes[0].agentId, 'tab:6/pane:6');
    assert.ok(snapshot.inventory.ageMs >= 2000);
    assert.ok(inventoryPolicy('win32').tuiMaxAgeMs >= snapshot.inventory.ageMs);
  } finally {
    controller.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('failed inventory stays incomplete and Linux retains its bounded policy', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-inventory-test-'));
  let timeout;
  const controller = createZellijController({
    env: { ZELLIJ: '1', ZELLIJ_SESSION_NAME: 'fixture' },
    execSync: () => 'zellij 0.46.1',
    inventoryExec: async (_file, _args, options) => {
      timeout = options.timeout;
      throw new Error('fixture capture failed');
    },
    inventoryPlatform: 'linux',
    tempRoot: root
  });
  try {
    const observation = await controller.capturePanesAsync();
    assert.equal(timeout, 2000);
    assert.equal(observation.complete, false);
    assert.equal(inventoryPolicy('linux').maxAgeMs, 2000);
  } finally {
    controller.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
