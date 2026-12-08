'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const storageParent = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-force-submit-'));
const storage = path.join(storageParent, 'storage');
process.env.EASY_MCP_AGENT_STORAGE_DIR = storage;
process.env.EASY_MCP_LEGACY_DELIVERY_FILE = path.join(storageParent, 'legacy.json');

const deliveryStore = require('../lib/delivery-store');
const { createZellijController } = require('../lib/zellij');

const AGENT_ID = 'tab:1/pane:2';
const SESSION = 'force-submit-fixture';
const PROJECT = path.join(storage, 'project');
const target = {
  session_id: SESSION,
  continuity: {
    session_id: SESSION,
    tab_id: 1,
    pane_id: 2,
    process_pid: 4242,
    process_lifetime: { pid: 4242, start_time_ticks: 99 },
    workspace_generation: 'fixture-generation'
  }
};

function makePane() {
  return {
    id: 2,
    tab_id: 1,
    tab_name: 'Work',
    title: 'Codex',
    pane_command: 'codex',
    pane_cwd: PROJECT,
    process_identity: { family: 'codex', pid: 4242, start_time_ticks: 99, source: 'fixture_process' },
    is_focused: true,
    is_plugin: false,
    exited: false,
    is_suppressed: false,
    is_selectable: true
  };
}

function seed(requestId, expectedTarget = target) {
  deliveryStore.upsert({
    request_id: requestId,
    agent_id: AGENT_ID,
    target_signature: 'tab:1/pane:2',
    target: expectedTarget,
    project_root: PROJECT,
    path: path.join(storage, `${requestId}.txt`),
    payload_hash: 'payload-hash',
    enter_attempted_proof: false,
    transport_state: 'uncertain',
    delivery_state: 'unknown',
    failed_phase: 'paste_accepted',
    instruction_reference: { state: 'active', path: path.join(storage, `${requestId}.txt`) },
    evidence: [{ state: 'paste_accepted', observed_at: new Date().toISOString() }]
  });
}

function controller({ writes, screen = '', afterScreen = null, pane = makePane(), replacementPane = null, writeError = null } = {}) {
  let currentScreen = screen;
  const execSync = (_file, args) => {
    if (args.includes('--version')) return 'zellij 0.44.1';
    if (args.includes('list-panes')) return JSON.stringify([writes.length && replacementPane ? replacementPane : pane]);
    return '';
  };
  const exec = async (_file, args) => {
    if (args.includes('write')) {
      writes.push([...args]);
      if (writeError) throw writeError;
      if (afterScreen !== null) currentScreen = afterScreen;
      return { stdout: '', stderr: '' };
    }
    if (args.includes('dump-screen')) return { stdout: currentScreen, stderr: '' };
    return { stdout: '', stderr: '' };
  };
  return createZellijController({
    env: { ZELLIJ: '1', ZELLIJ_SESSION_NAME: SESSION, EASY_MCP_ZELLIJ_SESSION: SESSION },
    execSync,
    exec,
    tempRoot: path.join(storage, 'instructions'),
    workspaceGeneration: () => 'fixture-generation'
  });
}

test.after(() => fs.rmSync(storageParent, { recursive: true, force: true }));

test('force submit sends fixed Enter three times on inconclusive observations and never repastes', async () => {
  const requestId = 'force-three-attempts';
  seed(requestId);
  const writes = [];
  const result = await controller({ writes }).forceSubmit(AGENT_ID, [AGENT_ID], requestId, {
    confirmation: true,
    project_root: PROJECT,
    authorization: () => ({ enabled: true, read_only: false, project_root: PROJECT })
  });
  assert.equal(writes.length, 3);
  assert.ok(writes.every(values => values.slice(-5).join('\u0000') === ['action', 'write', '--pane-id', 'terminal_2', '13'].join('\u0000')));
  assert.deepEqual(writes.map(values => values.at(-1)), ['13', '13', '13']);
  assert.equal(result.force_submit_status, 'unconfirmed');
  assert.equal(result.force_submit_attempts.length, 3);
  assert.ok(result.force_submit_attempts.every(attempt => attempt.state === 'observed'));
  assert.equal(result.evidence.some(event => event.state === 'force_enter_reserved'), true);
  await assert.rejects(() => controller({ writes: [] }).forceSubmit(AGENT_ID, [AGENT_ID], requestId, {
    confirmation: true,
    project_root: PROJECT,
    authorization: () => ({ enabled: true, read_only: false, project_root: PROJECT })
  }), /already attempted or is reserved|sequence/);
});

