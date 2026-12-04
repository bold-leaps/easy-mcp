'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-retention-'));
process.env.EASY_MCP_AGENT_STORAGE_DIR = path.join(root, 'storage');
process.env.EASY_MCP_LEGACY_DELIVERY_FILE = path.join(root, 'legacy.json');
const store = require('../lib/delivery-store');
const { writeJson } = require('../lib/persistent-store');
const MAX_BYTES = 512 * 1024;
const pending = i => ({ request_id: 'request-' + i, agent_id: 'tab:1/pane:1',
  project_root: '/srv/app', correlation_key: 'corr-' + i, target_signature: 'sig-' + i,
  payload_hash: 'hash-' + i,
  transport_state: 'uncertain', delivery_state: 'unknown',
  enter_attempted_proof: false, failed_phase: 'paste_accepted',
  instruction_reference: { state: 'active' }, evidence: [{ state: 'paste_accepted' }] });
const settled = i => ({ ...pending(i), transport_state: 'submitted',
  delivery_state: 'submitted', instruction_reference: { state: 'reclaimed' } });
const tombstone = i => ({ ...pending(i), transport_state: 'expired',
  delivery_state: 'failed', instruction_reference: { state: 'expired' } });
const all = () => Array.from({ length: store.MAX_RECORDS }, (_, i) => pending(i));
const seed = records => writeJson(store.FILE, records, MAX_BYTES);
const bytes = () => fs.readFileSync(store.FILE);
test.after(() => fs.rmSync(root, { recursive: true, force: true }));
test.beforeEach(() => {
  fs.rmSync(store.FILE, { force: true });
  fs.rmSync(store.LEGACY_FILE, { force: true });
});

test('full unresolved journal rejects new admissions without evicting any record', () => {
  seed(all());
  const before = bytes();
  assert.throws(() => store.upsert(pending(200)), /capacity exhausted/);
  assert.deepEqual(bytes(), before);
  assert.equal(store.load().length, store.MAX_RECORDS);
  assert.ok(store.getCurrent('request-0'));
  assert.equal(store.getCurrent('request-200'), null);
});
test('retire only settled history; keep expiry tombstones and uncertain rows', () => {
  const rows = all();
  rows[0] = { ...rows[0], transport_state: 'expired', instruction_reference: { state: 'expired' } };
  rows[1] = { ...rows[1], transport_state: 'submitted', delivery_state: 'submitted' };
  seed(rows);
  store.upsert(pending(200));
  assert.ok(store.getCurrent('request-0'));
  assert.equal(store.getCurrent('request-1'), null);
  assert.ok(store.getCurrent('request-2'));
  assert.ok(store.getCurrent('request-200'));
});
test('existing record can reserve Enter at count capacity without replay', () => {
  seed(all());
  const row = store.getCurrent('request-0');
  const claimed = store.claimEnterAttempt(row.request_id, {}, { pendingRecord: row });
  assert.equal(claimed.enter_attempted_proof, true);
  assert.throws(() => store.claimEnterAttempt(row.request_id, {}), /already attempted|reserved/);
  assert.equal(store.load().length, store.MAX_RECORDS);
});
test('byte capacity also fails closed without loss of pending evidence', () => {
  seed([{ ...pending(0), payload: 'a'.repeat(450000) }]);
  const before = bytes();
  assert.throws(() => store.upsert({ ...pending(1), payload: 'b'.repeat(100000) }), /capacity exhausted/);
  assert.deepEqual(bytes(), before);
});
test('oversized legacy pending inventory stays observable and is not partially migrated', () => {
  const rows = [...all(), pending(200)];
  fs.writeFileSync(store.LEGACY_FILE, JSON.stringify(rows));
  assert.equal(store.load().length, rows.length);
  assert.equal(fs.existsSync(store.FILE), false);
  assert.throws(() => store.upsert(pending(201)), /capacity exhausted/);
  assert.equal(fs.existsSync(store.FILE), false);
  assert.equal(store.load().length, rows.length);
});
test('retired canonical history cannot be resurrected into mutable journal from legacy', () => {
  seed(all());
  fs.writeFileSync(store.LEGACY_FILE, JSON.stringify([pending('legacy')]));
  assert.throws(() => store.upsert(pending(200)), /capacity exhausted/);
  assert.equal(store.getCurrent('request-legacy'), null);
});

