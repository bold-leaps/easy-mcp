'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { waitForLocalServer, cleanupOwnedServerMetadata } = require('../lib/launcher-readiness');

async function listener(t, respond) {
  const server = http.createServer(respond);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections?.();
  }));
  return server.address().port;
}
const child = () => ({ pid: 4321, exitCode: null, signalCode: null });
const reply = (res, pid) => res.end(JSON.stringify({ status: 'online', serverGeneration: pid + '-123' }));
test('launcher requires the exact child and authenticated dashboard', async t => {
  let calls = 0;
  const port = await listener(t, (req, res) => {
    assert.equal(req.url, '/api/dashboard');
    assert.equal(req.headers.authorization, 'Bearer fixture-token');
    assert.equal(req.headers['x-easy-mcp-admin'], 'fixture-admin');
    reply(res, ++calls === 1 ? 8765 : 4321);
  });
  const result = await waitForLocalServer(port, 'fixture-token', 'fixture-admin', child(), 1500);
  assert.equal(result.serverGeneration, '4321-123');
  assert.equal(calls, 2);
});
test('launcher does not adopt a foreign or unauthorized listener', async t => {
  for (const [status, pid] of [[200, 8765], [403, 4321]]) {
    const port = await listener(t, (_req, res) => { res.statusCode = status; reply(res, pid); });
    await assert.rejects(waitForLocalServer(port, 'fixture-token', 'fixture-admin', child(), 250), /did not become ready/);
  }
});
test('launcher bounds a hung response and rejects an exited child', async t => {
  const port = await listener(t, (_req, res) => { res.write('{"status":'); });
  await assert.rejects(waitForLocalServer(port, 'fixture-token', 'fixture-admin', child(), 200), /did not become ready/);
  await assert.rejects(waitForLocalServer(port, 'fixture-token', 'fixture-admin', { ...child(), exitCode: 1 }), /exited/);
});
test('metadata cleanup leaves a foreign owner and removes only our own record', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'emcp-meta-fixture-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'server.json');
  fs.writeFileSync(file, JSON.stringify({ pid: 8765 }));
  assert.equal(cleanupOwnedServerMetadata(file, 4321), false);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).pid, 8765);
  fs.writeFileSync(file, JSON.stringify({ pid: 4321 }));
  assert.equal(cleanupOwnedServerMetadata(file, 4321), true);
  assert.equal(fs.existsSync(file), false);
  assert.equal(cleanupOwnedServerMetadata(file, 4321), false);
});
