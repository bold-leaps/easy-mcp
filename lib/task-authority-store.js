'use strict';

// Review-gated durable Plan 02 adapter. It is intentionally not wired into
// agent reporting until the runtime feature gate is explicitly enabled.

const crypto = require('crypto');
const path = require('path');
const { storageRoot, readJson, updateJson } = require('./persistent-store');
const authority = require('./task-terminal-authority');

const ROOT = path.join(storageRoot(), 'task-authority');
const MAX_BYTES = 64 * 1024;
function scopeKey(scope) { return crypto.createHash('sha256').update(JSON.stringify(scope)).digest('hex'); }
function scopeEqual(a, b) { return a?.installation_id === b?.installation_id && a?.workspace_id === b?.workspace_id && a?.supervisor_scope === b?.supervisor_scope; }
function clone(value) { return JSON.parse(JSON.stringify(value)); }

class TaskAuthorityStore {
  constructor({ scope, file = path.join(ROOT, `${scopeKey(scope)}.json`) } = {}) {
    this.scope = authority.assertAuthorityState({ schema_version: 1, revision: 0, task_id: 'scope-validation', scope, state: 'submitted', binding: { principal_id: 'scope-validation', agent_instance_id: 'scope-validation', session_id: 'scope-validation', session_generation: 1 }, result: null, evidence: [], created_at: new Date().toISOString() }).scope;
    this.file = path.resolve(file);
  }

  _read(taskId) {
    const state = readJson(this.file, MAX_BYTES, null);
    if (state == null) throw new authority.AuthorityError('NOT_FOUND', 'task authority state is not initialized');
    const checked = authority.assertAuthorityState(state);
    if (checked.task_id !== taskId || !scopeEqual(checked.scope, this.scope)) throw new authority.AuthorityError('TASK_SCOPE_MISMATCH', 'stored authority is outside the requested scope');
    return checked;
  }

  create({ task_id, binding, now } = {}) {
    const state = authority.createAuthority({ task_id, scope: this.scope, binding, now });
    const existing = readJson(this.file, MAX_BYTES, null);
    if (existing != null) {
      const prior = authority.assertAuthorityState(existing);
      if (!scopeEqual(prior.scope, this.scope) || prior.task_id !== task_id) throw new authority.AuthorityError('TASK_SCOPE_MISMATCH', 'authority file is already bound to another task');
      if (JSON.stringify(prior.binding) !== JSON.stringify(authority.assertAuthorityState({ ...state, binding }).binding)) throw new authority.AuthorityError('STALE_BINDING', 'authority file is already bound to a different principal, instance, session, or generation');
      return { state: clone(prior), idempotent: true };
    }
    updateJson(this.file, MAX_BYTES, null, current => {
      if (current != null) throw new authority.AuthorityError('REVISION_CONFLICT', 'authority was initialized concurrently');
      return state;
    });
    return { state: clone(state), idempotent: false };
  }

  read(taskId) { return this._read(taskId); }

  reconcile(taskId, input) {
    let output;
    updateJson(this.file, MAX_BYTES, null, current => {
      if (current == null) throw new authority.AuthorityError('NOT_FOUND', 'task authority state is not initialized');
      const state = authority.assertAuthorityState(current);
      if (state.task_id !== taskId || !scopeEqual(state.scope, this.scope)) throw new authority.AuthorityError('TASK_SCOPE_MISMATCH', 'authority is outside the requested scope');
      output = authority.reconcile(state, input);
      return output.state;
    });
    return { ...output, state: clone(output.state) };
  }
}

module.exports = { TaskAuthorityStore, ROOT, MAX_BYTES };
