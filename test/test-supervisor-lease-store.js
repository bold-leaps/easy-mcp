'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { SupervisorLeaseStore } = require('../lib/supervisor-lease-store');

const scope = { installation_id: 'install-1', workspace_id: 'workspace-1', supervisor_scope: 'supervisor-1' };
function tempFile() { const root = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-lease-')); return { root, file: path.join(root, 'lease.json') }; }
function code(fn, expected) { assert.throws(fn, error => error.code === expected); }

test('claims, renews and releases a scoped monotonic supervisor fence', () => {
  const { root, file } = tempFile(); let now = 1000;
  try {
    const store = new SupervisorLeaseStore({ file, scope, now: () => now });
    const first = store.claim({ owner_id: 'supervisor-a', expected_revision: 0, lease_ms: 100 });
    assert.equal(first.lease.fence_generation, 1);
    const renewed = store.renew({ owner_id: 'supervisor-a', fence_generation: 1, expected_revision: 1, lease_ms: 100 });
    assert.equal(renewed.state.revision, 2);
    store.release({ owner_id: 'supervisor-a', fence_generation: 1, expected_revision: 2 });
    code(() => store.assertCurrent({ owner_id: 'supervisor-a', fence_generation: 1 }), 'STALE_FENCE');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('replacement after expiry fences the previous supervisor and refuses active takeover', () => {
  const { root, file } = tempFile(); let now = 1000;
  try {
    const store = new SupervisorLeaseStore({ file, scope, now: () => now });
    const first = store.claim({ owner_id: 'supervisor-a', expected_revision: 0, lease_ms: 100 });
    code(() => store.claim({ owner_id: 'supervisor-b', expected_revision: 1, lease_ms: 100 }), 'LEASE_BUSY');
    now = 1101;
    const replacement = store.claim({ owner_id: 'supervisor-b', expected_revision: 1, lease_ms: 100 });
    assert.equal(replacement.lease.fence_generation, 2);
    code(() => store.assertCurrent({ owner_id: 'supervisor-a', fence_generation: first.lease.fence_generation }), 'STALE_FENCE');
    assert.doesNotThrow(() => store.assertCurrent({ owner_id: 'supervisor-b', fence_generation: 2 }));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('scope mismatch and stale revisions fail closed without modifying the lease', () => {
  const { root, file } = tempFile();
  try {
    const store = new SupervisorLeaseStore({ file, scope });
    const first = store.claim({ owner_id: 'supervisor-a', expected_revision: 0 });
    code(() => new SupervisorLeaseStore({ file, scope: { ...scope, workspace_id: 'other' } }).claim({ owner_id: 'x', expected_revision: 1 }), 'INVALID_LEASE_STATE');
    code(() => store.renew({ owner_id: 'supervisor-a', fence_generation: 1, expected_revision: 0 }), 'REVISION_CONFLICT');
    assert.equal(store.read().revision, first.state.revision);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
