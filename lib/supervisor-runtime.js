'use strict';

// Small operator-facing composition around the production supervisor adapter.
// It owns only the bounded poll/cycle trigger and a durable control record;
// assignments, leases, results and reviews remain in the existing stores.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { readJson, updateJson } = require('./persistent-store');
const { createSupervisorServerAdapter, scopeFor, storageFor } = require('./supervisor-server-adapter');
const { createSupervisorPilot } = require('./supervisor-pilot');

const MAX_BYTES = 64 * 1024;
function processLifetime(pid) {
  if (!fs.existsSync('/proc')) return { pid, liveness: 'unknown', reason: 'proc_unavailable' };
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const close = stat.lastIndexOf(')');
    if (close < 0) return { pid, liveness: 'unknown', reason: 'proc_metadata_malformed' };
    const fields = stat.slice(close + 2).trim().split(/\s+/);
    const start_time_ticks = Number(fields[19]);
    if (!fields[0] || !Number.isSafeInteger(start_time_ticks)) return { pid, liveness: 'unknown', reason: 'proc_metadata_malformed' };
    return { pid, liveness: 'known', start_time_ticks, state: fields[0] };
  } catch (error) {
    if (error?.code === 'ENOENT' && !fs.existsSync(`/proc/${pid}`)) return null;
    return { pid, liveness: 'unknown', reason: 'proc_metadata_unreadable' };
  }
}
function controlFile(scope) { return path.join(storageFor(scope), 'runtime-control.json'); }
function writeControl(scope, patch, { expectedRevision = null, ownerId = null } = {}) {
  return updateJson(controlFile(scope), MAX_BYTES, { schema_version: 1, state: 'stopped', revision: 0 }, current => {
    if (expectedRevision != null && current.revision !== expectedRevision) throw Object.assign(new Error('runtime control revision changed'), { code: 'RUNTIME_CONTROL_STALE' });
    if (ownerId != null && current.owner_id !== ownerId) throw Object.assign(new Error('runtime control owner changed'), { code: 'RUNTIME_OWNER_STALE' });
    return { ...current, ...patch, revision: (current.revision || 0) + 1, updated_at: new Date().toISOString() };
  });
}
function readControl(scope) { try { return readJson(controlFile(scope), MAX_BYTES, { schema_version: 1, state: 'stopped', revision: 0 }); } catch { return { schema_version: 1, state: 'unknown', revision: 0 }; } }

function processStartTimeTicks(pid) {
  const lifetime = processLifetime(pid);
  return lifetime?.liveness === 'known' ? lifetime.start_time_ticks : null;
}

function ownerLiveness(control) {
  const pid = control?.owner_pid;
  if (!Number.isSafeInteger(pid) || pid <= 1) return 'unknown';
  if (!Number.isSafeInteger(control?.owner_start_time_ticks)) return 'unknown';
  const current = processLifetime(pid);
  if (current == null) return 'dead';
  if (current.liveness !== 'known') return 'unknown';
  // Classify from one observation; a second read could fail transiently
  // and turn an unknown lifetime into an unsafe takeover decision.
  if (current.state === 'Z' || current.start_time_ticks !== control.owner_start_time_ticks) return 'dead';
  return 'alive';
}

