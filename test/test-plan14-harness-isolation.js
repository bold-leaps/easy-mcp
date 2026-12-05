'use strict';

// Isolation controls for the recovered Plan14 campaign harnesses. These run
// without installed Zellij and without any live state: they pin opt-in
// refusal, side-effect-free imports, private instruction-root recognition,
// receiver-receipt verifiability and fail-closed release-gate arithmetic.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn, spawnSync } = require('node:child_process');
const test = require('node:test');

const repo = path.resolve(__dirname, '..');
const zellijPath = path.join(repo, 'lib', 'zellij.js');
const deliveryPath = path.join(repo, 'lib', 'delivery-store.js');

test('importing both campaign scripts loads no transport and touches no storage', () => {
  const homeBefore = process.env.HOME;
  require('../scripts/plan14-negative-cases');
  require('../scripts/plan14-production-volume');
  assert.equal(require.cache[zellijPath], undefined, 'lib/zellij must not load at import time');
  assert.equal(require.cache[deliveryPath], undefined, 'delivery-store must not bind at import time');
  assert.equal(process.env.HOME, homeBefore, 'import must not mutate ambient HOME');
});

test('the negative runner refuses to act without its explicit opt-in flag', async () => {
  const env = { ...process.env, PLAN14_RUN_NEGATIVE: undefined, EASY_MCP_ZELLIJ_BIN: path.join(os.tmpdir(), 'absent-zellij-binary') };
  const result = spawnSync(process.execPath, [path.join(repo, 'scripts', 'plan14-negative-cases.js')], { env, encoding: 'utf8', timeout: 20000 });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /PLAN14_RUN_NEGATIVE=1/);
  assert.equal(fs.existsSync(path.join(os.tmpdir(), `easy-mcp-plan14-negative-${result.pid}.json`)), false,
    'refused run must not write a result file');
});

test('the volume runner keeps its opt-in refusal and loads no transport when refused', async () => {
  const env = { ...process.env, PLAN14_RUN_PRODUCTION_VOLUME: undefined, EASY_MCP_ZELLIJ_BIN: path.join(os.tmpdir(), 'absent-zellij-binary') };
  const result = spawnSync(process.execPath, [path.join(repo, 'scripts', 'plan14-production-volume.js')], { env, encoding: 'utf8', timeout: 20000 });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /PLAN14_RUN_PRODUCTION_VOLUME=1/);
});

test('negative outcome refuses missing or malformed receiver receipts', () => {
  const { negativeReceiptOutcome } = require('../scripts/plan14-negative-cases');
  assert.deepEqual(negativeReceiptOutcome({ parseOk: false, error: 'refused', pasteAllowed: false }),
    { status: 'failed', reason: 'receiver_receipt_unverified', unexpected_effect: true });
  for (const receiptValue of [{}, [], null, { pasted: 0, entered: '0', read: 0 }, { pasted: 0, entered: 0, read: -1 }]) {
    assert.equal(negativeReceiptOutcome({ parseOk: true, receiptValue, error: 'refused', pasteAllowed: false }).status, 'failed');
  }
  assert.equal(negativeReceiptOutcome({ parseOk: true, receiptValue: { pasted: 0, entered: 0, read: 0 }, error: 'refused', pasteAllowed: false }).status, 'passed');
  const enterDuringRefusal = negativeReceiptOutcome({ parseOk: true, receiptValue: { pasted: 0, entered: 1, read: 0 }, error: 'refused', pasteAllowed: false });
  assert.equal(enterDuringRefusal.status, 'failed');
  assert.equal(enterDuringRefusal.unexpected_effect, true);
  const pasteForPasteCase = negativeReceiptOutcome({ parseOk: true, receiptValue: { pasted: 1, entered: 0, read: 0 }, error: 'refused', pasteAllowed: true });
  assert.equal(pasteForPasteCase.status, 'passed');
});

