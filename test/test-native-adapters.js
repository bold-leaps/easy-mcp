'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn, execFileSync } = require('child_process');
const { targetFromEnv } = require('../integrations/codex-native-telemetry/outbox');
const { mapCodexHook } = require('../integrations/codex-native-telemetry/mapper');
const { nativeCapabilityManifests, nativeCapabilityManifest } = require('../lib/native-adapters');

test('native adapter manifests expose verified fields and explicit unsupported command surfaces', () => {
  const manifests = nativeCapabilityManifests();
  assert.deepEqual(manifests.map(item => item.family), ['codex', 'pig']);
  assert.equal(manifests.find(item => item.family === 'codex').telemetry.readiness, false);
  assert.equal(manifests.find(item => item.family === 'pig').telemetry.readiness, true);
  assert.equal(manifests.every(item => item.activation === 'manual_opt_in'), true);
  assert.equal(nativeCapabilityManifest('codex', '0.0.0').supported, false);
  const selected = nativeCapabilityManifest('pig', manifests.find(item => item.family === 'pig').version);
  selected.telemetry.execution = false;
  assert.equal(nativeCapabilityManifests().find(item => item.family === 'pig').telemetry.execution, true);
});

test('Codex package uses documented nested hook groups and hook fixtures', () => {
  const config = JSON.parse(fs.readFileSync(path.join(__dirname, '../integrations/codex-native-telemetry/hooks/hooks.json')));
  for (const groups of Object.values(config.hooks)) {
    assert.ok(Array.isArray(groups));
    for (const group of groups) assert.equal(group.hooks[0].type, 'command');
  }
  const mapped = mapCodexHook({ hook_event_name: 'SessionStart', session_id: 'sess-fixture', cwd: '/tmp', model: 'fixture' }, 100);
  assert.equal(mapped.session_id, 'sess-fixture');
  assert.equal(mapped.fields.readiness, 'unknown');
  assert.equal(Object.hasOwn(mapped, 'prompt'), false);
});

test('Codex emitter sends one authenticated bounded event to a loopback listener', async () => {
  const received = [];
  const server = http.createServer((request, response) => {
    let body = '';
    request.on('data', chunk => { body += chunk; });
    request.on('end', () => { received.push({ auth: request.headers.authorization, body: JSON.parse(body) }); response.writeHead(204); response.end(); });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-codex-outbox-'));
  const child = spawn(process.execPath, [path.join(__dirname, '../integrations/codex-native-telemetry/emit.js')], { env: { ...process.env, PLUGIN_DATA: dataDir, EASY_MCP_NATIVE_TELEMETRY_URL: `http://127.0.0.1:${port}/telemetry`, EASY_MCP_NATIVE_TELEMETRY_TOKEN: 'fixture-token', EASY_MCP_NATIVE_INSTANCE_ID: 'fixture-instance', EASY_MCP_NATIVE_EPOCH: '3' } });
  child.stdin.end(JSON.stringify({ hook_event_name: 'Stop', session_id: 'fixture-session', turn_id: 'turn-1', cwd: '/tmp', model: 'fixture', prompt: 'must not be emitted' }));
  const exitCode = await new Promise(resolve => child.on('close', resolve));
  await new Promise(resolve => setTimeout(resolve, 20));
  await new Promise(resolve => server.close(resolve));
  assert.equal(exitCode, 0);
  assert.equal(received.length, 1);
  assert.equal(received[0].auth, 'Bearer fixture-token');
  assert.deepEqual(received[0].body.fields, { execution: 'unknown', settlement: 'unknown', readiness: 'unknown', source: 'codex-hook' });
  assert.equal(Object.hasOwn(received[0].body, 'prompt'), false);
  assert.equal(received[0].body.sequence, 1);
  assert.throws(() => targetFromEnv({ EASY_MCP_NATIVE_TELEMETRY_URL: 'http://example.com:80/x' }), /loopback/);
});

test('PiG installed extension SDK validates the actual adapter source offline', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-pig-adapter-'));
  const extension = path.join(root, 'easy-mcp-native-telemetry');
  fs.mkdirSync(extension);
  fs.copyFileSync(path.join(__dirname, '../integrations/pig-native-telemetry/main.py'), path.join(extension, 'main.py'));
  fs.copyFileSync(path.join(__dirname, '../integrations/pig-native-telemetry/outbox.py'), path.join(extension, 'outbox.py'));
  fs.chmodSync(path.join(extension, 'main.py'), 0o700);
  const output = execFileSync('/usr/local/bin/pig', ['install', extension, '--validate-only', '--json'], { encoding: 'utf8', env: { ...process.env, PI_OFFLINE: '1' } });
  const result = JSON.parse(output);
  assert.equal(result.valid, true);
  assert.equal(result.registered, true);
  assert.equal(result.definition.runtime, 'subprocess');
});