class SupervisorRuntime {
  constructor({ state, zellij, intervalMs = 5000 } = {}) {
    if (!state || !zellij) throw new Error('state and zellij are required');
    this.state = state; this.zellij = zellij; this.intervalMs = Math.max(250, Math.min(60000, Number(intervalMs) || 5000));
    this.adapter = createSupervisorServerAdapter({ state, zellij });
    this.timer = null; this.running = false; this.last = null; this.inFlight = null; this.ownerId = null;
  }
  scope() { return scopeFor(this.state); }
  tick({ dispatch = this.state.supervisorPilotEnabled === true && this.state.agentTaskReportingEnabled === true } = {}) {
    if (this.inFlight) return this.inFlight;
    if (this.state.restartPending) return Promise.resolve({ state: 'observe', reason: 'server_restart_pending' });
    this.inFlight = this._tick({ dispatch }).finally(() => { this.inFlight = null; });
    return this.inFlight;
  }
  async _tick({ dispatch = false } = {}) {
    const scope = this.scope();
    const control = readControl(scope);
    if (control.state !== 'running') {
      if (this.timer) clearInterval(this.timer);
      this.timer = null; this.running = false;
      return { state: control.state === 'unknown' ? 'observe' : 'stopped', reason: control.state === 'unknown' ? 'runtime_control_unknown' : 'operator_stop' };
    }
    if (!this.ownerId || control.owner_id !== this.ownerId) {
      if (this.timer) clearInterval(this.timer);
      this.timer = null; this.running = false;
      return { state: 'observe', reason: 'runtime_owner_stale' };
    }
    const cursor = control.cursor || null;
    const effectiveDispatch = dispatch === true && this.state.supervisorPilotEnabled === true && this.state.agentTaskReportingEnabled === true && this.state.readOnly !== true;
    const polled = await this.adapter.poll({ cursor, event: { type: 'runtime.timer' } });
    const beforeAction = readControl(scope);
    if (beforeAction.state !== 'running' || beforeAction.owner_id !== this.ownerId || beforeAction.revision !== control.revision) {
      if (this.timer) clearInterval(this.timer);
      this.timer = null; this.running = false;
      return { state: 'stopped', reason: beforeAction.state === 'stopped' ? 'operator_stop' : 'runtime_owner_stale' };
    }
    const runtimeFence = () => {
      const current = readControl(scope);
      if (current.state !== 'running' || current.owner_id !== this.ownerId || current.revision !== control.revision) throw Object.assign(new Error('runtime control changed before terminal effect'), { code: 'RUNTIME_CONTROL_CHANGED' });
    };
    const result = effectiveDispatch ? await this.adapter.cycle({ runtime_fence: runtimeFence }) : await this.adapter.status();
    let updated;
    try {
      updated = writeControl(scope, { state: 'running', owner_id: this.ownerId, cursor: polled.cursor || cursor, last_state: result.state, last_reason: result.reason || null }, { expectedRevision: beforeAction.revision, ownerId: this.ownerId });
    } catch (error) {
      if (['RUNTIME_CONTROL_STALE', 'RUNTIME_OWNER_STALE'].includes(error.code)) {
        if (this.timer) clearInterval(this.timer);
        this.timer = null; this.running = false;
        return { state: 'stopped', reason: 'runtime_control_changed' };
      }
      throw error;
    }
    this.last = { polled, result, control: updated };
    return this.last;
  }
  async start({ dispatch = false, once = false } = {}) {
    const scope = this.scope();
    const prior = readControl(scope);
    if (prior.state === 'unknown') return { state: 'observe', reason: 'runtime_control_unknown' };
    if (prior.state === 'running' && prior.owner_id && prior.owner_id !== this.ownerId) {
      const liveness = ownerLiveness(prior);
      if (liveness === 'alive') return { state: 'observe', reason: 'runtime_owner_active' };
      if (liveness === 'unknown') return { state: 'observe', reason: 'runtime_owner_liveness_unknown' };
    }
    this.ownerId = this.ownerId || `${scope.supervisor_scope}:${process.pid}:${crypto.randomBytes(6).toString('hex')}`;
    const ownerStartTimeTicks = processStartTimeTicks(process.pid);
    const effectiveDispatch = dispatch === true && this.state.supervisorPilotEnabled === true && this.state.agentTaskReportingEnabled === true && this.state.readOnly !== true;
    writeControl(scope, { state: 'running', owner_id: this.ownerId, owner_pid: process.pid, owner_start_time_ticks: ownerStartTimeTicks, takeover_of: prior.state === 'running' ? prior.owner_id || null : null, dispatch_requested: dispatch === true, dispatch_enabled: effectiveDispatch }, { expectedRevision: prior.revision });
    let first;
    try { first = await this.tick({ dispatch }); }
    catch (error) {
      first = { state: 'observe', reason: 'runtime_cycle_failed', error: String(error.message || error).slice(0, 200) };
    }
    const afterFirst = readControl(scope);
    if (once) {
      // A one-shot run must not leave a durable running owner behind after
      // its process exits. Stop only the owner/fence we just established; if
      // the first tick already stopped or replaced it, preserve that result.
      if (afterFirst.state === 'running' && afterFirst.owner_id === this.ownerId) {
        const stopped = this.stop();
        if (first && typeof first === 'object') first = { ...first, control: stopped };
      }
      this.timer = null; this.running = false;
      return { ...first, runtime_state: 'stopped' };
    }
    if (afterFirst.state !== 'running' || afterFirst.owner_id !== this.ownerId) {
      this.timer = null; this.running = false;
      return { state: afterFirst.state === 'stopped' ? 'stopped' : 'observe', reason: afterFirst.state === 'stopped' ? 'operator_stop' : 'runtime_owner_stale', first };
    }
    this.running = true;
    this.timer = setInterval(() => this.tick({ dispatch }).catch(error => { this.last = { state: 'observe', reason: 'runtime_cycle_failed', error: String(error.message || error).slice(0, 200) }; }), this.intervalMs);
    return { state: 'running', interval_ms: this.intervalMs, first };
  }
  // Restart quiesces only this process's scheduler. Leave durable
  // ownership/cursor untouched for the verified replacement to recover.
  quiesce() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null; this.running = false;
  }
  ownsRunningControl() {
    const control = readControl(this.scope());
    return this.running && control.state === 'running' && control.owner_id === this.ownerId;
  }
  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null; this.running = false;
    const scope = this.scope(); const control = readControl(scope);
    if (control.state !== 'running') return control;
    const stoppedBy = this.ownerId || `${scope.supervisor_scope}:operator:${process.pid}:${crypto.randomBytes(6).toString('hex')}`;
    return writeControl(scope, { state: 'stopped', stopped_by: stoppedBy, stop_fence: crypto.randomBytes(12).toString('hex') }, { expectedRevision: control.revision });
  }
}

function initializeManifest({ state, manifest } = {}) {
  const scope = scopeFor(state);
  const pilot = createSupervisorPilot({ scope, files: { root: storageFor(scope) }, inventoryAdapter: async () => ({ complete: false, generation: 0, project_root: state.projectRoot, items: [], attempts: [], policy_revision: 0, scope }), backlogProjector: () => ({ state: 'blocked', items: [], eligible: [] }), deliver: () => ({}) });
  return pilot.planStore.seedManifest(manifest);
}

module.exports = { SupervisorRuntime, initializeManifest, controlFile, readControl, writeControl, ownerLiveness, processLifetime, processStartTimeTicks };
