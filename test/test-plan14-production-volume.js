'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const test = require('node:test');
const {
  FAILURE_CLASSES,
  classifyFailure,
  enterAttemptState,
  summarizeAttempts
} = require('../lib/plan14-measurement');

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

test('Plan14 measurement keeps eligible denominators and bounded failure classes', () => {
  const attempts = [
    { eligible: false, outcome: 'refused', enter_attempted: null, failure_class: 'precheck_refused' },
    { eligible: true, outcome: 'confirmed', enter_attempted: true },
    { eligible: true, outcome: 'refused', enter_attempted: null, failure_class: 'composer_not_rendered' }
  ];
  const summary = summarizeAttempts(attempts);
  assert.deepEqual(summary, {
    total: 3,
    eligible: 2,
    confirmed: 1,
    refused: 2,
    eligible_failures: 1,
    denominator_invariants: { valid: true, violations: [] },
    failure_classes: Object.fromEntries(
      FAILURE_CLASSES.map(name => [
        name,
        name === 'precheck_refused' || name === 'composer_not_rendered'
          ? 1
          : 0
      ])
    )
  });
  assert.equal(
    classifyFailure(new Error('misleading prose'), {
      failed_phase: 'paste_accepted',
      evidence: [{ state: 'paste_accepted' }]
    }, {
      eligible: true,
      receiver: { pasted: 1, entered: 0, read: 0 }
    }),
    'enter_never_attempted'
  );
  assert.equal(
    classifyFailure(new Error('misleading prose'), {
      failed_phase: 'paste_accepted'
    }, {
      eligible: true,
      receiver: { pasted: 0, entered: 0, read: 0 }
    }),
    'paste_not_received'
  );
  const matrix = [
    [null, {}, { eligible: false }, 'precheck_refused'],
    [null, {}, { eligible: true, paste_exit_code: 1 }, 'paste_ipc_error'],
    [null, {}, { eligible: true, composer_rendered: false }, 'composer_not_rendered'],
    [null, {}, { eligible: true, composer_parser_mismatch: true }, 'composer_parser_mismatch'],
    [null, {}, { eligible: true, authorization_identity_invalidated: true }, 'authorization_identity_invalidated'],
    [{ pasted: 1, entered: 0, read: 0 }, { failed_phase: 'paste_accepted', evidence: [{ state: 'paste_accepted' }] }, 'enter_never_attempted'],
    [{ pasted: 1, entered: 0, read: 0 }, { failed_phase: 'enter_attempted', enter_attempted_proof: true }, 'enter_attempted_unconfirmed'],
    [{ pasted: 1, entered: 1, read: 0 }, {}, 'enter_arrived_receiver_not_submitted'],
    [{ pasted: 1, entered: 1, read: 1 }, {}, { eligible: true, application_receipt: false }, 'submitted_without_application_receipt'],
    [null, { failed_phase: 'paste_accepted' }, 'unknown'],
    [{ pasted: 1, entered: 1, read: 1 }, {}, 'unknown']
  ];
  for (const [receiver, delivery, context, expectedValue] of matrix) {
    const expected = expectedValue || context;
    const options = expectedValue ? context : { eligible: true, receiver };
    assert.equal(
      classifyFailure(new Error('ignored'), delivery, { ...options, receiver }),
      expected
    );
  }
  assert.equal(
    summarizeAttempts([
      { eligible: false, outcome: 'confirmed', enter_attempted: true },
      { eligible: true, outcome: 'refused', enter_attempted: null, failure_class: 'unknown' }
    ]).denominator_invariants.valid,
    false
  );
  assert.equal(enterAttemptState({ transport_state: 'uncertain' }), null);
  assert.equal(enterAttemptState({
    failed_phase: 'paste_accepted',
    evidence: [{ state: 'paste_accepted' }]
  }), false);
  assert.equal(enterAttemptState({
    transport_state: 'enter_attempted',
    enter_attempted_proof: true
  }), true);
});

test('Plan14 receiver preserves split UTF-8, paste boundaries, and independent Enter evidence', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-plan14-receiver-'));
  const receipt = path.join(root, 'receipt.json');
  const instructionRoot = path.join(root, 'instructions');
  fs.mkdirSync(instructionRoot, { recursive: true, mode: 0o700 });
  const instruction = path.join(instructionRoot, 'instruction-plan14-fixture.txt');
  fs.writeFileSync(instruction, 'deterministic receiver fixture\n', { mode: 0o600 });
  const child = spawn(process.execPath, [fixture, receipt, 'normal', instructionRoot], { stdio: ['pipe', 'ignore', 'ignore'], env: { ...process.env, ZELLIJ_PANE_ID: 'fixture-pane', ZELLIJ_SESSION_NAME: 'fixture-session' } });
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
