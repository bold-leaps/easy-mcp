'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

function freePort() {
  return new Promise(resolve => {
    const probe = net.createServer();
    probe.listen(0, '127.0.0.1', () => { const port = probe.address().port; probe.close(() => resolve(port)); });
  });
}

function request(port, method, route, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const data = body == null ? '' : JSON.stringify(body);
    const req = http.request({ host: '127.0.0.1', port, method, path: route, headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data), ...headers } }, res => {
      let text = '';
      res.on('data', chunk => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, body: text ? JSON.parse(text) : null }));
    });
    req.on('error', reject);
    req.end(data);
  });
}

test('production server dispatches native pairing and telemetry routes exactly once', async () => {
  const port = await freePort();
  const admin = 'native-dispatch-test-admin';
  const token = 'native-dispatch-test-token';
  const logDir = os.tmpdir();
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js'), '--port', String(port), '--project', os.tmpdir()], {
    env: { ...process.env, EASY_MCP_TUNNEL: 'none', EASY_MCP_ENABLE_NATIVE_TELEMETRY: '1', EASY_MCP_ADMIN_SECRET: admin, EASY_MCP_TOKEN: token, EASY_MCP_LOG_DIR: logDir },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let output = '';
  child.stdout.on('data', chunk => { output += chunk; });
  child.stderr.on('data', chunk => { output += chunk; });
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`server did not start: ${output}`)), 5000);
      const check = () => { if (output.includes(`Easy MCP server on http://127.0.0.1:${port}`)) { clearTimeout(timer); resolve(); } else setTimeout(check, 20); };
      child.once('error', reject); check();
    });
    const pairing = await request(port, 'POST', '/api/native-telemetry/pairing', { client_family: 'codex' }, { 'x-easy-mcp-admin': admin });
    assert.equal(pairing.status, 200);
    const registration = await request(port, 'POST', '/native-telemetry/v1/register', { pairing_code: pairing.body.pairing_code, project_root: os.tmpdir(), client_family: 'codex', client_version: '0.172.0', client_session_id: 'codex-production-session' });
    assert.equal(registration.status, 200);
    const event = await request(port, 'POST', '/native-telemetry/v1/events', { protocol_version: 'native-telemetry-v1', event_type: 'codex.Stop', instance_id: registration.body.instance_id, session_id: registration.body.session_id, epoch: registration.body.epoch, sequence: 1, idempotency_key: 'dispatch-1', fields: { settlement: 'settled', readiness: 'unknown', source: 'codex-hook' } }, { authorization: `Bearer ${registration.body.token}` });
    assert.equal(event.status, 200);
    assert.equal((await request(port, 'GET', '/native-telemetry/v1/snapshot', null, { authorization: `Bearer ${registration.body.token}` })).status, 200);
  } finally {
    child.kill('SIGTERM');
    await new Promise(resolve => child.once('exit', resolve));
  }
});
