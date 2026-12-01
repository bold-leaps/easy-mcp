'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const fs = require('node:fs');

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
    const autoPairing = await request(port, 'POST', '/api/native-telemetry/pairing', { client_family: 'codex' }, { 'x-easy-mcp-admin': admin });
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-native-roundtrip-'));
    const emitterEnv = { ...process.env, PLUGIN_DATA: dataDir, EASY_MCP_NATIVE_TELEMETRY_URL: `http://127.0.0.1:${port}/ignored`, EASY_MCP_NATIVE_PAIRING_CODE: autoPairing.body.pairing_code, EASY_MCP_NATIVE_PROJECT_ROOT: os.tmpdir(), EASY_MCP_NATIVE_TELEMETRY_TOKEN: '', EASY_MCP_NATIVE_INSTANCE_ID: '', EASY_MCP_NATIVE_EPOCH: '' };
    const emit = input => new Promise((resolve, reject) => { const child = spawn(process.execPath, [path.join(__dirname, '..', 'integrations/codex-native-telemetry/emit.js')], { env: emitterEnv }); child.on('error', reject); child.stdin.end(JSON.stringify(input)); child.once('close', code => code === 0 ? resolve() : reject(new Error(`emitter exited ${code}`))); });
    await emit({ hook_event_name: 'SessionStart', session_id: 'codex-adapter-roundtrip', cwd: os.tmpdir() });
    let persisted = JSON.parse(fs.readFileSync(path.join(dataDir, 'outbox.json'), 'utf8'));
    assert.ok(persisted.registration?.token);
    let roundtrip = await request(port, 'GET', '/native-telemetry/v1/snapshot', null, { authorization: `Bearer ${persisted.registration.token}` });
    assert.equal(roundtrip.status, 200);
    assert.equal(roundtrip.body.session_id, 'codex-adapter-roundtrip');
    assert.equal(roundtrip.body.fields.execution.value, 'unknown');
    await emit({ hook_event_name: 'SessionStart', session_id: 'codex-adapter-reconnected', cwd: os.tmpdir() });
    persisted = JSON.parse(fs.readFileSync(path.join(dataDir, 'outbox.json'), 'utf8'));
    assert.equal(persisted.registration.session_id, 'codex-adapter-reconnected');
    assert.equal(persisted.registration.epoch, 2);
    await emit({ hook_event_name: 'SessionStart', session_id: 'codex-adapter-roundtrip', turn_id: 'returned', cwd: os.tmpdir() });
    persisted = JSON.parse(fs.readFileSync(path.join(dataDir, 'outbox.json'), 'utf8'));
    assert.equal(persisted.registration.session_id, 'codex-adapter-roundtrip');
    assert.equal(persisted.registration.epoch, 3);
    const concurrentPairing = await request(port, 'POST', '/api/native-telemetry/pairing', { client_family: 'codex' }, { 'x-easy-mcp-admin': admin });
    const concurrentDir = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-native-concurrent-'));
    const concurrentEnv = { ...emitterEnv, PLUGIN_DATA: concurrentDir, EASY_MCP_NATIVE_PAIRING_CODE: concurrentPairing.body.pairing_code };
    const concurrentEmit = input => new Promise((resolve, reject) => { const child = spawn(process.execPath, [path.join(__dirname, '..', 'integrations/codex-native-telemetry/emit.js')], { env: concurrentEnv }); child.on('error', reject); child.stdin.end(JSON.stringify(input)); child.once('close', code => code === 0 ? resolve() : reject(new Error(`concurrent emitter exited ${code}`))); });
    await concurrentEmit({ hook_event_name: 'SessionStart', session_id: 'codex-concurrent', turn_id: 'initial', cwd: os.tmpdir() });
    await Promise.all(['one', 'two', 'three', 'four'].map(turn_id => concurrentEmit({ hook_event_name: 'SessionStart', session_id: 'codex-concurrent', turn_id, cwd: os.tmpdir() })));
    const concurrentState = JSON.parse(fs.readFileSync(path.join(concurrentDir, 'outbox.json'), 'utf8'));
    const concurrentSnapshot = await request(port, 'GET', '/native-telemetry/v1/snapshot', null, { authorization: `Bearer ${concurrentState.registration.token}` });
    assert.equal(concurrentSnapshot.status, 200);
    assert.equal(concurrentSnapshot.body.fields.execution.value, 'unknown');
    const concurrentReplay = await request(port, 'GET', '/native-telemetry/v1/replay?cursor=0', null, { authorization: `Bearer ${concurrentState.registration.token}` });
    assert.deepEqual(concurrentReplay.body.events.map(item => item.sequence), [1, 2, 3, 4, 5]);
    const pigPairing = await request(port, 'POST', '/api/native-telemetry/pairing', { client_family: 'pig' }, { 'x-easy-mcp-admin': admin });
    const pigDir = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-pig-roundtrip-'));
    const pigScript = path.join(pigDir, 'run-pig-adapter.py');
    fs.writeFileSync(pigScript, `import sys, types\nmodule = types.ModuleType('pig_sdk')\nmodule.EVENT_SESSION_START='session_start'\nmodule.EVENT_SESSION_INFO_CHANGED='session_info_changed'\nmodule.EVENT_SESSION_SHUTDOWN='session_shutdown'\nmodule.EVENT_TURN_START='turn_start'\nmodule.EVENT_TURN_END='turn_end'\nmodule.EVENT_AGENT_END='agent_end'\nmodule.EVENT_AGENT_SETTLED='agent_settled'\nsys.modules['pig_sdk'] = module\nsys.path.insert(0, ${JSON.stringify(path.join(__dirname, '..', 'integrations/pig-native-telemetry'))})\nfrom main import Outbox\nclass Context:\n  def __init__(self, value): self.value=value\n  def get_session_id(self): return self.value\noutbox=Outbox()\noutbox.emit('session_start', Context('pig-adapter-session'))\noutbox.emit('session_start', Context('pig-adapter-reconnected'))\n`);
    const pigEnv = { ...process.env, PLUGIN_DATA: pigDir, EASY_MCP_NATIVE_TELEMETRY_URL: `http://127.0.0.1:${port}/ignored`, EASY_MCP_NATIVE_PAIRING_CODE: pigPairing.body.pairing_code, EASY_MCP_NATIVE_PROJECT_ROOT: os.tmpdir(), EASY_MCP_NATIVE_TELEMETRY_TOKEN: '' };
    await new Promise((resolve, reject) => { const child = spawn('python3', [pigScript], { env: pigEnv }); let error = ''; child.stderr.on('data', chunk => { error += chunk; }); child.on('error', reject); child.once('close', code => code === 0 ? resolve() : reject(new Error(`PiG adapter exited ${code}: ${error}`))); });
    const pigState = JSON.parse(fs.readFileSync(path.join(pigDir, 'outbox.json'), 'utf8'));
    assert.equal(pigState.registration.session_id, 'pig-adapter-reconnected');
    assert.equal(pigState.registration.epoch, 2);
    const pigSnapshot = await request(port, 'GET', '/native-telemetry/v1/snapshot', null, { authorization: `Bearer ${pigState.registration.token}` });
    assert.equal(pigSnapshot.status, 200);
    assert.equal(pigSnapshot.body.session_id, 'pig-adapter-reconnected');
    assert.equal(pigSnapshot.body.fields.execution.value, 'working');
    const pigReplay = await request(port, 'GET', '/native-telemetry/v1/replay?cursor=0', null, { authorization: `Bearer ${pigState.registration.token}` });
    assert.deepEqual(pigReplay.body.events.map(item => item.sequence), [1]);
  } finally {
    child.kill('SIGTERM');
    await new Promise(resolve => child.once('exit', resolve));
  }
});
