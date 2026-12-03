'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const storage = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-runtime-control-'));
process.env.EASY_MCP_AGENT_STORAGE_DIR = storage;
const { SupervisorRuntime, controlFile, readControl, writeControl } = require('../lib/supervisor-runtime');

function fixture() {
  const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-runtime-control-project-'));
  const state = { projectRoot, enabledAgents: [], supervisorInstallationId: 'control-install', supervisorScope: `control-${process.pid}-${Date.now()}-${Math.random()}`, supervisorPilotEnabled: true, agentTaskReportingEnabled: true, readOnly: false };
  const runtime = new SupervisorRuntime({ state, zellij: {} });
  return { state, runtime, scope: { installation_id: state.supervisorInstallationId, workspace_id: fs.realpathSync(projectRoot), supervisor_scope: state.supervisorScope } };
}

test('runtime never enables grants itself and fails closed on unknown control', async () => {
  const f = fixture();
  writeControl(f.scope, { state: 'unknown' });
  const result = await f.runtime.start({ dispatch: true, once: true });
  assert.equal(result.reason, 'runtime_control_unknown');
  assert.equal(f.state.supervisorPilotEnabled, true);
  assert.equal(f.state.agentTaskReportingEnabled, true);
});

test('runtime coalesces overlapping ticks and stop fences the late completion', async () => {
  const f = fixture();
  f.runtime.adapter = { poll: async () => ({ cursor: 0 }), cycle: async () => ({ state: 'actionable' }), status: async () => ({ state: 'status_only' }) };
  await f.runtime.start({ dispatch: true, once: true });
  let release;
  f.runtime.adapter = {
    poll: async () => new Promise(resolve => { release = resolve; }),
    cycle: async () => ({ state: 'actionable' }),
    status: async () => ({ state: 'status_only' })
  };
  const running = readControl(f.scope);
  assert.equal(running.state, 'running');
  const first = f.runtime.tick({ dispatch: true });
  const second = f.runtime.tick({ dispatch: true });
  assert.strictEqual(first, second);
  const stopped = f.runtime.stop();
  assert.equal(stopped.state, 'stopped');
  release({ cursor: 1 });
  const result = await first;
  assert.equal(result.reason, 'operator_stop');
  assert.equal(readControl(f.scope).state, 'stopped');
});

test('foreign owner cannot dispatch or overwrite the control record', async () => {
  const f = fixture();
  writeControl(f.scope, { state: 'running', owner_id: 'other-supervisor', owner_pid: process.pid });
  let polled = false;
  f.runtime.adapter = { poll: async () => { polled = true; return { cursor: 1 }; }, cycle: async () => ({ state: 'actionable' }), status: async () => ({ state: 'status_only' }) };
  const result = await f.runtime.tick({ dispatch: true });
  assert.equal(result.reason, 'runtime_owner_stale');
  assert.equal(polled, false);
  assert.equal(readControl(f.scope).owner_id, 'other-supervisor');
  assert.ok(fs.existsSync(controlFile(f.scope)));
});

test('replacement takes over only after the recorded owner lifetime is dead', async () => {
  const f = fixture();
  writeControl(f.scope, { state: 'running', owner_id: 'dead-supervisor', owner_pid: 999999, owner_start_time_ticks: 1 });
  f.runtime.adapter = { poll: async () => ({ cursor: 1 }), cycle: async () => ({ state: 'actionable' }), status: async () => ({ state: 'status_only' }) };
  const result = await f.runtime.start({ dispatch: true, once: true });
  assert.notEqual(result.reason, 'runtime_owner_active');
  assert.equal(readControl(f.scope).takeover_of, 'dead-supervisor');
});

test('a distinct operator stop fences a live runtime without claiming its owner', async () => {
  const f = fixture();
  f.runtime.adapter = { poll: async () => ({ cursor: 1 }), cycle: async () => ({ state: 'actionable' }), status: async () => ({ state: 'status_only' }) };
  await f.runtime.start({ dispatch: true, once: true });
  const foreign = new SupervisorRuntime({ state: f.state, zellij: {} });
  const stopped = foreign.stop();
  assert.equal(stopped.state, 'stopped');
  assert.equal(readControl(f.scope).state, 'stopped');
});
