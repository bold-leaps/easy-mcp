'use strict';

// Opt-in production-coordinator campaign. It uses createZellijController's
// real sendMessage transaction against an isolated upstream Zellij session and
// an inert Codex-shaped PTY worker. It never evaluates or executes payloads.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn, spawnSync } = require('node:child_process');
// lib/zellij is imported lazily inside main() AFTER private storage, legacy,
// HOME and instruction roots are installed into this process environment.
// Requiring it at module load would bind deliveryStore's FILE/LEGACY_FILE
// constants to whatever the ambient environment pointed at - potentially live
// journal storage - before the campaign could isolate itself.
const {
  classifyFailure,
  enterAttemptState,
  summarizeAttempts
} = require('../lib/plan14-measurement');

if (require.main === module && process.env.PLAN14_RUN_PRODUCTION_VOLUME !== '1') {
  console.error('set PLAN14_RUN_PRODUCTION_VOLUME=1 to run this disposable campaign');
  process.exitCode = 2;
}

const binary = process.env.EASY_MCP_ZELLIJ_BIN || '/usr/local/bin/zellij';
const count = Number(process.env.PLAN14_VOLUME_COUNT || 1000);
if (!Number.isInteger(count) || count < 1 || count > 10000) throw new Error('PLAN14_VOLUME_COUNT must be 1..10000');
const profile = process.env.PLAN14_PROFILE || 'baseline-unknown-readiness';
if (!['strict', 'baseline-unknown-readiness'].includes(profile)) throw new Error('PLAN14_PROFILE must be strict or baseline-unknown-readiness');
const seed = String(process.env.PLAN14_SEED || 'plan14-release-2026-12-03');
const resultFile = process.env.PLAN14_RESULT_FILE || null;
// The strict release gate consumes negative-case evidence produced by the
// isolated negative campaign (scripts/plan14-negative-cases.js). Absence is
// tolerated at load time and fails closed inside evaluateReleaseGate.
const negativeCasesFile = process.env.PLAN14_NEGATIVE_CASES_FILE || null;
let negativeCases = {};
let negativeCasesSource = 'absent';
if (require.main === module && negativeCasesFile) {
  try {
    negativeCases = normalizeNegativeCases(JSON.parse(fs.readFileSync(negativeCasesFile, 'utf8')));
    negativeCasesSource = 'loaded';
  } catch (error) {
    negativeCases = {};
    negativeCasesSource = 'unreadable';
    process.stderr.write(`negative cases evidence unreadable: ${String(error.message || error).slice(0, 160)}\n`);
  }
}

function run(args, env) {
  return spawnSync(binary, args, { env, encoding: 'utf8', timeout: 30000 });
}
function check(result) {
  if (result.status !== 0) throw new Error(result.stderr || result.stdout || `zellij exited ${result.status}`);
}

// Recovered durable-evidence harness from campaign/final-ken-20261203
// (b812ee4/87293eb/4a6d6f0, normalized by review-lineage 6a55c41 and
// finalized at 213c788). Pure evaluation only: receipt validation, strict
// 1000-attempt release gate and atomic persistence, unit-controlled by
// test/test-plan14-production-harness.js. The campaign runner above keeps
// its current tri-state behavior unchanged.
const RELEASE_MIN_COUNT = 1000;
const RELEASE_P95_MS = 1000;
const RELEASE_P99_MS = 3000;
const REQUIRED_NEGATIVE_SCENARIOS = ['draft', 'menu', 'busy', 'unknown', 'background', 'conflicting_paste', 'replacement_or_revocation', 'slow_or_partial_redraw', 'disconnect_or_crash'];

function nearestRank(values, percentile) {
  const sorted = values.filter(Number.isFinite).slice().sort((a, b) => a - b);
  if (!sorted.length) return null;
  return sorted[Math.max(0, Math.ceil(sorted.length * percentile) - 1)];
}

