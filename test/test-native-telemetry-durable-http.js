'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { NativeTelemetryServer } = require('../lib/native-telemetry');
const { handleNativeTelemetry } = require('../lib/native-telemetry-http');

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

function listen(store, projectRoot) {
  const server = http.createServer((req, res) => handleNativeTelemetry(req, res, { store, projectRoot, workspaceGeneration: 4, loopback: true, adminAuthorized: true }));
  return new Promise((resolve, reject) => server.listen(0, '127.0.0.1', error => error ? reject(error) : resolve(server)));
}

test('HTTP client fixture survives process replacement only through explicit re-pairing', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-native-http-restart-'));
  const file = path.join(root, 'registry.json');
  let first;
  let second;
  try {
    first = await listen(new NativeTelemetryServer({ file }), root);
    const pairing = await request(first.address().port, 'POST', '/api/native-telemetry/pairing', { client_family: 'pig' });
    const registration = await request(first.address().port, 'POST', '/native-telemetry/v1/register', { pairing_code: pairing.body.pairing_code, project_root: root, client_family: 'pig', client_session_id: 'pig-http-1' });
    assert.equal(registration.status, 200);
    await new Promise(resolve => first.close(resolve));
    first = null;
    second = await listen(new NativeTelemetryServer({ file }), root);
    const old = await request(second.address().port, 'GET', '/native-telemetry/v1/snapshot', null, { authorization: `Bearer ${registration.body.token}` });
    assert.equal(old.status, 401);
    const freshPairing = await request(second.address().port, 'POST', '/api/native-telemetry/pairing', { client_family: 'pig' });
    const fresh = await request(second.address().port, 'POST', '/native-telemetry/v1/register', { pairing_code: freshPairing.body.pairing_code, project_root: root, client_family: 'pig', client_session_id: 'pig-http-2' });
    assert.equal(fresh.status, 200);
  } finally {
    if (first) await new Promise(resolve => first.close(resolve));
    if (second) await new Promise(resolve => second.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
  }
});
