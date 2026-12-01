'use strict';

// Durable, scope-bound adapter for the pure supervisor ledger. It provides
// persistence and compare-and-swap only; callers still own authorization and
// external transport reconciliation.

const path = require('path');
const { storageRoot, readJson, updateJson } = require('./persistent-store');
const {
  createLedger, assertLedgerState, appendIntent, updateTransport, recordResult,
  recordReview, reserveDispatch, LedgerError, MAX_STATE_BYTES, validateScope
} = require('./supervisor-ledger');

const DEFAULT_FILE = path.join(storageRoot(), 'supervisor-ledger.json');

function scopeEqual(left, right) {
  return left?.installation_id === right?.installation_id &&
    left?.workspace_id === right?.workspace_id &&
    left?.supervisor_scope === right?.supervisor_scope;
}

class SupervisorLedgerStore {
  constructor({ file = DEFAULT_FILE, scope, maxBytes = MAX_STATE_BYTES } = {}) {
    validateScope(scope);
    this.file = path.resolve(file);
    this.scope = { ...scope };
    this.maxBytes = maxBytes;
  }

  _scoped(state) {
    const checked = assertLedgerState(state);
    if (Object.values(checked.intents).some(intent => !scopeEqual(intent.scope, this.scope))) {
      throw new LedgerError('CROSS_SCOPE', 'ledger contains an intent outside the store scope');
    }
    return checked;
  }

  read() {
    return this._scoped(readJson(this.file, this.maxBytes, createLedger()));
  }

  _apply(operation, input) {
    let result;
    const state = updateJson(this.file, this.maxBytes, createLedger(), current => {
      this._scoped(current);
      const request = { ...input, scope: input.scope || this.scope };
      if (!scopeEqual(request.scope, this.scope)) throw new LedgerError('CROSS_SCOPE', 'operation scope does not match store scope');
      result = operation(current, request);
      this._scoped(result.state);
      return result.state;
    });
    return { ...result, state: this._scoped(state) };
  }

  append(input) { return this._apply(appendIntent, input); }
  transition(input) { return this._apply(updateTransport, input); }
  reserve(input) { return this._apply(reserveDispatch, input); }
  result(input) { return this._apply(recordResult, input); }
  review(input) { return this._apply(recordReview, input); }

  unresolved() {
    return Object.values(this.read().intents)
      .filter(intent => ['prepared', 'uncertain'].includes(intent.transport_state))
      .map(intent => JSON.parse(JSON.stringify(intent)));
  }

  all() { return Object.values(this.read().intents).map(intent => JSON.parse(JSON.stringify(intent))); }
}

module.exports = { SupervisorLedgerStore, DEFAULT_FILE };
