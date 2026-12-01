'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { MockTelemetryServer, sanitizeEvent } = require('../lib/native-telemetry');
const { codexHookToTelemetry, pigSupport } = require('../lib/native-adapters');
const { reconcileNativeObservation } = require('../lib/agent-observation');

function connected(clock = () => 1000) {
  const server = new MockTelemetryServer({ clock });
  const pairing = server.createPairing({ projectRoot: '/tmp/project', clientFamily: 'codex' });
  return { server, registration: server.register({ pairingCode: pairing.pairing_code, projectRoot: '/tmp/project', clientFamily: 'codex', clientVersion: '0.172.0', clientSessionId: 'codex-session-1' }) };
}

test('pairing is one-use and registration issues server identity', () => {
  const { server } = connected();
  const pairing = server.createPairing({ projectRoot: '/tmp/project', clientFamily: 'codex' });
  const first = server.register({ pairingCode: pairing.pairing_code, projectRoot: '/tmp/project', clientFamily: 'codex', clientSessionId: 'codex-session-2' });
  assert.equal(first.role, 'telemetry');
  assert.ok(first.instance_id && first.session_id && first.epoch);
  assert.throws(() => server.register({ pairingCode: pairing.pairing_code, projectRoot: '/tmp/project', clientFamily: 'codex', clientSessionId: 'other' }), /already used/);
  assert.throws(() => server.register({ pairingCode: server.createPairing({ projectRoot: '/tmp/other', clientFamily: 'codex' }).pairing_code, projectRoot: '/tmp/project', clientFamily: 'codex', clientSessionId: 'other' }), /scope/);
  const familyPairing = server.createPairing({ projectRoot: '/tmp/project', clientFamily: 'codex' });
  assert.throws(() => server.register({ pairingCode: familyPairing.pairing_code, projectRoot: '/tmp/project', clientFamily: 'pig', clientSessionId: 'pig-session' }), /client family/);
});

test('events are scoped, ordered, replayable, and idempotent', () => {
  const { server, registration } = connected();
  const event = { protocol_version: 'native-telemetry-v1', event_type: 'codex.UserPromptSubmit', instance_id: registration.instance_id, session_id: registration.session_id, epoch: registration.epoch, sequence: 1, idempotency_key: 'one', fields: { execution: 'working', readiness: 'unknown', source: 'codex-hook' } };
  const first = server.append(registration.token, event);
  assert.equal(first.session_id, registration.session_id);
  assert.equal(server.append(registration.token, event).duplicate, true);
  assert.deepEqual(server.replay(registration.token, 0).events.map(item => item.cursor), [1]);
  assert.throws(() => server.append(registration.token, { ...event, event_type: 'codex.Stop', sequence: 2, idempotency_key: 'one' }), /conflicts/);
  assert.throws(() => server.append(registration.token, { ...event, sequence: 3, idempotency_key: 'three' }), /monotonically/);
});

test('heartbeat expiry is enforced', () => {
  let now = 1000;
  const { server, registration } = connected(() => now);
  server.heartbeat(registration.token, 1);
  now += 31_000;
  assert.throws(() => server.replay(registration.token), /expired/);
});

test('sanitization excludes prompt, reasoning, credentials, and tool arguments', () => {
  const clean = sanitizeEvent({ event_type: 'codex.Stop', sequence: 1, fields: { readiness: 'ready', prompt: 'secret', reasoning: 'secret', tool_args: 'secret', source: 'codex-hook' }, prompt: 'secret', token: 'secret' });
  assert.deepEqual(clean.fields, { readiness: 'ready', source: 'codex-hook' });
  assert.throws(() => sanitizeEvent({ event_type: 'codex.Stop', sequence: 1, fields: { source: 'arbitrary-client' } }), /source is not allowed/);
});

test('readiness cannot be claimed by Codex Stop or unrelated PiG lifecycle events', () => {
  const server = new (require('../lib/native-telemetry').NativeTelemetryServer)();
  const codexPairing = server.createPairing({ projectRoot: '/tmp/project', clientFamily: 'codex' });
  const codex = server.register({ pairingCode: codexPairing.pairing_code, projectRoot: '/tmp/project', clientFamily: 'codex', clientSessionId: 'codex-session-3' });
  assert.throws(() => server.append(codex.token, { protocol_version: 'native-telemetry-v1', event_type: 'codex.Stop', instance_id: codex.instance_id, session_id: codex.session_id, epoch: 1, sequence: 1, fields: { readiness: 'ready', source: 'codex-hook' } }), /readiness evidence/);
  const pigPairing = server.createPairing({ projectRoot: '/tmp/project', clientFamily: 'pig' });
  const pig = server.register({ pairingCode: pigPairing.pairing_code, projectRoot: '/tmp/project', clientFamily: 'pig', clientSessionId: 'pig-session-1' });
  assert.throws(() => server.append(pig.token, { protocol_version: 'native-telemetry-v1', event_type: 'pig.session_start', instance_id: pig.instance_id, session_id: pig.session_id, epoch: 1, sequence: 1, fields: { readiness: 'ready', source: 'pig-extension' } }), /readiness evidence/);
});

