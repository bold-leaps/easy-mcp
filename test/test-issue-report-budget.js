'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { createReportingBudget, WINDOW_MS } = require('../lib/issue-report-budget');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-budget-'));
const previous = process.env.EASY_MCP_AGENT_STORAGE_DIR;
process.env.EASY_MCP_AGENT_STORAGE_DIR = root;
test.after(() => {
  if (previous === undefined) delete process.env.EASY_MCP_AGENT_STORAGE_DIR;
  else process.env.EASY_MCP_AGENT_STORAGE_DIR = previous;
  fs.rmSync(root, { recursive: true, force: true });
});

const scope = {
  tracker_host: 'github.example.test', repository_id: 'R_FixtureRepo',
  principal_id: 'a'.repeat(64), project_root_digest: 'b'.repeat(64)
};
const op = i => 'report-' + i.toString(16).padStart(24, '0');
const now = 2 * WINDOW_MS;
const file = path.join(root, 'issue-report-budget', 'admissions.json');
function reset() { fs.rmSync(path.dirname(file), { recursive: true, force: true }); }
function admit(i, patch = {}) {
  return createReportingBudget().admit({ scope, operation_id: op(i), limit: 2, now, ...patch });
}

test('quota is shared across principals and workspaces, isolates trackers, survives reconstruction', () => {
  reset();
  assert.deepEqual(admit(1), { admitted: true, duplicate: false, tracker_count: 1, principal_count: 1, limit: 2 });
  assert.equal(admit(1).duplicate, true);
  assert.equal(admit(2, { scope: { ...scope, principal_id: 'c'.repeat(64), project_root_digest: 'd'.repeat(64) } }).admitted, true);
  assert.equal(admit(3, { scope: { ...scope, principal_id: 'e'.repeat(64) } }).code, 'REPORT_BUDGET_EXHAUSTED');
  assert.equal(admit(4, { scope: { ...scope, repository_id: 'R_OtherRepo' } }).admitted, true);
  const stored = fs.readFileSync(file, 'utf8');
  assert.doesNotMatch(stored, /github\.example\.test|R_FixtureRepo|report-0|aaaaaa|bbbbbb/);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
});

test('same operation cannot acquire another scope; admission cannot be refunded or reset by retry', () => {
  reset();
  assert.ok(admit(1).admitted);
  assert.throws(() => admit(1, { scope: { ...scope, project_root_digest: 'c'.repeat(64) } }), { code: 'REPORT_BUDGET_SCOPE_CONFLICT' });
  assert.ok(admit(2).admitted);
  assert.equal(admit(3).admitted, false);
  assert.equal(admit(3, { now: now + WINDOW_MS - 1 }).admitted, false);
  assert.equal(admit(3, { now: now + WINDOW_MS }).admitted, true);
});

test('rollback, malformed scope, invalid policy and corrupt storage fail closed', () => {
  reset();
  admit(1);
  assert.throws(() => admit(2, { now: now - 1 }), { code: 'REPORT_BUDGET_CLOCK' });
  assert.throws(() => admit(2, { limit: 201 }), { code: 'REPORT_BUDGET_CONFIG_INVALID' });
  assert.throws(() => admit(2, { scope: { ...scope, tracker_host: 'https://other.invalid' } }), { code: 'REPORT_BUDGET_SCOPE_INVALID' });
  fs.writeFileSync(file, JSON.stringify({ version: 1, last_ms: now, entries: [{ unsafe: 'private-test-data' }] }));
  assert.throws(() => admit(2), { code: 'REPORT_BUDGET_CORRUPT' });
  fs.writeFileSync(file, '{invalid json');
  assert.throws(() => admit(2), error => error.code === 'REPORT_BUDGET_UNAVAILABLE' && !error.message.includes(root));
});

test('optional stricter per-principal limit cannot starve independent authorized reporters', () => {
  reset();
  assert.ok(admit(1, { limit: 3, principal_limit: 1 }).admitted);
  assert.equal(admit(2, { limit: 3, principal_limit: 1 }).code, 'REPORT_BUDGET_EXHAUSTED');
  assert.ok(admit(2, { scope: { ...scope, principal_id: 'c'.repeat(64) }, limit: 3, principal_limit: 1 }).admitted);
  assert.throws(() => admit(3, { limit: 2, principal_limit: 3 }), { code: 'REPORT_BUDGET_CONFIG_INVALID' });
});

test('capacity never silently evicts recent admissions; expired entries are reclaimable', () => {
  reset();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const entries = Array.from({ length: 1024 }, (_, i) => ({
    tracker: '1'.repeat(64), principal: '2'.repeat(64),
    operation: i.toString(16).padStart(64, '0'), scope: '3'.repeat(64), at_ms: now
  }));
  fs.writeFileSync(file, JSON.stringify({ version: 1, last_ms: now, entries }, null, 2));
  assert.equal(admit(1).code, 'REPORT_BUDGET_CAPACITY');
  assert.equal(JSON.parse(fs.readFileSync(file)).entries.length, 1024);
  assert.equal(admit(1, { now: now + WINDOW_MS }).admitted, true);
  assert.equal(JSON.parse(fs.readFileSync(file)).entries.length, 1);
});

test('symlink state cannot be used for quota admission', () => {
  reset();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const external = path.join(root, 'external.json');
  fs.writeFileSync(external, 'sentinel');
  fs.symlinkSync(external, file);
  assert.throws(() => admit(1), { code: 'REPORT_BUDGET_UNAVAILABLE' });
  assert.equal(fs.readFileSync(external, 'utf8'), 'sentinel');
});

test('independent processes atomically admit at most the configured tracker limit', async () => {
  reset();
  const modulePath = require.resolve('../lib/issue-report-budget');
  const results = await Promise.all(Array.from({ length: 8 }, (_, i) => new Promise((resolve, reject) => {
    const script = 'const m=require(process.argv[1]);const input=JSON.parse(process.argv[2]);process.stdout.write(JSON.stringify(m.createReportingBudget().admit(input)));';
    const input = { scope: { ...scope, principal_id: (i + 1).toString(16).repeat(64) }, operation_id: op(i), limit: 3, now };
    const child = spawn(process.execPath, ['-e', script, modulePath, JSON.stringify(input)], { env: { ...process.env, EASY_MCP_AGENT_STORAGE_DIR: root } });
    let stdout = '', stderr = '';
    child.stdout.on('data', data => { stdout += data; });
    child.stderr.on('data', data => { stderr += data; });
    child.on('error', reject);
    child.on('close', code => {
      if (code !== 0) reject(new Error('budget child failed: ' + stderr));
      else { try { resolve(JSON.parse(stdout)); } catch (error) { reject(error); } }
    });
  })));
  assert.equal(results.filter(result => result.admitted).length, 3);
  assert.equal(results.filter(result => result.code === 'REPORT_BUDGET_EXHAUSTED').length, 5);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).entries.length, 3);
});
