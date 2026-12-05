'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { SupervisorLedgerStore } = require('../lib/supervisor-ledger-store');

const scope = { installation_id: 'install-1', workspace_id: 'workspace-1', supervisor_scope: 'supervisor-1' };
const otherScope = { installation_id: 'install-1', workspace_id: 'workspace-2', supervisor_scope: 'supervisor-1' };
const intent = { work_item_id: 'work-1', attempt_id: 'attempt-1', idempotency_key: 'assign-1', payload: { objective: 'fixture' }, expected_revision: 0 };

function tempFile() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-ledger-store-'));
  return { root, file: path.join(root, 'ledger.json') };
}

function code(fn, expected) { assert.throws(fn, error => error.code === expected); }

test('persists scoped intent before transport and recovers unresolved delivery', () => {
  const { root, file } = tempFile();
  try {
    const store = new SupervisorLedgerStore({ file, scope });
    const first = store.append(intent);
    assert.equal(first.state.revision, 1);
    assert.equal(store.read().intents[Object.keys(first.state.intents)[0]].transport_state, 'queued');
    code(() => store.append({ ...intent, work_item_id: 'work-2', attempt_id: 'attempt-2' }), 'REVISION_CONFLICT');
    const prepared = store.transition({ ...intent, transport_state: 'prepared', expected_revision: 1 });
    const uncertain = store.transition({ ...intent, transport_state: 'uncertain', reason: 'lost receipt', expected_revision: 2 });
    assert.equal(uncertain.intent.transport_state, 'uncertain');
    assert.equal(store.unresolved().length, 1);
    const recovered = store.transition({ ...intent, transport_state: 'submitted', receipt: { receipt_id: 'receipt-1' }, expected_revision: 3 });
    assert.equal(recovered.intent.transport_state, 'submitted');
    assert.equal(store.unresolved().length, 0);
    assert.equal(prepared.state.revision, 2);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('scope-bound CAS rejects cross-scope operations and stale writers', () => {
  const { root, file } = tempFile();
  try {
    const store = new SupervisorLedgerStore({ file, scope });
    store.append(intent);
    code(() => store.transition({ ...intent, scope: otherScope, transport_state: 'prepared', expected_revision: 1 }), 'CROSS_SCOPE');
    code(() => store.append({ ...intent, work_item_id: 'work-2', attempt_id: 'attempt-2', idempotency_key: 'assign-2', expected_revision: 0 }), 'REVISION_CONFLICT');
    assert.equal(store.read().revision, 1);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('corrupt persisted ledger is rejected instead of repaired or dispatched', () => {
  const { root, file } = tempFile();
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ schema_version: 1, revision: 1, intents: { forged: { transport_state: 'queued' } } }));
    const store = new SupervisorLedgerStore({ file, scope });
    code(() => store.read(), 'INVALID_STATE');
    assert.match(fs.readFileSync(file, 'utf8'), /forged/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