test('Codex hooks preserve separate unknown readiness semantics', () => {
  const mapped = codexHookToTelemetry({ hook_event_name: 'Stop', session_id: 'session-1', turn_id: 'turn-1' });
  assert.equal(mapped.fields.execution, 'unknown');
  assert.equal(mapped.fields.settlement, 'unknown');
  assert.equal(mapped.fields.readiness, 'unknown');
  assert.equal(pigSupport({ executablePresent: true, extensionApiVerified: false }).supported, false);
});

test('bridge enforces identity, epoch, capacity, cursor safety, and field expiry', () => {
  let now = 1000;
  const server = new (require('../lib/native-telemetry').MockTelemetryServer)({ clock: () => now, heartbeatTtlMs: 60_000, fieldTtlMs: 30_000 });
  const pairing = server.createPairing({ projectRoot: '/tmp/project', clientFamily: 'codex' });
  const registration = server.register({ pairingCode: pairing.pairing_code, projectRoot: '/tmp/project', clientFamily: 'codex', clientSessionId: 'codex-session-4' });
  server.append(registration.token, { protocol_version: 'native-telemetry-v1', instance_id: registration.instance_id, session_id: registration.session_id, epoch: 1, event_type: 'codex.SessionStart', sequence: 1, fields: { execution: 'unknown', source: 'codex-hook' } });
  assert.equal(server.replay(registration.token, 0).replay_gap, false);
  assert.throws(() => server.replay(registration.token, -1), /cursor/);
  assert.throws(() => server.append(registration.token, { protocol_version: 'native-telemetry-v1', instance_id: 'other', session_id: registration.session_id, epoch: 1, event_type: 'codex.Stop', sequence: 2, fields: { source: 'codex-hook' } }), /instance_id/);
  assert.equal(server.snapshot(registration.token).fields.execution.value, 'unknown');
  now += 31_000;
  assert.deepEqual(server.snapshot(registration.token).fields, {});
  server.revoke(registration.token);
  assert.throws(() => server.heartbeat(registration.token, 2), /revoked/);
});

test('verified native binding is explicit and reconciles only fresh individual dimensions', () => {
  const server = new (require('../lib/native-telemetry').NativeTelemetryServer)();
  const bindingTarget = { agent_id: 'tab:2/pane:4', session_id: 'zellij-1', pane_identity: 'stable-pane', process_pid: 1234 };
  const pairing = server.createPairing({ projectRoot: '/tmp/project', clientFamily: 'codex', scopes: { agent_id: bindingTarget.agent_id, binding_target: bindingTarget } });
  const registration = server.register({ pairingCode: pairing.pairing_code, projectRoot: '/tmp/project', clientFamily: 'codex', agentId: bindingTarget.agent_id, clientSessionId: 'codex-session-bound', bindingTarget });
  assert.equal(registration.binding.state, 'verified');
  assert.throws(() => server.append(registration.token, { protocol_version: 'native-telemetry-v1', agent_id: 'tab:9/pane:9', event_type: 'codex.Stop', instance_id: registration.instance_id, session_id: registration.session_id, epoch: 1, sequence: 1, fields: { readiness: 'unknown', source: 'codex-hook' } }), /agent_id/);
  const terminal = { agent_id: 'tab:2/pane:4', status: 'idle', execution_state: 'idle', input_readiness: 'unknown', draft_present: false, interactive_menu_state: 'none', signals: [] };
  const now = Date.now();
  const merged = reconcileNativeObservation(terminal, { binding: registration.binding, instance_id: registration.instance_id, session_id: registration.session_id, epoch: 1, fields: { execution: { value: 'working', received_at: new Date(now).toISOString() }, readiness: { value: 'ready', received_at: new Date(now).toISOString() } } }, { now });
  assert.equal(merged.execution_state, 'working');
  assert.equal(merged.input_readiness, 'unknown');
  assert.equal(merged.native_telemetry.fields.readiness.value, 'ready');
  assert.equal(reconcileNativeObservation({ ...terminal, draft_present: true }, { ...merged.native_telemetry, binding: registration.binding, fields: { readiness: { value: 'ready', received_at: new Date(now).toISOString() } } }, { now }).input_readiness, 'unknown');
});