test('force submit stops early after a positive post-Enter observation', async () => {
  const requestId = 'force-early-stop';
  seed(requestId);
  const writes = [];
  const result = await controller({
    writes,
    afterScreen: '• Working (2m • esc to interrupt)\n› Ask Codex to do anything'
  }).forceSubmit(AGENT_ID, [AGENT_ID], requestId, {
    confirmation: true,
    project_root: PROJECT,
    authorization: () => ({ enabled: true, read_only: false, project_root: PROJECT })
  });
  assert.equal(writes.length, 1);
  assert.equal(result.force_submit_status, 'observed_submitted');
  assert.equal(result.delivery_state, 'submitted');
});

test('force submit does not treat an unchanged working screen as submitted', async () => {
  const requestId = 'force-unchanged-working-screen';
  seed(requestId);
  const writes = [];
  const screen = '• Working (2m • esc to interrupt)\n› Ask Codex to do anything';
  const result = await controller({ writes, screen }).forceSubmit(AGENT_ID, [AGENT_ID], requestId, {
    confirmation: true,
    project_root: PROJECT,
    authorization: () => ({ enabled: true, read_only: false, project_root: PROJECT })
  });
  assert.equal(writes.length, 3);
  assert.equal(result.force_submit_status, 'unconfirmed');
  assert.ok(result.force_submit_attempts.every(attempt => attempt.observation_state === 'inconclusive'));
});

test('force submit uses authorized workspace continuity, not pane shell cwd metadata', async () => {
  for (const [label, cwd] of [
    ['parent', path.dirname(PROJECT)],
    ['sibling-worktree', path.join(path.dirname(PROJECT), 'project-task-worktree')],
    ['missing', '']
  ]) {
    const requestId = 'force-cwd-' + label;
    seed(requestId);
    const writes = [];
    const pane = { ...makePane(), pane_cwd: cwd };
    const result = await controller({ writes, pane, afterScreen: '• Working (2m • esc to interrupt)\n› Ask Codex to do anything' }).forceSubmit(AGENT_ID, [AGENT_ID], requestId, {
      confirmation: true,
      project_root: PROJECT,
      authorization: () => ({ enabled: true, read_only: false, project_root: PROJECT })
    });
    assert.equal(writes.length, 1, label);
    assert.deepEqual(writes[0].slice(-5), ['action', 'write', '--pane-id', 'terminal_2', '13']);
    assert.equal(result.force_submit_status, 'observed_submitted');
  }
});

test('force submit still refuses actual stored or authorized project root mismatch', async () => {
  const other = path.join(path.dirname(PROJECT), 'other-project');
  for (const [label, options] of [
    ['stored', { project_root: other, authorization: () => ({ enabled: true, read_only: false, project_root: other }) }],
    ['authorized', { project_root: PROJECT, authorization: () => ({ enabled: true, read_only: false, project_root: other }) }]
  ]) {
    const requestId = 'force-actual-workspace-' + label;
    seed(requestId);
    const writes = [];
    await assert.rejects(() => controller({ writes, pane: { ...makePane(), pane_cwd: path.dirname(PROJECT) } }).forceSubmit(AGENT_ID, [AGENT_ID], requestId, {
      confirmation: true, ...options
    }), /workspace or session identity is unavailable or changed|workspace authorization changed/);
    assert.equal(writes.length, 0);
    assert.equal(deliveryStore.getCurrent(requestId).force_submit_sequence_id, undefined);
  }
});