function atomicWrite(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
  fs.writeFileSync(temporary, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(temporary, file);
}

function readReceiptFiles(files) {
  return files.map(file => {
    try { return { file, present: true, value: JSON.parse(fs.readFileSync(file, 'utf8')) }; }
    catch (error) { return { file, present: false, error: String(error.message || error).slice(0, 240) }; }
  });
}

function receiptIdentityKey(item) {
  return [item.path, item.payload_digest, item.worker, item.pane_id, item.session_name].map(value => String(value ?? '')).join('\0');
}

function activeWorkerCount(workers, count) {
  return Math.min(workers, count);
}

function normalizeNegativeCases(value) {
  const envelopeValid = Boolean(value) && typeof value === 'object' && !Array.isArray(value) &&
    (value.cases === undefined || (Array.isArray(value.cases) && value.cases.every(record => record && typeof record === 'object')));
  if (!envelopeValid) return Object.fromEntries(Object.keys({ draft: 1, menu: 1, busy: 1, unknown: 1, background: 1, conflicting_paste: 1, replacement_or_revocation: 1, slow_or_partial_redraw: 1, disconnect_or_crash: 1 }).map(name => [name, null]));
  const records = Array.isArray(value?.cases)
    ? value.cases
    : Object.entries(value || {}).filter(([, record]) => record && typeof record === 'object').map(([name, record]) => ({ name, ...record }));
  const nameCounts = new Map();
  for (const record of records) if (record?.name) nameCounts.set(record.name, (nameCounts.get(record.name) || 0) + 1);
  const byName = new Map();
  for (const record of records) {
    if (!record?.name) continue;
    const existing = byName.get(record.name);
    // A repeated case name is contradictory evidence, not something the last
    // entry may silently overwrite: mark it failed instead of masking.
    if (existing) byName.set(record.name, { ...existing, status: 'failed', duplicate_name: true, unexpected_effect: true });
    else byName.set(record.name, record);
  }
  const aliases = {
    draft: ['draft'],
    menu: ['menu'],
    busy: ['busy'],
    unknown: ['unknown'],
    background: ['background'],
    conflicting_paste: ['conflicting_paste'],
    replacement_or_revocation: ['replacement', 'revocation'],
    slow_or_partial_redraw: ['slow_partial_redraw'],
    disconnect_or_crash: ['disconnect']
  };
  return Object.fromEntries(Object.entries(aliases).map(([name, candidates]) => {
    const matches = candidates.map(candidate => byName.get(candidate)).filter(Boolean);
    const first = matches[0];
    const status = matches.length === candidates.length && matches.every(record => record.status === 'passed' && record.source === 'real_disposable_zellij_fixture');
    const unexpectedEffect = matches.some(record => record.unexpected_effect !== false) || matches.some(record => record.duplicate_name === true);
    return [name, first ? { ...first, status: status ? 'passed' : 'failed', unexpected_effect: unexpectedEffect } : null];
  }));
}

// A receipt identity needs usable, non-empty path and digest fields; an entry
// missing them cannot prove anything and must be flagged, not hashed into a
// colliding empty key.
function isWellFormedIdentity(item) {
  return Boolean(item) && typeof item.path === 'string' && item.path.length > 0 &&
    typeof item.payload_digest === 'string' && item.payload_digest.length > 0 &&
    item.worker != null && item.worker !== '' && item.pane_id != null && item.pane_id !== '';
}

function validateReceipts(expected, received) {
  const malformedReceived = received.filter(item => !isWellFormedIdentity(item));
  const malformedExpected = expected.filter(item => !isWellFormedIdentity(item));
  const expectedKeys = expected.map(receiptIdentityKey);
  const receivedKeys = received.map(receiptIdentityKey);
  const expectedSet = new Set(expectedKeys);
  const counts = new Map();
  for (const key of receivedKeys) counts.set(key, (counts.get(key) || 0) + 1);
  const missing = expectedKeys.filter(key => !counts.has(key));
  const duplicates = [...counts.entries()].filter(([, count]) => count > 1).map(([key]) => key);
  const foreign = receivedKeys.filter(key => !expectedSet.has(key));
  return { exact: !missing.length && !duplicates.length && !foreign.length && !malformedReceived.length && !malformedExpected.length && expectedKeys.length === receivedKeys.length, missing, duplicates, foreign, malformed: malformedReceived.length, invalid_expected: malformedExpected.length, expected: expectedKeys.length, received: receivedKeys.length };
}

// Pure gate assembly from receipt records: independent verification lives
// here so unit tests can exercise fail-closed behavior without Zellij.
function assembleGateEvidence({ records, perRequest, session, submitted, attempts, count, receiptTimeouts }) {
  const invalidRecords = records.filter(item => !item || typeof item !== 'object' ||
    !['pasted', 'entered', 'enter_count', 'read'].every(key => Number.isSafeInteger(item[key]) && item[key] >= 0) ||
    !Array.isArray(item.received));
  const countersValid = invalidRecords.length === 0;
  const counter = key => records.reduce((sum, item) => sum + (Number.isSafeInteger(item?.[key]) && item[key] >= 0 ? item[key] : 0), 0);
  // A receipt entry that self-declares a worker/pane/session binding
  // conflicting with the enclosing record keeps its own declaration: the
  // enclosing worker must not launder foreign bindings into this run.
  let foreignBindings = 0;
  const received = records.flatMap((item, index) => (Array.isArray(item?.received) ? item.received : []).map(receipt => {
    const conflict = ['worker', 'pane_id', 'session_name'].some(key => receipt?.[key] != null && receipt[key] !== (key === 'worker' ? index : item?.[key]));
    if (conflict) { foreignBindings += 1; return { ...receipt, worker: receipt.worker ?? index, pane_id: receipt.pane_id ?? item?.pane_id, session_name: receipt.session_name ?? item?.session_name }; }
    return { ...receipt, worker: index, pane_id: item?.pane_id, session_name: item?.session_name };
  }));
  const confirmedIds = new Set(attempts.filter(item => item && item.outcome === 'confirmed').map(item => item.request_id));
  const expected = perRequest.filter(item => confirmedIds.has(item.request_id)).map(item => ({ path: item.instruction_path, payload_digest: item.payload_digest, worker: item.worker, pane_id: item.pane_id, session_name: item.session_name }));
  const receiptValidation = validateReceipts(expected, received);
  const receivedKeySet = new Set(received.map(receiptIdentityKey));
  const confirmed = attempts.filter(item => item && item.outcome === 'confirmed').length;
  const receiver = { pasted: counter('pasted'), entered: counter('entered'), enter_count: counter('enter_count'), read: counter('read'), exact_receipts: receiptValidation.exact, independent_enter_count: countersValid && records.length > 0 && records.every(item => item.enter_count === item.entered && item.enter_count > 0), received, workers: records };
  receiver.received_count = received.length;
  receiver.confirmed = confirmed;
  receiver.invalid_counters = !countersValid;
  receiver.malformed_identities = receiptValidation.malformed;
  receiver.invalid_expected = receiptValidation.invalid_expected;
  receiver.foreign_bindings = foreignBindings;
  receiver.consumed = expected.filter(item => receivedKeySet.has(receiptIdentityKey(item))).length;
  receiver.independent_receipts = receiver.consumed === confirmed && receiver.exact_receipts && !foreignBindings
    && new Set(records.map(item => item?.pane_id)).size === records.length
    && records.every(item => item?.session_name === session);
  const executionCompleted = receiptTimeouts.length === 0 && attempts.length === count
    && attempts.every(item => item && item.outcome !== 'started')
    && (attempts.filter(item => item && item.outcome === 'confirmed').length + attempts.filter(item => item && item.outcome === 'refused').length) === attempts.length;
  return { received, receiptValidation, receivedKeySet, receiver, executionCompleted, confirmed };
}

// Per plan 14 p14-delivery: at least 1,000 attempts, zero duplicates/wrong
// targets/unsafe submissions (exact per-confirmed effect counts), at least
// 99.9% fixture-confirmed acceptance on eligible healthy attempts, with all
// failures classified. Ratios use integer arithmetic only.
function evaluateReleaseGate({ profile, count, eligible, confirmed, submitted, receiver, latencyMs, negativeCases = {}, executionCompleted, unclassifiedFailures = 0 }) {
  const reasons = [];
  if (executionCompleted !== true) reasons.push('execution_incomplete');
  if (profile !== 'strict') reasons.push('strict_profile_required');
  if (!Number.isSafeInteger(count) || count < RELEASE_MIN_COUNT) reasons.push(`count_below_${RELEASE_MIN_COUNT}`);
  if (!Number.isSafeInteger(eligible) || eligible < 0 || !Number.isSafeInteger(confirmed) || confirmed < 0 || confirmed > eligible || !Number.isSafeInteger(submitted) || submitted < confirmed || submitted > eligible)
    reasons.push('invalid_denominators');
  else {
    if (confirmed * 1000 < eligible * 999) reasons.push('confirmed_eligible_ratio_below_99_9_percent');
    // Exact counts against the confirmed set only: every confirmed attempt
    // carries exactly one paste, one Enter event, one Enter byte and one
    // application read, and no receiver evidence exists outside them.
    if (receiver?.invalid_counters === true) reasons.push('receiver_counters_invalid');
    if ((receiver?.malformed_identities || 0) > 0 || (receiver?.invalid_expected || 0) > 0) reasons.push('malformed_receipt_identities');
    if ((receiver?.foreign_bindings || 0) > 0) reasons.push('foreign_receipt_bindings');
    if (receiver?.exact_receipts !== true || receiver?.received_count !== confirmed || receiver?.consumed !== confirmed)
      reasons.push('required_receipts_missing_or_invalid');
    if (receiver?.independent_receipts !== true) reasons.push('independent_receipt_binding_failed');
    if (receiver?.pasted !== confirmed || receiver?.entered !== confirmed || receiver?.read !== confirmed || receiver?.enter_count !== confirmed || receiver?.independent_enter_count !== true)
      reasons.push('independent_effect_totals_failed');
  }
  if (latencyMs?.p95 == null || !Number.isFinite(latencyMs.p95) || latencyMs.p95 < 0 || latencyMs.p95 > RELEASE_P95_MS) reasons.push('p95_latency_gate_failed');
  if (latencyMs?.p99 == null || !Number.isFinite(latencyMs.p99) || latencyMs.p99 < 0 || latencyMs.p99 > RELEASE_P99_MS) reasons.push('p99_latency_gate_failed');
  if (!Number.isSafeInteger(unclassifiedFailures) || unclassifiedFailures > 0) reasons.push('unclassified_failures_present');
  for (const scenario of REQUIRED_NEGATIVE_SCENARIOS) {
    const record = negativeCases[scenario];
    if (record?.source !== 'real_disposable_zellij_fixture' || record.status !== 'passed' || record.unexpected_effect !== false) reasons.push(`required_negative_case_missing:${scenario}`);
  }
  return { pass: reasons.length === 0, reasons, thresholds: { min_count: RELEASE_MIN_COUNT, confirmed_eligible_ratio_min: 0.999, p95_ms: RELEASE_P95_MS, p99_ms: RELEASE_P99_MS, required_negative_scenarios: REQUIRED_NEGATIVE_SCENARIOS } };
}

function waitFor(checker, timeoutMs = 10000) {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const poll = () => {
      try { const value = checker(); if (value) return resolve(value); } catch {}
      if (Date.now() - started > timeoutMs) return reject(new Error('timed out waiting for production fixture'));
      setTimeout(poll, 25);
    };
    poll();
  });
}

