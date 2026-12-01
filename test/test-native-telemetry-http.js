'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { NativeTelemetryServer } = require('../lib/native-telemetry');
const { handleNativeTelemetry } = require('../lib/native-telemetry-http');

function request(port, method, path, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const data = body == null ? '' : JSON.stringify(body);
    const req = http.request({ port, host: '127.0.0.1', method, path, headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data), ...headers } }, res => {
      let text = '';
      res.on('data', chunk => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, body: text ? JSON.parse(text) : null }));
    });
    req.on('error', reject);
    req.end(data);
  });
}

test('native telemetry HTTP endpoint enforces pairing, scope, epoch, replay, revocation, and freshness', async () => {
  const store = new NativeTelemetryServer({ fieldTtlMs: 20 });
  const server = http.createServer((req, res) => handleNativeTelemetry(req, res, { store, projectRoot: '/tmp/project', loopback: true, adminAuthorized: true }));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  try {
    const pairing = await request(port, 'POST', '/api/native-telemetry/pairing', { client_family: 'codex' });
    assert.equal(pairing.status, 200);
    const wrongFamily = await request(port, 'POST', '/native-telemetry/v1/register', { pairing_code: pairing.body.pairing_code, project_root: '/tmp/project', client_family: 'pig', client_session_id: 'pig-session' });
    assert.equal(wrongFamily.status, 403);
    const registration = await request(port, 'POST', '/native-telemetry/v1/register', { pairing_code: pairing.body.pairing_code, project_root: '/tmp/project', client_family: 'codex', client_version: '0.172.0', client_session_id: 'codex-session-http' });
    assert.equal(registration.status, 200);
    const auth = { authorization: `Bearer ${registration.body.token}` };
    const event = { protocol_version: 'native-telemetry-v1', event_type: 'codex.Stop', instance_id: registration.body.instance_id, session_id: registration.body.session_id, epoch: registration.body.epoch, sequence: 1, idempotency_key: 'stop-1', fields: { settlement: 'settled', readiness: 'unknown', source: 'codex-hook' } };
    assert.equal((await request(port, 'POST', '/native-telemetry/v1/events', event, auth)).status, 200);
    assert.equal((await request(port, 'GET', '/native-telemetry/v1/replay?cursor=0', null, auth)).body.events.length, 1);
    const reconnect = await request(port, 'POST', '/native-telemetry/v1/reconnect', { previous_session_id: registration.body.session_id, session_id: 'session-2' }, auth);
    assert.equal(reconnect.status, 200);
    assert.equal((await request(port, 'GET', '/native-telemetry/v1/replay?cursor=0', null, auth)).body.events.length, 0);
    const oldEpoch = { ...event, session_id: 'session-2', epoch: registration.body.epoch, sequence: 1, idempotency_key: 'old-epoch' };
    assert.equal((await request(port, 'POST', '/native-telemetry/v1/events', oldEpoch, auth)).status, 403);
    const current = { ...event, session_id: 'session-2', epoch: reconnect.body.epoch, idempotency_key: 'stop-2' };
    assert.equal((await request(port, 'POST', '/native-telemetry/v1/events', current, auth)).status, 200);
    await new Promise(resolve => setTimeout(resolve, 30));
    assert.deepEqual((await request(port, 'GET', '/native-telemetry/v1/snapshot', null, auth)).body.fields, {});
    assert.equal((await request(port, 'POST', '/api/native-telemetry/revoke', { token: registration.body.token })).status, 200);
    assert.equal((await request(port, 'GET', '/native-telemetry/v1/snapshot', null, auth)).status, 401);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

test('HTTP authorization is revalidated after body parsing and before the side effect', async () => {
  const store = new NativeTelemetryServer();
  let adminAllowed = false;
  const server = http.createServer((req, res) => handleNativeTelemetry(req, res, { store, projectRoot: '/tmp/project', loopback: true, adminAuthorized: () => adminAllowed }));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  try { assert.equal((await request(port, 'POST', '/api/native-telemetry/pairing', { client_family: 'codex' })).status, 401); }
  finally { await new Promise(resolve => server.close(resolve)); }
});

test('HTTP pending-pairing revoke is project scoped and token revocation wins a body-read race', async () => {
  const store = new NativeTelemetryServer();
  let raceToken = null;
  const server = http.createServer((req, res) => handleNativeTelemetry(req, res, {
    store, projectRoot: '/tmp/project', loopback: true, adminAuthorized: () => true,
    beforeSideEffect: ({ path }) => { if (path === '/native-telemetry/v1/events' && raceToken) store.revoke(raceToken); }
  }));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  try {
    const pending = await request(port, 'POST', '/api/native-telemetry/pairing', { client_family: 'codex' });
    assert.equal((await request(port, 'POST', '/api/native-telemetry/revoke-pairing', { pairing_code: pending.body.pairing_code })).status, 200);
    assert.equal((await request(port, 'POST', '/native-telemetry/v1/register', { pairing_code: pending.body.pairing_code, project_root: '/tmp/project', client_family: 'codex', client_session_id: 'revoked-pairing' })).status, 401);
    const usable = await request(port, 'POST', '/api/native-telemetry/pairing', { client_family: 'codex' });
    const registration = await request(port, 'POST', '/native-telemetry/v1/register', { pairing_code: usable.body.pairing_code, project_root: '/tmp/project', client_family: 'codex', client_session_id: 'race-session' });
    raceToken = registration.body.token;
    const result = await request(port, 'POST', '/native-telemetry/v1/events', { protocol_version: 'native-telemetry-v1', event_type: 'codex.SessionStart', instance_id: registration.body.instance_id, session_id: registration.body.session_id, epoch: registration.body.epoch, sequence: 1, fields: { execution: 'unknown', source: 'codex-hook' } }, { authorization: `Bearer ${raceToken}` });
    assert.equal(result.status, 401);
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('registration rejects a pairing from an earlier A-B-A workspace generation', async () => {
  const store = new NativeTelemetryServer();
  const active = { root: '/tmp/project-a', generation: 1 };
  const server = http.createServer((req, res) => handleNativeTelemetry(req, res, {
    store, projectRoot: () => active.root, workspaceGeneration: () => active.generation,
    loopback: true, adminAuthorized: true
  }));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  try {
    const pairing = await request(port, 'POST', '/api/native-telemetry/pairing', { client_family: 'codex' });
    active.root = '/tmp/project-b'; active.generation = 2;
    active.root = '/tmp/project-a'; active.generation = 3;
    const registration = await request(port, 'POST', '/native-telemetry/v1/register', { pairing_code: pairing.body.pairing_code, project_root: '/tmp/project-a', client_family: 'codex', client_session_id: 'stale-generation' });
    assert.equal(registration.status, 403);
  } finally { await new Promise(resolve => server.close(resolve)); }
});