function feedWorker(t, workerFile, mode, instructionRoot, payload, until = value => (value.entered || 0) >= 1) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'emcp-harness-iso-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const receipt = path.join(root, 'receipt.json');
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(repo, 'fixtures', workerFile), receipt, mode, instructionRoot],
      { stdio: ['pipe', 'ignore', 'ignore'], env: { ...process.env, ZELLIJ_PANE_ID: 'iso-pane', ZELLIJ_SESSION_NAME: 'iso-session' } });
    let settled = false;
    const timer = setTimeout(() => { settled = true; child.kill('SIGTERM'); reject(new Error('worker receipt timeout')); }, 8000);
    child.stdin.end(payload);
    const poll = () => {
      if (settled) return;
      let value = null; let parseOk = false;
      try { value = JSON.parse(fs.readFileSync(receipt, 'utf8')); parseOk = true; } catch {}
      if (parseOk && until(value)) { settled = true; clearTimeout(timer); child.kill('SIGTERM'); return resolve({ value, receipt }); }
      setTimeout(poll, 25);
    };
    poll();
  });
}

for (const workerFile of ['plan14-negative-worker.js', 'plan14-codex-worker.js']) {
  test(`${workerFile} counts Enter in refusal modes and recognizes only the private instruction root`, async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'emcp-harness-iso-root-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const instructions = path.join(root, 'instructions');
    fs.mkdirSync(instructions, { mode: 0o700 });
    // A live-shaped external instruction and a real file inside the private
    // root: only the private one may ever be touched.
    const external = path.join(root, 'outside-instructions', 'instruction-live.txt');
    const internal = path.join(instructions, 'instruction-private.txt');
    fs.mkdirSync(path.dirname(external), { recursive: true });
    fs.writeFileSync(external, 'live storage must never be read\n', { mode: 0o600 });
    fs.writeFileSync(internal, 'private fixture instruction\n', { mode: 0o600 });

    const refusal = await feedWorker(t, workerFile, 'menu', instructions, `Open and read ${external} now\r`);
    assert.ok(refusal.value.entered >= 1, 'unexpected Enter must be counted even in a refusal mode');
    assert.equal(refusal.value.read, 0);
    assert.deepEqual(refusal.value.received, [], 'paths outside the private root must not be recognized');
    assert.equal(fs.readFileSync(external, 'utf8'), 'live storage must never be read\n');

    const inside = await feedWorker(t, workerFile, 'menu', instructions, `Open and read ${internal} now\r`,
      workerFile === 'plan14-codex-worker.js' ? v => (v.read || 0) >= 1 : undefined);
    assert.ok(inside.value.entered >= 1);
    if (workerFile === 'plan14-negative-worker.js') {
      assert.equal(inside.value.read, 0, 'refusal modes must not read even private instructions');
    } else {
      // The production-volume codex worker has no refusal modes; its lane
      // proves only that the private root is recognized at all.
      assert.equal(inside.value.read, 1);
      assert.equal(inside.value.received[0].path, internal);
    }

    const missingRootRun = await new Promise((resolve, reject) => {
      const receipt = path.join(root, 'no-arg-receipt.json');
      const child = spawn(process.execPath, [path.join(repo, 'fixtures', workerFile), receipt, 'normal'], {
        stdio: ['pipe', 'ignore', 'ignore'],
        env: { ...process.env, PLAN14_INSTRUCTION_ROOT: undefined, ZELLIJ_PANE_ID: 'iso-pane', ZELLIJ_SESSION_NAME: 'iso-session' }
      });
      const timer = setTimeout(() => { child.kill('SIGTERM'); reject(new Error('no-arg receipt timeout')); }, 8000);
      child.stdin.end(`Open and read ${internal} now\r`);
      child.on('close', () => {
        clearTimeout(timer);
        let value = {};
        try { value = JSON.parse(fs.readFileSync(receipt, 'utf8')); } catch {}
        resolve(value);
      });
    });
    assert.equal(missingRootRun.read || 0, 0);
    assert.deepEqual(missingRootRun.received || [], [], 'without an explicit private root nothing is recognized');
  });
}

