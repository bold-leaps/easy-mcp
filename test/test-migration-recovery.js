'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

function jsonFile(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value, null, 2), { mode: 0o600 });
}

function child(code, env, args = []) {
  const result = spawnSync(process.execPath, ['-e', code, ...args], { env: { ...process.env, ...env }, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

test('legacy task migration preserves old result paths across real process restarts', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-migration-'));
  const storage = path.join(root, 'storage');
  const legacy = path.join(root, 'legacy-tasks');
  const project = path.join(root, 'project');
  fs.mkdirSync(project, { recursive: true });
  fs.writeFileSync(path.join(project, 'kept.txt'), 'kept');
  const taskId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const staleId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const wrongId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  const symlinkId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  const missingId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
  const malformedId = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
  const invalidStateId = '11111111-1111-4111-8111-111111111111';
  const invalidTimestampId = '22222222-2222-4222-8222-222222222222';
  const now = new Date().toISOString();
  const oldResult = path.join(legacy, taskId + '.json');
  const symlinkResult = path.join(legacy, symlinkId + '.json');
  const records = [
    { task_id: taskId, request_id: 'request-old', agent_id: 'tab:1/pane:2', target_signature: '1/2', project_root: project, result_path: oldResult, created_ms: Date.now() - 10000, state: 'submitted', accepted: null, snapshots: [], verification: null, delivery: { request_id: 'request-old', delivery_state: 'submitted' } },
    { task_id: staleId, request_id: 'request-stale', agent_id: 'tab:1/pane:3', project_root: project, result_path: path.join(legacy, staleId + '.json'), created_ms: Date.now() - 1000, state: 'submitted', accepted: null, snapshots: [], verification: null },
    { task_id: wrongId, request_id: 'request-wrong', agent_id: 'tab:1/pane:4', project_root: project, result_path: oldResult, created_ms: Date.now() - 1000, state: 'submitted', accepted: null, snapshots: [], verification: null },
    { task_id: symlinkId, request_id: 'request-link', agent_id: 'tab:1/pane:5', project_root: project, result_path: symlinkResult, created_ms: Date.now() - 1000, state: 'submitted', accepted: null, snapshots: [], verification: null },
    { task_id: missingId, request_id: 'request-missing', agent_id: 'tab:1/pane:6', project_root: project, result_path: path.join(legacy, missingId + '.json'), created_ms: Date.now() - 1000, state: 'submitted', accepted: null, snapshots: [], verification: null },
    { task_id: malformedId, request_id: 'request-malformed', agent_id: 'tab:1/pane:7', project_root: project, result_path: path.join(legacy, malformedId + '.json'), created_ms: Date.now() - 1000, state: 'submitted', accepted: null, snapshots: [], verification: null }
    ,{ task_id: invalidStateId, request_id: 'request-invalid-state', agent_id: 'tab:1/pane:8', project_root: project, result_path: path.join(legacy, invalidStateId + '.json'), created_ms: Date.now() - 1000, state: 'submitted', accepted: null, snapshots: [], verification: null }
    ,{ task_id: invalidTimestampId, request_id: 'request-invalid-timestamp', agent_id: 'tab:1/pane:9', project_root: project, result_path: path.join(legacy, invalidTimestampId + '.json'), created_ms: Date.now() - 1000, state: 'submitted', accepted: null, snapshots: [], verification: null }
  ];
  jsonFile(path.join(legacy, 'registry.json'), records);
  jsonFile(oldResult, { task_id: taskId, state: 'completed', summary: 'preserve this', timestamps: { completed: now }, artifacts: ['kept.txt'] });
  jsonFile(path.join(legacy, staleId + '.json'), { task_id: staleId, state: 'completed', summary: 'stale legacy result', timestamps: { completed: now }, artifacts: [] });
  jsonFile(path.join(legacy, malformedId + '.json'), '{not-json');
  jsonFile(path.join(legacy, invalidStateId + '.json'), { task_id: invalidStateId, state: 'not-a-lifecycle-state', timestamps: { acknowledged: now } });
  jsonFile(path.join(legacy, invalidTimestampId + '.json'), { task_id: invalidTimestampId, state: 'completed', timestamps: { completed: 'use-the-current-utc-clock' } });
  fs.symlinkSync(oldResult, symlinkResult);

  const env = { EASY_MCP_AGENT_STORAGE_DIR: storage, EASY_MCP_LEGACY_TASK_ROOT: legacy };
  const modulePath = path.join(__dirname, '..', 'lib', 'agent-tasks.js');
  const readTask = 'const { getTask } = require(' + JSON.stringify(modulePath) + '); process.stdout.write(JSON.stringify(getTask(process.argv[1], process.argv[2], null, null)));';
  const first = JSON.parse(child(readTask, env, [taskId, project]));
  assert.equal(first.state, 'completed');
  assert.equal(first.result.summary, 'preserve this');
  assert.deepEqual(first.result.artifacts, ['kept.txt']);
  assert.equal(first.target_signature, 'tab:1/pane:2');

  const migrated = JSON.parse(fs.readFileSync(path.join(storage, 'tasks', 'registry.json'), 'utf8'));
  assert.ok(migrated.some(item => item.task_id === taskId && item.result_path === oldResult));

  jsonFile(path.join(legacy, 'registry.json'), [records[0]]);
  const second = JSON.parse(child(readTask, env, [taskId, project]));
  assert.equal(second.state, 'completed');
  assert.equal(second.result.summary, 'preserve this');

  const inspect = 'const { getTask } = require(' + JSON.stringify(modulePath) + '); const ids = process.argv.slice(1); process.stdout.write(JSON.stringify(ids.map(id => { try { return getTask(id, ' + JSON.stringify(project) + ', null, null); } catch (e) { return { error: e.message }; } })));';
  const statuses = JSON.parse(child(inspect, env, [wrongId, symlinkId, missingId, malformedId, invalidStateId, invalidTimestampId]));
  assert.equal(statuses[0].error, 'Unknown task_id: ' + wrongId);
  assert.equal(statuses[1].evidence, 'unsafe_result_file');
  assert.equal(statuses[2].evidence, 'result_not_written');
  assert.equal(statuses[3].evidence, 'malformed_result_json');
  assert.equal(statuses[4].evidence, 'invalid_state');
  assert.equal(statuses[5].evidence, 'invalid_timestamp_claim');
  fs.rmSync(root, { recursive: true, force: true });
});

test('legacy delivery records migrate and killed lock owners require offline recovery', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-delivery-migration-'));
  const storage = path.join(root, 'storage');
  const legacyFile = path.join(root, 'legacy-deliveries.json');
  jsonFile(legacyFile, [{ request_id: 'legacy-request', agent_id: 'tab:1/pane:2', project_root: '/tmp/project', delivery_state: 'submitted', transport_state: 'submitted' }]);
  const env = { EASY_MCP_AGENT_STORAGE_DIR: storage, EASY_MCP_LEGACY_DELIVERY_FILE: legacyFile };
  const storePath = path.join(__dirname, '..', 'lib', 'delivery-store.js');
  const load = 'const store = require(' + JSON.stringify(storePath) + '); process.stdout.write(JSON.stringify(store.load()));';
  const records = JSON.parse(child(load, env));
  assert.equal(records[0].request_id, 'legacy-request');
  assert.ok(fs.existsSync(path.join(storage, 'agent-deliveries.json')));

  const lockFile = path.join(storage, 'lock-test.json');
  const persistentPath = path.join(__dirname, '..', 'lib', 'persistent-store.js');
  const acquireAndDie = 'const { withLock } = require(' + JSON.stringify(persistentPath) + '); withLock(' + JSON.stringify(lockFile) + ', () => process.exit(0));';
  const dead = spawnSync(process.execPath, ['-e', acquireAndDie], { env: { ...process.env, ...env }, encoding: 'utf8' });
  assert.equal(dead.status, 0, dead.stderr);
  const recover = 'const { writeJson } = require(' + JSON.stringify(persistentPath) + '); writeJson(' + JSON.stringify(lockFile) + ', { recovered: true }, 10000);';
  const refused = spawnSync(process.execPath, ['-e', recover], { env: { ...process.env, ...env }, encoding: 'utf8' });
  assert.notEqual(refused.status, 0);
  fs.unlinkSync(`${lockFile}.lock`);
  assert.equal(spawnSync(process.execPath, ['-e', recover], { env: { ...process.env, ...env }, encoding: 'utf8' }).status, 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(lockFile, 'utf8')), { recovered: true });
  fs.rmSync(root, { recursive: true, force: true });
});