// A legacy journal is evidence, not a second authority. Once the canonical
// journal exists, an outstanding legacy row must become actionable inside it,
// or stay read-only for review; it must never answer for a new send, veto one,
// or block a canonical write.
test('an outstanding legacy row is promoted into the canonical journal', () => {
  seed([settled(1)]);
  fs.writeFileSync(store.LEGACY_FILE, JSON.stringify([pending('ghost')]));
  assert.ok(store.load().some(item => item.request_id === 'request-ghost'));
  const promoted = JSON.parse(bytes().toString())
    .find(item => item.request_id === 'request-ghost');
  assert.ok(promoted, 'the outstanding legacy row migrated instead of staying a shadow');
  assert.equal(promoted.migrated_from_legacy, true);
  assert.ok(store.getCurrent('request-ghost'), 'mutating paths can act on it');
  assert.ok(store.findByCorrelation('corr-ghost', '/srv/app', 'tab:1/pane:1'));
});

test('a legacy row that cannot be promoted holds no admission or mutation authority', () => {
  seed(all());
  const before = bytes();
  fs.writeFileSync(store.LEGACY_FILE, JSON.stringify([pending('ghost')]));
  store.load();
  assert.deepEqual(bytes(), before, 'a refused promotion never truncates the journal');
  assert.equal(store.findByCorrelation('corr-ghost', '/srv/app', 'tab:1/pane:1'), null,
    'an un-migrated legacy row cannot answer or veto a new send');
  assert.equal(store.getCurrent('request-ghost'), null);
  assert.throws(() => store.claimEnterAttempt('request-ghost', {}), /unknown/);
  assert.ok(store.get('request-ghost'), 'it stays visible for operator reconciliation');
});

test('a corrupt legacy journal blocks no canonical write and is left intact', () => {
  fs.writeFileSync(store.LEGACY_FILE, 'this is not json');
  store.upsert(pending(1));
  assert.deepEqual(JSON.parse(bytes().toString()).map(r => r.request_id), ['request-1']);
  assert.equal(fs.readFileSync(store.LEGACY_FILE, 'utf8'), 'this is not json');
  seed([settled(2)]);
  store.upsert(pending(3));
  assert.deepEqual(JSON.parse(bytes().toString()).map(r => r.request_id),
    ['request-2', 'request-3']);
});

test('an oversized legacy journal is refused as input without refusing new work', () => {
  const many = Array.from({ length: 4000 }, (_, i) => settled(i));
  fs.writeFileSync(store.LEGACY_FILE, JSON.stringify(many));
  assert.ok(fs.statSync(store.LEGACY_FILE).size > MAX_BYTES);
  store.upsert(pending(1));
  assert.deepEqual(JSON.parse(bytes().toString()).map(r => r.request_id), ['request-1'],
    'unreadable legacy rows are never smuggled into authority');
});

test('steady-state reads do not rewrite the durable journal', () => {
  seed([settled(1)]);
  fs.writeFileSync(store.LEGACY_FILE, JSON.stringify([pending('ghost')]));
  store.load();
  const written = bytes();
  fs.utimesSync(store.FILE, new Date(0), new Date(0));
  store.load();
  store.load();
  assert.equal(fs.statSync(store.FILE).mtimeMs, 0, 'no atomic rewrite per read');
  assert.deepEqual(bytes(), written);
});

test('a claim refused by byte capacity leaves no partial Enter proof', () => {
  seed([{ ...pending('big'), payload: 'a'.repeat(MAX_BYTES - 700) }]);
  const size = fs.statSync(store.FILE).size;
  assert.ok(size <= MAX_BYTES && size > MAX_BYTES - 400, `seeded ${size} bytes`);
  const row = store.getCurrent('request-big');
  const before = bytes();
  const claim = () => store.claimEnterAttempt('request-big', {}, { pendingRecord: row });
  assert.throws(claim, /capacity exhausted/);
  assert.deepEqual(bytes(), before, 'the durable journal is byte-identical after refusal');
  const after = store.getCurrent('request-big');
  assert.equal(after.enter_attempted_proof, false);
  assert.equal(after.enter_reservation_id, undefined);
  assert.equal(after.evidence.length, 1);
});

test('a journal of only expiry tombstones refuses new work instead of evicting it', () => {
  seed(Array.from({ length: store.MAX_RECORDS }, (_, i) => tombstone(i)));
  const before = bytes();
  assert.throws(() => store.upsert(pending(999)), /capacity exhausted/);
  assert.throws(() => store.upsert(settled(998)), /capacity exhausted/);
  assert.deepEqual(bytes(), before, 'no tombstone is silently evicted to make room');
  assert.equal(store.load().length, store.MAX_RECORDS);
});
