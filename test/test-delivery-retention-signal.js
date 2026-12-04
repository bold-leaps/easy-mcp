'use strict';

// Plan 14 §5 item 7 and §10: a delivery-journal retention or capacity refusal
// must become a bounded operator diagnostic without weakening the fail-closed
// effect gate. Diagnostics carry counts, caps and reason codes only.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-retention-signal-'));
process.env.EASY_MCP_AGENT_STORAGE_DIR = path.join(root, 'storage');
process.env.EASY_MCP_LEGACY_DELIVERY_FILE = path.join(root, 'legacy.json');
const deliveryStore = require('../lib/delivery-store');
const { createZellijController } = require('../lib/zellij');
const { writeJson } = require('../lib/persistent-store');
const harness = require('./disposable-agent-harness');

const MAX_BYTES = deliveryStore.MAX_BYTES;
const MAX_RECORDS = deliveryStore.MAX_RECORDS;
const SECRET_INSTRUCTION = 'instruction-payload-never-surfaced';
const DAY_MS = 24 * 60 * 60 * 1000;

const row = (id, extra = {}) => ({
  request_id: 'request-' + id, agent_id: 'tab:1/pane:1',
  transport_state: 'uncertain', delivery_state: 'unknown',
  enter_attempted_proof: false, evidence: [{ state: 'paste_accepted' }],
  instruction_reference: { state: 'active' }, ...extra
});
const settled = id => ({
  ...row(id), transport_state: 'submitted', delivery_state: 'submitted',
  instruction_reference: { state: 'reclaimed' }
});
const journalBytes = records => Buffer.byteLength(JSON.stringify(records, null, 2));
const ageDays = (file, days) => {
  const when = new Date(Date.now() - days * DAY_MS);
  fs.utimesSync(file, when, when);
};
function agedInstructionFile(tempRoot, marker) {
  const file = path.join(tempRoot, `instruction-${Date.now() - 3 * DAY_MS}-1-${marker}.txt`);
  fs.writeFileSync(file, SECRET_INSTRUCTION, { mode: 0o600 });
  ageDays(file, 3);
  return file;
}

// Fill the journal to just under the byte cap, leaving strictly less room than
// the expiry tombstone needs, so the retention write must be refused.
function seedNearCapacity(records, growth) {
  const padRow = { ...row('pad'), pad: '' };
  const overhead = journalBytes([...records, padRow]) - journalBytes(records);
  const pad = Math.max(0, MAX_BYTES - growth + 10 - journalBytes(records) - overhead);
  writeJson(deliveryStore.FILE, [...records, { ...padRow, pad: 'p'.repeat(pad) }], MAX_BYTES);
  const size = fs.statSync(deliveryStore.FILE).size;
  assert.ok(size <= MAX_BYTES, `journal seeded to ${size} bytes`);
  assert.ok(size + growth > MAX_BYTES, 'precondition: the tombstone cannot fit');
  return size;
}

test.after(() => fs.rmSync(root, { recursive: true, force: true }));
test.beforeEach(() => {
  fs.rmSync(deliveryStore.FILE, { force: true });
  fs.rmSync(deliveryStore.LEGACY_FILE, { force: true });
});

// A journal that cannot fit the expiry tombstone must keep the instruction
// file and say so, instead of deleting evidence or staying silent.
test('a refused expiry tombstone keeps the file and surfaces bounded pressure', () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-sweep-stall-'));
  const requestId = crypto.randomUUID();
  const file = agedInstructionFile(tempRoot, 'deadbeef');
  const target = row('target', { request_id: requestId, path: file, payload: 'x'.repeat(300 * 1024) });
  const fillers = [row('f0', { payload: 'y'.repeat(50 * 1024) }),
    row('f1', { payload: 'z'.repeat(50 * 1024) })];
  const tombstone = {
    ...target, transport_state: 'expired',
    instruction_reference: { state: 'expired', path: file, reason: 'instruction_retention_limit',
      expired_at: new Date().toISOString() }
  };
  const growth = journalBytes([tombstone]) - journalBytes([target]);
  seedNearCapacity([target, ...fillers], growth);

  const before = fs.readFileSync(deliveryStore.FILE);
  const controller = createZellijController({ env: {}, tempRoot });
  const diagnostics = controller.retentionDiagnostics();
  controller.close();
  fs.rmSync(tempRoot, { recursive: true, force: true });

  assert.equal(diagnostics.sweep.stalled_files_last_sweep, 1);
  assert.equal(diagnostics.sweep.stalled_reason, 'retention_tombstone_refused_capacity');
  assert.ok(diagnostics.sweep.last_stalled_at);
  assert.equal(diagnostics.sweep.last_recovered_at, null);
  assert.equal(diagnostics.sweep.tombstoned_total, 0);
  assert.equal(diagnostics.classes.expiry_tombstones, 0);
  assert.ok(diagnostics.refusals.count >= 1);
  assert.equal(diagnostics.refusals.last.reason, 'capacity_exhausted');
  assert.doesNotMatch(JSON.stringify(diagnostics), new RegExp(SECRET_INSTRUCTION));
  assert.doesNotMatch(JSON.stringify(diagnostics), /request-|deadbeef|tab:1|instruction-/);
  assert.doesNotMatch(JSON.stringify(diagnostics), new RegExp(root.slice(1)));
});

