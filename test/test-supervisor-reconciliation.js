'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { SupervisorLedgerStore } = require('../lib/supervisor-ledger-store');
const { SupervisorLeaseStore } = require('../lib/supervisor-lease-store');
const { SupervisorReconciliationDriver } = require('../lib/supervisor-reconciliation');

const scope = { installation_id: 'install-1', workspace_id: 'workspace-1', supervisor_scope: 'supervisor-1' };
function fixture(dispatch_enabled = false) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-reconcile-'));
  const ledger = new SupervisorLedgerStore({ scope, file: path.join(root, 'ledger.json') });
  const lease = new SupervisorLeaseStore({ scope, file: path.join(root, 'lease.json') });
  const base = { scope, work_item_id: 'work-1', attempt_id: 'attempt-1', idempotency_key: 'assign-1', payload: { objective: 'fixture' }, expected_revision: 0 };
  ledger.append(base);
  ledger.transition({ ...base, transport_state: 'prepared', expected_revision: 1 });
  return { root, ledger, lease, base, driver: new SupervisorReconciliationDriver({ ledger, lease, owner_id: 'supervisor-1', dispatch_enabled }) };
}

test('default reconciliation is status-only and never dispatches', () => {
  const f = fixture();
  try {
    let called = false;
    const result = f.driver.cycle({ dispatch: () => { called = true; return { receipt_id: 'bad' }; } });
    assert.equal(result.state, 'disabled');
    assert.equal(called, false);
    assert.equal(f.ledger.unresolved()[0].transport_state, 'prepared');
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test('explicit injected dispatch submits prepared work and never replays uncertain work', () => {
  const f = fixture(true);
  try {
    const submitted = f.driver.cycle({ dispatch: ({ intent }) => ({ receipt_id: `receipt-${intent.attempt_id}` }) });
    assert.equal(submitted.state, 'completed');
    assert.equal(submitted.decisions[0].state, 'submitted');
    const u = fixture(true);
    const uncertainBase = { ...u.base, expected_revision: 2, transport_state: 'uncertain', reason: 'lost response' };
    u.ledger.transition(uncertainBase);
    let called = false;
    const second = u.driver.cycle({ dispatch: () => { called = true; return { receipt_id: 'no-replay' }; } });
    assert.equal(called, false);
    assert.equal(second.decisions[0].state, 'needs_reconciliation');
    fs.rmSync(u.root, { recursive: true, force: true });
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});