test('Windows-shaped pane with no PID or lifetime sends Enter without composer proof', async () => {
  const requestId = 'force-no-process-proof';
  seed(requestId, { ...target, continuity: { ...target.continuity, process_pid: null, process_lifetime: null } });
  const pane = makePane();
  delete pane.process_identity;
  const writes = [];
  const result = await controller({ writes, pane }).forceSubmit(AGENT_ID, [AGENT_ID], requestId, {
    confirmation: true, project_root: PROJECT,
    authorization: () => ({ enabled: true, read_only: false, project_root: PROJECT })
  });
  assert.equal(writes.length, 3);
  assert.deepEqual(writes.map(values => values.at(-1)), ['13', '13', '13']);
  assert.equal(result.force_submit_status, 'unconfirmed');
});

test('loss of previously verified lifetime still refuses before Enter', async () => {
  const requestId = 'force-known-lifetime-lost';
  seed(requestId);
  const pane = makePane();
  delete pane.process_identity;
  const writes = [];
  await assert.rejects(() => controller({ writes, pane }).forceSubmit(AGENT_ID, [AGENT_ID], requestId, {
    confirmation: true, project_root: PROJECT,
    authorization: () => ({ enabled: true, read_only: false, project_root: PROJECT })
  }), /continuity is not verified/);
  assert.equal(writes.length, 0);
});

test('missing lifetime does not waive workspace generation', async () => {
  const requestId = 'force-workspace-changed-no-process';
  seed(requestId, { ...target, continuity: { ...target.continuity, process_pid: null, process_lifetime: null, workspace_generation: 'old-generation' } });
  const pane = makePane();
  delete pane.process_identity;
  const writes = [];
  await assert.rejects(() => controller({ writes, pane }).forceSubmit(AGENT_ID, [AGENT_ID], requestId, {
    confirmation: true, project_root: PROJECT,
    authorization: () => ({ enabled: true, read_only: false, project_root: PROJECT })
  }), /continuity is not verified/);
  assert.equal(writes.length, 0);
});

test('force submit stops before another Enter when authorization is revoked', async () => {
  const requestId = 'force-revoked';
  seed(requestId);
  const writes = [];
  let checks = 0;
  await assert.rejects(() => controller({ writes }).forceSubmit(AGENT_ID, [AGENT_ID], requestId, {
    confirmation: true,
    project_root: PROJECT,
    authorization: () => ({ enabled: ++checks < 4, read_only: false, project_root: PROJECT })
  }), /authorization was revoked/);
  assert.equal(writes.length, 1);
  const record = deliveryStore.getCurrent(requestId);
  assert.equal(record.force_submit_status, 'stopped');
  assert.equal(record.force_submit_attempts.length, 1);
});

test('force submit refuses a replaced process before reserving an Enter', async () => {
  const requestId = 'force-replaced-target';
  seed(requestId);
  const replaced = makePane();
  replaced.process_identity = { family: 'codex', pid: 5252, start_time_ticks: 100, source: 'fixture_replacement' };
  const writes = [];
  await assert.rejects(() => controller({ writes, pane: replaced }).forceSubmit(AGENT_ID, [AGENT_ID], requestId, {
    confirmation: true,
    project_root: PROJECT,
    authorization: () => ({ enabled: true, read_only: false, project_root: PROJECT })
  }), /continuity is not verified/);
  assert.equal(writes.length, 0);
  const record = deliveryStore.getCurrent(requestId);
  assert.equal(record.enter_attempted_proof, false);
  assert.equal(record.force_submit_sequence_id, undefined);
});

test('force submit never upgrades a post-Enter replacement to submitted', async () => {
  const requestId = 'force-replaced-after-enter';
  seed(requestId);
  const replacement = makePane();
  replacement.process_identity = { family: 'codex', pid: 6262, start_time_ticks: 101, source: 'fixture_replacement' };
  const writes = [];
  await assert.rejects(() => controller({ writes, replacementPane: replacement, screen: 'working' }).forceSubmit(AGENT_ID, [AGENT_ID], requestId, {
    confirmation: true, project_root: PROJECT,
    authorization: () => ({ enabled: true, read_only: false, project_root: PROJECT })
  }), /Could not confirm force-submit observation/);
  const record = deliveryStore.getCurrent(requestId);
  assert.equal(writes.length, 1);
  assert.equal(record.force_submit_status, 'stopped');
  assert.equal(record.delivery_state, 'unknown');
  assert.notEqual(record.force_submit_attempts[0].observation_state, 'submitted_observed');
});