// Capacity relief must resume the sweep, write the tombstone, and record that
// the stall recovered rather than leaving a permanent ambiguous state.
test('capacity relief reclaims the file, writes the tombstone and records recovery', () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-sweep-recover-'));
  const requestId = crypto.randomUUID();
  const file = agedInstructionFile(tempRoot, 'cafebabe');
  const target = row('target', { request_id: requestId, path: file, payload: 'x'.repeat(300 * 1024) });
  const heavy = [row('f0', { payload: 'y'.repeat(60 * 1024) }), row('f1', { payload: 'z'.repeat(60 * 1024) })];
  const expiry = { ...target, transport_state: 'expired',
    instruction_reference: { state: 'expired', path: file, reason: 'instruction_retention_limit' } };
  seedNearCapacity([target, ...heavy], journalBytes([expiry]) - journalBytes([target]));

  const stalled = createZellijController({ env: {}, tempRoot });
  const stalledView = stalled.retentionDiagnostics();
  assert.equal(stalledView.sweep.stalled_reason, 'retention_tombstone_refused_capacity');
  assert.ok(fs.existsSync(file), 'the stalled sweep kept the evidence file');

  // Retiring settled receipts is what frees room for unresolved evidence.
  writeJson(deliveryStore.FILE, [target, settled('f0'), settled('f1'), settled('pad')], MAX_BYTES);
  try { stalled.getDeliveryStatus(requestId); } catch { /* the sweep runs before observation */ }
  const diagnostics = stalled.retentionDiagnostics();
  stalled.close();

  assert.equal(diagnostics.sweep.stalled_reason, null);
  assert.ok(diagnostics.sweep.last_recovered_at, 'the recovery is recorded');
  assert.equal(diagnostics.sweep.tombstoned_total, 1);
  assert.equal(fs.existsSync(file), false, 'the file is reclaimed once its tombstone is durable');
  const durable = JSON.parse(fs.readFileSync(deliveryStore.FILE, 'utf8'));
  const tombstoned = durable.find(item => item.request_id === requestId);
  assert.equal(tombstoned.transport_state, 'expired');
  assert.equal(tombstoned.instruction_reference.state, 'expired');
  assert.equal(tombstoned.instruction_reference.reason, 'instruction_retention_limit');
  assert.ok(tombstoned.instruction_reference.expired_at);
  assert.equal(diagnostics.classes.expiry_tombstones, 1);
  assert.ok(diagnostics.classes.settled >= 1, 'retiring settled history is what freed capacity');

  // A fresh process must not claim a stall it never observed, and must still
  // see the durable tombstone that the recovered sweep wrote.
  const restarted = createZellijController({ env: {}, tempRoot });
  const afterRestart = restarted.retentionDiagnostics();
  restarted.close();
  fs.rmSync(tempRoot, { recursive: true, force: true });
  assert.equal(afterRestart.sweep.stalled_reason, null);
  assert.equal(afterRestart.sweep.last_stalled_at, null);
  assert.equal(afterRestart.classes.expiry_tombstones, 1);
});