test('the negative worker reads private-root instructions only in normal mode', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'emcp-harness-iso-normal-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const instructions = path.join(root, 'instructions');
  fs.mkdirSync(instructions, { mode: 0o700 });
  const internal = path.join(instructions, 'instruction-normal.txt');
  const contents = 'normal-mode private instruction\n';
  fs.writeFileSync(internal, contents, { mode: 0o600 });
  const { value } = await feedWorker(t, 'plan14-negative-worker.js', 'normal', instructions, `Open and read ${internal} now\r`, v => (v.read || 0) >= 1 || ((v.entered || 0) >= 1 && (v.pasted || 0) >= 1 && v.received && v.received.length > 0));
  assert.equal(value.read, 1);
  assert.equal(value.entered, 1, 'a single Enter must be counted exactly once');
  assert.equal(value.received[0].path, internal);
  assert.equal(value.received[0].payload_digest, crypto.createHash('sha256').update(contents).digest('hex'));
});

test('the release gate is integrated through gate-evidence assembly and stays fail-closed', () => {
  const { assembleGateEvidence, evaluateReleaseGate } = require('../scripts/plan14-production-volume');
  const session = 'easy-mcp-plan14-production-1-1';
  const p = index => `/private/instructions/instruction-${index}.txt`;
  const mk = index => ({ instruction_path: p(index), payload_digest: `d${index}`, worker: 0, pane_id: 1, session_name: session, request_id: `r${index}` });
  const perRequest = [mk(1), mk(2)];
  const goodRecords = [{ pasted: 2, entered: 2, enter_count: 2, read: 2, received: [{ path: p(1), payload_digest: 'd1' }, { path: p(2), payload_digest: 'd2' }], pane_id: 1, session_name: session }];
  const attempts = [{ outcome: 'confirmed', request_id: 'r1' }, { outcome: 'confirmed', request_id: 'r2' }];
  const base = { perRequest, session, submitted: 2, attempts, count: 2, receiptTimeouts: [] };
  const clean = assembleGateEvidence({ ...base, records: goodRecords });
  assert.equal(clean.receiver.exact_receipts, true);
  assert.equal(clean.receiver.independent_receipts, true);
  assert.equal(clean.executionCompleted, true);
  const negativeCases = Object.fromEntries(['draft', 'menu', 'busy', 'unknown', 'background', 'conflicting_paste', 'replacement_or_revocation', 'slow_or_partial_redraw', 'disconnect_or_crash']
    .map(name => [name, { source: 'real_disposable_zellij_fixture', status: 'passed', unexpected_effect: false }]));
  const gate = evaluateReleaseGate({ profile: 'strict', count: 2, eligible: 2, confirmed: clean.confirmed, submitted: 2, receiver: clean.receiver, latencyMs: { p95: 500, p99: 900 }, negativeCases, executionCompleted: clean.executionCompleted });
  assert.deepEqual(gate.reasons.filter(r => !r.startsWith('count_below')), [], 'wired receiver must satisfy every non-count gate condition');

  const crossSession = assembleGateEvidence({ ...base, records: [{ ...goodRecords[0], session_name: 'other-run' }] });
  assert.equal(crossSession.receiver.independent_receipts, false, 'receipts from another session are not independent evidence');
  assert.equal(crossSession.receiver.exact_receipts, false);

  const duplicated = assembleGateEvidence({ ...base, records: [{ pasted: 3, entered: 3, enter_count: 3, read: 3, received: [{ path: p(1), payload_digest: 'd1' }, { path: p(1), payload_digest: 'd1' }, { path: p(2), payload_digest: 'd2' }], pane_id: 1, session_name: session }] });
  assert.equal(duplicated.receiver.exact_receipts, false, 'duplicate application receipts must be rejected');
  assert.equal(duplicated.receiver.independent_receipts, false);

  const timedOut = assembleGateEvidence({ records: [{ receipt_timeout: true, pasted: 0, entered: 0, enter_count: 0, read: 0, received: [], pane_id: null, session_name: null }], ...base, receiptTimeouts: [{ worker: 0 }] });
  assert.equal(timedOut.executionCompleted, false, 'a timed-out receiver never completes the strict denominator');
  assert.equal(timedOut.receiver.independent_enter_count, false);
  assert.equal(evaluateReleaseGate({ profile: 'strict', count: 2, eligible: 2, confirmed: timedOut.confirmed, submitted: 2, receiver: timedOut.receiver, latencyMs: { p95: 500, p99: 900 }, negativeCases, executionCompleted: timedOut.executionCompleted }).pass, false);

  const openEnded = assembleGateEvidence({ ...base, records: goodRecords, attempts: [{ outcome: 'confirmed' }, { outcome: 'started' }] });
  assert.equal(openEnded.executionCompleted, false, 'non-terminal attempts fail the strict denominator closed');
  const duplicateAttempts = assembleGateEvidence({ ...base, records: goodRecords, attempts: [attempts[0], attempts[0]] });
  assert.equal(duplicateAttempts.executionCompleted, false, 'duplicate attempt ids cannot establish completion');
});

