'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { assertSafeTree } = require('../scripts/package-browser-manual');

const root = path.resolve(__dirname, '..');
const packager = path.join(root, 'scripts', 'package-browser-manual.js');
const sourceSha = 'ea6dac84b493d5bce6118afa0edd4a2e6bb8cdbf';

test('packaging rejects altered browser input even with the approved SHA', () => {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-packaging-negative-'));
  const altered = path.join(root, 'integrations/browser/dist/chrome/core.js');
  const original = fs.readFileSync(altered);
  try {
    fs.writeFileSync(altered, Buffer.concat([original, Buffer.from('\n// altered fixture\n')]));
    const result = spawnSync(process.execPath, [packager, '--source-sha', sourceSha, '--output', temporary], { cwd: root, encoding: 'utf8' });
    assert.notEqual(result.status, 0);
    assert.match(`${result.stdout}\n${result.stderr}`, /browser input drift from approved source tree/);
  } finally {
    fs.writeFileSync(altered, original);
    fs.rmSync(temporary, { recursive: true, force: true });
  }
});

test('packaging rejects swapped or mixed Chrome and Firefox manifest identities', () => {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-packaging-manifest-'));
  const chrome = path.join(temporary, 'chrome'); const firefox = path.join(temporary, 'firefox');
  fs.cpSync(path.join(root, 'integrations/browser/dist/chrome'), chrome, { recursive: true }); fs.cpSync(path.join(root, 'integrations/browser/dist/firefox'), firefox, { recursive: true });
  try {
    fs.copyFileSync(path.join(firefox, 'manifest.json'), path.join(chrome, 'manifest.json'));
    assert.throws(() => assertSafeTree(chrome, 'chrome'), /invalid chrome manifest identity/);
    fs.copyFileSync(path.join(root, 'integrations/browser/dist/chrome/manifest.json'), path.join(chrome, 'manifest.json'));
    fs.copyFileSync(path.join(root, 'integrations/browser/dist/chrome/manifest.json'), path.join(firefox, 'manifest.json'));
    assert.throws(() => assertSafeTree(firefox, 'firefox'), /invalid firefox manifest identity/);
  } finally { fs.rmSync(temporary, { recursive: true, force: true }); }
});
