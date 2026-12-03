'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const test = require('node:test');

const fixture = path.join(__dirname, '..', 'fixtures', 'plan14-codex-worker.js');

function waitForFile(file, predicate = () => true, timeout = 3000) {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const poll = () => {
      if (fs.existsSync(file)) {
        try {
          const value = JSON.parse(fs.readFileSync(file, 'utf8'));
          if (predicate(value)) return resolve(value);
        } catch {}
      }
      if (Date.now() - started > timeout) return reject(new Error('fixture receipt timeout'));
      setTimeout(poll, 10);
    };
    poll();
  });
}

test('Plan14 receiver preserves split UTF-8, paste boundaries, and independent Enter evidence', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-plan14-receiver-'));
  const receipt = path.join(root, 'receipt.json');
  const instruction = '/tmp/easy-mcp-agent-instructions/instruction-plan14-fixture.txt';
  fs.mkdirSync(path.dirname(instruction), { recursive: true });
  fs.writeFileSync(instruction, 'deterministic receiver fixture\n', { mode: 0o600 });
  const child = spawn(process.execPath, [fixture, receipt], { stdio: ['pipe', 'ignore', 'ignore'], env: { ...process.env, ZELLIJ_PANE_ID: 'fixture-pane', ZELLIJ_SESSION_NAME: 'fixture-session' } });
  try {
    const prefix = Buffer.from(`\x1b[200~Open and read ${instruction} now delivery `);
    const utf8 = Buffer.from('✓', 'utf8');
    const suffix = Buffer.from(`\x1b[201~\r`);
    child.stdin.write(prefix);
    child.stdin.write(utf8.subarray(0, 1));
    child.stdin.write(utf8.subarray(1));
    child.stdin.end(suffix);
    const receiptValue = await waitForFile(receipt, value => value.entered === 1);
    assert.equal(receiptValue.pasted, 1);
    assert.equal(receiptValue.entered, 1);
    assert.equal(receiptValue.enter_count, 1);
    assert.equal(receiptValue.read, 1);
    assert.equal(receiptValue.pane_id, 'fixture-pane');
    assert.equal(receiptValue.received.length, 1);
    assert.equal(receiptValue.received[0].path, instruction);
    assert.equal(receiptValue.received[0].payload_digest, crypto.createHash('sha256').update(fs.readFileSync(instruction)).digest('hex'));
  } finally {
    child.kill('SIGTERM');
    try { fs.unlinkSync(instruction); } catch {}
    fs.rmSync(root, { recursive: true, force: true });
  }
});