test('the negative-cases loader fails closed on unreadable evidence without touching storage', async () => {
  const env = { ...process.env, PLAN14_RUN_NEGATIVE: undefined, PLAN14_NEGATIVE_CASES_FILE: path.join(os.tmpdir(), `absent-negative-${process.pid}.json`) };
  const result = spawnSync(process.execPath, [path.join(repo, 'scripts', 'plan14-production-volume.js')], { env, encoding: 'utf8', timeout: 20000 });
  assert.equal(result.status, 2, 'the volume runner still refuses without its own opt-in flag');
  assert.match(result.stderr, /negative cases evidence unreadable/);
});

test('the release gate stays fail-closed against null, NaN and foreign evidence', () => {
  const { evaluateReleaseGate, validateReceipts } = require('../scripts/plan14-production-volume');
  const baseReceiver = { exact_receipts: true, received_count: 1000, consumed: 1000, confirmed: 1000, independent_receipts: true, pasted: 1000, entered: 1000, read: 1000, enter_count: 1000, independent_enter_count: true };
  const negativeCases = Object.fromEntries(['draft', 'menu', 'busy', 'unknown', 'background', 'conflicting_paste', 'replacement_or_revocation', 'slow_or_partial_redraw', 'disconnect_or_crash']
    .map(name => [name, { source: 'real_disposable_zellij_fixture', status: 'passed', unexpected_effect: false }]));
  const base = { profile: 'strict', count: 1000, eligible: 1000, confirmed: 1000, submitted: 1000, receiver: baseReceiver, latencyMs: { p95: 900, p99: 2000 }, negativeCases, executionCompleted: true };
  assert.equal(evaluateReleaseGate(base).pass, true);
  assert.ok(evaluateReleaseGate({ ...base, latencyMs: { p95: NaN, p99: NaN } }).reasons.includes('p95_latency_gate_failed'));
  assert.ok(evaluateReleaseGate({ ...base, latencyMs: { p95: undefined, p99: undefined } }).reasons.includes('p95_latency_gate_failed'));
  assert.ok(evaluateReleaseGate({ ...base, negativeCases: { ...negativeCases, menu: { ...negativeCases.menu, source: 'synthetic_fixture' } } })
    .reasons.some(reason => reason.startsWith('required_negative_case_missing:menu')));
  assert.ok(evaluateReleaseGate({ ...base, negativeCases: { ...negativeCases, busy: { ...negativeCases.busy, unexpected_effect: true } } })
    .reasons.some(reason => reason.startsWith('required_negative_case_missing:busy')));
  const id = index => ({ path: `/i/${index}`, payload_digest: `d${index}`, worker: 0, pane_id: 1, session_name: 's' });
  assert.equal(validateReceipts([id(1), id(2)], [id(1), id(1)]).exact, false, 'duplicate ids must not pass');
  assert.equal(validateReceipts([id(1)], [id(1), id(9)]).exact, false, 'foreign ids must not pass');
});