test('concurrent force-submit callers admit only one durable sequence', async () => {
  const requestId = 'force-concurrent';
  seed(requestId);
  const outcomes = await Promise.allSettled([
    controller({ writes: [] }).forceSubmit(AGENT_ID, [AGENT_ID], requestId, {
      confirmation: true, project_root: PROJECT,
      authorization: () => ({ enabled: true, read_only: false, project_root: PROJECT })
    }),
    controller({ writes: [] }).forceSubmit(AGENT_ID, [AGENT_ID], requestId, {
      confirmation: true, project_root: PROJECT,
      authorization: () => ({ enabled: true, read_only: false, project_root: PROJECT })
    })
  ]);
  assert.equal(outcomes.filter(item => item.status === 'fulfilled').length, 1);
  assert.equal(outcomes.filter(item => item.status === 'rejected').length, 1);
  assert.equal(deliveryStore.getCurrent(requestId).force_submit_attempts.length, 3);
});

test('a process restart after a durable sequence or attempt reservation cannot replay Enter', async () => {
  for (const requestId of ['force-crash-sequence', 'force-crash-attempt']) {
    seed(requestId);
    const reserved = deliveryStore.claimForceSubmitSequence(requestId, {
      agent_id: AGENT_ID, target_signature: 'tab:1/pane:2', project_root: PROJECT,
      path: path.join(storage, `${requestId}.txt`), payload_hash: 'payload-hash'
    });
    if (requestId.endsWith('attempt')) {
      deliveryStore.claimForceSubmitAttempt(requestId, reserved.force_submit_sequence_id);
    }
    const writes = [];
    await assert.rejects(() => controller({ writes }).forceSubmit(AGENT_ID, [AGENT_ID], requestId, {
      confirmation: true, project_root: PROJECT,
      authorization: () => ({ enabled: true, read_only: false, project_root: PROJECT })
    }), /already attempted or is reserved/);
    assert.equal(writes.length, 0);
  }
});

test('transport timeout stays unknown and is bounded to three attempts', async () => {
  const requestId = 'force-timeout';
  seed(requestId);
  const timeout = Object.assign(new Error('helper deadline'), { code: 'ETIMEDOUT' });
  const writes = [];
  const result = await controller({ writes, writeError: timeout }).forceSubmit(AGENT_ID, [AGENT_ID], requestId, {
    confirmation: true, project_root: PROJECT,
    authorization: () => ({ enabled: true, read_only: false, project_root: PROJECT })
  });
  assert.equal(writes.length, 3);
  assert.equal(result.transport_state, 'unknown');
  assert.ok(result.force_submit_attempts.every(attempt => attempt.transport_state === 'unknown'));
});

test('journal failure after the Enter effect leaves the attempt reserved and unreplayable', async () => {
  const requestId = 'force-journal-failure';
  seed(requestId);
  const original = deliveryStore.recordForceSubmitAttempt;
  deliveryStore.recordForceSubmitAttempt = () => { throw new Error('journal unavailable'); };
  const writes = [];
  try {
    await assert.rejects(() => controller({ writes }).forceSubmit(AGENT_ID, [AGENT_ID], requestId, {
      confirmation: true, project_root: PROJECT,
      authorization: () => ({ enabled: true, read_only: false, project_root: PROJECT })
    }), /journal unavailable/);
  } finally {
    deliveryStore.recordForceSubmitAttempt = original;
  }
  assert.equal(writes.length, 1);
  assert.equal(deliveryStore.getCurrent(requestId).force_submit_attempts[0].state, 'reserved');
  await assert.rejects(() => controller({ writes: [] }).forceSubmit(AGENT_ID, [AGENT_ID], requestId, {
    confirmation: true, project_root: PROJECT,
    authorization: () => ({ enabled: true, read_only: false, project_root: PROJECT })
  }), /already attempted or is reserved/);
});
