'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { inspect } = require('../lib/doctor');
test('doctor uses explicit session, reports timeout and never prints credentials or pane content', async () => {
  const calls = [];
  const result = await inspect({ env: { ZELLIJ: '1', ZELLIJ_SESSION_NAME: 'fixture' }, home: '/nonexistent-doctor-fixture',
    run: async (binary, args) => { calls.push(args); return args.includes('list-panes') ? { ok: false, code: 'timeout', stdout: 'PRIVATE' } : { ok: true, stdout: 'PRIVATE' }; },
    health: async () => ({ status: null, reason: 'unresponsive' }) });
  assert.equal(result.ok, false);
  assert.deepEqual(calls[1].slice(0, 2), ['--session', 'fixture']);
  assert.equal(result.checks.find(c => c.name === 'zellij_inventory').state, 'error');
  assert.ok(!JSON.stringify(result).includes('PRIVATE'));
});
