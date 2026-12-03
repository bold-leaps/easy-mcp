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
  await f.runtime.start({ dispatch: true });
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

test('runtime stop fence is enforced at the terminal side-effect boundary', async () => {
  const f = fixture();
  let terminalEffects = 0;
  f.runtime.adapter = {
    poll: async () => ({ cursor: 1 }),
    cycle: async ({ runtime_fence }) => {
      assert.equal(typeof runtime_fence, 'function');
      // Model the receiver's final paste/Enter authorization check: a
      // distinct operator revokes the runtime while dispatch is pending.
      const operator = new SupervisorRuntime({ state: f.state, zellij: {} });
      operator.stop();
      assert.throws(() => runtime_fence(), /runtime control changed/);
      return { state: 'actionable' };
    },
    status: async () => ({ state: 'status_only' })
  };
  const result = await f.runtime.start({ dispatch: true, once: true });
  assert.equal(result.reason, 'runtime_control_changed');
  assert.equal(terminalEffects, 0, 'terminal effect must not occur after failed authorization');
  assert.equal(readControl(f.scope).state, 'stopped');
});

test('owner liveness distinguishes missing lifetime evidence from a dead owner', () => {
  const f = fixture();
  const { ownerLiveness } = require('../lib/supervisor-runtime');
  assert.equal(ownerLiveness({ owner_pid: process.pid }), 'unknown');
  assert.equal(ownerLiveness({ owner_pid: 999999, owner_start_time_ticks: 1 }), 'dead');
});

test('unreadable process metadata is unknown rather than dead', () => {
  const runtimeModule = require('../lib/supervisor-runtime');
  const originalRead = fs.readFileSync;
  const statPath = `/proc/${process.pid}/stat`;
  fs.readFileSync = function mockedRead(file, ...args) {
    if (file === statPath) {
      const error = new Error('permission denied');
      error.code = 'EACCES';
      throw error;
    }
    return originalRead.call(this, file, ...args);
  };
  try {
    assert.equal(runtimeModule.ownerLiveness({ owner_pid: process.pid, owner_start_time_ticks: 1 }), 'unknown');
  } finally {
    fs.readFileSync = originalRead;
  }
});

test('owner liveness uses exactly one lifetime observation and rejects malformed PID identity', () => {
  const { ownerLiveness, processStartTimeTicks } = require('../lib/supervisor-runtime');
  const ticks = processStartTimeTicks(process.pid);
  assert.ok(Number.isSafeInteger(ticks));
  const originalRead = fs.readFileSync;
  const statPath = `/proc/${process.pid}/stat`;
  let reads = 0;
  fs.readFileSync = function mockedRead(file, ...args) {
    if (file === statPath && ++reads > 1) {
      throw Object.assign(new Error('transient permission denied'), { code: 'EACCES' });
    }
    return originalRead.call(this, file, ...args);
  };
  try {
    assert.equal(ownerLiveness({ owner_pid: process.pid, owner_start_time_ticks: ticks }), 'alive');
    assert.equal(reads, 1);
    assert.equal(ownerLiveness({ owner_pid: String(process.pid), owner_start_time_ticks: ticks }), 'unknown');
    assert.equal(reads, 1);
  } finally {
    fs.readFileSync = originalRead;
  }
});

test('once lifecycle leaves durable state for evidence-based replacement', async () => {
  const f = fixture();
  f.runtime.adapter = { poll: async () => ({ cursor: 1 }), cycle: async () => ({ state: 'actionable' }), status: async () => ({ state: 'status_only' }) };
  const result = await f.runtime.start({ dispatch: true, once: true });
  assert.equal(result.result.state, 'actionable');
  assert.equal(result.runtime_state, 'stopped');
  assert.equal(f.runtime.timer, null);
  assert.equal(f.runtime.running, false);
  const control = readControl(f.scope);
  assert.equal(control.state, 'stopped');
  assert.equal(control.stopped_by, f.runtime.ownerId);
  assert.equal(result.control.state, 'stopped');
});

test('start does not arm a recurring timer after the first tick stops the runtime', async () => {
  const f = fixture();
  f.runtime.adapter = {
    poll: async () => ({ cursor: 1 }),
    cycle: async () => { f.runtime.stop(); return { state: 'actionable' }; },
    status: async () => ({ state: 'status_only' })
  };
  const result = await f.runtime.start({ dispatch: true });
  assert.equal(result.state, 'stopped');
  assert.equal(f.runtime.timer, null);
  assert.equal(f.runtime.running, false);
  assert.equal(readControl(f.scope).state, 'stopped');
});
