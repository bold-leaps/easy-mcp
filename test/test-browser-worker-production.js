'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { spawn } = require('node:child_process');
const core = require('../integrations/browser/src/core');

function port() { return new Promise((resolve, reject) => { const server = net.createServer(); server.listen(0, '127.0.0.1', () => { const value = server.address().port; server.close(error => error ? reject(error) : resolve(value)); }); }); }
async function start(env) {
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js'), '--no-tunnel'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  await new Promise((resolve, reject) => { const timer = setTimeout(() => reject(new Error('production server start timeout')), 5000); child.stdout.on('data', data => { if (data.toString().includes('Easy MCP server on')) { clearTimeout(timer); resolve(); } }); child.once('error', reject); });
  return child;
}
async function stop(child) { if (!child || child.exitCode != null) return; child.kill('SIGTERM'); await new Promise(resolve => { const timer = setTimeout(resolve, 3000); child.once('exit', () => { clearTimeout(timer); resolve(); }); }); }
async function json(url, options = {}) { const response = await fetch(url, { ...options, headers: { 'content-type': 'application/json', ...(options.headers || {}) } }); return { status: response.status, value: await response.json() }; }
async function mcp(origin, token, message) {
  const response = await fetch(`${origin}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify(message) });
  return { status: response.status, value: await response.json() };
}

test('production server and extension complete scoped worker review and continuation lifecycle', async () => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-worker-production-project-'));
  const storage = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-worker-production-storage-'));
  const TEST_TOKEN = 'worker-production-master-token'; const ADMIN = 'worker-production-admin'; const SERVER_ID = 'worker-production-server'; const workspaceId = fs.realpathSync(project); const observerWorkspaceId = `workspace-${require('crypto').createHash('sha256').update(workspaceId).digest('hex').slice(0, 32)}`;
  const taskId = '423e4567-e89b-42d3-a456-426614174121'; const tasks = path.join(storage, 'tasks'); fs.mkdirSync(tasks, { recursive: true });
  const resultPath = path.join(tasks, `${taskId}.json`); const accepted = { result_contract_version: 2, task_id: taskId, state: 'completed', summary: 'fixture', artifacts: [] }; fs.writeFileSync(resultPath, JSON.stringify(accepted));
  fs.writeFileSync(path.join(tasks, 'registry.json'), JSON.stringify([{ task_id: taskId, request_id: 'fixture-request', agent_id: 'browser-worker', project_root: fs.realpathSync(project), result_path: resultPath, created_ms: Date.now(), state: 'completed', accepted, snapshots: [], verification: null }]));
  const TEST_PORT = await port(); const env = { ...process.env, EASY_MCP_PORT: String(TEST_PORT), EASY_MCP_TOKEN: TEST_TOKEN, EASY_MCP_ADMIN_SECRET: ADMIN, EASY_MCP_PROJECT: project, EASY_MCP_TUNNEL: 'none', EASY_MCP_AGENT_STORAGE_DIR: storage, EASY_MCP_ENABLE_BROWSER_WORKER_BRIDGE: '1', EASY_MCP_BROWSER_SERVER_ID: SERVER_ID, EASY_MCP_ENABLE_BROWSER_COMPLETION_FEED: '1' };
  let child;
  try {
    child = await start(env); const origin = `http://127.0.0.1:${TEST_PORT}`; const admin = { 'X-Easy-Mcp-Admin': ADMIN };
    const observerScope = { server_id: SERVER_ID, workspace_id: observerWorkspaceId, project_root: fs.realpathSync(project), task_ids: [taskId] };
    const observerProvision = await json(`${origin}/api/browser-observer/provision`, { method: 'POST', headers: admin, body: JSON.stringify({ scope: observerScope, origin, origin_confirmed: true }) }); assert.equal(observerProvision.status, 200);
    const observerToken = observerProvision.value.configuration.observer_token;
    const workerProvision = await json(`${origin}/api/browser-worker/provision`, { method: 'POST', headers: admin, body: JSON.stringify({ worker_id: 'worker-production' }) }); assert.equal(workerProvision.status, 200);
    const worker = { origin, token: workerProvision.value.worker_token, serverId: SERVER_ID, workspaceId: observerWorkspaceId, workerId: 'worker-production' };
    const target = { binding_id: 'binding-production', conversation_key: 'normal:https://chatgpt.com:conversation:production' };
    const assigned = await mcp(origin, TEST_TOKEN, { jsonrpc: '2.0', id: 1.1, method: 'tools/call', params: { name: 'browser_worker_assign', arguments: { worker_id: worker.workerId, task_id: 'task-production', attempt_id: 'attempt-production-1', assignment_id: 'assignment-production-1', target, payload: { instruction_ref: 'task-production' } } } });
    assert.equal(assigned.status, 200); assert.equal(assigned.value.result.isError, false);
    const listed = await mcp(origin, worker.token, { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }); assert.equal(listed.status, 200);
    assert.deepEqual(listed.value.result.tools.map(tool => tool.name), ['browser_worker_fetch', 'browser_worker_ack', 'browser_worker_result']);
    assert.match(listed.value.result.tools[0].description, /credential.*never be requested as an argument/i);
    const forbidden = await mcp(origin, worker.token, { jsonrpc: '2.0', id: 1.5, method: 'tools/call', params: { name: 'browser_worker_assign', arguments: {} } });
    assert.equal(forbidden.value.result.isError, true); assert.match(forbidden.value.result.content[0].text, /not available to role: browser_worker/);
    const fetched = await mcp(origin, worker.token, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'browser_worker_fetch', arguments: {} } });
    assert.equal(fetched.value.result.isError, false); const assignment = JSON.parse(fetched.value.result.content[0].text).assignments[0];
    assert.equal(assignment.assignment_id, 'assignment-production-1'); assert.equal(fetched.value.result.structuredContent.assignments[0].target.conversation_key, target.conversation_key);
    const mismatchedAck = await mcp(origin, worker.token, { jsonrpc: '2.0', id: 2.5, method: 'tools/call', params: { name: 'browser_worker_ack', arguments: { assignment_id: assignment.assignment_id, revision: assignment.revision, attempt_id: assignment.attempt_id, target: { ...assignment.target, conversation_key: 'normal:https://chatgpt.com:conversation:other' } } } });
    assert.equal(mismatchedAck.value.result.isError, true); assert.match(mismatchedAck.value.result.content[0].text, /binding_conflict/);
    const ack = await mcp(origin, worker.token, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'browser_worker_ack', arguments: { assignment_id: assignment.assignment_id, revision: assignment.revision, attempt_id: assignment.attempt_id, target: assignment.target } } });
    assert.equal(ack.value.result.isError, false); const ackBody = JSON.parse(ack.value.result.content[0].text); assert.equal(ackBody.state, 'acknowledged');
    const result = await mcp(origin, worker.token, { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'browser_worker_result', arguments: { assignment_id: assignment.assignment_id, revision: ackBody.revision, attempt_id: assignment.attempt_id, target: assignment.target, outcome: 'completed', summary: 'done', result: { checkpoint: 'production-fixture' } } } });
    assert.equal(result.value.result.isError, false); assert.equal(JSON.parse(result.value.result.content[0].text).state, 'completed');
    assert.equal((await core.fetchWorkerInbox(worker))[0].assignment_id, 'assignment-production-1');
    const wakeups = await mcp(origin, TEST_TOKEN, { jsonrpc: '2.0', id: 4.5, method: 'tools/call', params: { name: 'browser_worker_wakeups', arguments: { after_cursor: 0 } } });
    assert.equal(wakeups.value.result.isError, false); assert.equal(JSON.parse(wakeups.value.result.content[0].text).events.length, 1);
    const reviewed = await mcp(origin, TEST_TOKEN, { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'browser_worker_review', arguments: { assignment_id: 'assignment-production-1', attempt_id: 'attempt-production-1', target, outcome: 'verified', evidence: 'Independent fixture review matched the exact task, attempt, scope, and destination.' } } });
    assert.equal(reviewed.status, 200); assert.equal(reviewed.value.result.isError, false); assert.equal(JSON.parse(reviewed.value.result.content[0].text).review.outcome, 'verified');
    const continuation = await mcp(origin, TEST_TOKEN, { jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'browser_worker_continue', arguments: { parent_assignment_id: 'assignment-production-1', parent_attempt_id: 'attempt-production-1', parent_target: target, task_id: 'task-production-continuation', attempt_id: 'attempt-production-2', assignment_id: 'assignment-production-2', payload: { instruction_ref: 'continuation' } } } });
    assert.equal(continuation.status, 200); assert.equal(continuation.value.result.isError, false);
    assert.equal((await core.fetchWorkerInbox(worker)).length, 2);
    assert.equal((await fetch(`${origin}/browser/completions`, { headers: { authorization: `Bearer ${observerToken}` } })).status, 200);
    assert.equal((await fetch(`${origin}/browser/completions`, { headers: { authorization: `Bearer ${worker.token}` } })).status, 403);
    assert.equal((await fetch(`${origin}/browser/worker/inbox`, { headers: { authorization: `Bearer ${observerToken}` } })).status, 403);
    await stop(child); child = await start(env);
    assert.equal((await core.fetchWorkerInbox(worker)).length, 2);
    const revoked = await json(`${origin}/api/browser-worker/revoke`, { method: 'POST', headers: admin, body: JSON.stringify({ worker_id: worker.workerId }) }); assert.equal(revoked.status, 200); assert.equal(revoked.value.revoked, true);
    await assert.rejects(() => core.fetchWorkerInbox(worker), /HTTP 401/);
  } finally { await stop(child); fs.rmSync(project, { recursive: true, force: true }); fs.rmSync(storage, { recursive: true, force: true }); }
});
