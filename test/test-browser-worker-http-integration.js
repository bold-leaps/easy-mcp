'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const core = require('../integrations/browser/src/core');

function loadInbox(storage) {
  const previous = process.env.EASY_MCP_AGENT_STORAGE_DIR;
  process.env.EASY_MCP_AGENT_STORAGE_DIR = storage;
  delete require.cache[require.resolve('../lib/persistent-store')];
  delete require.cache[require.resolve('../lib/browser-worker-inbox')];
  const inbox = require('../lib/browser-worker-inbox');
  return { inbox, restore() { if (previous === undefined) delete process.env.EASY_MCP_AGENT_STORAGE_DIR; else process.env.EASY_MCP_AGENT_STORAGE_DIR = previous; } };
}

async function body(req) {
  const chunks = []; for await (const chunk of req) chunks.push(chunk); return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
}

test('disposable HTTP worker bridge survives reconnect/reload, emits wakeups, and revocation stops extension access', async () => {
  const storage = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-browser-worker-http-')); const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-browser-worker-project-')); const state = { browserWorkerBridgeEnabled: true, browserServerId: 'server-http' }; const workspaceId = 'workspace-http';
  let loaded = loadInbox(storage); const server = http.createServer(async (req, res) => {
    const send = (status, value) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)); };
    try {
      if (req.url === '/api/browser-worker/provision' && req.method === 'POST') return send(200, loaded.inbox.provision({ state, projectRoot, workspaceId, workerId: 'worker-http' }));
      if (req.url === '/api/browser-worker/assign' && req.method === 'POST') { const value = await body(req); return send(200, loaded.inbox.publish({ state, projectRoot, workspaceId, workerId: value.worker_id, taskId: value.task_id, attemptId: value.attempt_id, assignmentId: value.assignment_id, target: value.target, payload: value.payload })); }
      if (req.url === '/api/browser-worker/revoke' && req.method === 'POST') { const value = await body(req); return send(200, loaded.inbox.revoke({ state, workerId: value.worker_id })); }
      const token = String(req.headers.authorization || '').replace(/^Bearer\s+/, ''); const principal = loaded.inbox.authenticate(token, state);
      if (req.url === '/browser/worker/inbox' && req.method === 'GET') return principal ? send(200, { protocol_version: 1, assignments: loaded.inbox.inbox({ principal }) }) : send(401, { error: 'unauthorized' });
      if ((req.url === '/browser/worker/ack' || req.url === '/browser/worker/result') && req.method === 'POST') { if (!principal) return send(401, { error: 'unauthorized' }); const value = await body(req); return send(200, loaded.inbox.update({ principal, assignmentId: value.assignment_id, revision: value.revision, kind: req.url.endsWith('/ack') ? 'ack' : 'result', outcome: value.outcome, summary: value.summary, result: value.result })); }
      if (req.url.startsWith('/api/browser-worker/wakeups') && req.method === 'GET') return send(200, loaded.inbox.wakeups({ state, projectRoot, workspaceId, afterCursor: new URL(`http://localhost${req.url}`).searchParams.get('after_cursor') || 0 }));
      return send(404, { error: 'not_found' });
    } catch (error) { return send(400, { error: error.message }); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); const origin = `http://127.0.0.1:${server.address().port}`;
  try {
    const provision = await fetch(`${origin}/api/browser-worker/provision`, { method: 'POST' }).then(response => response.json());
    const assignment = await fetch(`${origin}/api/browser-worker/assign`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ worker_id: 'worker-http', task_id: 'task-http', attempt_id: 'attempt-http-1', assignment_id: 'assignment-http', target: { binding_id: 'binding-http', conversation_key: 'normal:https://chatgpt.com:conversation:abc' }, payload: { instruction_ref: 'task-http' } }) }).then(response => response.json());
    const credentials = { origin, token: provision.worker_token, serverId: 'server-http', workspaceId, workerId: 'worker-http' };
    assert.equal((await core.fetchWorkerInbox(credentials))[0].attempt_id, 'attempt-http-1');
    const ack = await core.updateWorkerAssignment({ ...credentials, assignmentId: assignment.assignment_id, revision: 1, kind: 'ack' }); assert.equal(ack.state, 'acknowledged');
    const result = await core.updateWorkerAssignment({ ...credentials, assignmentId: assignment.assignment_id, revision: ack.revision, kind: 'result', outcome: 'completed', summary: 'worker finished', result: { checkpoint: 'commit-http' } }); assert.equal(result.state, 'completed');
    const wakeups = await fetch(`${origin}/api/browser-worker/wakeups?after_cursor=0`).then(response => response.json()); assert.equal(wakeups.events[0].attempt_id, 'attempt-http-1'); assert.equal(wakeups.events[0].payload.result.checkpoint, 'commit-http');
    loaded.restore(); loaded = loadInbox(storage); assert.equal((await core.fetchWorkerInbox(credentials)).length, 1);
    loaded.inbox.revoke({ state, workerId: 'worker-http' }); await assert.rejects(() => core.fetchWorkerInbox(credentials), /HTTP 401/);
  } finally { loaded.restore(); await new Promise(resolve => server.close(resolve)); fs.rmSync(storage, { recursive: true, force: true }); fs.rmSync(projectRoot, { recursive: true, force: true }); }
});
