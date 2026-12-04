'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { APPROVED_SOURCE_SHA, assertApprovedTree, assertSafeTree } = require('../scripts/package-browser-manual');

const root = path.resolve(__dirname, '..');
const sourceSha = APPROVED_SOURCE_SHA;

test('packaging rejects altered browser input even with the approved SHA', () => {
  // Verify the real checkout against the existing pin without mutating it.
  assertApprovedTree(root, sourceSha);
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-packaging-negative-'));
  try {
    execFileSync('git', ['clone', '--quiet', '--shared', '--no-checkout', '--', root, temporary], { encoding: 'utf8' });
    execFileSync('git', ['-C', temporary, 'checkout', '--quiet', '--detach', sourceSha], { encoding: 'utf8' });
    assertApprovedTree(temporary, sourceSha);
    const altered = path.join(temporary, 'integrations/browser/dist/chrome/core.js');
    const original = fs.readFileSync(altered);
    fs.writeFileSync(altered, Buffer.concat([original, Buffer.from('\n// altered fixture\n')]));
    assert.throws(() => assertApprovedTree(temporary, sourceSha), /browser input drift from approved source tree/);
    assertApprovedTree(root, sourceSha);
  } finally {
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
