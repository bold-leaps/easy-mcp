'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

function freePort() {
  return new Promise((resolve, reject) => {
    const server = http.createServer();
    server.listen(0, '127.0.0.1', () => { const port = server.address().port; server.close(error => error ? reject(error) : resolve(port)); });
    server.on('error', reject);
  });
}

function request(port, route, { method = 'GET', body = null, token = null, admin = null } = {}) {
  return new Promise((resolve, reject) => {
    const headers = {};
    if (body != null) headers['Content-Type'] = 'application/json';
    if (token) headers.Authorization = `Bearer ${token}`;
    if (admin) headers['X-Easy-Mcp-Admin'] = admin;
    const req = http.request({ hostname: '127.0.0.1', port, path: route, method, headers }, response => {
      let text = ''; response.setEncoding('utf8'); response.on('data', chunk => { text += chunk; });
      response.on('end', () => { let parsed; try { parsed = JSON.parse(text); } catch { parsed = text; } resolve({ status: response.statusCode, headers: response.headers, body: parsed }); });
    });
    req.on('error', reject);
    if (body != null) req.end(JSON.stringify(body)); else req.end();
  });
}

test('ordinary server startup exposes explicitly opted-in authenticated task-role reporting', async () => {
  const port = await freePort();
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-server-task-project-'));
  const storage = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-server-task-storage-'));
  const admin = 'task-reporting-admin';
  const server = spawn(process.execPath, [path.join(__dirname, '..', 'server.js'), '--no-tunnel'], {
    env: { ...process.env, EASY_MCP_PORT: String(port), EASY_MCP_TOKEN: 'task-supervisor-token', EASY_MCP_ADMIN_SECRET: admin, EASY_MCP_PROJECT: project, EASY_MCP_TUNNEL: 'none', EASY_MCP_ENABLE_AGENT_TASK_REPORTING: '1', EASY_MCP_AGENT_STORAGE_DIR: storage },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  try {
    await new Promise((resolve, reject) => {
      const onData = chunk => { if (chunk.toString().includes('Easy MCP server on')) { server.stdout.off('data', onData); resolve(); } };
      server.stdout.on('data', onData); server.once('error', reject); server.once('exit', code => reject(new Error(`server exited ${code}`)));
      setTimeout(() => reject(new Error('server start timeout')), 5000).unref();
    });
    const native = await request(port, '/api/agent-pairing', { method: 'POST', body: { role: 'observer' }, admin });
    assert.equal(native.status, 503);
    assert.equal(native.body.error, 'native_agent_interfaces_unavailable');

    const pairing = await request(port, '/api/agent-task-pairing', { method: 'POST', body: { role: 'observer', scopes: { allow_summary: false }, client_family: 'disposable-observer' }, admin });
    assert.equal(pairing.status, 200, JSON.stringify(pairing.body));
    assert.equal(pairing.body.role, 'observer');
    const registration = await request(port, '/agent/register', { method: 'POST', body: { pairingCode: pairing.body.pairing_code, projectRoot: project, clientFamily: 'disposable-observer', clientVersion: 'test', capabilities: { event_feed: true }, protocolVersion: '1' } });
    assert.equal(registration.status, 200, JSON.stringify(registration.body));
    assert.equal(registration.body.role, 'observer');
    assert.ok(registration.body.token);

    const init = await request(port, '/mcp', { method: 'POST', token: registration.body.token, body: { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} } });
    assert.equal(init.status, 200, JSON.stringify(init.body));
    const listed = await request(port, '/mcp', { method: 'POST', token: registration.body.token, body: { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} } });
    assert.equal(listed.status, 200);
    assert.ok(listed.body.result.tools.some(tool => tool.name === 'observer_event_feed'));
    assert.equal(listed.body.result.tools.some(tool => tool.name === 'agent_register'), false);
    assert.equal(listed.body.result.tools.some(tool => tool.name === 'agent_set_goal'), false);

    const feed = await request(port, '/mcp', { method: 'POST', token: registration.body.token, body: { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'observer_event_feed', arguments: { cursor: 0, limit: 10 } } } });
    assert.equal(feed.status, 200, JSON.stringify(feed.body));
    assert.equal(feed.body.result.isError, false, JSON.stringify(feed.body));
    const revoked = await request(port, '/api/agent-revoke', { method: 'POST', body: { agent_instance_id: registration.body.agent_instance_id }, admin });
    assert.equal(revoked.status, 200);
    const denied = await request(port, '/mcp', { method: 'POST', token: registration.body.token, body: { jsonrpc: '2.0', id: 4, method: 'tools/list', params: {} } });
    assert.equal(denied.status, 401);
  } finally {
    server.kill('SIGTERM');
    await new Promise(resolve => server.once('exit', resolve));
    fs.rmSync(project, { recursive: true, force: true });
    fs.rmSync(storage, { recursive: true, force: true });
  }
});