test('expired credentials cannot reconnect and pending pairings can be revoked', () => {
  let now = 1000;
  const server = new (require('../lib/native-telemetry').NativeTelemetryServer)({ clock: () => now, heartbeatTtlMs: 100 });
  const pairing = server.createPairing({ projectRoot: '/tmp/project', clientFamily: 'codex' });
  const registration = server.register({ pairingCode: pairing.pairing_code, projectRoot: '/tmp/project', clientFamily: 'codex', clientSessionId: 'session-a' });
  now += 101;
  assert.throws(() => server.reconnect(registration.token, 'session-a', 'session-b'), /expired/);
  const restarted = new (require('../lib/native-telemetry').NativeTelemetryServer)({ clock: () => now, heartbeatTtlMs: 100 });
  assert.throws(() => restarted.snapshot(registration.token), /invalid or revoked/);
  const pending = server.createPairing({ projectRoot: '/tmp/project', clientFamily: 'codex' });
  const other = server.createPairing({ projectRoot: '/tmp/project', clientFamily: 'codex' });
  assert.throws(() => server.revokePairing({ pairingCode: pending.pairing_code, pairingId: other.pairing_id, projectRoot: '/tmp/project' }), /invalid/);
  assert.equal(server.revokePairing({ pairingCode: pending.pairing_code, projectRoot: '/tmp/project' }).revoked, true);
  assert.throws(() => server.register({ pairingCode: pending.pairing_code, projectRoot: '/tmp/project', clientFamily: 'codex', clientSessionId: 'session-c' }), /revoked/);
});

test('native attribution is workspace scoped and stale verified bindings fail closed', () => {
  const server = new (require('../lib/native-telemetry').NativeTelemetryServer)();
  const target = { agent_id: 'tab:1/pane:1', session_id: 'zellij', pane_identity: 'p', process_pid: 10 };
  const pairing = server.createPairing({ projectRoot: '/tmp/project-a', clientFamily: 'codex', scopes: { agent_id: target.agent_id, binding_target: target } });
  assert.throws(() => server.register({ pairingCode: pairing.pairing_code, projectRoot: '/tmp/project-a', clientFamily: 'codex', agentId: target.agent_id, clientSessionId: 's', bindingTarget: { ...target, process_pid: 11 } }), /stale/);
  const registration = server.register({ pairingCode: pairing.pairing_code, projectRoot: '/tmp/project-a', clientFamily: 'codex', agentId: target.agent_id, clientSessionId: 's', bindingTarget: target });
  assert.equal(server.snapshotForAgent(target.agent_id, () => target, '/tmp/project-b').binding.state, 'unbound');
  assert.equal(server.snapshotForAgent(target.agent_id, () => ({ ...target, process_pid: 11 }), '/tmp/project-a').binding.state, 'unbound');
  assert.throws(() => server.snapshot(registration.token), /telemetry/);
});

test('every credential operation fails closed after verified target replacement', () => {
  const server = new (require('../lib/native-telemetry').NativeTelemetryServer)();
  const target = { agent_id: 'tab:1/pane:2', session_id: 'z', pane_identity: 'p', process_pid: 20 };
  const pairing = server.createPairing({ projectRoot: '/tmp/project', clientFamily: 'codex', scopes: { agent_id: target.agent_id, binding_target: target } });
  const registration = server.register({ pairingCode: pairing.pairing_code, projectRoot: '/tmp/project', clientFamily: 'codex', agentId: target.agent_id, clientSessionId: 's', bindingTarget: target });
  const replacement = () => ({ ...target, process_pid: 21 });
  assert.throws(() => server.assertLiveBinding(registration.token, replacement), /stale/);
  for (const operation of [
    () => server.append(registration.token, {}),
    () => server.heartbeat(registration.token, 1),
    () => server.reconnect(registration.token, 's', 's2'),
    () => server.replay(registration.token),
    () => server.snapshot(registration.token)
  ]) assert.throws(operation, /invalid|revoked/);
});

test('durable registry reconciles credentials after restart and requires explicit re-pairing', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-native-durable-'));
  const file = path.join(root, 'registry.json');
  try {
    const first = new (require('../lib/native-telemetry').NativeTelemetryServer)({ file });
    const pairing = first.createPairing({ projectRoot: root, workspaceGeneration: 7, clientFamily: 'pig' });
    const registration = first.register({ pairingCode: pairing.pairing_code, projectRoot: root, workspaceGeneration: 7, clientFamily: 'pig', clientSessionId: 'pig-session-1' });
    first.append(registration.token, { protocol_version: 'native-telemetry-v1', event_type: 'pig.session_start', instance_id: registration.instance_id, session_id: registration.session_id, epoch: registration.epoch, sequence: 1, fields: { execution: 'unknown', source: 'pig-extension' } });
    const restarted = new (require('../lib/native-telemetry').NativeTelemetryServer)({ file });
    assert.throws(() => restarted.snapshot(registration.token), /invalid or revoked/);
    assert.throws(() => restarted.register({ pairingCode: pairing.pairing_code, projectRoot: root, workspaceGeneration: 7, clientFamily: 'pig', clientSessionId: 'pig-session-2' }), /invalid|revoked/);
    const freshPairing = restarted.createPairing({ projectRoot: root, workspaceGeneration: 7, clientFamily: 'pig' });
    const fresh = restarted.register({ pairingCode: freshPairing.pairing_code, projectRoot: root, workspaceGeneration: 7, clientFamily: 'pig', clientSessionId: 'pig-session-3' });
    assert.ok(fresh.token);
    const durable = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.ok(durable.audit.some(item => item.type === 'server_restart_reconciliation'));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
