'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const root = path.resolve(__dirname, '..');
const packager = path.join(root, 'scripts', 'package-browser-manual.js');
const sourceSha = '1c95034ff0b746493623c32332011caef22cada6';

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