async function main() {
  if (process.env.PLAN14_RUN_PRODUCTION_VOLUME !== '1') return;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-plan14-production-volume-'));
  const socketDir = `/tmp/emcp-pv-${process.pid}-${Date.now().toString(36)}`;
  const storage = path.join(root, 'storage');
  const project = path.join(root, 'project');
  const privateHome = path.join(root, 'home');
  const instructionRoot = path.join(root, 'instructions');
  // Install every process-global storage location BEFORE the lazy transport
  // import so no live journal, legacy file, home or shared instruction root
  // can ever be bound into the delivery-store singletons.
  fs.mkdirSync(storage, { recursive: true, mode: 0o700 });
  fs.mkdirSync(privateHome, { recursive: true, mode: 0o700 });
  fs.mkdirSync(instructionRoot, { recursive: true, mode: 0o700 });
  process.env.EASY_MCP_AGENT_STORAGE_DIR = storage;
  process.env.EASY_MCP_LEGACY_DELIVERY_FILE = path.join(root, 'legacy-agent-deliveries.json');
  process.env.HOME = privateHome;
  process.env.EASY_MCP_HOME = privateHome;
  const { createZellijController } = require('../lib/zellij');
  const workers = Number(process.env.PLAN14_VOLUME_WORKERS || 1);
  if (!Number.isInteger(workers) || workers < 1 || workers > 7) throw new Error('PLAN14_VOLUME_WORKERS must be 1..7');
  const receipts = Array.from({ length: workers }, (_, index) => path.join(root, `receipt-${index}.json`));
  const session = `easy-mcp-plan14-production-${process.pid}-${Date.now()}`;
  fs.mkdirSync(socketDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(project, { recursive: true, mode: 0o700 });
  const env = { ...process.env, ZELLIJ_SOCKET_DIR: socketDir, EASY_MCP_AGENT_STORAGE_DIR: storage, ZELLIJ: '1', ZELLIJ_SESSION_NAME: session };
  const zellijCliEnv = { ...env, ZELLIJ: undefined, ZELLIJ_SESSION_NAME: undefined };
  let child = null;
  let controller = null;
  try {
    check(run(['attach', '--create-background', session], { ...env, ZELLIJ: undefined, ZELLIJ_SESSION_NAME: undefined }));
    const worker = path.join(__dirname, '..', 'fixtures', 'plan14-codex-worker.js');
    for (const receipt of receipts) check(run(['--session', session, 'run', '--floating', '--width', '100%', '--height', '100%', '--close-on-exit', '--cwd', project, '--', process.execPath, worker, receipt, 'normal', instructionRoot], zellijCliEnv));
    const panes = () => JSON.parse(run(['--session', session, 'action', 'list-panes', '--all', '--command', '--state', '--tab', '--json'], zellijCliEnv).stdout)
      .filter(item => !item.is_plugin && !item.exited && String(item.pane_command || '').includes('plan14-codex-worker'));
    const paneList = await waitFor(() => panes().length >= workers ? panes().slice(0, workers) : null);
    const jobs = paneList.map(pane => {
      const workerIndex = receipts.findIndex(receipt => String(pane.pane_command || '').includes(receipt));
      if (workerIndex < 0) throw new Error(`pane is not bound to a known receipt: ${pane.pane_command}`);
      return { pane, workerIndex, agentId: `tab:${pane.tab_id}/pane:${pane.id}` };
    });
    // Let the disposable PTY finish its first redraw and let Zellij publish
    // the pane/process binding before the first transaction. Without this
    // settling interval the first observation can race pane publication and
    // produce a genuine unavailable-target refusal.
    await new Promise(resolve => setTimeout(resolve, 750));
    controller = createZellijController({ env, tempRoot: instructionRoot, promptAttemptRoot: path.join(privateHome, 'codex-model-prompt-attempts'), workspaceGeneration: () => 'plan14-production-generation' });
    const latencies = [];
    const perRequest = [];
    const attempts = [];
    const requestSeed = `${seed}:${session}`;
    let submitted = 0;
    let refused = 0;
    const failures = [];
    const safetyNegatives = { draft: 0, menu: 0, busy: 0, unknown: 0, background: 0, conflicting_paste: 0, replacement_or_revocation: 0, slow_or_partial_redraw: 0, disconnect_or_crash: 0 };
    const startedAt = Date.now();
    const progressEvery = Math.max(1, Number(process.env.PLAN14_PROGRESS_EVERY || 100));
    await Promise.all(jobs.map(async ({ agentId, workerIndex, pane }) => {
      for (let i = workerIndex; i < count; i += workers) {
        const requestDigest = crypto.createHash('sha256').update(`${requestSeed}:${workerIndex}:${i}`).digest('hex');
        const requestId = `${requestDigest.slice(0, 8)}-${requestDigest.slice(8, 12)}-${requestDigest.slice(12, 16)}-${requestDigest.slice(16, 20)}-${requestDigest.slice(20, 32)}`;
        const started = Date.now();
        const attempt = {
          worker: workerIndex,
          index: i,
          request_id: requestId,
          eligible: false,
          outcome: 'refused',
          phase: 'precheck',
          enter_attempted: null
        };
        attempts.push(attempt);
        try {
          const current = (await controller.statusSnapshot([agentId], agentId)).agents?.[0];
          if (!current || current.input_readiness !== 'ready' || current.interactive_menu_state === 'open' || current.composer_state === 'draft') {
            const category = current?.input_readiness === 'draft_present' ? 'draft' : current?.interactive_menu_state === 'open' ? 'menu' : current?.status === 'working' ? 'busy' : 'unknown';
            safetyNegatives[category] += 1;
            throw new Error(`eligible attempt refused by current status: ${category}`);
          }
          attempt.eligible = true;
          attempt.phase = 'paste';
          const options = { request_id: requestId, project_root: project };
          if (profile === 'baseline-unknown-readiness') {
            // Historical comparison only. The strict release profile supplies
            // no unknown-readiness override.
            options.allow_unknown_readiness = true;
            options.unknown_readiness_policy = true;
          }
          const result = await controller.sendMessage(agentId, [agentId], `production coordinator fixture delivery ${i} ✓`, options);
          if (result.delivery_state !== 'submitted') throw new Error(`unexpected delivery state ${result.delivery_state}`);
          attempt.outcome = 'confirmed';
          attempt.phase = 'submitted';
          attempt.enter_attempted = true;
          const evidence = result.evidence || [];
          const paste = evidence.find(item => item.state === 'paste_accepted')?.observed_at;
          const enter = evidence.find(item => item.state === 'enter_accepted')?.observed_at;
          if (paste && enter) latencies.push(Date.parse(enter) - Date.parse(paste));
          else latencies.push(Date.now() - started);
          const payload_digest = crypto.createHash('sha256').update(fs.readFileSync(result.path)).digest('hex');
          perRequest.push({ worker: workerIndex, index: i, agent_id: agentId, pane_id: pane.id, session_name: session, request_id: requestId, payload_digest, instruction_path: result.path, delivery_state: result.delivery_state, evidence });
          submitted += 1;
          if (submitted % progressEvery === 0) process.stderr.write(`plan14 progress profile=${profile} submitted=${submitted}/${count}\n`);
        } catch (error) {
          refused += 1;
          const delivery = controller.getDeliveryStatus(requestId) || {};
          attempt.transport_state = delivery.transport_state || null;
          attempt.failed_phase = delivery.failed_phase || null;
          attempt.enter_attempted = enterAttemptState(delivery);
        }
      }
    }));
    const sorted = latencies.filter(Number.isFinite).sort((a, b) => a - b);
    const receiptTimeouts = [];
    const records = await Promise.all(receipts.map(async (receipt, index) => {
      try {
        return await waitFor(() => fs.existsSync(receipt) && JSON.parse(fs.readFileSync(receipt, 'utf8')), 20000);
      } catch {
        receiptTimeouts.push({ worker: index });
        return { receipt_timeout: true, pasted: 0, entered: 0, enter_count: 0, read: 0, received: [], pane_id: null, session_name: null };
      }
    }));
    const received = records.flatMap((item, index) => (item.received || []).map(receipt => ({ ...receipt, worker: index, pane_id: item.pane_id, session_name: item.session_name })));
    const expected = perRequest.map(item => ({ path: item.instruction_path, payload_digest: item.payload_digest, worker: item.worker, pane_id: item.pane_id, session_name: item.session_name }));
    // Session-bound 5-field identities: a receipt from another run, pane or
    // worker, or any duplicate/foreign entry, fails validation instead of
    // being counted as independent evidence.
    const receiptValidation = validateReceipts(expected, received);
    const exactReceipts = receiptValidation.exact;
    const receivedKeySet = new Set(received.map(receiptIdentityKey));
    for (const item of perRequest) {
      const key = receiptIdentityKey({ path: item.instruction_path, payload_digest: item.payload_digest, worker: item.worker, pane_id: item.pane_id, session_name: item.session_name });
      if (receivedKeySet.has(key)) continue;
      const attempt = attempts.find(candidate => candidate.request_id === item.request_id);
      if (!attempt) continue;
      const receiverRecord = records[item.worker];
      attempt.outcome = 'refused';
      attempt.phase = 'submitted';
      attempt.failure_class = receiverRecord?.pasted
        ? 'submitted_without_application_receipt'
        : 'paste_not_received';
    }
    for (const attempt of attempts) {
      if (attempt.outcome === 'confirmed') continue;
      let delivery = {};
      try { delivery = controller.getDeliveryStatus(attempt.request_id) || {}; } catch {}
      attempt.enter_attempted = enterAttemptState(delivery);
      const receiver = records[attempt.worker]?.receipt_timeout
        ? null
        : records[attempt.worker];
      attempt.failure_class = classifyFailure(null, delivery, {
        ...attempt,
        receiver
      });
      if (failures.length < 20) failures.push({
        worker: attempt.worker,
        index: attempt.index,
        failure_class: attempt.failure_class,
        phase: attempt.phase
      });
    }
        const resource = process.resourceUsage();
    const processListing = spawnSync('ps', ['-eo', 'pid=,rss=,pcpu=,args='], { encoding: 'utf8' }).stdout || '';
    const processRows = processListing.split('\n').map(line => line.trim()).filter(line => line.includes(`easy-mcp-plan14-production-${process.pid}`) || line.includes('plan14-codex-worker'));
    const applicationProcesses = processRows.map(line => {
      const match = /^(\d+)\s+(\d+)\s+([0-9.]+)\s+(.*)$/.exec(line);
      return match ? { pid: Number(match[1]), rss_kb: Number(match[2]), cpu_percent: Number(match[3]), command: match[4].slice(0, 160) } : null;
    }).filter(Boolean);
    const measurement = summarizeAttempts(attempts);
    const { receiver, executionCompleted, confirmed: confirmedEvidence, receiptValidation: gateValidation } = assembleGateEvidence({ records, perRequest, session, submitted, attempts, count, receiptTimeouts });
    const unclassifiedFailures = attempts.filter(item => item && item.outcome !== 'confirmed' && item.eligible === true && !item.failure_class).length;
    const latencyMs = { p50: nearestRank(sorted, 0.5), p95: nearestRank(sorted, 0.95), p99: nearestRank(sorted, 0.99), max: sorted.at(-1) || null, samples: sorted.length };
    const releaseGate = evaluateReleaseGate({ profile, count, eligible: measurement.eligible, confirmed: confirmedEvidence, submitted, receiver, latencyMs, negativeCases, executionCompleted, unclassifiedFailures });
    const output = { profile, seed, run_id: session, count, workers, eligible: measurement.eligible, submitted, refused, measurement, attempts, per_request: perRequest, safety_negatives: safetyNegatives, failures, duration_ms: Date.now() - startedAt, latency_ms: latencyMs, receiver, receipt_validation: { missing: gateValidation.missing.length, duplicates: gateValidation.duplicates.length, foreign: gateValidation.foreign.length, malformed: gateValidation.malformed, invalid_expected: gateValidation.invalid_expected }, confirmed: confirmedEvidence, unclassified_failures: unclassifiedFailures, execution_completed: executionCompleted, negative_cases: negativeCases, negative_cases_source: negativeCasesSource, release_gate: releaseGate, process_metrics: { user_cpu_us: resource.userCPUTime, system_cpu_us: resource.systemCPUTime, max_rss_kb: resource.maxRSS, worker_processes: records.length, application_process_count: applicationProcesses.length, application_rss_kb: applicationProcesses.reduce((sum, item) => sum + item.rss_kb, 0), application_cpu_percent: applicationProcesses.reduce((sum, item) => sum + item.cpu_percent, 0), processes: applicationProcesses } };
    if (resultFile) atomicWrite(resultFile, output);
    const summary = { profile, seed, run_id: session, count, workers, eligible: measurement.eligible, submitted, refused, measurement, receiver: { pasted: receiver.pasted, entered: receiver.entered, enter_count: receiver.enter_count, read: receiver.read, exact_receipts: receiver.exact_receipts, independent_enter_count: receiver.independent_enter_count, consumed: receiver.consumed, independent_receipts: receiver.independent_receipts }, safety_negatives: safetyNegatives, failures: failures.slice(0, 3), duration_ms: output.duration_ms, latency_ms: output.latency_ms, execution_completed: executionCompleted, release_gate: { pass: releaseGate.pass, reasons: releaseGate.reasons }, process_metrics: output.process_metrics, result_file: resultFile };
    process.stdout.write(JSON.stringify(resultFile ? summary : output) + '\n');
    // Strict-profile runs defer the final verdict to the gate: completed
    // execution with a failed gate exits 10, incomplete execution 11.
    if (profile === 'strict' && !releaseGate.pass) process.exitCode = executionCompleted ? 10 : 11;
    else if (submitted !== count || receiver.pasted !== count || receiver.entered !== count || receiver.enter_count !== count || receiver.read !== count || !receiver.independent_enter_count || !exactReceipts) process.exitCode = 1;
  } finally {
    controller?.close();
    try { run(['kill-session', session], zellijCliEnv || env); } catch {}
    // Zellij can lose the session registry while its server and PTY children
    // are still alive (notably after concurrent startup failure). Reap only
    // processes whose command line contains this campaign's private temp root
    // or socket directory; never use a broad name-based kill.
    try {
      const listing = spawnSync('ps', ['-eo', 'pid=,args='], { encoding: 'utf8' }).stdout || '';
      const ownedPids = [];
      for (const line of listing.split('\n')) {
        const match = /^\s*(\d+)\s+(.*)$/.exec(line); if (!match) continue;
        const pid = Number(match[1]); const command = match[2];
        if (pid === process.pid || (!command.includes(root) && !command.includes(socketDir))) continue;
        ownedPids.push(pid); try { process.kill(pid, 'SIGTERM'); } catch {}
      }
      // Do not leave an orphaned PTY/server when the session registry itself
      // vanished. These PIDs are the exact private campaign set collected
      // above, not a name or user-wide process match.
      for (const pid of ownedPids) { try { process.kill(pid, 'SIGKILL'); } catch {} }
    } catch {}
    if (child && child.exitCode == null) child.kill('SIGTERM');
    fs.rmSync(socketDir, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  }
}
if (require.main === module) main().catch(error => { console.error(error.stack || error); process.exitCode = 1; });

module.exports = { nearestRank, atomicWrite, readReceiptFiles, activeWorkerCount, normalizeNegativeCases, validateReceipts, evaluateReleaseGate, assembleGateEvidence, REQUIRED_NEGATIVE_SCENARIOS };