test('duplicate negative-case names, invalid envelopes, counters, identities and bindings all fail closed', () => {
  const gate = require('../scripts/plan14-production-volume');
  const { normalizeNegativeCases, evaluateReleaseGate, assembleGateEvidence } = gate;
  const source = 'real_disposable_zellij_fixture';
  // Duplicate names must never be masked by the last Map entry.
  const dup = normalizeNegativeCases({ cases: [
    { name: 'draft', status: 'passed', unexpected_effect: false, source },
    { name: 'draft', status: 'failed', unexpected_effect: true, source },
    ...['menu', 'busy', 'unknown', 'background', 'conflicting_paste', 'replacement', 'revocation', 'slow_partial_redraw', 'disconnect'].map(name => ({ name, status: 'passed', unexpected_effect: false, source }))
  ] });
  assert.equal(dup.draft.status, 'failed', 'a repeated case name is contradictory evidence and fails');
  assert.equal(dup.draft.unexpected_effect, true);
  // Malformed envelopes yield no usable cases.
  for (const junk of ['garbage', 42, [], [{ name: 'draft' }], { cases: 'nope' }, { cases: [null] }]) {
    const normalized = normalizeNegativeCases(junk);
    assert.ok(!normalized.draft || normalized.draft.status !== 'passed', `envelope ${JSON.stringify(junk)} must not pass`);
  }

  // Receiver counter and identity validation through assembleGateEvidence.
  const session = 'easy-mcp-plan14-production-9-9';
  const p = i => `/private/instructions/instruction-${i}.txt`;
  const mk = index => ({ instruction_path: p(index), payload_digest: `d${index}`, worker: 0, pane_id: 1, session_name: session, request_id: `r${index}` });
  const perRequest = [mk(1), mk(2)];
  const attempts = [{ outcome: 'confirmed', request_id: 'r1' }, { outcome: 'confirmed', request_id: 'r2' }];
  const base = { perRequest, session, submitted: 2, attempts, count: 2, receiptTimeouts: [] };
  const stringCounters = assembleGateEvidence({ ...base, records: [{ pasted: '2', entered: 2, enter_count: 2, read: 2, received: [{ path: p(1), payload_digest: 'd1' }, { path: p(2), payload_digest: 'd2' }], pane_id: 1, session_name: session }] });
  assert.equal(stringCounters.receiver.invalid_counters, true);
  assert.equal(stringCounters.receiver.independent_enter_count, false);
  const negativeCounters = assembleGateEvidence({ ...base, records: [{ pasted: -1, entered: 2, enter_count: 2, read: 2, received: [], pane_id: 1, session_name: session }] });
  assert.equal(negativeCounters.receiver.invalid_counters, true);

  const malformedIds = assembleGateEvidence({ ...base, records: [{ pasted: 2, entered: 2, enter_count: 2, read: 2, received: [{ path: '', payload_digest: null }, { path: p(1), payload_digest: 'd1' }, { path: p(2), payload_digest: 'd2' }], pane_id: 1, session_name: session }] });
  assert.ok(malformedIds.receiver.malformed_identities >= 1, 'empty identities must be flagged, not hashed into matching keys');
  assert.equal(malformedIds.receiver.exact_receipts, false);

  const cleanRecords = [{ pasted: 2, entered: 2, enter_count: 2, read: 2, received: [{ path: p(1), payload_digest: 'd1' }, { path: p(2), payload_digest: 'd2' }], pane_id: 1, session_name: session }];
  const malformedExpected = assembleGateEvidence({ ...base, records: cleanRecords, perRequest: [{ instruction_path: p(1), payload_digest: '', worker: 0, pane_id: 1, session_name: session, request_id: 'r1' }, mk(2)] });
  assert.ok(malformedExpected.receiver.invalid_expected >= 1, 'expected identities must also be validated');
  assert.equal(malformedExpected.receiver.exact_receipts, false);

  const foreignBinding = assembleGateEvidence({ ...base, records: [{ pasted: 2, entered: 2, enter_count: 2, read: 2, received: [{ path: p(1), payload_digest: 'd1', worker: 5 }, { path: p(2), payload_digest: 'd2' }], pane_id: 1, session_name: session }] });
  assert.equal(foreignBinding.receiver.foreign_bindings, 1, 'a self-declared conflicting worker binding must not be overwritten by the enclosing worker');
  assert.equal(foreignBinding.received.find(item => item.path === p(1)).worker, 5, 'the foreign declaration is preserved for auditing');
  assert.equal(foreignBinding.receiver.independent_receipts, false);

  // Gate-level refusals for each new failure family.
  const negatives = Object.fromEntries(['draft', 'menu', 'busy', 'unknown', 'background', 'conflicting_paste', 'replacement_or_revocation', 'slow_or_partial_redraw', 'disconnect_or_crash']
    .map(name => [name, { source, status: 'passed', unexpected_effect: false }]));
  const goodReceiver = assembleGateEvidence({ ...base, records: [{ pasted: 2, entered: 2, enter_count: 2, read: 2, received: [{ path: p(1), payload_digest: 'd1' }, { path: p(2), payload_digest: 'd2' }], pane_id: 1, session_name: session }] }).receiver;
  const gateBase = { profile: 'strict', count: 2, eligible: 2, confirmed: 2, submitted: 2, receiver: goodReceiver, latencyMs: { p95: 100, p99: 200 }, negativeCases: negatives, executionCompleted: true };
  assert.ok(evaluateReleaseGate(gateBase).reasons.every(r => r.startsWith('count_below')));
  assert.ok(evaluateReleaseGate({ ...gateBase, receiver: stringCounters.receiver }).reasons.includes('receiver_counters_invalid'));
  assert.ok(evaluateReleaseGate({ ...gateBase, receiver: malformedIds.receiver }).reasons.includes('malformed_receipt_identities'));
  assert.ok(evaluateReleaseGate({ ...gateBase, receiver: malformedExpected.receiver }).reasons.includes('malformed_receipt_identities'));
  assert.ok(evaluateReleaseGate({ ...gateBase, receiver: foreignBinding.receiver }).reasons.includes('foreign_receipt_bindings'));
  assert.ok(evaluateReleaseGate({ ...gateBase, unclassifiedFailures: 1 }).reasons.includes('unclassified_failures_present'));
  assert.ok(evaluateReleaseGate({ ...gateBase, unclassifiedFailures: NaN }).reasons.includes('unclassified_failures_present'));
  assert.ok(evaluateReleaseGate({ ...gateBase, unclassifiedFailures: -1 }).reasons.includes('unclassified_failures_present'));
  assert.ok(evaluateReleaseGate({ ...gateBase, eligible: 3 }).reasons.includes('invalid_denominators'));
  assert.ok(evaluateReleaseGate({ ...gateBase, eligible: 0, submitted: 0, confirmed: 0 }).reasons.includes('invalid_denominators'));

  // The plan ratio: >=99.9% confirmed of eligible, exact counts per confirmed.
  const ratioReceiver = (confirmedCount) => ({ exact_receipts: true, received_count: confirmedCount, consumed: confirmedCount, confirmed: confirmedCount, pasted: confirmedCount, entered: confirmedCount, read: confirmedCount, enter_count: confirmedCount, independent_enter_count: true, independent_receipts: true });
  const ratioBase = { profile: 'strict', count: 1000, eligible: 1000, submitted: 1000, latencyMs: { p95: 500, p99: 2000 }, negativeCases: negatives, executionCompleted: true, unclassifiedFailures: 0 };
  assert.equal(evaluateReleaseGate({ ...ratioBase, confirmed: 999, receiver: ratioReceiver(999) }).pass, true, '99.9% confirmed of eligible passes per plan');
  assert.ok(evaluateReleaseGate({ ...ratioBase, confirmed: 998, receiver: ratioReceiver(998) }).reasons.includes('confirmed_eligible_ratio_below_99_9_percent'));
  assert.ok(evaluateReleaseGate({ ...ratioBase, confirmed: 1001, receiver: ratioReceiver(1000) }).reasons.includes('invalid_denominators'), 'confirmed above eligible must be rejected');
  assert.ok(evaluateReleaseGate({ ...ratioBase, confirmed: 999, receiver: ratioReceiver(999), eligible: 999, submitted: 998 }).reasons.includes('invalid_denominators'), 'submitted below confirmed must be rejected');
});
