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
function controlFile(scope) { return path.join(storageFor(scope), 'runtime-control.json'); }
function writeControl(scope, patch) {
  return updateJson(controlFile(scope), MAX_BYTES, { schema_version: 1, state: 'stopped', revision: 0 }, current => ({ ...current, ...patch, revision: (current.revision || 0) + 1, updated_at: new Date().toISOString() }));
}
function readControl(scope) { try { return readJson(controlFile(scope), MAX_BYTES, { schema_version: 1, state: 'stopped', revision: 0 }); } catch { return { schema_version: 1, state: 'unknown', revision: 0 }; } }

class SupervisorRuntime {
  constructor({ state, zellij, intervalMs = 5000 } = {}) {
    if (!state || !zellij) throw new Error('state and zellij are required');
    this.state = state; this.zellij = zellij; this.intervalMs = Math.max(250, Math.min(60000, Number(intervalMs) || 5000));
    this.adapter = createSupervisorServerAdapter({ state, zellij });
    this.timer = null; this.running = false; this.last = null;
  }
  scope() { return scopeFor(this.state); }
  async tick({ dispatch = this.state.supervisorPilotEnabled === true && this.state.agentTaskReportingEnabled === true } = {}) {
    const scope = this.scope();
    if (readControl(scope).state === 'stopped') return { state: 'stopped', reason: 'operator_stop' };
    const cursor = readControl(scope).cursor || null;
    const polled = await this.adapter.poll({ cursor, event: { type: 'runtime.timer' } });
    const result = dispatch ? await this.adapter.cycle() : await this.adapter.status();
    const control = writeControl(scope, { state: 'running', owner_id: this.ownerId || null, cursor: polled.cursor || cursor, last_state: result.state, last_reason: result.reason || null });
    this.last = { polled, result, control };
    return this.last;
  }
  async start({ dispatch = false, once = false } = {}) {
    const scope = this.scope(); this.ownerId = `${scope.supervisor_scope}:${process.pid}:${crypto.randomBytes(6).toString('hex')}`;
    writeControl(scope, { state: 'running', owner_id: this.ownerId, dispatch_enabled: dispatch === true });
    this.state.supervisorPilotEnabled = dispatch === true; this.state.agentTaskReportingEnabled = dispatch === true;
    let first;
    try { first = await this.tick({ dispatch }); }
    catch (error) {
      first = { state: 'observe', reason: 'runtime_cycle_failed', error: String(error.message || error).slice(0, 200) };
      writeControl(scope, { state: 'running', owner_id: this.ownerId, last_state: first.state, last_reason: first.reason });
    }
    if (once) return first;
    this.running = true;
    this.timer = setInterval(() => this.tick({ dispatch }).catch(error => { this.last = { state: 'observe', reason: 'runtime_cycle_failed', error: String(error.message || error).slice(0, 200) }; }), this.intervalMs);
    this.timer.unref?.();
    return { state: 'running', interval_ms: this.intervalMs, first };
  }
  stop() { if (this.timer) clearInterval(this.timer); this.timer = null; this.running = false; return writeControl(this.scope(), { state: 'stopped', owner_id: this.ownerId || null }); }
}

function initializeManifest({ state, manifest } = {}) {
  const scope = scopeFor(state);
  const pilot = createSupervisorPilot({ scope, files: { root: storageFor(scope) }, inventoryAdapter: async () => ({ complete: false, generation: 0, project_root: state.projectRoot, items: [], attempts: [], policy_revision: 0, scope }), backlogProjector: () => ({ state: 'blocked', items: [], eligible: [] }), deliver: () => ({}) });
  return pilot.planStore.seedManifest(manifest);
}

module.exports = { SupervisorRuntime, initializeManifest, controlFile, readControl, writeControl };
