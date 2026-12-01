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
  let revokeBeforeUpdate = false; let loaded = loadInbox(storage); const server = http.createServer(async (req, res) => {
    const send = (status, value) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)); };
    try {
      if (req.url === '/api/browser-worker/provision' && req.method === 'POST') return send(200, loaded.inbox.provision({ state, projectRoot, workspaceId, workerId: 'worker-http' }));
      if (req.url === '/api/browser-worker/assign' && req.method === 'POST') { const value = await body(req); return send(200, loaded.inbox.publish({ state, projectRoot, workspaceId, workerId: value.worker_id, taskId: value.task_id, attemptId: value.attempt_id, assignmentId: value.assignment_id, target: value.target, payload: value.payload })); }
      if (req.url === '/api/browser-worker/revoke' && req.method === 'POST') { const value = await body(req); return send(200, loaded.inbox.revoke({ state, projectRoot, workspaceId, workerId: value.worker_id })); }
      const token = String(req.headers.authorization || '').replace(/^Bearer\s+/, ''); const principal = loaded.inbox.authenticate(token, state, { projectRoot, workspaceId });
      if (req.url === '/browser/worker/inbox' && req.method === 'GET') return principal ? send(200, { protocol_version: 1, assignments: loaded.inbox.inbox({ principal }) }) : send(401, { error: 'unauthorized' });
      if ((req.url === '/browser/worker/ack' || req.url === '/browser/worker/result') && req.method === 'POST') { if (!principal) return send(401, { error: 'unauthorized' }); const value = await body(req); if (revokeBeforeUpdate) { revokeBeforeUpdate = false; loaded.inbox.revoke({ state, projectRoot, workspaceId, workerId: 'worker-http' }); } const fresh = loaded.inbox.authenticate(token, state, { projectRoot, workspaceId }); if (!fresh) return send(401, { error: 'unauthorized' }); return send(200, loaded.inbox.update({ principal: fresh, state, projectRoot, workspaceId, token, assignmentId: value.assignment_id, revision: value.revision, attemptId: value.attempt_id, target: value.target, kind: req.url.endsWith('/ack') ? 'ack' : 'result', outcome: value.outcome, summary: value.summary, result: value.result })); }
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
    const target = { binding_id: 'binding-http', conversation_key: 'normal:https://chatgpt.com:conversation:abc' };
    const ack = await core.updateWorkerAssignment({ ...credentials, assignmentId: assignment.assignment_id, attemptId: 'attempt-http-1', target, revision: 1, kind: 'ack' }); assert.equal(ack.state, 'acknowledged');
    const result = await core.updateWorkerAssignment({ ...credentials, assignmentId: assignment.assignment_id, attemptId: 'attempt-http-1', target, revision: ack.revision, kind: 'result', outcome: 'completed', summary: 'worker finished', result: { checkpoint: 'commit-http' } }); assert.equal(result.state, 'completed');
    const wakeups = await fetch(`${origin}/api/browser-worker/wakeups?after_cursor=0`).then(response => response.json()); assert.equal(wakeups.events[0].attempt_id, 'attempt-http-1'); assert.equal(wakeups.events[0].payload.result_ref.task_id, 'task-http'); assert.equal(Object.prototype.hasOwnProperty.call(wakeups.events[0].payload, 'result'), false);
    loaded.restore(); loaded = loadInbox(storage); assert.equal((await core.fetchWorkerInbox(credentials)).length, 1);
    revokeBeforeUpdate = true; await assert.rejects(() => core.updateWorkerAssignment({ ...credentials, assignmentId: assignment.assignment_id, attemptId: 'attempt-http-1', target: { binding_id: 'binding-http', conversation_key: 'normal:https://chatgpt.com:conversation:abc' }, revision: result.revision, kind: 'result', outcome: 'completed' }), /HTTP 401/);
    const replacement = loaded.inbox.provision({ state, projectRoot, workspaceId, workerId: 'worker-http' }); const replacementToken = replacement.worker_token;
    const otherProject = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-browser-worker-other-project-')); try {
      const other = loaded.inbox.provision({ state, projectRoot: otherProject, workspaceId: 'workspace-other', workerId: 'worker-http' });
      assert.equal(loaded.inbox.authenticate(provision.worker_token, state, { projectRoot: otherProject, workspaceId: 'workspace-other' }), null);
      assert.equal(loaded.inbox.revoke({ state, projectRoot: otherProject, workspaceId: 'workspace-other', workerId: 'worker-http' }).revoked, true);
      assert.notEqual(loaded.inbox.authenticate(replacementToken, state, { projectRoot, workspaceId }), null);
      assert.ok(other.worker_token);
    } finally { fs.rmSync(otherProject, { recursive: true, force: true }); }
    loaded.inbox.revoke({ state, projectRoot, workspaceId, workerId: 'worker-http' }); assert.equal(loaded.inbox.authenticate(replacementToken, state, { projectRoot, workspaceId }), null); await assert.rejects(() => core.fetchWorkerInbox(credentials), /HTTP 401/);
  } finally { loaded.restore(); await new Promise(resolve => server.close(resolve)); fs.rmSync(storage, { recursive: true, force: true }); fs.rmSync(projectRoot, { recursive: true, force: true }); }
});