// The signal must never soften admission: an exhausted journal still refuses
// new work and leaves the durable journal exactly as it was.
test('the retention signal leaves admission gating fail-closed', () => {
  const full = Array.from({ length: MAX_RECORDS }, (_, i) => row(i));
  writeJson(deliveryStore.FILE, full, MAX_BYTES);
  const before = fs.readFileSync(deliveryStore.FILE);
  const refusalsBefore = deliveryStore.retentionDiagnostics().refusals.count;
  assert.throws(() => deliveryStore.upsert(row('late')),
    error => error.code === deliveryStore.CAPACITY_CODE && /capacity exhausted/.test(error.message));
  assert.deepEqual(fs.readFileSync(deliveryStore.FILE), before, 'no row is evicted to admit new work');
  const diagnostics = deliveryStore.retentionDiagnostics();
  assert.equal(diagnostics.pressure, 'exhausted');
  assert.equal(diagnostics.records, MAX_RECORDS);
  assert.equal(diagnostics.classes.unresolved, MAX_RECORDS);
  assert.equal(diagnostics.refusals.count, refusalsBefore + 1);
  assert.ok(diagnostics.capacity.max_records >= MAX_RECORDS);
  assert.ok(diagnostics.capacity.max_bytes > 0);
});

// Diagnostics are bounded, total, and never a channel for evidence content.
test('retention diagnostics stay bounded and total across journal states', () => {
  const absent = deliveryStore.retentionDiagnostics();
  assert.equal(absent.pressure, 'journal_absent');
  assert.equal(absent.present, false);

  writeJson(deliveryStore.FILE, [row('a'), row('b', settled('b')), row('c', {
    transport_state: 'expired', instruction_reference: { state: 'expired' }
  })], MAX_BYTES);
  const healthy = deliveryStore.retentionDiagnostics();
  assert.equal(healthy.pressure, 'healthy');
  assert.deepEqual(healthy.classes, { unresolved: 1, expiry_tombstones: 1, settled: 1, malformed: 0 });
  const shape = Object.keys(healthy).sort();
  assert.deepEqual(shape, ['capacity', 'classes', 'observed_at', 'present', 'pressure', 'readable',
    'records', 'refusals', 'used_bytes', 'version']);

  fs.writeFileSync(deliveryStore.FILE, 'not json at all');
  const broken = deliveryStore.retentionDiagnostics();
  assert.equal(broken.readable, false);
  assert.equal(broken.pressure, 'journal_unreadable');
  assert.ok(JSON.stringify(broken).length < 900, 'diagnostics stay bounded');
  assert.doesNotMatch(JSON.stringify(broken), /not json/);
});

// The operator surface must actually carry the block, on the real server.
test('the real disposable server exposes the bounded retention block on /api/status', async () => {
  const dir = harness.tempRoot('emcp-retention-status-');
  const home = path.join(dir, 'home'), project = path.join(dir, 'project'), bin = path.join(dir, 'bin');
  fs.mkdirSync(home); fs.mkdirSync(project); fs.mkdirSync(bin);
  const panesFile = path.join(dir, 'panes.json'), modeFile = path.join(dir, 'mode');
  harness.writePanes(panesFile, []);
  harness.setTransportMode(modeFile, 'complete');
  const zellijBin = harness.writeZellijShim({ binDir: bin, panesFile, modeFile });
  const port = await harness.freePort();
  const admin = 'fixture-retention-admin';
  let child;
  try {
    child = await harness.startServer(harness.serverEnvironment({
      home, project, port, session: 'fixture-retention-status', zellijBin, admin
    }));
    const response = await harness.request(port, '/api/status', { method: 'GET', admin });
    assert.equal(response.status, 200);
    const block = response.body.delivery_retention;
    assert.ok(block, 'the operator status carries retention diagnostics');
    assert.equal(block.version, 1);
    assert.ok(['healthy', 'near_capacity', 'exhausted', 'journal_absent', 'journal_unreadable']
      .includes(block.pressure), `unexpected pressure ${block.pressure}`);
    assert.equal(typeof block.records, 'number');
    assert.equal(block.capacity.max_records, MAX_RECORDS);
    assert.ok(JSON.stringify(block).length < 900, 'the exposed block stays bounded');
    assert.doesNotMatch(JSON.stringify(block), new RegExp(String(dir).slice(1)));
    assert.doesNotMatch(JSON.stringify(block), /instruction-|tab:1|payload/);

    // The surface the operator TUI and dashboard actually poll must carry it.
    const polled = await harness.request(port, '/api/agent-status', { method: 'GET', admin });
    assert.equal(polled.status, 200);
    assert.equal(polled.body.delivery_retention?.version, 1);
    assert.ok(!('agents' in polled.body.delivery_retention), 'the block stays scoped to retention');
    assert.doesNotMatch(JSON.stringify(polled.body.delivery_retention), new RegExp(String(dir).slice(1)));
  } finally {
    await harness.stopServer(child);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
